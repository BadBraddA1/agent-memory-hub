// Client suite: official MCP SDK (shared credential and per-agent token), curl REST, and mcp-remote stdio. Simulated locally only — no real hosted connector, server fleet, laptop, or terminal agent is connected. Tokens are handed to child processes via env/stdin, never argv or files.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { suite } from "../lib.mjs";
import { ROOT, PORT } from "../harness.mjs";
const URL_ = `http://127.0.0.1:${PORT}/mcp`;
const parse = (r) => JSON.parse(r.content[0].text);

async function sdkFlow(client, label, s, { recipient, expectAgent, expectIdentity }) {
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  const want = ["ack_message", "get_thread", "history", "inbox", "log_activity", "search_notes", "send_message", "whoami", "write_note"];
  const who = parse(await client.callTool({ name: "whoami", arguments: {} }));
  const w = parse(await client.callTool({ name: "write_note", arguments: { topic: `g-${label}`, body: `hello from ${label}` } }));
  const m = parse(await client.callTool({ name: "send_message", arguments: { to: recipient, body: `ping from ${label}` } }));
  const ib = parse(await client.callTool({ name: "inbox", arguments: { unread_only: true } }));
  const ack = ib.messages.length ? parse(await client.callTool({ name: "ack_message", arguments: { ids: ib.messages.map((x) => x.id) } })) : { acked: [] };
  const ok = JSON.stringify(tools) === JSON.stringify(want) && who.agent === expectAgent && who.identity === expectIdentity && w.agent === expectAgent && m.from === expectAgent && ack.acked.length === ib.messages.length;
  return { ok, detail: `tools ${tools.length}/9, whoami=${who.agent}(${who.identity}), wrote note ${w.id}, sent msg ${m.id}, claimed ${ib.messages.length}, acked ${ack.acked.length}` };
}

function curl(token, method, path, body, extraHeaders = []) {
  // Authorization header is fed on stdin (-H @-), so the token never appears in argv / ps output.
  return new Promise((res) => {
    const args = ["-sS", "-X", method, `http://127.0.0.1:${PORT}${path}`, "-H", "@-", "-w", "\n%{http_code}"];
    for (const h of extraHeaders) args.push("-H", h);
    if (body !== undefined) args.push("-H", "content-type: application/json", "--data-binary", JSON.stringify(body));
    const p = spawn("curl", args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = ""; p.stdout.on("data", (d) => (out += d));
    p.on("close", () => { const i = out.lastIndexOf("\n"); res({ status: Number(out.slice(i + 1)), data: JSON.parse(out.slice(0, i) || "{}") }); });
    p.stdin.end(`Authorization: Bearer ${token}\n`);
  });
}

export default async function ({ C, one }) {
  const s = suite("clients");
  const T = C.T;

  // shared-fleet-client shared-credential fleet: official TS MCP SDK, streamable HTTP, static headers (as a remote connector would send)
  {
    const t = new StreamableHTTPClientTransport(new URL(URL_), { requestInit: { headers: { authorization: `Bearer ${T["fleet-a"]}`, "x-hub-agent": "member-02" } } });
    const c = new Client({ name: "sim-shared-connector", version: "1.0.0" });
    await c.connect(t);
    const r = await sdkFlow(c, "shared", s, { recipient: "member-02", expectAgent: "member-02", expectIdentity: "claimed" });
    s.check("shared-fleet-client shared-credential fleet: @modelcontextprotocol/sdk Client over streamable HTTP (fleet token + X-Hub-Agent)", r.ok, r.detail);
    await c.close();
  }
  // remote-mcp-client remote agent speaking MCP via the same SDK (fallback path)
  {
    const t = new StreamableHTTPClientTransport(new URL(URL_), { requestInit: { headers: { authorization: `Bearer ${T["agent-25"]}` } } });
    const c = new Client({ name: "sim-agent-mcp", version: "1.0.0" });
    await c.connect(t);
    const r = await sdkFlow(c, "agent-mcp", s, { recipient: "agent-25", expectAgent: "agent-25", expectIdentity: "verified" });
    s.check("remote-mcp-client remote agent via MCP SDK (fallback path), per-agent token", r.ok, r.detail);
    await c.close();
  }
  // rest-curl-client remote headless: plain curl against REST, no MCP library
  {
    const tok = T["agent-26"];
    const steps = [];
    steps.push(["GET /v1/whoami", await curl(tok, "GET", "/v1/whoami")]);
    steps.push(["POST /v1/notes", await curl(tok, "POST", "/v1/notes", { topic: "g2", body: "agent via curl deploy" }, ["Idempotency-Key: g2-1"])]);
    steps.push(["POST /v1/messages", await curl(tok, "POST", "/v1/messages", { to: "agent-26", body: "self ping via curl" })]);
    steps.push(["POST /v1/inbox/claim", await curl(tok, "POST", "/v1/inbox/claim", { limit: 10 })]);
    const ids = steps[3][1].data.messages?.map((m) => m.id) ?? [];
    steps.push(["POST /v1/inbox/ack", await curl(tok, "POST", "/v1/inbox/ack", { ids })]);
    steps.push(["GET /v1/history", await curl(tok, "GET", "/v1/history?topic=g2")]);
    steps.push(["GET /v1/notes/search", await curl(tok, "GET", "/v1/notes/search?q=deploy&topic=g2")]);
    const codes = [await curl("mh_" + "Z".repeat(43), "GET", "/v1/whoami"), await curl(tok, "POST", "/v1/notes", { topic: "g2", body: "x".repeat(40000) })];
    const ok = steps.map((x) => x[1].status).join() === "200,201,201,200,200,200,200" && steps[0][1].data.agent === "agent-26" && steps[4][1].data.acked.length === ids.length && ids.length >= 1 &&
      steps[5][1].data.count === 1 && steps[6][1].data.count === 1 && codes[0].status === 401 && codes[1].status === 413;
    s.check("rest-curl-client remote headless via curl REST (7 ops) + documented 401/413", ok, steps.map(([n, r]) => `${n} ${r.status}`).join(", ") + `; bad token ${codes[0].status}, oversize ${codes[1].status}`);
  }
  // stdio-bridge-client laptop stdio client: mcp-remote bridge; token from env var, header uses ${HUB_AUTH} placeholder
  {
    const bin = `${ROOT}node_modules/mcp-remote/dist/proxy.js`;
    const t = new StdioClientTransport({
      command: process.execPath,
      args: [bin, URL_, "--allow-http", "--transport", "http-only", "--header", "Authorization:${HUB_AUTH}"],
      env: { PATH: process.env.PATH, HOME: `${ROOT}.wrangler/mcp-remote-home`, HUB_AUTH: `Bearer ${T["laptop-01"]}` },
      stderr: "pipe",
    });
    let bridgeLog = "";
    t.stderr?.on("data", (d) => (bridgeLog += d.toString()));
    const c = new Client({ name: "sim-claude-desktop", version: "1.0.0" });
    let r = { ok: false, detail: "" };
    try { await c.connect(t); r = await sdkFlow(c, "laptop-stdio", s, { recipient: "laptop-01", expectAgent: "laptop-01", expectIdentity: "verified" }); }
    catch (e) { r.detail = "bridge error: " + C.redact(String(e.message)).slice(0, 300) + " | " + C.redact(bridgeLog).slice(-400); }
    await c.close().catch(() => {});
    const leak = bridgeLog.includes(T["laptop-01"]);
    s.check("stdio-bridge-client laptop stdio client via mcp-remote bridge (token from env, not argv/config)", r.ok && !leak, `${r.detail}; token in bridge log: ${leak}`);
  }
  // laptop-http-client laptop CLI agent via REST fetch (laptop-03) and remote-HTTP-capable client (laptop-02) via SDK
  {
    const t = new StreamableHTTPClientTransport(new URL(URL_), { requestInit: { headers: { authorization: `Bearer ${T["laptop-02"]}` } } });
    const c = new Client({ name: "sim-cursor", version: "1.0.0" });
    await c.connect(t);
    const r = await sdkFlow(c, "laptop-02", s, { recipient: "laptop-02", expectAgent: "laptop-02", expectIdentity: "verified" });
    await c.close();
    const w = await curl(T["laptop-03"], "GET", "/v1/whoami");
    s.check("laptop-http-client laptop remote-HTTP MCP client (SDK) + CLI agent (curl REST)", r.ok && w.data.agent === "laptop-03", `${r.detail}; cli whoami=${w.data.agent}`);
  }
  const g = one("SELECT COUNT(DISTINCT principal_id) p FROM notes WHERE topic LIKE 'g-%' OR topic = 'g2'").p;
  s.check("all-client-groups each client group wrote under its own principal", g === 5, `${g} distinct principals (fleet-a, agent-25, agent-26, laptop-01, laptop-02)`);

  // REST smoke test (steering): whoami → notes with Idempotency-Key → inbox/claim
  const tok = T["agent-27"];
  const a = await curl(tok, "GET", "/v1/whoami");
  const b = await curl(tok, "POST", "/v1/notes", { topic: "smoke", body: "rest smoke test note" }, ["Idempotency-Key: smoke-1"]);
  const b2 = await curl(tok, "POST", "/v1/notes", { topic: "smoke", body: "rest smoke test note" }, ["Idempotency-Key: smoke-1"]);
  const cl = await curl(tok, "POST", "/v1/inbox/claim", {});
  s.metrics.rest_smoke = [
    { req: "GET /v1/whoami", status: a.status, body: { agent: a.data.agent, principal: a.data.principal, client_group: a.data.client_group, identity: a.data.identity } },
    { req: "POST /v1/notes (Idempotency-Key: smoke-1)", status: b.status, body: { id: b.data.id, agent: b.data.agent, identity: b.data.identity } },
    { req: "POST /v1/notes (same key, retry)", status: b2.status, body: { id: b2.data.id, deduplicated: b2.data.deduplicated } },
    { req: "POST /v1/inbox/claim", status: cl.status, body: { mode: cl.data.mode, messages: cl.data.messages?.length, unread_remaining: cl.data.unread_remaining, unacked_total: cl.data.unacked_total, delivery: cl.data.delivery } },
  ];
  s.check("SMOKE REST: whoami 200 → notes 201 → retry 200 deduplicated → inbox/claim 200",
    a.status === 200 && b.status === 201 && b2.status === 200 && b2.data.deduplicated && b2.data.id === b.data.id && cl.status === 200 && cl.data.mode === "claim_unread",
    JSON.stringify(s.metrics.rest_smoke.map((x) => `${x.req} ${x.status}`)));
  return s;
}
