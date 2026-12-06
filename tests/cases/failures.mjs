// Failure modes: oversize bodies, bad input, and batch atomicity. Store-down, restart, pepper and size probes run in other phases.
import { call, rest, op, suite } from "../lib.mjs";
export default async function ({ C, one, sql }) {
  const s = suite("failures");
  const T = C.T;
  const W = "agent-40";
  const cnt = () => one("SELECT (SELECT COUNT(*) FROM notes) n, (SELECT COUNT(*) FROM messages) m, (SELECT COUNT(*) FROM activity) a");

  // oversize-rejected (+validation-parity): size cap in bytes, both interfaces
  const c0 = cnt();
  const cap = 32768;
  const results = [];
  for (const via of ["mcp", "rest"]) {
    results.push(["note 32 KiB+1", via, await op(via, T[W], "write_note", { topic: "f3", body: "a".repeat(cap + 1) })]);
    results.push(["msg 32 KiB+1", via, await op(via, T[W], "send_message", { to: "agent-41", body: "a".repeat(cap + 1) })]);
    results.push(["multibyte over (10923×'€'=32769 B)", via, await op(via, T[W], "write_note", { topic: "f3", body: "€".repeat(10923) })]);
  }
  const atLimit = await rest(T[W], "POST", "/v1/notes", { topic: "f3-ok", body: "€".repeat(10922) + "ab" }); // 32766+2 = 32768 B
  const rejOk = results.every(([, via, r]) => !r.ok && r.code === "too_large" && (via === "mcp" || r.status === 413));
  s.check("oversize-rejected/validation-parity oversize bodies rejected by byte count (413 on REST), exact-limit multibyte accepted", rejOk && atLimit.status === 201,
    results.map(([n, v, r]) => `${n}/${v}:${r.status}`).join(", ") + `; at-limit ${atLimit.status}`);
  const c1 = cnt();
  s.check("oversize-rejected no rows written by oversize attempts", c1.n === c0.n + 1 && c1.m === c0.m, `${JSON.stringify(c0)} → ${JSON.stringify(c1)} (+1 = the at-limit note)`);

  // bad-input-rejected (+validation-parity): bad inputs rejected by the shared schema on both interfaces
  const badIn = [
    ["write_note", { topic: "t".repeat(201), body: "x" }],
    ["write_note", { topic: "t", body: "x", tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }],
    ["write_note", { topic: "t", body: "x", tags: ["x".repeat(51)] }],
    ["write_note", { topic: "t", body: "x", idempotency_key: "bad key with spaces!" }],
    ["write_note", { topic: "", body: "x" }],
    ["write_note", { topic: "t", body: "x", source: "trusted-admin" }],
    ["ack_message", { ids: [1.5] }],
    ["ack_message", { ids: ["1"] }],
    ["ack_message", { ids: Array.from({ length: 51 }, (_, i) => i + 1) }],
    ["send_message", { to: "agent-41" }],
  ];
  const c2 = cnt();
  let n = 0;
  for (const [tool, args] of badIn) for (const via of ["mcp", "rest"]) { const r = await op(via, T[W], tool, args); if (!r.ok && r.code === "invalid_input" && (via === "mcp" || r.status === 422)) n++; }
  const malformed = await rest(T[W], "POST", "/v1/notes", "{not json");
  const wrongType = await rest(T[W], "POST", "/v1/notes", "topic=x", { "content-type": "text/plain" });
  s.check("bad-input-rejected/validation-parity bad input rejected identically on MCP and REST (422), nothing written", n === badIn.length * 2 && JSON.stringify(c2) === JSON.stringify(cnt()),
    `${n}/${badIn.length * 2} rejected; malformed JSON ${malformed.status}, wrong content-type ${wrongType.status}`);

  // batch-atomic: batch atomicity — force the activity insert inside write_note/send_message to fail
  sql(`CREATE TRIGGER t_fail_act BEFORE INSERT ON activity WHEN NEW.action IN ('write_note','send_message') AND NEW.agent_id = '${W}' BEGIN SELECT RAISE(ABORT, 'forced failure'); END`);
  const n0 = one(`SELECT COUNT(*) c FROM notes WHERE agent_id='${W}'`).c, m0 = one(`SELECT COUNT(*) c FROM messages WHERE from_agent='${W}'`).c;
  const a = await call(T[W], "write_note", { topic: "c5", body: "must roll back", idempotency_key: "c5-key" });
  const b = await rest(T[W], "POST", "/v1/messages", { to: "agent-41", body: "must roll back" });
  const n1 = one(`SELECT COUNT(*) c FROM notes WHERE agent_id='${W}'`).c, m1 = one(`SELECT COUNT(*) c FROM messages WHERE from_agent='${W}'`).c;
  s.check("batch-atomic/retry-after-store-failure activity insert fails → note/message insert rolls back (no orphans); generic error, no internals",
    !a.ok && !b.ok && n1 === n0 && m1 === m0 && !/forced failure|RAISE|SQLITE/i.test(JSON.stringify([a.data, b.data])),
    `mcp ${a.code}, rest ${b.status} ${b.code}; notes ${n0}→${n1}, messages ${m0}→${m1}`);
  sql("DROP TRIGGER t_fail_act");
  const retry = await call(T[W], "write_note", { topic: "c5", body: "must roll back", idempotency_key: "c5-key" });
  const retry2 = await rest(T[W], "POST", "/v1/notes", { topic: "c5", body: "must roll back" }, { "idempotency-key": "c5-key" });
  const rows = one(`SELECT COUNT(*) c FROM notes WHERE agent_id='${W}' AND idem_key='c5-key'`).c;
  s.check("retry-after-store-failure retry after store failure with same idempotency key → exactly one row", retry.ok && retry2.data.deduplicated && rows === 1, `rows ${rows}`);
  const orphans = one("SELECT (SELECT COUNT(*) FROM activity a WHERE a.action='write_note' AND NOT EXISTS (SELECT 1 FROM notes n WHERE 'note:' || n.id = a.ref)) o1, (SELECT COUNT(*) FROM notes n WHERE NOT EXISTS (SELECT 1 FROM activity a WHERE a.ref = 'note:' || n.id) AND n.topic <> 'bulk') o2");
  s.check("batch-atomic global orphan check (activity→missing note, note→missing activity)", orphans.o1 === 0 && orphans.o2 === 0, JSON.stringify(orphans) + " (history-cap bulk rows inserted directly by the test are excluded)");
  return s;
}
