// Identity: verified credential vs claimed agent, stored in separate columns.
import { call, rest, op, suite } from "../lib.mjs";
import { settled } from "../harness.mjs";
export default async function ({ C, one, sql }) {
  const s = suite("identity");
  const T = C.T;

  // fleet-claim: one fleet token, claims member-01 then member-04 (header on MCP, `as` field on REST)
  const r0 = await call(C.fleet(), "write_note", { topic: "g1a", body: "no claim" });
  s.check("fleet-claim fleet token without a claim is refused (422 agent_claim_required)", r0.code === "agent_claim_required", r0.code);
  await call(C.fleet("member-01"), "write_note", { topic: "g1a", body: "claimed member-01 via header" });
  await rest(T["fleet-a"], "POST", "/v1/notes", { topic: "g1a", body: "claimed member-04 via as", as: "member-04" });
  await call(T["fleet-a"], "send_message", { to: "agent-01", body: "g1a msg as member-02", as: "member-02" });
  const rows = sql("SELECT agent_id, principal_id, identity FROM notes WHERE topic='g1a' ORDER BY id");
  const msg = one("SELECT from_agent, from_principal, identity FROM messages WHERE body='g1a msg as member-02'");
  s.check("fleet-claim rows store principal and claimed agent in separate columns",
    rows.length === 2 && rows[0].agent_id === "member-01" && rows[1].agent_id === "member-04" && rows.every((r) => r.principal_id === "fleet-a" && r.identity === "claimed") &&
    msg.from_agent === "member-02" && msg.from_principal === "fleet-a" && msg.identity === "claimed",
    JSON.stringify(rows) + " " + JSON.stringify(msg));
  const h = await call(T["agent-01"], "history", { topic: "g1a" });
  const sr = await rest(T["agent-01"], "GET", "/v1/notes/search?q=claimed");
  const ib = await rest(T["agent-01"], "GET", "/v1/inbox");
  s.check("fleet-claim history/search/inbox label fleet authors as claimed, never verified",
    h.data.events.every((e) => e.author_identity === "claimed") && sr.data.results.every((x) => x.author_identity === "claimed") &&
    ib.data.messages.find((m) => m.from === "member-02")?.from_identity === "claimed");
  const bad = await call(C.fleet("agent-02"), "whoami");
  s.check("fleet-claim fleet cannot claim a non-child agent (403 claim_rejected)", bad.code === "claim_rejected", bad.code);
  const conflict = await call(C.fleet("member-01"), "whoami", { as: "member-04" });
  s.check("fleet-claim header and `as` disagreeing → 422", conflict.code === "invalid_input", conflict.code);
  const ign = await call({ token: T["agent-39"], headers: { "x-hub-agent": "member-01" } }, "write_note", { topic: "g1a-ign", body: "remote agent with claim header", as: "member-01" });
  const ir = (await settled("SELECT agent_id, identity FROM notes WHERE topic='g1a-ign'"))[0] ?? {};
  s.check("fleet-claim per-agent token ignores claims (dedicated agent-39; row stays agent-39, verified)", ign.ok && ir.agent_id === "agent-39" && ir.identity === "verified", `ok=${ign.ok} ${ign.code ?? ""} ${JSON.stringify(ir)}`);

  // cross-connector: option (a) per-agent connectors. "member-01" calls through conn-02's connector: it SUCCEEDS.
  const g1b = await call(T["conn-02"], "write_note", { topic: "g1b", body: "actually written by member-01 via member-04's connector" });
  const gr = one("SELECT agent_id, principal_id, identity FROM notes WHERE topic='g1b'");
  s.check("cross-connector call succeeds and is recorded as conn-02 (identity by convention only)",
    g1b.ok && gr.agent_id === "conn-02" ? "LIMITATION" : false,
    `row agent=${gr?.agent_id} identity=${gr?.identity}: the hub cannot tell which agent used a shared connector`);
  s.check("cross-connector connector rows are labeled claimed, not verified", gr.identity === "claimed", gr.identity);

  // identity-labels: only per-agent tokens from outside the shared box count as verified
  await call(T["laptop-01"], "write_note", { topic: "g1c", body: "laptop" });
  await rest(T["agent-11"], "POST", "/v1/notes", { topic: "g1c", body: "remote" });
  const v = sql("SELECT a.client_group g, n.identity i, COUNT(*) c FROM notes n JOIN agents a ON a.id = n.principal_id GROUP BY 1, 2 ORDER BY 1, 2");
  const sharedVerified = v.filter((x) => x.g === "shared" && x.i === "verified").reduce((t, x) => t + x.c, 0);
  const otherClaimed = v.filter((x) => x.g !== "shared" && x.i === "claimed").reduce((t, x) => t + x.c, 0);
  s.check("identity-labels zero shared-credential rows labeled verified; remote/local rows verified", sharedVerified === 0 && otherClaimed === 0, JSON.stringify(v));
  return s;
}
