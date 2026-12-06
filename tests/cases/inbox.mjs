// Inbox: at-least-once delivery until acked; claim (unread_only=true) hands
// each message to one claimer; ack succeeds once per id. Consumers dedupe by id. Never "exactly-once".
import { call, rest, op, suite, sleep } from "../lib.mjs";
const senders = Array.from({ length: 20 }, (_, i) => `agent-${String(i + 1).padStart(2, "0")}`);
export default async function ({ C, one, sql }) {
  const s = suite("inbox");
  const T = C.T;
  const d1counts = (r) => one(`SELECT SUM(read_at IS NULL AND acked_at IS NULL) unread, SUM(acked_at IS NULL) unacked FROM messages WHERE to_agent='${r}'`);

  // inbox-claim-once: 100 messages, 10 parallel claims of 20
  let R = "agent-30";
  await Promise.all(Array.from({ length: 100 }, (_, i) => call(T[senders[i % 20]], "send_message", { to: R, body: `i1-${i}` })));
  const polls = await Promise.all(Array.from({ length: 10 }, (_, i) => op(i % 2 ? "rest" : "mcp", T[R], "inbox", { unread_only: true, limit: 20 })));
  const seen = new Map();
  for (const p of polls) for (const m of p.data.messages) seen.set(m.id, (seen.get(m.id) ?? 0) + 1);
  const dup = [...seen.values()].filter((c) => c > 1).length;
  const readSet = one(`SELECT COUNT(*) c FROM messages WHERE to_agent='${R}' AND read_at IS NOT NULL`).c;
  s.check("inbox-claim-once 10 parallel claims (MCP+REST mixed): union = 100, 0 duplicates, read_at set on all", seen.size === 100 && dup === 0 && readSet === 100, `delivered ${seen.size}/100, dupes ${dup}, read_at set ${readSet}`);

  // inbox-unread-default: two workers sharing one token poll in a tight loop while 200 messages arrive
  R = "agent-31";
  const got = { A: [], B: [] };
  let sending = true;
  const worker = async (k) => { while (sending || (await peek())) { const r = await call(T[R], "inbox", { unread_only: true, limit: 7 }); got[k].push(...r.data.messages.map((m) => m.id)); } };
  const peek = async () => (await call(T[R], "inbox", { unread_only: false, limit: 1 })).data.unread_remaining > 0;
  const wA = worker("A"), wB = worker("B");
  for (let b = 0; b < 10; b++) { await Promise.all(Array.from({ length: 20 }, (_, i) => call(T[senders[i]], "send_message", { to: R, body: `i2-${b}-${i}` }))); await sleep(30); }
  sending = false; await Promise.all([wA, wB]);
  const inter = got.A.filter((x) => got.B.includes(x)).length;
  const all = new Set([...got.A, ...got.B]);
  s.check("inbox-unread-default same-token race: no id to both workers, all 200 delivered once", inter === 0 && all.size === 200 && got.A.length + got.B.length === 200, `A=${got.A.length} B=${got.B.length} overlap=${inter} union=${all.size}`);

  // inbox-relist: ack the same 10 ids from 5 parallel calls
  R = "agent-32";
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push((await call(T[senders[i]], "send_message", { to: R, body: `i3-${i}`, thread_id: "i9-thread" })).data.id);
  const tenth = ids.slice(0, 10);
  const acks = await Promise.all(Array.from({ length: 5 }, (_, i) => op(i % 2 ? "rest" : "mcp", T[R], "ack_message", { ids: tenth })));
  const ackedCount = new Map();
  for (const a of acks) for (const id of a.data.acked) ackedCount.set(id, (ackedCount.get(id) ?? 0) + 1);
  const firstAckAt = sql(`SELECT id, acked_at FROM messages WHERE id IN (${tenth.join(",")}) ORDER BY id`);
  await call(T[R], "ack_message", { ids: tenth });
  const againAckAt = sql(`SELECT id, acked_at FROM messages WHERE id IN (${tenth.join(",")}) ORDER BY id`);
  s.check("inbox-relist 5 parallel acks of same 10 ids: each id acked exactly once overall, acked_at never changes",
    ackedCount.size === 10 && [...ackedCount.values()].every((c) => c === 1) && JSON.stringify(firstAckAt) === JSON.stringify(againAckAt),
    `acked per id: ${[...new Set(ackedCount.values())].join(",")}; total acked entries ${[...ackedCount.values()].reduce((a, b) => a + b, 0)}`);
  // inbox-ack: someone else cannot ack R's messages
  const x = await op("rest", T["agent-01"], "ack_message", { ids: ids.slice(10) });
  s.check("inbox-ack non-recipient ack → all not_acked, no change", x.data.acked.length === 0 && one(`SELECT COUNT(*) c FROM messages WHERE id IN (${ids.slice(10).join(",")}) AND acked_at IS NOT NULL`).c === 0);
  // inbox-ack-once: claim, crash before ack, re-list, then ack
  const cl = await call(T[R], "inbox", { unread_only: true, limit: 1 });
  const crashed = cl.data.messages[0].id;
  const relist = await rest(T[R], "GET", "/v1/inbox?unacked=1");
  const reappears = relist.data.messages.some((m) => m.id === crashed && m.acked_at === null);
  await rest(T[R], "POST", "/v1/inbox/ack", { ids: [crashed] });
  const relist2 = await call(T[R], "inbox", { unread_only: false, limit: 100 });
  const claim2 = await call(T[R], "inbox", { unread_only: true, limit: 100 });
  s.check("inbox-ack-once claimed-but-unacked message is redelivered by re-list (at-least-once); gone after ack", reappears && !relist2.data.messages.some((m) => m.id === crashed) && !claim2.data.messages.some((m) => m.id === crashed));
  // inbox-cross-agent: ack before read
  const fresh = (await call(T["agent-02"], "send_message", { to: R, body: "i6" })).data.id;
  await call(T[R], "ack_message", { ids: [fresh] });
  const f = one(`SELECT read_at, acked_at FROM messages WHERE id=${fresh}`);
  const later = await call(T[R], "inbox", { unread_only: true, limit: 100 });
  s.check("inbox-cross-agent ack-before-read sets read_at+acked_at; never appears in a later claim", f.read_at && f.acked_at && !later.data.messages.some((m) => m.id === fresh));
  // inbox-counts: counts match D1
  await call(T["agent-03"], "send_message", { to: R, body: "i7-a" }); await call(T["agent-03"], "send_message", { to: R, body: "i7-b" });
  const c1 = await call(T[R], "inbox", { unread_only: false, limit: 1 }); const d1 = d1counts(R);
  const c2 = await rest(T[R], "POST", "/v1/inbox/claim", { limit: 1 }); const d2 = d1counts(R);
  s.check("inbox-counts unread_remaining / unacked_total match D1 exactly (after list and after claim)",
    c1.data.unread_remaining === d1.unread && c1.data.unacked_total === d1.unacked && c2.data.unread_remaining === d2.unread && c2.data.unacked_total === d2.unacked,
    `api ${c1.data.unread_remaining}/${c1.data.unacked_total} vs D1 ${d1.unread}/${d1.unacked}; after claim api ${c2.data.unread_remaining}/${c2.data.unacked_total} vs D1 ${d2.unread}/${d2.unacked}`);
  // inbox-idempotent-send: parallel idempotent sends
  const sends = await Promise.all(Array.from({ length: 5 }, (_, i) => op(i % 2 ? "rest" : "mcp", T["agent-04"], "send_message", { to: R, body: "i8 once", idempotency_key: "i8-key" })));
  const mRows = one("SELECT COUNT(*) c FROM messages WHERE from_agent='agent-04' AND idem_key='i8-key'").c;
  const aRows = one(`SELECT COUNT(*) c FROM activity WHERE action='send_message' AND ref='msg:${sends[0].data.id}'`).c;
  s.check("inbox-idempotent-send 5 parallel sends with same idempotency key → 1 message row, 1 activity row, same id+thread",
    mRows === 1 && aRows === 1 && sends.every((x) => x.ok && x.data.id === sends[0].data.id && x.data.thread_id === sends[0].data.thread_id), `rows ${mRows}/${aRows}; dedup flags ${sends.filter((x) => x.data.deduplicated).length}/5`);
  // inbox-thread-privacy: threads
  await call(T[R], "send_message", { to: "agent-01", body: "i9 reply", thread_id: "i9-thread" });
  const tR = await call(T[R], "get_thread", { thread_id: "i9-thread" });
  const tZ = await rest(T["agent-29"], "GET", "/v1/threads/i9-thread");
  const tid = tR.data.messages.map((m) => m.id);
  s.check("inbox-thread-privacy participants see thread in id order; non-participant sees nothing", tid.length === 13 && tid.every((v, i) => !i || v > tid[i - 1]) && tZ.data.messages.length === 0, `R sees ${tid.length}, outsider sees ${tZ.data.messages.length}`);
  // inbox-burst-order: burst ordering
  R = "agent-34";
  await Promise.all(Array.from({ length: 50 }, (_, i) => call(T[senders[i % 20]], "send_message", { to: R, body: `i10-${i}` })));
  const ord = (await call(T[R], "inbox", { unread_only: true, limit: 100 })).data.messages;
  const createdOrdered = ord.every((m, i) => !i || m.created_at >= ord[i - 1].created_at);
  s.check("inbox-burst-order burst of 50: inbox ordered by id ascending (clients must use id, not created_at, as order)", ord.length === 50 && ord.every((m, i) => !i || m.id > ord[i - 1].id), `created_at also monotonic in this run: ${createdOrdered}`);

  // inbox-cross-interface: 50 messages, claimed via MCP and REST in parallel
  R = "agent-33";
  await Promise.all(Array.from({ length: 50 }, (_, i) => call(T[senders[i % 20]], "send_message", { to: R, body: `p3-${i}` })));
  const pc = await Promise.all(Array.from({ length: 8 }, (_, i) => op(i % 2 ? "rest" : "mcp", T[R], "inbox", { unread_only: true, limit: 10 })));
  const pm = new Map();
  for (const p of pc) for (const m of p.data.messages) pm.set(m.id, [...(pm.get(m.id) ?? []), p.via]);
  const pd = [...pm.values()].filter((v) => v.length > 1).length;
  const someId = [...pm.keys()][0];
  await rest(T[R], "POST", "/v1/inbox/ack", { ids: [someId] });
  const seenAck = (await call(T[R], "inbox", { unread_only: false, limit: 100 })).data.messages.some((m) => m.id === someId);
  s.check("inbox-cross-interface claims across MCP+REST: each id once; REST ack visible to MCP", pm.size === 50 && pd === 0 && !seenAck, `delivered ${pm.size}/50, dupes ${pd}`);
  return s;
}
