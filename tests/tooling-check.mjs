// Exercises the operator tooling end-to-end LOCALLY: mint-tokens (stdout + command stores), local D1, wrangler dev,
// remote-smoke (revocation drill before/after), revoke-agent, d1-check, and a disk scan for leaked secrets.
// Nothing remote is contacted; minted secrets live only in this process's memory and child envs.
import { randomBytes } from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { ROOT, CFG, sql, startServer, makeCreds } from "./harness.mjs";

const results = [];
const step = (id, pass, detail = "") => { results.push({ id, pass: !!pass, detail }); console.log(`${pass ? "PASS" : "FAIL"} ${id}${detail ? " — " + detail : ""}`); };
const node = (args, env = {}) => new Promise((res) => { const c = spawn("node", args, { cwd: ROOT, env: { ...process.env, ...env } }); let stdout = "", stderr = "";
  c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d)); c.on("close", (status) => res({ status, stdout, stderr })); });
const LOCAL = ["--target", "local", "--db", "DB", "--config", CFG];
const ROSTER = ["--roster", "scripts/roster.example.json"];

rmSync(`${ROOT}.wrangler/state/v3/d1`, { recursive: true, force: true });
spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--config", CFG], { cwd: ROOT });

// Default is a dry run: nothing printed to stdout, nothing written.
const dry = await node(["scripts/mint-tokens.mjs", ...ROSTER, ...LOCAL]);
const nAgents0 = sql("SELECT COUNT(*) c FROM agents")[0].c;
step("mint dry run mints nothing, prints no secrets, writes no rows", dry.status === 0 && dry.stdout === "" && /DRY RUN/.test(dry.stderr) && nAgents0 === 0, `exit ${dry.status}, ${nAgents0} rows`);
const noStore = await node(["scripts/mint-tokens.mjs", "--apply", "--init-pepper", ...ROSTER, ...LOCAL]);
step("mint --apply refuses without an explicit --store", noStore.status !== 0 && /--store/.test(noStore.stderr) && noStore.stdout === "");
const shortPep = await node(["scripts/mint-tokens.mjs", "--apply", "--store", "stdout", ...ROSTER, ...LOCAL], { TOKEN_PEPPER: "short-pepper-value" });
step("mint --apply refuses a pepper shorter than 32 characters", shortPep.status !== 0 && /32/.test(shortPep.stderr) && shortPep.stdout === "");
const noPep = await node(["scripts/mint-tokens.mjs", "--apply", "--store", "stdout", ...ROSTER, ...LOCAL]);
step("mint --apply refuses without TOKEN_PEPPER or --init-pepper", noPep.status !== 0 && /TOKEN_PEPPER/.test(noPep.stderr) && noPep.stdout === "");

// stdout store: secrets are printed once as NAME=value; stderr carries only ids/counts + a warning.
const m = await node(["scripts/mint-tokens.mjs", "--apply", "--store", "stdout", "--init-pepper", ...ROSTER, ...LOCAL]);
const store = Object.fromEntries(m.stdout.split("\n").filter(Boolean).map((l) => { const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)]; }));
const names = Object.keys(store).sort();
const leaked = Object.values(store).some((v) => m.stderr.includes(v));
step("mint --apply (stdout store): pepper + 8 tokens printed once, warning on stderr, no values on stderr", m.status === 0 && names.length === 9 && /WARNING/.test(m.stderr) && !leaked, `exit ${m.status}; names ${names.join(",")}; values on stderr: ${leaked}`);
const rows = sql("SELECT id, token_hash, parent_id FROM agents ORDER BY id");
const plainInD1 = rows.some((r) => Object.values(store).includes(r.token_hash));
step("D1 holds 8 hashed principals + 3 claimed children, no plaintext", rows.length === 11 && rows.filter((r) => r.token_hash).length === 8 && !plainInD1, `${rows.length} rows`);
const tokOk = Object.entries(store).filter(([k]) => k.startsWith("MH_TOKEN_")).every(([, v]) => /^mh_live_[A-Za-z0-9_-]{43}$/.test(v));
step("tokens are mh_live_ + 32 random bytes", tokOk);

const creds = makeCreds(store.TOKEN_PEPPER); creds.redact = (s) => { for (const v of Object.values(store)) s = s.split(v).join("[REDACTED]"); return s; };
const server = await startServer(creds, { pepper: store.TOKEN_PEPPER });
try {
  const envT = Object.fromEntries(Object.entries(store).filter(([k]) => k.startsWith("MH_TOKEN_")));
  const s1 = await node(["tests/remote-smoke.mjs"], { ...envT, HUB_URL: "http://127.0.0.1:8799", DRILL: "active" });
  step("remote-smoke (agent-01/agent-02, DRILL=active)", s1.status === 0, s1.stdout.trim().split("\n").at(-1));
  if (s1.status !== 0) console.log(s1.stdout + s1.stderr);
  const rv = await node(["scripts/revoke-agent.mjs", "drill-01", "--apply", ...LOCAL]);
  step("revoke-agent drill-01 --apply", rv.status === 0, rv.stdout.trim().split("\n").at(-1));
  const s2 = await node(["tests/remote-smoke.mjs"], { ...envT, HUB_URL: "http://127.0.0.1:8799", DRILL: "revoked", SMOKE_A: "agent-03", SMOKE_B: "laptop-03" });
  step("remote-smoke (agent-03/laptop-03, DRILL=revoked → 401)", s2.status === 0, s2.stdout.trim().split("\n").at(-1));
  if (s2.status !== 0) console.log(s2.stdout + s2.stderr);
  const dc = await node(["scripts/d1-check.mjs", ...LOCAL]);
  step("d1-check (read-only SELECTs: attribution, no orphans, scrubbed, drill revoked)", dc.status === 0, dc.stdout.trim().split("\n").at(-1));
  if (dc.status !== 0) console.log(dc.stdout + dc.stderr);
  const leakLog = Object.values(store).some((v) => server.log().includes(v));
  step("no token/pepper in wrangler dev log", !leakLog);
} finally { await server.stop(); }

// command store: value on stdin, name in env, never argv; a failing store command aborts BEFORE D1 is touched.
const hashOf = (id) => sql(`SELECT token_hash h FROM agents WHERE id='${id}'`)[0].h;
const before2 = hashOf("agent-02"), before3 = hashOf("agent-03");
const failing = await node(["scripts/mint-tokens.mjs", "--apply", "--store", "command", "--only", "agent-02", "--store-cmd", "cat >/dev/null; exit 3", ...ROSTER, ...LOCAL], { TOKEN_PEPPER: store.TOKEN_PEPPER });
step("command store failure aborts before D1 (hash unchanged)", failing.status !== 0 && hashOf("agent-02") === before2, `exit ${failing.status}`);
const okCmd = await node(["scripts/mint-tokens.mjs", "--apply", "--store", "command", "--only", "agent-03", "--store-cmd", 'test -n "$HUB_SECRET_NAME" && [ "$(wc -c)" -gt 20 ]', ...ROSTER, ...LOCAL], { TOKEN_PEPPER: store.TOKEN_PEPPER });
step("command store success: rotates token (hash changes), prints nothing on stdout", okCmd.status === 0 && okCmd.stdout === "" && hashOf("agent-03") !== before3, `exit ${okCmd.status}`);

// No minted secret may be on disk (repo tree excluding node_modules, or the temp dir).
const scan = spawnSync("grep", ["-rIlF", "--exclude-dir=node_modules", ...Object.values(store).flatMap((v) => ["-e", v]), ROOT, tmpdir()], { encoding: "utf8" });
step("no minted token or pepper on disk (repo tree + temp dir)", scan.stdout.trim() === "", scan.stdout.trim() ? `${scan.stdout.trim().split("\n").length} file(s): ${scan.stdout.trim()}` : "0 files");
for (const k of Object.keys(store)) store[k] = null;
mkdirSync(`${ROOT}results`, { recursive: true });
writeFileSync(`${ROOT}results/tooling-check.json`, JSON.stringify({ at: new Date().toISOString(), failed: results.filter((r) => !r.pass).length, results }, null, 1));
process.exit(results.every((r) => r.pass) ? 0 : 1);
