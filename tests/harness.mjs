// Test harness: in-memory credentials, clean local D1, local wrangler dev lifecycle, direct D1 checks.
// SECRETS POLICY: pepper and every token exist only in this process's memory (and the wrangler child's env
// for the pepper). Nothing secret is written to disk, printed, or put in process arguments. Only HMACs reach D1.
import { randomBytes, createHmac } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { rmSync } from "node:fs";

export const ROOT = new URL("..", import.meta.url).pathname;
export const PORT = 8799;
export const CFG = "wrangler.test.jsonc"; // local-only test config; production uses your own wrangler.jsonc
const FLEET_CHILDREN = Array.from({ length: 10 }, (_, i) => `member-${String(i + 1).padStart(2, "0")}`);

export function makeCreds(pepper = randomBytes(32).toString("base64url")) {
  const roster = [
    { id: "fleet-a", group: "shared" },                                         // option (b): one shared fleet credential
    ...FLEET_CHILDREN.map((c) => ({ id: c, group: "shared", parent: "fleet-a" })), // claimable children, no token
    { id: "conn-01", group: "shared" }, { id: "conn-02", group: "shared" },     // option (a): per-agent connectors
    ...Array.from({ length: 50 }, (_, i) => ({ id: `agent-${String(i + 1).padStart(2, "0")}`, group: "remote" })),
    { id: "laptop-01", group: "local" }, { id: "laptop-02", group: "local" }, { id: "laptop-03", group: "local" },
  ];
  const T = {};
  for (const a of roster) if (!a.parent) T[a.id] = "mh_" + randomBytes(32).toString("base64url");
  const hash = (tok) => createHmac("sha256", pepper).update(tok).digest("hex");
  return {
    pepper, roster, T, hash,
    fleet: (child) => ({ token: T["fleet-a"], headers: child ? { "x-hub-agent": child } : {} }),
    redact: (s) => { let o = String(s).split(pepper).join("[PEPPER]"); for (const t of Object.values(T)) o = o.split(t).join("[TOKEN]"); return o; },
  };
}

const wr = (args, opts = {}) => execFileSync("npx", ["wrangler", ...args, "--config", CFG], { cwd: ROOT, stdio: "pipe", env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, ...opts }).toString();

/** Run SQL against the LOCAL D1 (never --remote). Returns rows. */
export function sql(query, env) {
  const out = wr(["d1", "execute", "DB", "--local", "--json", "--command", query, ...(env ? ["--env", env] : [])]);
  const j = JSON.parse(out);
  return j[0]?.results ?? [];
}
export const one = (query) => sql(query)[0];
/** Local Miniflare D1 may expose a burst of writes to the separate `wrangler d1 execute` reader with a short
 *  lag. Poll until two consecutive reads agree (max 20 s) before asserting on counts. */
export async function settled(query) {
  let prev = JSON.stringify(sql(query)), waited = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 700)); waited += 700;
    const cur = JSON.stringify(sql(query));
    if (cur === prev || waited > 20000) return JSON.parse(cur);
    prev = cur;
  }
}

export function resetDb(creds) {
  rmSync(`${ROOT}.wrangler/state/v3/d1`, { recursive: true, force: true });
  wr(["d1", "migrations", "apply", "DB", "--local"]);
  const now = Date.now();
  const rows = creds.roster.map((a) =>
    `('${a.id}','${a.id}',${a.parent ? "NULL" : `'${creds.hash(creds.T[a.id])}'`},'agent','${a.group}',${a.parent ? `'${a.parent}'` : "NULL"},${now})`);
  sql(`INSERT INTO agents (id, display_name, token_hash, role, client_group, parent_id, created_at) VALUES ${rows.join(",")}`);
}

export async function startServer(creds, { env, pepper } = {}) {
  const args = ["wrangler", "dev", "--local", "--port", String(PORT), "--ip", "127.0.0.1", "--show-interactive-dev-session=false", "--config", CFG, ...(env ? ["--env", env] : [])];
  const child = spawn("npx", args, {
    cwd: ROOT,
    // Minimal env: the pepper reaches the Worker only via this child's environment.
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TOKEN_PEPPER: pepper ?? creds.pepper, CLOUDFLARE_INCLUDE_PROCESS_ENV: "true", WRANGLER_SEND_METRICS: "false", CI: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // own process group so stop() can kill npx → wrangler → workerd together
  });
  let log = "";
  const onData = (d) => { log += creds.redact(d.toString()); };
  child.stdout.on("data", onData); child.stderr.on("data", onData);
  const t0 = Date.now();
  while (!/Ready on/.test(log)) {
    if (Date.now() - t0 > 60000 || child.exitCode !== null) throw new Error("wrangler dev failed to start:\n" + log.slice(-2000));
    await new Promise((r) => setTimeout(r, 200));
  }
  return { child, log: () => log, stop: async () => {
    const dead = () => { try { process.kill(-child.pid, 0); return false; } catch { return true; } };
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 50 && !dead(); i++) await new Promise((r) => setTimeout(r, 100));
    if (!dead()) try { process.kill(-child.pid, "SIGKILL"); } catch {}
    await new Promise((r) => setTimeout(r, 300));
  } };
}
