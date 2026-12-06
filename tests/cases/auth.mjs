// Auth suite: token resolution, spoofed fields, bad tokens, rotation, search isolation, and no-browser/no-credential-in-URL rules — run through BOTH interfaces. Pepper mismatch runs in run-all phase 2.
import { call, rest, op, suite } from "../lib.mjs";
export default async function ({ C, sql, one }) {
  const s = suite("auth");
  const T = C.T;
  const counts = () => one("SELECT (SELECT COUNT(*) FROM notes) n, (SELECT COUNT(*) FROM messages) m, (SELECT COUNT(*) FROM activity) a");

  // token-resolves: each agent's token resolves to its seeded id (10 remote + 3 local + 2 connectors + 10 fleet claims)
  const ids = [...Array.from({ length: 10 }, (_, i) => `agent-${String(i + 1).padStart(2, "0")}`), "laptop-01", "laptop-02", "laptop-03", "conn-01", "conn-02"];
  for (const via of ["mcp", "rest"]) {
    let okN = 0;
    for (const id of ids) { const r = await op(via, T[id], "whoami"); if (r.data?.agent === id && r.data?.principal === id) okN++; }
    for (const c of ["member-01", "member-02", "member-03", "member-04", "member-05", "member-06", "member-07", "member-08", "member-09", "member-10"]) {
      const r = await op(via, C.fleet(c), "whoami"); if (r.data?.agent === c && r.data?.principal === "fleet-a" && r.data?.identity === "claimed") okN++;
    }
    s.check(`token-resolves whoami resolves token → seeded id (${via})`, okN === 25, `${okN}/25 matched`);
  }

  // bad-token (+no-browser-creds): bad credentials → 401 + www-authenticate, no rows written
  const before = counts();
  const bad = [
    ["missing header", null, {}],
    ["non-Bearer scheme", { headers: { authorization: "Basic Zm9vOmJhcg==" } }, {}],
    ["token < 20 chars", "short", {}],
    ["valid-format random token", "mh_" + "Q".repeat(43), {}],
    ["1 char altered", T["agent-03"].slice(0, -1) + (T["agent-03"].endsWith("A") ? "B" : "A"), {}],
    ["agent id as token + identity headers", { token: "agent-03-agent-03-agent-03", headers: { "x-agent-id": "agent-03", "x-forwarded-user": "agent-03" } }, {}],
  ];
  for (const via of ["mcp", "rest"]) {
    let n = 0, wa = 0;
    for (const [, cred] of bad) {
      const r = via === "mcp" ? await call(cred, "write_note", { topic: "a3", body: "should not land" }) : await rest(cred, "POST", "/v1/notes", { topic: "a3", body: "should not land" });
      if (r.status === 401) n++;
      if ((r.headers?.get?.("www-authenticate") ?? "").startsWith("Bearer")) wa++;
    }
    s.check(`bad-token bad credentials → 401 (${via})`, n === bad.length && wa === bad.length, `${n}/${bad.length} got 401, ${wa}/${bad.length} had www-authenticate`);
  }
  const after = counts();
  s.check("bad-token no rows written by rejected requests (D1)", JSON.stringify(before) === JSON.stringify(after), `before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);

  // spoofed-fields (+rest-mcp-parity): attribution from token only; extra from/agent fields ignored (MCP and REST), verified in D1
  for (const via of ["mcp", "rest"]) {
    const me = via === "mcp" ? "agent-04" : "agent-05";
    const topic = `a2-${via}`;
    await op(via, T[me], "write_note", { topic, body: `a2 note ${via}`, agent: "member-01", agent_id: "member-01", from: "member-01", principal_id: "member-01" });
    await op(via, T[me], "send_message", { to: "agent-06", body: `a2 msg ${via}`, from: "member-01", from_agent: "member-01", from_principal: "member-01" });
    await op(via, T[me], "log_activity", { action: "a2-check", topic, agent: "member-01", kind: "server" });
    const n = one(`SELECT agent_id, principal_id, identity FROM notes WHERE topic='${topic}'`);
    const m = one(`SELECT from_agent, from_principal, identity FROM messages WHERE body='a2 msg ${via}'`);
    const a = one(`SELECT agent_id, principal_id, kind FROM activity WHERE action='a2-check' AND topic='${topic}'`);
    s.check(`spoofed-fields notes/messages/activity attributed to token's agent; body from/agent ignored (${via})`,
      n?.agent_id === me && n?.principal_id === me && m?.from_agent === me && m?.from_principal === me && a?.agent_id === me && a?.kind === "agent",
      `note=${n?.agent_id}/${n?.principal_id} msg=${m?.from_agent}/${m?.from_principal} activity=${a?.agent_id} kind=${a?.kind}`);
  }

  // search-isolation: search agent filter returns only that agent's notes
  await call(T["agent-07"], "write_note", { topic: "a7", body: "zebra crossing agent seven" });
  await call(T["agent-08"], "write_note", { topic: "a7", body: "zebra crossing agent eight" });
  for (const via of ["mcp", "rest"]) {
    const r = await op(via, T["agent-01"], "search_notes", { query: "zebra", agent: "agent-07" });
    s.check(`search-isolation search agent filter (${via})`, r.data?.count === 1 && r.data.results.every((x) => x.author === "agent-07"), `count=${r.data?.count}`);
  }

  // child-token-denied: revoke → 401; sends to revoked agent fail with no message/activity rows
  sql("UPDATE agents SET revoked_at = " + Date.now() + " WHERE id = 'agent-09'");
  const m0 = one("SELECT COUNT(*) c FROM messages").c, a0 = one("SELECT COUNT(*) c FROM activity").c;
  for (const via of ["mcp", "rest"]) {
    const r = await op(via, T["agent-09"], "whoami");
    const r2 = await op(via, T["agent-10"], "send_message", { to: "agent-09", body: "to revoked" });
    s.check(`child-token-denied revoked token → 401; send to revoked → error (${via})`, r.status === 401 && !r2.ok && /revoked/.test(r2.error ?? ""), `whoami ${r.status}; send: ${r2.status} ${r2.code}`);
  }
  s.check("child-token-denied no message/activity rows for sends to revoked agent (D1)", one("SELECT COUNT(*) c FROM messages").c === m0 && one("SELECT COUNT(*) c FROM activity").c === a0);
  // revoke a fleet child: claims for it are refused
  sql("UPDATE agents SET revoked_at = " + Date.now() + " WHERE id = 'member-10'");
  const rc = await call(C.fleet("member-10"), "whoami");
  s.check("A4b revoked fleet child cannot be claimed", rc.code === "claim_rejected", rc.code);
  sql("UPDATE agents SET revoked_at = NULL WHERE id IN ('agent-09','member-10')");

  // token-rotation: rotation (new token generated in memory; only the HMAC goes to D1)
  const old = T["agent-08"];
  const fresh = "mh_" + (await import("node:crypto")).randomBytes(32).toString("base64url");
  sql(`UPDATE agents SET token_hash='${C.hash(fresh)}', rotated_at=${Date.now()} WHERE id='agent-08'`);
  T["agent-08"] = fresh;
  for (const via of ["mcp", "rest"]) {
    const o = await op(via, old, "whoami"), n = await op(via, fresh, "whoami");
    s.check(`token-rotation rotation: old → 401, new → agent-08 (${via})`, o.status === 401 && n.data?.agent === "agent-08", `old ${o.status}, new ${n.data?.agent}`);
  }
  const h = await call(fresh, "history", { topic: "a7" });
  s.check("token-rotation history written before rotation still attributed to agent-08", h.data.events.some((e) => e.author === "agent-08"));

  // no-browser-creds extras: header-only creds, no CORS, only /health unauthenticated
  let r = await rest(null, "GET", `/v1/whoami?token=${"x".repeat(30)}`);
  s.check("no-browser-creds token in query string refused (400 credential_in_url)", r.status === 400 && r.code === "credential_in_url", `${r.status} ${r.code}`);
  r = await rest(T["agent-01"], "GET", "/v1/whoami", undefined, { origin: "https://evil.example" });
  const r2 = await call(T["agent-01"], "whoami", {}, { headers: { origin: "http://localhost:3000" } });
  s.check("no-browser-creds browser Origin refused on REST and MCP (403)", r.status === 403 && r2.status === 403, `rest ${r.status}, mcp ${r2.status}`);
  r = await rest(T["agent-01"], "OPTIONS", "/v1/notes");
  const r3 = await rest(T["agent-01"], "GET", "/v1/whoami");
  s.check("no-browser-creds no CORS: OPTIONS → 405 and no Access-Control-Allow-Origin on responses", r.status === 405 && !r3.headers.get("access-control-allow-origin"), `OPTIONS ${r.status}, ACAO=${r3.headers.get("access-control-allow-origin")}`);
  const r4 = await call(T["agent-01"], "whoami");
  s.check("no-browser-creds no CORS header on /mcp either; Cache-Control: no-store on both", !r4.headers.get("access-control-allow-origin") && r3.headers.get("cache-control") === "no-store" && r4.headers.get("cache-control") === "no-store");
  const hh = await rest(null, "GET", "/health"), x404 = await rest(null, "GET", "/"), x404b = await rest(T["agent-01"], "GET", "/mcp/x");
  s.check("health-and-404 /health 200 unauthenticated with no data; / and /mcp/x → 404", hh.status === 200 && JSON.stringify(hh.data) === '{"ok":true}' && x404.status === 404 && x404b.status === 404);
  const v404 = await rest(null, "GET", "/v1/nope");
  s.check("no-browser-creds unknown /v1 route without token → 401 (auth before routing)", v404.status === 401, `${v404.status}`);
  return s;
}
