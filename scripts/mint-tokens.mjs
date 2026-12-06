#!/usr/bin/env node
// Mint / rotate agent-memory-hub bearer tokens.
//
//  - Plaintext tokens are handed to a pluggable secret store (below) and nowhere else.
//  - Only HMAC-SHA256(pepper, token) hashes go to D1 (agents.token_hash).
//  - The pepper is read from the TOKEN_PEPPER env var (inject it from your secrets manager at runtime).
//  - No token or pepper is ever written to disk or put in argv. Output on stderr = ids, names, counts only.
//  - DEFAULT IS A DRY RUN that contacts nothing and mints nothing. --apply is required.
//
// Secret stores (--store). --apply requires an explicit --store; there is no default.
//   stdout    prints `NAME=value` lines to stdout ONCE. Refuses to run if stdout is a terminal;
//             pipe it straight into your secrets manager's import command. Do not redirect to a file.
//             Nothing is kept anywhere else.
//   command   runs --store-cmd once per secret via `sh -c`, with the secret NAME in env HUB_SECRET_NAME and the
//             VALUE on stdin (never argv). A non-zero exit aborts the run BEFORE D1 is touched.
//             Works with any CLI that can read a value from stdin (Doppler, Infisical, 1Password CLI, Vault, ...);
//             check your tool's docs for the exact stdin invocation.
//
// Usage:
//   TOKEN_PEPPER=... node scripts/mint-tokens.mjs --apply --store stdout|command [--roster scripts/roster.json] [--only agent-01,laptop-01]
//        [--store-cmd '<cmd>'] [--init-pepper] [--target remote|local] [--db NAME] [--env NAME] [--config FILE]
//   --init-pepper  generate a FRESH pepper, deliver it through the store as TOKEN_PEPPER (and use it for this run).
//                  You must also set the same value as the Worker secret TOKEN_PEPPER (see docs/self-host.md).
import { randomBytes, createHmac } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2), flag = (f) => args.includes(f), val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const die = (msg) => { console.error("mint-tokens: " + msg); process.exit(1); };
const APPLY = flag("--apply"), INIT_PEPPER = flag("--init-pepper"), TARGET = val("--target") ?? "remote";
const STORE = val("--store"), STORE_CMD = val("--store-cmd");
const ONLY = val("--only")?.split(",").map((s) => s.trim()).filter(Boolean);
const DB = val("--db") ?? "agent-memory-hub", ENV = val("--env") ?? "", CONFIG = val("--config");
const explicitRoster = val("--roster");
const rosterPath = explicitRoster ?? (existsSync(new URL("./roster.json", import.meta.url)) ? new URL("./roster.json", import.meta.url) : new URL("./roster.example.json", import.meta.url));
if (APPLY && !explicitRoster && !existsSync(new URL("./roster.json", import.meta.url))) die("--apply needs your own roster: copy scripts/roster.example.json to scripts/roster.json (or pass --roster)");
if (APPLY && !STORE) die("--apply requires --store stdout|command (there is no default; do not redirect stdout to a file)");
if (STORE && !["stdout", "command"].includes(STORE)) die(`unknown --store ${STORE} (use stdout or command)`);
if (STORE === "command" && !STORE_CMD) die("--store command requires --store-cmd '<command>'");
if (!["remote", "local"].includes(TARGET)) die("--target must be remote or local");
const roster = JSON.parse(readFileSync(rosterPath, "utf8")).principals;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/, GROUPS = ["shared", "remote", "local"];
for (const p of roster) {
  for (const id of [p.id, ...(p.children ?? [])]) if (!ID_RE.test(id)) die(`bad id ${id}`);
  if (!GROUPS.includes(p.group)) die(`bad group ${p.group} for ${p.id} (use ${GROUPS.join("|")})`);
}
const targets = roster.filter((p) => !ONLY || ONLY.includes(p.id));
if (ONLY) for (const id of ONLY) if (!roster.some((p) => p.id === id)) die(`--only id not in roster: ${id}`);
const secretName = (id) => "MH_TOKEN_" + id.toUpperCase().replace(/-/g, "_");
const now = Date.now(), q = (s) => `'${String(s).replace(/'/g, "''")}'`;

console.error(`mint-tokens: ${APPLY ? "APPLY" : "DRY RUN (nothing minted, nothing contacted)"} | store ${STORE ?? "(none)"} | D1 ${DB} (${TARGET}${ENV ? `, --env ${ENV}` : ""})`);
for (const p of targets) console.error(`  ${p.id} [${p.group}] -> ${secretName(p.id)}${p.children ? ` (+${p.children.length} claimed children, no token)` : ""}`);
if (!APPLY) { console.error("Re-run with --apply to mint. Re-minting an existing id ROTATES its token (the old one stops working)."); process.exit(0); }

if (STORE === "stdout" && process.stdout.isTTY) die("refusing to print secrets to a terminal. Pipe stdout into your secrets manager's import command, or use --store command.");

let pepper = process.env.TOKEN_PEPPER;
let newPepper = false;
if (INIT_PEPPER) {
  if (pepper) die("TOKEN_PEPPER is already set in the environment; refusing --init-pepper (changing the pepper invalidates EVERY token)");
  pepper = randomBytes(32).toString("base64url"); newPepper = true; // fresh, never a local/test value
}
if (!pepper) die("TOKEN_PEPPER env var not set (inject it from your secrets manager), or use --init-pepper for first setup");
if (pepper.length < 32) die("TOKEN_PEPPER must be at least 32 characters (generate with: node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\")");
const hmac = (t) => createHmac("sha256", pepper).update(t).digest("hex");

// 1. Generate tokens in memory.
const TOKEN_BYTES = 32;
const secrets = {};
if (newPepper) secrets.TOKEN_PEPPER = pepper;
const tokens = Object.fromEntries(targets.map((p) => [p.id, "mh_live_" + randomBytes(TOKEN_BYTES).toString("base64url")]));
for (const p of targets) secrets[secretName(p.id)] = tokens[p.id];

// 2. Hand them to the store.
if (STORE === "stdout") {
  console.error("\n!! WARNING: secrets follow on stdout, ONCE. They are not stored anywhere else and cannot be shown again. !!");
  for (const [k, v] of Object.entries(secrets)) process.stdout.write(`${k}=${v}\n`);
} else {
  const childEnv = { ...process.env }; delete childEnv.TOKEN_PEPPER;
  for (const [k, v] of Object.entries(secrets)) {
    const r = spawnSync("sh", ["-c", STORE_CMD], { input: v, env: { ...childEnv, HUB_SECRET_NAME: k }, stdio: ["pipe", "ignore", "pipe"], encoding: "utf8" });
    if (r.status !== 0) die(`store command failed for ${k} (exit ${r.status}); D1 NOT updated. ${String(r.stderr).replaceAll(v, "[REDACTED]").slice(-300)}`);
  }
  console.error(`  store: ${Object.keys(secrets).length} secret(s) written via --store-cmd`);
}

// 3. Upsert hashes (never plaintext) into D1. Re-minting = rotation (old token stops working on D1 update).
const rows = [];
for (const p of targets) {
  rows.push(`INSERT INTO agents (id, display_name, token_hash, role, client_group, parent_id, created_at) VALUES (${q(p.id)},${q(p.id)},${q(hmac(tokens[p.id]))},${q(p.role ?? "agent")},${q(p.group)},NULL,${now}) ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash, client_group=excluded.client_group, rotated_at=${now}, revoked_at=NULL`);
  for (const c of p.children ?? []) rows.push(`INSERT INTO agents (id, display_name, token_hash, role, client_group, parent_id, created_at) VALUES (${q(c)},${q(c)},NULL,'agent',${q(p.group)},${q(p.id)},${now}) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id, client_group=excluded.client_group`);
}
for (const k of Object.keys(tokens)) tokens[k] = null; // drop plaintext before shelling out
for (const k of Object.keys(secrets)) secrets[k] = null;
const wenv = { ...process.env }; delete wenv.TOKEN_PEPPER;
const r = spawnSync("npx", ["wrangler", "d1", "execute", DB, `--${TARGET}`, ...(ENV ? ["--env", ENV] : []), ...(CONFIG ? ["--config", CONFIG] : []), "--yes", "--json", "--command", rows.join(";\n")], { encoding: "utf8", env: wenv });
if (r.status !== 0) die(`D1 upsert failed (exit ${r.status}). Tokens already handed to the store are unusable until you re-run; re-running rotates them.`);
console.error(`  D1: ${rows.length} agent row(s) upserted (hashes only). Done.`);
