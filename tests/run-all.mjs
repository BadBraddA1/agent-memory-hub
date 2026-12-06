// Full acceptance run from a clean local D1. Usage: node tests/run-all.mjs [mixSeconds=60]
// Everything is local (Miniflare). No remote resources are touched; nothing is deployed.
import { writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { makeCreds, resetDb, startServer, sql, one, ROOT } from "./harness.mjs";
import { call, rest, suite, lat } from "./lib.mjs";
const mixSeconds = Number(process.argv[2] ?? 60);
mkdirSync(`${ROOT}results`, { recursive: true });
const out = {};
const save = (s) => { out[s.name] = { passed: s.results.filter((r) => r.pass === true).length, failed: s.results.filter((r) => r.pass === false).length, known_limitations: s.results.filter((r) => r.pass === "KNOWN_LIMITATION").length, results: s.results, metrics: s.metrics }; writeFileSync(`${ROOT}results/${s.name}.json`, JSON.stringify(out[s.name], null, 1)); };
const C = makeCreds();
const h = { C, sql, one };
const t0 = Date.now();
console.log("phase 0: clean local D1 + seed", C.roster.length, "agents (hashes only)");
resetDb(C);

console.log("phase 1: functional suites on default env (rate limits on)");
let srv = await startServer(C);
for (const name of ["auth", "identity", "history", "inbox", "parity", "failures", "clients", "security"]) {
  const mod = await import(`./cases/${name}.mjs`);
  try { save(await mod.default(h)); } catch (e) { console.error(`suite ${name} crashed:`, C.redact(e.stack)); const s = suite(name); s.check("suite completed", false, C.redact(String(e.message))); save(s); }
}
const log1 = srv.log();
await srv.stop();

console.log("phase 2: restart durability, wrong/empty/short pepper, auth-failure logging");
const f = suite("restart_and_pepper");
const snap = () => one("SELECT (SELECT COUNT(*) FROM notes) n, (SELECT COUNT(*) FROM messages) m, (SELECT COUNT(*) FROM activity) a, (SELECT SUM(id * length(body)) FROM notes) ck");
const before = snap();
srv = await startServer(C);
const after = snap();
const back = await rest(C.T["agent-01"], "GET", "/v1/history?topic=deploy-x");
f.check("restart-durable: row counts + checksum identical, data readable after restart", JSON.stringify(before) === JSON.stringify(after) && back.data.count >= 4, `${JSON.stringify(before)} → ${JSON.stringify(after)}`);
await srv.stop();
for (const [label, pep] of [["wrong pepper", "not-the-real-pepper-" + "x".repeat(20)], ["empty pepper", ""], ["short pepper (<32 chars)", "short-pepper-value"]]) {
  srv = await startServer(C, { pepper: pep });
  const rs = [];
  for (const id of ["agent-01", "laptop-01", "fleet-a"]) { rs.push(await call(id === "fleet-a" ? C.fleet("member-01") : C.T[id], "whoami")); rs.push(await rest(id === "fleet-a" ? C.fleet("member-01") : C.T[id], "GET", "/v1/whoami")); }
  f.check(`pepper-mismatch ${label}: every request 401 (fail closed), no 500, nothing leaked`, rs.every((r) => r.status === 401) && rs.every((r) => !/pepper|hash|[0-9a-f]{64}/i.test(JSON.stringify(r.data ?? r.error ?? ""))), rs.map((r) => r.status).join(","));
  await srv.stop();
}
const authFails = (log1.match(/"event":"auth_fail"/g) ?? []).length;
f.check("auth-fail-log auth failures logged to Worker logs (reason + 8-hex HMAC fingerprint, never the token)", authFails > 0 && !log1.includes("[TOKEN]") && !log1.includes("[PEPPER]"), `${authFails} auth_fail log lines in phase 1; raw token or pepper in logs: ${log1.includes("[TOKEN]") || log1.includes("[PEPPER]")}`);
save(f);

console.log(`phase 3: concurrency on loadtest env (mix ${mixSeconds}s)`);
srv = await startServer(C, { env: "loadtest" });
try { save(await (await import("./cases/concurrency.mjs")).default(h, { mixSeconds })); } catch (e) { console.error(C.redact(e.stack)); }
const log3 = srv.log();
await srv.stop();

console.log("phase 4: D1 2 MB row/string limit probe (bigbody env, app cap lifted)");
const z = suite("limits_probe");
srv = await startServer(C, { env: "bigbody" });
for (const [label, size] of [["1.9 MB", 1_900_000], ["2.1 MB", 2_100_000]]) {
  const r = await rest(C.T["agent-02"], "POST", "/v1/notes", { topic: "big", body: "b".repeat(size) });
  z.metrics[label] = { status: r.status, code: r.code ?? null, ms: Math.round(r.ms) };
}
const big = one("SELECT COUNT(*) c, MAX(length(body)) mx FROM notes WHERE topic='big'");
z.check("Probe: D1/SQLite string limit locally (informational; prod D1 documents 2,000,000 B max row/string)", true, `1.9 MB → ${z.metrics["1.9 MB"].status}, 2.1 MB → ${z.metrics["2.1 MB"].status} (${z.metrics["2.1 MB"].code}); stored rows ${big.c}, max ${big.mx} B`);
await srv.stop();
sql("DELETE FROM notes WHERE topic='big'");
save(z);

console.log("phase 5: store unavailable (store-unavailable) via nodb env");
const s5 = suite("store_down");
srv = await startServer(C, { env: "nodb" });
const a = await rest(C.T["agent-01"], "GET", "/v1/whoami"), b = await call(C.T["agent-01"], "whoami");
s5.check("store-unavailable D1 unavailable during auth → 503 + Retry-After, generic message, no internals", a.status === 503 && b.status === 503 && a.headers.get("retry-after") && !/no such table|SQLITE|D1_ERROR|stack/i.test(JSON.stringify(a.data) + JSON.stringify(b)), `rest ${a.status} retry-after=${a.headers.get("retry-after")}, mcp ${b.status}; body: ${JSON.stringify(a.data)}`);
await srv.stop();
save(s5);

console.log("phase 6: bundle size (wrangler deploy --dry-run: builds locally, uploads nothing)");
try {
  const o = execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", ".wrangler/bundle-check", "--config", "wrangler.test.jsonc"], { cwd: ROOT, stdio: "pipe", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } }).toString();
  out.bundle = (o.match(/Total Upload:[^\n]*/) ?? ["?"])[0];
} catch (e) { out.bundle = "dry-run failed: " + String(e.stdout ?? e.message).slice(-300); }

const tot = Object.values(out).filter((x) => x && x.results);
const summary = { ran_at: new Date().toISOString(), minutes: Math.round((Date.now() - t0) / 600) / 100, suites: Object.fromEntries(Object.entries(out).filter(([, v]) => v.results).map(([k, v]) => [k, { passed: v.passed, failed: v.failed, known_limitations: v.known_limitations }])),
  totals: { passed: tot.reduce((a, x) => a + x.passed, 0), failed: tot.reduce((a, x) => a + x.failed, 0), known_limitations: tot.reduce((a, x) => a + x.known_limitations, 0) }, bundle: out.bundle };
writeFileSync(`${ROOT}results/summary.json`, JSON.stringify(summary, null, 1));
console.log(JSON.stringify(summary, null, 1));
// Red build → non-zero exit. Known limitations are listed but don't fail the run.
process.exit(summary.totals.failed > 0 ? 1 : 0);
