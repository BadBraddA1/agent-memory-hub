#!/usr/bin/env node
// Read-only D1 checks after a smoke run (SELECTs only). Default: remote D1.
// Usage: node scripts/d1-check.mjs [--target remote|local] [--env <name>] [--db <d1-name>] [--config FILE]
import { spawnSync } from "node:child_process";
const a = process.argv.slice(2), val = (f) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
const TARGET = val("--target") ?? "remote", ENV = val("--env") ?? "", DB = val("--db") ?? "agent-memory-hub", CONFIG = val("--config");
const q = (sql) => {
  if (!/^\s*SELECT/i.test(sql)) throw new Error("read-only: SELECT only");
  const r = spawnSync("npx", ["wrangler", "d1", "execute", DB, `--${TARGET}`, ...(ENV ? ["--env", ENV] : []), ...(CONFIG ? ["--config", CONFIG] : []), "--json", "--command", sql], { encoding: "utf8" });
  if (r.status !== 0) { console.error("d1 execute failed:", (r.stderr || r.stdout).slice(-400)); process.exit(2); }
  return JSON.parse(r.stdout)[0]?.results ?? [];
};
const checks = [
  ["smoke notes exist", "SELECT COUNT(*) c FROM notes WHERE topic LIKE 'remote-smoke%'", (r) => r[0].c > 0],
  ["remote/local smoke rows: principal = agent, identity verified", "SELECT COUNT(*) c FROM notes n JOIN agents g ON g.id = n.principal_id WHERE n.topic LIKE 'remote-smoke%' AND g.client_group IN ('remote','local') AND (n.principal_id <> n.agent_id OR n.identity <> 'verified')", (r) => r[0].c === 0],
  ["shared rows never verified", "SELECT COUNT(*) c FROM notes n JOIN agents g ON g.id = n.principal_id WHERE g.client_group = 'shared' AND n.identity = 'verified'", (r) => r[0].c === 0],
  ["no spoofed 'member-01' rows from a REST body field", "SELECT COUNT(*) c FROM notes WHERE topic = 'remote-smoke' AND agent_id = 'member-01'", (r) => r[0].c === 0],
  ["no orphan write_note activity (ref -> missing note)", "SELECT COUNT(*) c FROM activity a WHERE a.kind='server' AND a.action='write_note' AND NOT EXISTS (SELECT 1 FROM notes n WHERE 'note:' || n.id = a.ref)", (r) => r[0].c === 0],
  ["no note without its server activity row", "SELECT COUNT(*) c FROM notes n WHERE NOT EXISTS (SELECT 1 FROM activity a WHERE a.kind='server' AND a.action='write_note' AND a.ref = 'note:' || n.id)", (r) => r[0].c === 0],
  ["no orphan send_message activity", "SELECT COUNT(*) c FROM activity a WHERE a.kind='server' AND a.action='send_message' AND NOT EXISTS (SELECT 1 FROM messages m WHERE 'msg:' || m.id = a.ref)", (r) => r[0].c === 0],
  ["no secret-pattern note stored (scrubber marker)", "SELECT COUNT(*) c FROM notes WHERE body LIKE 's1mark%'", (r) => r[0].c === 0],
  ["drill-01 revoked", "SELECT COUNT(*) c FROM agents WHERE id = 'drill-01' AND revoked_at IS NOT NULL", (r) => r[0].c === 1],
];
let failed = 0;
for (const [name, sql, ok] of checks) { const r = q(sql), p = ok(r); if (!p) failed++; console.log(`${p ? "PASS" : "FAIL"} ${name} — ${JSON.stringify(r)}`); }
console.log(`${checks.length - failed}/${checks.length} passed`); process.exit(failed ? 1 : 0);
