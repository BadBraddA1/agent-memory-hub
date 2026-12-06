// History: timeline, time windows, topic filter, tie order, cap, full-text search, and reserved-action rejection.
import { call, rest, op, suite, sleep } from "../lib.mjs";
export default async function ({ C, one, sql }) {
  const s = suite("history");
  const T = C.T;
  const X = "deploy-x";
  const written = [];
  const w = async (who, body, topic = "Deploy-X ") => { const r = await call(T[who], "write_note", { topic, body }); written.push(r.data); return r; };
  await w("agent-12", "kickoff deploy plan");
  await call(T["agent-12"], "write_note", { topic: "other-topic", body: "unrelated deploy note" });
  await sleep(1100);
  const t1 = new Date().toISOString();
  const mid = await w("agent-13", "deploying build 42");
  await call(T["agent-14"], "log_activity", { action: "deploy", topic: "DEPLOY-X", detail: "worker version abc" });
  await w("agent-14", "QA passed");
  await sleep(1100);
  const t2 = new Date().toISOString();
  await w("agent-12", "closed out");

  for (const via of ["mcp", "rest"]) {
    const r = await op(via, T["agent-15"], "history", { topic: X });
    const ev = r.data.events;
    const notes = ev.filter((e) => e.type === "note");
    const d1n = one(`SELECT COUNT(*) c FROM notes WHERE topic='${X}'`).c;
    s.check(`history-timeline all notes + agent activity for topic, nothing else (${via})`, notes.length === d1n && d1n === 4 && ev.some((e) => e.type === "activity" && e.action === "deploy") && !ev.some((e) => /unrelated/.test(e.untrusted_content ?? "")),
      `${notes.length} notes (D1 ${d1n}), ${ev.length - notes.length} activity`);
    const ts = ev.map((e) => Date.parse(e.created_at));
    s.check(`history-timeline chronological, notes in write order (${via})`, ts.every((t, i) => !i || t >= ts[i - 1]) && notes.map((n) => n.id).join() === written.map((n) => n.id).join());
  }
  s.check("history-topic topic normalization ('Deploy-X ' written, 'deploy-x' queried)", written.every((x) => x.topic === X));
  let r = await call(T["agent-15"], "history", { topic: X, since: t1, until: t2 });
  s.check("history-window since+until window", r.data.events.length === 3, `${r.data.events.length} events (expect 3)`);
  r = await call(T["agent-15"], "history", { topic: X, since: mid.data.created_at, until: mid.data.created_at });
  s.check("history-window inclusive bounds (since=until=exact created_at returns that note)", r.data.events.some((e) => e.id === mid.data.id), `${r.data.events.length} events`);
  r = await rest(T["agent-15"], "GET", "/v1/history?topic=deploy-x&since=yesterday-ish");
  s.check("history-window bad timestamp → clear 422 error, not empty results", r.status === 422 && /bad timestamp/.test(r.error), `${r.status} ${r.error}`);

  // history-tie-order ties: 20 parallel writes (many share a millisecond) → deterministic order across repeated queries
  await Promise.all(Array.from({ length: 20 }, (_, i) => call(T[`agent-${String(16 + (i % 5)).padStart(2, "0")}`], "write_note", { topic: "ties", body: `tie ${i}` })));
  const q1 = (await call(T["agent-15"], "history", { topic: "ties" })).data.events.map((e) => e.id).join();
  const q2 = (await rest(T["agent-15"], "GET", "/v1/history?topic=ties")).data.events.map((e) => e.id).join();
  const distinctMs = one("SELECT COUNT(DISTINCT created_at) d FROM notes WHERE topic='ties'").d;
  s.check("history-tie-order timestamp ties ordered deterministically (created_at, type, id)", q1 === q2, `20 writes landed in ${distinctMs} distinct ms; same order on MCP and REST`);

  // history-cap limit: 520 events → capped at 500 oldest-first, truncated flag
  const now = Date.now();
  const vals = Array.from({ length: 520 }, (_, i) => `('agent-20','agent-20','verified','bulk','b${i}',${now + i})`).join(",");
  sql(`INSERT INTO notes (agent_id, principal_id, identity, topic, body, created_at) VALUES ${vals}`);
  r = await call(T["agent-15"], "history", { topic: "bulk", limit: 500 });
  s.check("history-cap >500 events capped at 500, oldest first, truncated=true", r.data.count === 500 && r.data.events[0].untrusted_content === "b0" && r.data.truncated === true, `count ${r.data.count}`);
  r = await call(T["agent-15"], "history", { topic: "bulk", limit: 501 });
  s.check("history-cap limit > 500 rejected by schema", !r.ok);

  // history-search FTS
  r = await call(T["agent-15"], "search_notes", { query: "deploy" });
  s.check("history-search stemming: 'deploy' matches 'deploying'", r.data.results.some((x) => /deploying/i.test(x.untrusted_snippet)), `${r.data.count} hits`);
  r = await rest(T["agent-15"], "GET", "/v1/notes/search?q=deploy&topic=deploy-x");
  s.check("history-search topic filter (REST) — FTS indexes body+topic+tags, so all 4 'deploy-x' notes match 'deploy'", r.data.count === 4 && r.data.results.every((x) => x.topic === "deploy-x"), `${r.data.count} hits`);
  r = await call(T["agent-15"], "search_notes", { query: "build 42" });
  s.check("history-search multi-term query, bm25 ranked", r.data.count >= 1 && r.data.results[0].untrusted_snippet.includes("[build]"), r.data.results[0]?.untrusted_snippet);

  // history-fts-safety FTS injection
  const nasty = [`"`, `*`, `NEAR(deploy build)`, `deploy OR 1=1`, `-deploy`, `(deploy`, `deploy" OR "x`, Array.from({ length: 20 }, (_, i) => `t${i}`).join(" ")];
  let okN = 0;
  for (const q of nasty) { const a = await call(T["agent-15"], "search_notes", { query: q }); const b = await rest(T["agent-15"], "GET", "/v1/notes/search?q=" + encodeURIComponent(q)); if (a.ok && b.ok) okN++; }
  s.check("history-fts-safety FTS syntax chars / 20-term query never error (treated as literal terms, >16 dropped)", okN === nasty.length, `${okN}/${nasty.length} on both interfaces`);

  // reserved-actions / reserved-action-rejected: reserved action names rejected; agent entries visible with kind=agent
  let rej = 0;
  for (const a of ["write_note", "send_message", "ack_message", "auth_fail", "revoke_agent", "rotate_token", "WRITE_NOTE"]) {
    const x = await op(rej % 2 ? "rest" : "mcp", T["agent-15"], "log_activity", { action: a, topic: X }); if (!x.ok && x.code === "invalid_input") rej++;
  }
  s.check("reserved-actions log_activity rejects server-reserved action names (both interfaces)", rej === 7, `${rej}/7 rejected`);
  r = await call(T["agent-15"], "history", { topic: X });
  const act = r.data.events.filter((e) => e.type === "activity");
  s.check("reserved-actions history separates by kind: agent-authored entries carry kind=agent", act.length >= 1 && act.every((e) => e.kind === "agent"), JSON.stringify(act.map((e) => [e.action, e.kind])));
  const sk = sql("SELECT kind, action, COUNT(*) c FROM activity GROUP BY 1, 2 ORDER BY 1, 2");
  s.check("reserved-actions server events (write_note/send_message/ack) stored with kind=server only", sk.filter((x) => ["write_note", "send_message", "ack_message"].includes(x.action)).every((x) => x.kind === "server"), JSON.stringify(sk));
  return s;
}
