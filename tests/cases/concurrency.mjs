// Concurrency: write storms, idempotent retries, message fan-in, mixed load, and mixed-interface claims (half the agents on MCP, half on REST). Runs against the `loadtest` env
// (same code, rate limiter raised so we measure D1/Worker behavior, not the limiter).
import { op, suite, lat, r1 } from "../lib.mjs";
const ag = (i) => `agent-${String(i + 1).padStart(2, "0")}`;
const errKey = (r) => (r.ok ? null : `${r.status}:${r.code ?? "?"}${/busy|SQLITE_BUSY/i.test(r.error ?? "") ? ":SQLITE_BUSY" : ""}`);
import { settled } from "../harness.mjs";
export default async function ({ C, one, sql }, { mixSeconds = 60 } = {}) {
  const s = suite("concurrency");
  const T = C.T;
  const via = (i) => (i % 2 ? "rest" : "mcp");
  const rowsPerOp = {};
  const meter = (name, r) => { if (!r.ok || !r.data?.d1) return; const m = (rowsPerOp[name] ??= { n: 0, rows_read: 0, rows_written: 0, queries: 0 }); m.n++; m.rows_read += r.data.d1.rows_read; m.rows_written += r.data.d1.rows_written; m.queries += r.data.d1.queries; };
  const tally = (rs) => { const e = {}; for (const r of rs) { const k = errKey(r); if (k) e[k] = (e[k] ?? 0) + 1; } return e; };

  for (const N of [10, 50]) {
    // write-storm write storm (+mixed-interface-load, +concurrent-search)
    const topic = `load-test-${N}`;
    const t0 = performance.now();
    const c1 = await Promise.all(Array.from({ length: N * 20 }, (_, k) => { const i = k % N, n = Math.floor(k / N); return op(via(i), T[ag(i)], "write_note", { topic, body: `${ag(i)}-${n}` }).then((r) => (meter("write_note", r), r)); }));
    const wall = performance.now() - t0;
    const okN = c1.filter((r) => r.ok).length;
    await settled(`SELECT COUNT(*) c FROM activity`);
    const d = one(`SELECT COUNT(*) n, COUNT(DISTINCT body) u, SUM(substr(body, 1, 8) = agent_id) attr FROM notes WHERE topic='${topic}'`);
    const act = one(`SELECT COUNT(*) a, SUM(n.id IS NOT NULL AND n.agent_id = x.agent_id) good FROM activity x LEFT JOIN notes n ON 'note:' || n.id = x.ref WHERE x.action='write_note' AND x.topic='${topic}'`);
    const fts = one(`SELECT COUNT(*) f FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid WHERE n.topic='${topic}'`).f;
    const ids = c1.filter((r) => r.ok).map((r) => r.data.id);
    const lost = ids.length - one(`SELECT COUNT(*) c FROM notes WHERE id IN (${ids.join(",") || 0})`).c; // every acknowledged id must exist
    s.check(`write-storm write storm N=${N} (${N}×20 parallel, half MCP/half REST)`,
      okN === N * 20 && d.n === N * 20 && d.u === N * 20 && d.attr === N * 20 && act.a === N * 20 && act.good === N * 20 && fts === N * 20 && lost === 0,
      `attempted ${N * 20}, succeeded ${okN}, D1 rows ${d.n} (unique ${d.u}, attributed ${d.attr}), activity ${act.a} (ref→own note ${act.good}), FTS ${fts}, lost ${lost}`,
      { N, attempted: N * 20, succeeded: okN, d1_rows: d.n, duplicates: d.n - d.u, lost_writes: N * 20 - d.n, errors: tally(c1), latency_ms: lat(c1.map((r) => r.ms)), wall_ms: r1(wall), writes_per_s: r1((okN / wall) * 1000) });

    // idempotent-storm idempotent retry storm
    const c2 = await Promise.all(Array.from({ length: N * 5 }, (_, k) => { const i = k % N; return op(via(k), T[ag(i)], "write_note", { topic: `c2-${N}`, body: "retry", idempotency_key: `c2-${N}-${ag(i)}` }); }));
    await settled(`SELECT COUNT(*) c FROM activity`);
    const per = sql(`SELECT agent_id, COUNT(*) c FROM notes WHERE topic='c2-${N}' GROUP BY 1`);
    const actC2 = one(`SELECT COUNT(*) c FROM activity WHERE action='write_note' AND topic='c2-${N}'`).c;
    const byAgent = {}; for (let k = 0; k < c2.length; k++) (byAgent[ag(k % N)] ??= []).push(c2[k]);
    const sameIds = Object.values(byAgent).every((rs) => rs.every((r) => r.ok && r.data.id === rs[0].data.id) && rs.filter((r) => r.data.deduplicated).length === 4);
    s.check(`idempotent-storm idempotent retry storm N=${N} (5 parallel same-key writes per agent)`, per.length === N && per.every((x) => x.c === 1) && actC2 === N && sameIds,
      `${per.length} agents × 1 row, ${actC2} activity rows, 4/5 deduplicated with same id: ${sameIds}`, { N, attempted: N * 5, rows: per.reduce((a, x) => a + x.c, 0), errors: tally(c2), latency_ms: lat(c2.map((r) => r.ms)) });

    // message-fan-in message fan-in (+concurrent-search) then parallel mixed-interface claim (inbox-claim-once/mixed-interface-load)
    const R = N === 10 ? "laptop-03" : "laptop-02";
    const c3 = await Promise.all(Array.from({ length: N * 10 }, (_, k) => { const i = k % N; return op(via(i), T[ag(i)], "send_message", { to: R, body: `c3-${N}-${ag(i)}-${Math.floor(k / N)}` }).then((r) => (meter("send_message", r), r)); }));
    await settled(`SELECT COUNT(*) c FROM activity`);
    const m = one(`SELECT COUNT(*) c, SUM(substr(body, length('c3-${N}-') + 1, 8) = from_agent) attr FROM messages WHERE to_agent='${R}' AND body LIKE 'c3-${N}-%'`);
    const mact = one(`SELECT COUNT(*) a, SUM(m.id IS NOT NULL AND m.from_agent = x.agent_id) good FROM activity x LEFT JOIN messages m ON 'msg:' || m.id = x.ref WHERE x.action='send_message' AND x.detail='to ${R}' AND x.agent_id LIKE 'agent-%'`); // scope to this case's senders
    s.check(`message-fan-in fan-in N=${N} (${N}×10 messages → ${R})`, m.c === N * 10 && m.attr === N * 10 && mact.a === N * 10 && mact.good === N * 10,
      `attempted ${N * 10}, succeeded ${c3.filter((r) => r.ok).length}, D1 rows ${m.c}, correct from_agent ${m.attr}, activity ref→own msg ${mact.good}`,
      { N, attempted: N * 10, succeeded: c3.filter((r) => r.ok).length, d1_rows: m.c, errors: tally(c3), latency_ms: lat(c3.map((r) => r.ms)) });
    const seen = new Map(); let rounds = 0; const claims = [];
    while (rounds++ < 100) {
      const ps = await Promise.all(Array.from({ length: 10 }, (_, i) => op(via(i), T[R], "inbox", { unread_only: true, limit: 25 }).then((r) => (meter("inbox_claim", r), r))));
      claims.push(...ps); let got = 0;
      for (const p of ps) for (const x of p.data?.messages ?? []) { seen.set(x.id, (seen.get(x.id) ?? 0) + 1); got++; }
      if (!got) break;
    }
    const dupes = [...seen.values()].filter((c) => c > 1).length;
    s.check(`inbox-claim-once/mixed-interface-load N=${N}: 10 parallel claimers (MCP+REST) drain ${N * 10} messages, each delivered once`, seen.size === N * 10 && dupes === 0, `delivered ${seen.size}/${N * 10}, duplicates ${dupes}`,
      { claims: claims.length, errors: tally(claims), latency_ms: lat(claims.map((r) => r.ms)) });
  }

  // mixed-load mixed load, 60 s at N=10 and N=50
  for (const N of [10, 50]) {
    const log = { notes: [], msgs: [] };
    const res = {}; const all = [];
    const pending = Object.fromEntries(Array.from({ length: N }, (_, i) => [ag(i), []]));
    const end = Date.now() + mixSeconds * 1000;
    const tag = `c4-${N}-${Date.now().toString(36)}`;
    const loop = async (i) => {
      const me = ag(i), v = via(i); let n = 0;
      while (Date.now() < end) {
        const x = Math.random(); let name, args;
        if (x < 0.35) { name = "write_note"; args = { topic: tag, body: `${tag} ${me} ${n++} deploy status ok`, idempotency_key: `${tag}-${me}-${n}` }; }
        else if (x < 0.50) { name = "search_notes"; args = { query: "deploy status", topic: tag, limit: 10 }; }
        else if (x < 0.65) { name = "history"; args = { topic: tag, limit: 50 }; }
        else if (x < 0.80) { name = "send_message"; args = { to: ag((i + 1 + Math.floor(Math.random() * (N - 1))) % N), body: `${tag} msg ${me} ${n++}`, idempotency_key: `${tag}-${me}-m${n}` }; }
        else if (x < 0.90) { name = "inbox"; args = { unread_only: true, limit: 10 }; }
        else { if (!pending[me].length) continue; name = "ack_message"; args = { ids: pending[me].splice(0, 50) }; }
        const r = await op(v, T[me], name, args);
        meter(name === "inbox" ? "inbox_claim" : name, r);
        (res[name] ??= []).push(r); all.push(r);
        if (r.ok && name === "write_note") log.notes.push(r.data.id);
        if (r.ok && name === "send_message") log.msgs.push(r.data.id);
        if (r.ok && name === "inbox") pending[me].push(...r.data.messages.map((m) => m.id));
      }
    };
    const t0 = performance.now();
    await Promise.all(Array.from({ length: N }, (_, i) => loop(i)));
    const wall = (performance.now() - t0) / 1000;
    await settled(`SELECT COUNT(*) c FROM activity`);
    const dn = one(`SELECT COUNT(*) c FROM notes WHERE topic='${tag}'`).c;
    const dm = one(`SELECT COUNT(*) c FROM messages WHERE body LIKE '${tag} msg %'`).c;
    const uniqLogN = new Set(log.notes).size, uniqLogM = new Set(log.msgs).size;
    const errs = tally(all);
    const nonRetryable = all.filter((r) => !r.ok && !(r.status === 503 || r.status === 429)).length;
    const perOp = Object.fromEntries(Object.entries(res).map(([k, rs]) => [k, { ...lat(rs.map((r) => r.ms)), ok: rs.filter((r) => r.ok).length, err: rs.filter((r) => !r.ok).length }]));
    s.check(`mixed-load mixed load N=${N}, ${mixSeconds}s (half MCP/half REST)`, nonRetryable === 0 && dn === uniqLogN && dm === uniqLogM,
      `${all.length} ops (${r1(all.length / wall)}/s), errors ${JSON.stringify(errs)}; notes D1 ${dn} = client log ${uniqLogN}; messages D1 ${dm} = client log ${uniqLogM}`,
      { N, seconds: r1(wall), ops: all.length, ops_per_s: r1(all.length / wall), succeeded: all.filter((r) => r.ok).length, errors: errs, notes_d1: dn, notes_client: uniqLogN, msgs_d1: dm, msgs_client: uniqLogM, per_op_latency_ms: perOp, overall_latency_ms: lat(all.map((r) => r.ms)) });
  }
  s.metrics.d1_rows_per_op = Object.fromEntries(Object.entries(rowsPerOp).map(([k, m]) => [k, { samples: m.n, avg_rows_read: r1(m.rows_read / m.n), avg_rows_written: r1(m.rows_written / m.n), avg_queries: r1(m.queries / m.n) }]));
  s.metrics.table_sizes_at_end = one("SELECT (SELECT COUNT(*) FROM notes) notes, (SELECT COUNT(*) FROM messages) messages, (SELECT COUNT(*) FROM activity) activity");
  return s;
}
