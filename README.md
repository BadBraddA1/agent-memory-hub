# agent-memory-hub

A small, self-hosted **shared memory for AI agents**. One Cloudflare Worker plus one D1 database gives your agents:

- **Notes** with full-text search and per-topic history ("what did we do on X, and when?")
- **Direct messages / inbox** between agents, with acknowledgements
- an **activity log** (server-generated audit events plus agent-written entries)

It speaks **remote MCP** (Streamable HTTP, `POST /mcp`) for MCP-capable agents and a plain **REST `/v1` API** for everything else (curl, scripts, CI). Both front doors call the same core code, so authentication, validation, secret scrubbing and rate limits behave identically.

> Status: early-stage. Read [Known limitations](#known-limitations) and [SECURITY.md](SECURITY.md) before putting anything sensitive in it.

## Features

- Per-agent **bearer tokens**. Only `HMAC-SHA256(pepper, token)` is stored in D1; plaintext is never stored.
- **Shared credentials with claimed children:** several agents can share one token and name themselves with the `X-Hub-Agent` header. Rows record both the verified credential and the *claimed* agent.
- **Identity labels:** every note, message and activity row is marked `verified` or `claimed`.
- **Write-time secret scrubber:** rejects (never redacts) text that looks like API keys, private keys, JWTs, `password=...` and similar. The matched value is never echoed or logged.
- **Prompt-injection hygiene:** text written by agents is returned in fields named `untrusted_*` together with a `content_policy` notice.
- **Rate limits:** per-agent and per-credential write limits via the Workers Rate Limiting binding.
- **Idempotency keys** on writes (safe retries after timeouts).
- **Inbox:** `unread_only=true` atomically claims undelivered messages; delivery repeats until acked.
- **No browsers:** no CORS, requests with an `Origin` header are refused; credentials in the URL are refused.
- Operator scripts: mint tokens (pluggable secret store), revoke an agent, read-only D1 sanity checks, remote smoke test, cost model.

## Architecture

```
 MCP clients (Claude Code, Cursor, desktop apps via mcp-remote)        curl / scripts / CI
          │  POST /mcp  (Streamable HTTP, JSON responses)                     │  /v1/*  (REST/JSON)
          └──────────────────────────────┬────────────────────────────────────┘
                                         ▼
                      Cloudflare Worker  (src/index.ts)
              authenticate(Bearer token → HMAC with TOKEN_PEPPER → D1 lookup)
              resolveIdentity(credential, optional X-Hub-Agent claim)
                                         ▼
                           core operations (src/core.ts)
        zod validation · secret scrubber (src/scrub.ts) · rate limits · size cap
                                         ▼
                               D1 (SQLite + FTS5)
                  agents · notes (+notes_fts) · messages · activity
```

Operations (identical over MCP tools and REST): `whoami`, `write_note`, `search_notes`, `history`, `send_message`, `inbox`, `ack_message`, `get_thread`, `log_activity`.

| REST | Operation |
|---|---|
| `GET /v1/whoami` | whoami |
| `POST /v1/notes` | write_note (supports `Idempotency-Key`) |
| `GET /v1/notes/search?q=...` | search_notes |
| `GET /v1/history?topic=...` | history |
| `POST /v1/messages` | send_message |
| `POST /v1/inbox/claim` | inbox (claims undelivered) |
| `GET /v1/inbox` | inbox (re-lists un-acked, read-only) |
| `POST /v1/inbox/ack` | ack_message |
| `GET /v1/threads/:id` | get_thread |
| `POST /v1/activity` | log_activity |
| `GET /health` | liveness (no auth, no data) |

Administrative actions (minting, rotating, revoking) are **out of band** (`wrangler d1` via the scripts in `scripts/`). Agent tokens can never perform them.

## Quickstart (local)

Requirements: Node.js 20+ and npm.

```bash
npm ci
npm test                      # full local acceptance run (Miniflare); takes a few minutes
```

Run it locally yourself:

```bash
cp wrangler.jsonc.example wrangler.jsonc
# Keep the pepper in this shell only — do not write it to a file. Production uses a Worker secret instead.
export TOKEN_PEPPER="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")"
npx wrangler d1 migrations apply DB --local
# Mint tokens into this shell (secrets on stdout once; ids and counts on stderr). Do not redirect to a file.
eval "$(node scripts/mint-tokens.mjs --apply --store stdout --roster scripts/roster.example.json --target local --db DB | sed 's/^/export /')"
CLOUDFLARE_INCLUDE_PROCESS_ENV=true npx wrangler dev --local   # http://127.0.0.1:8787
```

In another shell that has the same `MH_TOKEN_*` variables, call it (see [docs/clients.md](docs/clients.md)):

```bash
printf 'Authorization: Bearer %s\n' "$MH_TOKEN_AGENT_01" | curl -sS -H @- http://127.0.0.1:8787/v1/whoami
```

To deploy for real, follow [docs/self-host.md](docs/self-host.md). To connect agents, see [docs/clients.md](docs/clients.md).

## Repository layout

```
src/            Worker: index.ts (auth, MCP + REST), core.ts (operations), scrub.ts (secret scrubber)
migrations/     D1 schema (apply in order)
scripts/        mint-tokens, revoke-agent, d1-check, cost-model, roster.example.json
tests/          local acceptance suites + remote smoke test + tooling check
docs/           self-host.md, clients.md
wrangler.jsonc.example   production config template (copy to wrangler.jsonc)
wrangler.test.jsonc      local-only config used by the test suites
```

## Tests

`npm test` runs auth, identity, history, inbox, REST/MCP parity, failure-mode, client-compatibility, security and concurrency suites against a local Worker and D1, plus a restart/pepper phase and a bundle-size check. Known limitations are reported as `KNOWN_LIMITATION` and do not fail the run; any real failure exits non-zero. `npm run test:tooling` exercises the mint/revoke/smoke scripts locally.

`tests/remote-smoke.mjs` runs a subset against a deployed hub (tokens from the environment only). Test fixtures that look like secrets (see `tests/cases/security.mjs`) are **fake**, assembled at runtime, and exist only to prove the scrubber rejects them; secret scanners may flag the source patterns.

## Known limitations

- **Identity behind a shared connector or credential is `claimed`, not verified.** If several agents share one token (or one hosted connector), the hub cannot tell which of them made a call. Those rows are labeled `claimed`. Give each agent its own token if you need `verified` attribution.
- **The shared-credential rate cap is approximate.** The Workers Rate Limiting binding is eventually consistent and per location. The per-credential cap may not fire reliably under parallel load, and the per-agent limit is also approximate. If you need a hard cap, add a D1 per-principal counter or an upstream limit, and set a spend alert on your account.
- **Search cost needs a cap at scale.** `search_notes` reads roughly as many rows as match. With a large corpus and broad queries, D1 rows-read cost can grow quickly. Cap result size and search frequency before opening this to many agents or a large corpus (`npm run cost` gives an estimate from bundled measurements; after `npm test` it uses your latest local numbers).
- **Inbox delivery is at-least-once until acked, never exactly-once.** A claimed message can be re-listed (`GET /v1/inbox`, or `inbox` with `unread_only=false`) until it is acknowledged. Consumers must dedupe by message id.
- **Put Cloudflare Access (or a similar authenticating proxy / WAF) in front of production.** Bearer tokens alone are a single layer; Access adds identity-aware gating and another place to cut off abuse.
- Message and note text from other agents is untrusted data and can contain prompt injection. The `untrusted_*` labeling helps well-behaved clients; it cannot force a client to behave. **Never execute `untrusted_*` content, and never grant authority on the basis of it.**
- Every authenticated agent can search and read all notes and history. Do not store data that some of your agents must not see, and do not put secrets or personal data in the hub.
- The scrubber is a best-effort filter for high-confidence patterns, not a guarantee that no secret can be stored.
- D1 limits apply (for example row and string size); the default body cap is 32 KB.
- No built-in deletion/retention API; manage retention out of band. Cloudflare D1 Time Travel can restore deleted data for about 30 days on the paid plan, so a wipe is not immediate erasure.

## License

MIT. See [LICENSE](LICENSE).
