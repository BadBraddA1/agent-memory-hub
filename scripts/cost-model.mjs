// Cost ESTIMATE for the memory hub on Workers Paid. List prices as of 2026-12-06 (estimates, not a live quote) from:
//  https://developers.cloudflare.com/workers/platform/pricing/   https://developers.cloudflare.com/d1/platform/pricing/
//  https://developers.cloudflare.com/vectorize/platform/pricing/ https://developers.cloudflare.com/workers-ai/platform/pricing/
// Rows/op: bundled defaults from a local mixed-load run, overridden by results/concurrency.json when present
// (after `npm test`). CPU/request is ASSUMED (not measurable in Miniflare).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
const DEFAULT_ROWS = {
  write_note:   { samples: 13304, avg_rows_read: 8,      avg_rows_written: 10.9, avg_queries: 3 },
  send_message: { samples: 5706,  avg_rows_read: 12,     avg_rows_written: 11.9, avg_queries: 3 },
  inbox_claim:  { samples: 3472,  avg_rows_read: 26.1,   avg_rows_written: 3.2,  avg_queries: 3 },
  search_notes: { samples: 5124,  avg_rows_read: 15141.2, avg_rows_written: 0,    avg_queries: 2 },
  history:      { samples: 5278,  avg_rows_read: 101.6,  avg_rows_written: 0,    avg_queries: 2 },
  ack_message:  { samples: 1442,  avg_rows_read: 23.7,   avg_rows_written: 16.3, avg_queries: 3 },
};
const measuredPath = new URL("../results/concurrency.json", import.meta.url);
let m = DEFAULT_ROWS, source = "bundled defaults from a local mixed-load run (re-run npm test, then npm run cost, to use your latest numbers)";
if (existsSync(measuredPath)) {
  try {
    m = JSON.parse(readFileSync(measuredPath)).metrics.d1_rows_per_op;
    source = "results/concurrency.json from the last npm test run";
  } catch (e) {
    console.error("cost-model: could not read results/concurrency.json (" + e.message + "); using bundled defaults");
  }
}
console.error("cost-model: " + source);
const MIX = { write_note: .40, search_notes: .20, history: .15, send_message: .10, inbox_claim: .10, ack_message: .05 };
const CPU_MS = 10, REQ_PER_OP = 2;      // assumed: 10 ms CPU/op, 2 HTTP requests/op (MCP initialize amortised pessimistically)
const NOTE_BYTES = 1500, MONTHS = 12;    // stored bytes/note incl. FTS + activity + indexes (assumed), corpus age for steady state
const P = { base: 5, req: [10e6, 0.30 / 1e6], cpu: [30e6, 0.02 / 1e6], rr: [25e9, 0.001 / 1e6], rw: [50e6, 1.0 / 1e6], gb: [5, 0.75],
  vq: [50e6, 0.01 / 1e6], vs: [10e6, 0.05 / 100e6], neuronsFreePerDay: 10000, neuron: 0.011 / 1000, bgeNeuronsPerMTok: 6058 };
const over = ([inc, rate], x) => Math.max(0, x - inc) * rate;
function scenario(name, agents, opsPerDay, searchMatchFrac) {
  const ops = agents * opsPerDay * 30, notesMo = ops * MIX.write_note, corpus = notesMo * MONTHS;
  let rr = 0, rw = 0;
  for (const [op, f] of Object.entries(MIX)) {
    const n = ops * f, r = m[op];
    rr += n * (op === "search_notes" ? Math.max(50, corpus * 1.05 * searchMatchFrac) : r.avg_rows_read); // search reads ~= matching rows (measured 1.05x corpus when every note matched)
    rw += n * r.avg_rows_written;
  }
  const gb = corpus * NOTE_BYTES / 1e9;
  const c = { workers_base: P.base, requests: over(P.req, ops * REQ_PER_OP), cpu: over(P.cpu, ops * CPU_MS), d1_reads: over(P.rr, rr), d1_writes: over(P.rw, rw), d1_storage: over(P.gb, gb) };
  const dims = 768, vecQ = ops * MIX.search_notes;
  const vec = over(P.vq, (corpus + vecQ) * dims) + over(P.vs, corpus * dims);
  const neurons = (notesMo + vecQ) * 300 / 1e6 * P.bgeNeuronsPerMTok; // 300 tokens per note/query
  const ai = Math.max(0, neurons - P.neuronsFreePerDay * 30) * P.neuron;
  const core = Object.values(c).reduce((a, b) => a + b, 0);
  return { name, agents, opsPerDay, ops_month: ops, notes_month: notesMo, corpus_notes_at_month12: corpus, d1_rows_read: rr, d1_rows_written: rw, storage_gb: +gb.toFixed(2),
    breakdown_usd: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, +v.toFixed(2)])), core_usd: +core.toFixed(2), vectorize_plus_embeddings_usd: +(vec + ai).toFixed(2) };
}
const out = [
  scenario("small (15 agents x 200 ops/day, 2% search match)", 15, 200, 0.02),
  scenario("small worst case (every note matches every search)", 15, 200, 1),
  scenario("full (15 agents x 2000 ops/day, 2% search match)", 15, 2000, 0.02),
  scenario("full worst case (every note matches every search)", 15, 2000, 1),
];
const outDir = new URL("../results/", import.meta.url);
mkdirSync(outDir, { recursive: true });
writeFileSync(new URL("cost-model.json", outDir), JSON.stringify({ source, assumptions: { MIX, CPU_MS, REQ_PER_OP, NOTE_BYTES, MONTHS }, scenarios: out }, null, 1));
for (const s of out) console.log(s.name, "| ops/mo", s.ops_month, "| rows read", (s.d1_rows_read / 1e9).toFixed(2) + "B", "| written", (s.d1_rows_written / 1e6).toFixed(1) + "M", "| GB", s.storage_gb, "| core $" + s.core_usd, JSON.stringify(s.breakdown_usd), "| +vector $" + s.vectorize_plus_embeddings_usd);
