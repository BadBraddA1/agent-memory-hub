// Test client helpers. Credentials are passed in from the harness (in-memory only); never read from files.
export const BASE = process.env.HUB_URL ?? "http://127.0.0.1:8799";
let rid = 0;
// cred: string token | { token, headers } | null
const credHeaders = (cred) => {
  if (cred == null) return {};
  if (typeof cred === "string") return { authorization: `Bearer ${cred}` };
  return { ...(cred.token ? { authorization: `Bearer ${cred.token}` } : {}), ...(cred.headers ?? {}) };
};

export async function rpc(cred, method, params = {}, { headers = {}, path = "/mcp" } = {}) {
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream", ...credHeaders(cred), ...headers };
  const t0 = performance.now();
  let res;
  try { res = await fetch(`${BASE}${path}`, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }) }); }
  catch (e) { return { status: 0, ms: performance.now() - t0, msg: null, neterr: String(e.cause?.code ?? e.message) }; }
  const text = await res.text();
  const ms = performance.now() - t0;
  let msg = null;
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    msg = line ? JSON.parse(line.slice(6)) : null;
  } else { try { msg = JSON.parse(text); } catch { msg = { raw: text }; } }
  return { status: res.status, ms, msg, headers: res.headers };
}

/** MCP tools/call → { via, status, ms, ok, data, error, code } */
export async function call(cred, name, args = {}, opts) {
  const r = await rpc(cred, "tools/call", { name, arguments: args }, opts);
  if (r.status !== 200) return { via: "mcp", status: r.status, ms: r.ms, ok: false, code: r.msg?.error ?? r.neterr ?? `http_${r.status}`, error: r.msg?.message ?? r.msg?.error ?? r.neterr, headers: r.headers };
  if (r.msg?.error) return { via: "mcp", status: 200, ms: r.ms, ok: false, code: "jsonrpc_error", error: r.msg.error.message };
  const txt = r.msg?.result?.content?.[0]?.text;
  let data; try { data = JSON.parse(txt); } catch { data = { raw: txt }; }
  // The MCP SDK validates tool args against the SAME zod schema before our handler runs; normalize its error.
  if (r.msg.result.isError && /^Input validation error/.test(data.raw ?? "")) data = { ok: false, error: "invalid_input", message: data.raw };
  return { via: "mcp", status: 200, ms: r.ms, ok: !r.msg.result.isError && data.ok !== false, data, code: data?.error, error: data?.message ?? data?.error, headers: r.headers };
}

/** Plain REST/JSON with fetch → { via, status, ms, ok, data, code, error, headers } */
export async function rest(cred, method, path, body, headers = {}) {
  const h = { ...credHeaders(cred), ...headers };
  if (body !== undefined) h["content-type"] = h["content-type"] ?? "application/json";
  const t0 = performance.now();
  let res;
  try { res = await fetch(`${BASE}${path}`, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }); }
  catch (e) { return { via: "rest", status: 0, ms: performance.now() - t0, ok: false, code: String(e.cause?.code ?? e.message) }; }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { via: "rest", status: res.status, ms: performance.now() - t0, ok: res.ok && data.ok !== false, data, code: data?.error, error: data?.message, headers: res.headers };
}

// Same operation through either interface, so cases can run on both (parity).
export const OPS_REST = {
  whoami: (c, a) => rest(c, "GET", "/v1/whoami" + q(a)),
  write_note: (c, a) => rest(c, "POST", "/v1/notes", a),
  search_notes: (c, a) => rest(c, "GET", "/v1/notes/search" + q({ ...a, q: a.query, query: undefined })),
  history: (c, a) => rest(c, "GET", "/v1/history" + q(a)),
  send_message: (c, a) => rest(c, "POST", "/v1/messages", a),
  inbox: (c, a) => (a?.unread_only === false ? rest(c, "GET", "/v1/inbox" + q({ ...a, unread_only: undefined })) : rest(c, "POST", "/v1/inbox/claim", { ...a, unread_only: undefined })),
  ack_message: (c, a) => rest(c, "POST", "/v1/inbox/ack", a),
  get_thread: (c, a) => rest(c, "GET", `/v1/threads/${encodeURIComponent(a.thread_id)}`),
  log_activity: (c, a) => rest(c, "POST", "/v1/activity", a),
};
function q(a = {}) {
  const e = Object.entries(a).filter(([, v]) => v !== undefined && v !== null);
  return e.length ? "?" + new URLSearchParams(e.map(([k, v]) => [k, String(v)])).toString() : "";
}
export const op = (via, cred, name, args = {}) => (via === "rest" ? OPS_REST[name](cred, args) : call(cred, name, args));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}
export const r1 = (x) => Math.round(x * 10) / 10;
export const lat = (ms) => ({ n: ms.length, p50: r1(pct(ms, 50)), p95: r1(pct(ms, 95)), p99: r1(pct(ms, 99)), max: r1(Math.max(0, ...ms)) });

export function suite(name) {
  const results = [];
  const metrics = {};
  return {
    name, results, metrics,
    check(id, pass, detail = "", extra = {}) {
      results.push({ id, pass: pass === "LIMITATION" ? "KNOWN_LIMITATION" : !!pass, detail, ...extra });
      const tag = pass === "LIMITATION" ? "KNOWN LIMITATION" : pass ? "PASS" : "FAIL";
      console.log(`${tag.padEnd(5)} [${name}] ${id}${detail ? "  — " + detail : ""}`);
    },
  };
}
