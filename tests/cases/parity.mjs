// REST/MCP parity and idempotent retries (inbox and concurrency suites cover cross-interface cases).
import { call, rest, op, suite } from "../lib.mjs";
export default async function ({ C, one, sql }) {
  const s = suite("parity");
  const T = C.T;
  // rest-mcp-parity: same agent through both interfaces; REST body 'from'/'agent' ignored (spoofed-field test)
  const r1 = await call(T["agent-21"], "write_note", { topic: "p1", body: "via mcp" });
  const r2 = await rest(T["agent-21"], "POST", "/v1/notes", { topic: "p1", body: "via rest", from: "member-01", agent: "member-01", agent_id: "member-01" });
  const r3 = await rest(C.fleet("member-04"), "POST", "/v1/messages", { to: "agent-22", body: "p1 rest from-spoof", from: "member-01", from_agent: "member-01" });
  const rows = sql("SELECT agent_id, principal_id FROM notes WHERE topic='p1' ORDER BY id");
  const m = one("SELECT from_agent, from_principal FROM messages WHERE body='p1 rest from-spoof'");
  s.check("rest-mcp-parity MCP and REST rows identical in attribution; REST body from/agent never stored",
    rows.length === 2 && rows.every((r) => r.agent_id === "agent-21" && r.principal_id === "agent-21") && m.from_agent === "member-04" && m.from_principal === "fleet-a",
    `notes ${JSON.stringify(rows)}; fleet msg sent as member-04 with from:"member-01" stored as ${m.from_agent}/${m.from_principal}`);
  const diff = sql("SELECT action, kind, agent_id, principal_id, identity FROM activity WHERE ref IN ('note:" + r1.data.id + "','note:" + r2.data.id + "')");
  s.check("rest-mcp-parity server audit rows identical for MCP vs REST writes", diff.length === 2 && JSON.stringify(diff[0]) === JSON.stringify(diff[1]), JSON.stringify(diff));
  // idempotent-retry-parity: shared idempotency across interfaces
  const k = "p2-key";
  const a = await call(T["agent-23"], "write_note", { topic: "p2", body: "once", idempotency_key: k });
  const b = await rest(T["agent-23"], "POST", "/v1/notes", { topic: "p2", body: "once" }, { "idempotency-key": k });
  const c = await call(T["agent-23"], "send_message", { to: "agent-24", body: "once", idempotency_key: k });
  const d = await rest(T["agent-23"], "POST", "/v1/messages", { to: "agent-24", body: "once", idempotency_key: k });
  s.check("idempotent-retry-parity MCP write + REST retry with same key → one row, REST says deduplicated with same id (notes and messages)",
    b.data.deduplicated && b.data.id === a.data.id && b.status === 200 && d.data.deduplicated && d.data.id === c.data.id && d.data.thread_id === c.data.thread_id &&
    one("SELECT COUNT(*) c FROM notes WHERE idem_key='p2-key'").c === 1 && one("SELECT COUNT(*) c FROM messages WHERE idem_key='p2-key'").c === 1);
  return s;
}
