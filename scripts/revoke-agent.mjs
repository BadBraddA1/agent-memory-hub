#!/usr/bin/env node
// Revoke (or un-revoke) an agent principal or claimed child in D1. Use for leak response and revocation drills.
// Effect is immediate: authentication and claim resolution both require revoked_at IS NULL.
// DEFAULT IS A DRY RUN (prints the SQL, contacts nothing). --apply runs `wrangler d1 execute`.
// Usage: node scripts/revoke-agent.mjs <agent-id> [--apply] [--restore] [--target remote|local] [--db NAME] [--env NAME] [--config FILE]
import { spawnSync } from "node:child_process";
const a = process.argv.slice(2), val = (f) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
const id = a[0], APPLY = a.includes("--apply"), RESTORE = a.includes("--restore");
const TARGET = val("--target") ?? "remote", ENV = val("--env") ?? "", DB = val("--db") ?? "agent-memory-hub", CONFIG = val("--config");
if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id ?? "")) { console.error("usage: revoke-agent.mjs <agent-id> [--apply] [--restore]"); process.exit(1); }
if (!["remote", "local"].includes(TARGET)) { console.error("--target must be remote or local"); process.exit(1); }
const now = Date.now();
const stmt = RESTORE
  ? `UPDATE agents SET revoked_at = NULL WHERE id = '${id}'`
  : `UPDATE agents SET revoked_at = ${now} WHERE id = '${id}' AND revoked_at IS NULL`;
const audit = `INSERT INTO activity (agent_id, action, topic, detail, created_at, kind, identity, principal_id) VALUES ('${id}', '${RESTORE ? "revoke_undone" : "revoked"}', 'hub-admin', 'via scripts/revoke-agent.mjs', ${now}, 'server', 'verified', '${id}')`;
console.log(`${APPLY ? "APPLY" : "DRY RUN"} ${DB} (${TARGET}${ENV ? `, --env ${ENV}` : ""}):\n  ${stmt};\n  ${audit};`);
if (!APPLY) process.exit(0);
const r = spawnSync("npx", ["wrangler", "d1", "execute", DB, `--${TARGET}`, ...(ENV ? ["--env", ENV] : []), ...(CONFIG ? ["--config", CONFIG] : []), "--yes", "--json", "--command", `${stmt}; ${audit}; SELECT id, revoked_at FROM agents WHERE id = '${id}'`], { encoding: "utf8" });
if (r.status !== 0) { console.error("d1 execute failed:", (r.stderr || r.stdout).slice(-500)); process.exit(1); }
const res = JSON.parse(r.stdout); console.log("  now:", JSON.stringify(res.at(-1)?.results ?? []));
