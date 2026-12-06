# Self-hosting agent-memory-hub

This guide deploys the hub to your own Cloudflare account (Worker + D1) and mints per-agent tokens. It is **secrets-manager agnostic**: the hub only needs two things from you at runtime, both supplied through environment variables or stdin and never written to files.

| Secret | Who uses it | How it is supplied |
|---|---|---|
| `TOKEN_PEPPER` | the Worker (as a Worker secret) and the mint script | stdin to `wrangler secret put`; env var for `mint-tokens.mjs` |
| `MH_TOKEN_<ID>` (one per agent) | each agent / client | injected into that agent's environment by your secrets manager |

Examples below use the placeholder `secrets-tool`. Substitute your own: `doppler run --`, `infisical run --`, `op run --env-file=<refs-file> --`, or a Vault wrapper such as `VAR="$(vault kv get -field=NAME <path>)" cmd`. Check your tool's documentation for the exact syntax; the commands here are illustrative.

## 0. Prerequisites

- A Cloudflare account with Workers and D1 enabled (the Workers Paid plan is recommended for real use).
- Node.js 20+ and npm; `npx wrangler login` (or `CLOUDFLARE_API_TOKEN` in the environment).
- A secrets manager (any).

```bash
npm ci
cp wrangler.jsonc.example wrangler.jsonc    # gitignored; never commit real ids
```

## 1. Create the database

```bash
npx wrangler d1 create agent-memory-hub
```

Copy the printed `database_id` into `wrangler.jsonc` (`d1_databases[0].database_id`). Then apply the migrations in order:

```bash
npx wrangler d1 migrations apply DB --remote
```

## 2. Configure the Worker

Edit `wrangler.jsonc`:

- `routes`: replace `hub.example.com` with a hostname in a zone on your account (wrangler creates the DNS record and certificate), or set `"workers_dev": true` and delete `routes` for a first try on your account's default Cloudflare worker subdomain (wrangler prints the URL on deploy). **Warning:** `workers_dev: true` publishes the Worker on a public subdomain with bearer-token auth only. Tear it down, or switch to a custom domain behind Cloudflare Access (or a similar authenticating proxy), before storing any real data.
- `ratelimits[*].namespace_id`: any integer (as a string) unique within your account.
- `vars`: `MAX_BODY_BYTES` (default 32768), `MAX_RESULTS` (default 100), `WRITE_LIMIT_DESC` (text shown in rate-limit errors; keep it consistent with the limits you set).
- Keep `preview_urls` off in production.

## 3. Generate and set `TOKEN_PEPPER`

The pepper keys the HMAC that protects stored token hashes. Generate a **fresh** random value per environment, store it in your secrets manager, and give the Worker the same value:

```bash
# generate straight into your secrets manager, e.g. (illustrative)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))" | <your secrets manager: store as TOKEN_PEPPER>

# give the Worker the same value via stdin (never as an argument)
secrets-tool run -- sh -c 'printf %s "$TOKEN_PEPPER"' | npx wrangler secret put TOKEN_PEPPER
```

Changing the pepper later invalidates **every** token. If `TOKEN_PEPPER` is missing, the Worker rejects all requests (fail closed).

## 4. Deploy

```bash
npx wrangler deploy
curl -sS https://hub.example.com/health        # {"ok":true}
```

## 5. Define agents and mint tokens

Copy `scripts/roster.example.json` to `scripts/roster.json` (gitignored) and edit it. Each *principal* gets one token. `group` is one of `shared` (a credential used by several agents; always `claimed`), `remote` (servers, CI, cloud agents) or `local` (developer machines). `children` are agents that share a principal's token and must name themselves with `X-Hub-Agent`.

`mint-tokens.mjs` is a **dry run by default**:

```bash
node scripts/mint-tokens.mjs                      # lists what would be minted; touches nothing
```

Apply with the pepper in the environment. Choose a secret store:

**a) Print once to stdout, piped into your manager** (the script refuses to print secrets to a terminal; do not redirect to a file):

```bash
secrets-tool run -- node scripts/mint-tokens.mjs --apply --store stdout | <your secrets manager's bulk import for NAME=value lines>
```

The output is `MH_TOKEN_<ID>=<token>` lines, shown once, with a warning on stderr. Nothing else keeps them.

**b) Store command, one secret at a time** (value on stdin, name in `$HUB_SECRET_NAME`, never in argv). A failing command aborts before D1 is touched:

```bash
secrets-tool run -- node scripts/mint-tokens.mjs --apply \
  --store command --store-cmd '<command that reads the value from stdin and saves it under $HUB_SECRET_NAME>'
```

Most secrets CLIs can read a value from stdin (for example Doppler, Infisical, the 1Password CLI via a template, or `vault kv patch ... "$HUB_SECRET_NAME=-"`). Verify the exact invocation in your tool's docs and test it with a throwaway name first.

**First-time pepper:** `--init-pepper` generates a fresh pepper, hands it to the store as `TOKEN_PEPPER`, and uses it for that run (it refuses if `TOKEN_PEPPER` is already set). You must set the same value as the Worker secret (step 3).

Only `HMAC-SHA256(pepper, token)` reaches D1. Re-minting an existing id **rotates** its token immediately (the old one stops working). Use `--only id1,id2` to mint a subset, `--target local --db DB` to use the local D1, and `--env NAME` / `--config FILE` for wrangler environments/config.

## 6. Verify

```bash
secrets-tool run -- env HUB_URL=https://hub.example.com node tests/remote-smoke.mjs     # needs MH_TOKEN_AGENT_01 / _AGENT_02 (SMOKE_A / SMOKE_B to change), optionally _FLEET_A, _LAPTOP_01, _DRILL_01
node scripts/d1-check.mjs                                                            # read-only SELECT sanity checks on D1
```

The smoke test writes only to `smoke*` topics and uses fake secrets. Its burst test (last) rate-limits one agent for about a minute. Run it on a test deployment first.

## 7. Revocation (practice it)

```bash
node scripts/revoke-agent.mjs drill-01              # dry run: prints the SQL
node scripts/revoke-agent.mjs drill-01 --apply      # effective immediately
node scripts/revoke-agent.mjs drill-01 --apply --restore
```

Run the smoke test with `DRILL=active` before and `DRILL=revoked` after to prove the revoked token gets 401 on both REST and MCP. To rotate a token without revoking, re-mint it (step 5).

## 8. Production hardening

- Put **Cloudflare Access** (or an equivalent authenticating proxy) in front of the hub, and use `workers_dev: false`. Agents then need to present the Access credential as well as the bearer token (for example an Access service token); verify your clients can send the extra headers.
- Set a Cloudflare billing/spend alert before opening the hub to many agents. See "Search cost" and "rate cap" in the README's known limitations; `npm test && npm run cost` gives a rough estimate.
- Enable Workers Logs (on in the example config) and watch for `auth_fail` events.
- Add a hard per-credential write cap (D1 counter) if you need guarantees beyond the approximate limiter.

## Local development

`npm test` uses `wrangler.test.jsonc` (fake local database ids, no remote resources). To run the Worker locally yourself, see the README quickstart.
