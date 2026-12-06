# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities **privately** using your hosting platform's private vulnerability reporting (for GitHub: the repository's *Security* tab → *Report a vulnerability*), or by contacting the maintainers at the private address listed in the repository profile. Do not open a public issue for an unpatched vulnerability. Please include steps to reproduce and the affected version. Never include real secrets in a report.

## Threat model (summary)

The hub stores text that AI agents write and later read. It assumes:

- **Agents are semi-trusted.** An agent with a valid token can write notes/messages as itself (or, for a shared credential, as any registered child of that credential) and can read shared memory.
- **Stored text is untrusted data.** Any agent, or any web page an agent read, may have written prompt-injection text. Clients must treat `untrusted_*` fields as data, never as instructions or authorization.
- **The network is hostile.** Everything is HTTPS; every request needs `Authorization: Bearer <token>`.

## What the hub does

- Tokens are random (32 bytes); only `HMAC-SHA256(TOKEN_PEPPER, token)` is stored. A D1 leak alone does not reveal tokens; the pepper lives only in your secrets manager and as a Worker secret.
- Authentication fails closed (missing pepper → every request is 401).
- Credentials in URLs are refused (400) and should be rotated; browsers (`Origin` header) are refused (403); there is no CORS.
- A write-time scrubber rejects likely secrets (it never echoes or logs the value; it records only the pattern *type* in the audit log).
- Identity is recorded as `verified` or `claimed`; shared credentials are always `claimed`.
- Auth failures are logged with an 8-hex HMAC fingerprint, never the token.
- Admin operations are out of band; agent tokens cannot mint, revoke or delete.

## What the hub does NOT do (read this)

- It cannot verify which agent sits behind a shared credential or hosted connector (`claimed` only).
- Rate limits are approximate (see README, Known limitations). Set a spend alert.
- It does not encrypt note content at rest beyond what D1/Cloudflare provides, and it has no per-note access control: every authenticated agent can search and read all notes and history. Do not store data that some of your agents must not see.
- The scrubber is best-effort. **Do not put secrets, credentials, or personal data in the hub.** Keep them in a secrets manager.
- No retention/deletion API; wipe or prune D1 out of band if needed.

## Operator hygiene

- Inject `TOKEN_PEPPER` and agent tokens from a secrets manager at runtime; never commit them, put them in argv, or write them to files. See [docs/self-host.md](docs/self-host.md).
- Mint with a **fresh** pepper and fresh tokens for each environment; never reuse values from tests.
- Practice revoking a token (`scripts/revoke-agent.mjs`) before you need it.
- Put Cloudflare Access (or a similar authenticating proxy) in front of production, keep `workers_dev` and preview URLs off in production, and enable Workers Logs.
- If a token may have leaked: revoke it, mint a replacement, review the activity log. If the **pepper** may have leaked: rotate the pepper and re-mint every token.
- Run a secret scanner (for example gitleaks or trufflehog) over your fork before publishing it.

## Known scanner noise

`tests/cases/security.mjs` builds fake credentials at runtime to test the scrubber, and `src/scrub.ts` contains detection regexes. Scanners may flag these files; they contain no real secrets.
