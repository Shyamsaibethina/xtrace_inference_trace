import * as fs from "fs";
import * as path from "path";
import type { RequestRecord } from "../types.js";

export type NodeKind = "symptom" | "mechanism" | "condition" | "trigger";

export interface CausalNode {
  id: string;
  label: string;
  kind: NodeKind;
  detail: string;
}

export interface CausalEdge {
  from: string;
  to: string;
  label: string;
}

export interface CausalGraph {
  runId: string;
  focus?: string;
  nodes: CausalNode[];
  edges: CausalEdge[];
}

// Thresholds for causal attribution
const LONG_PROMPT = 8192; // "long-context" request
const BIG_PREFILL_PEER = 4096; // peer big enough to delay others during prefill
const DENSE_BATCH = 8; // decode batch considered dense
const KV_PRESSURE = 85; // % KV utilization considered pressure
const BURST_WINDOW_MS = 2000; // window to count a long-context burst

export function loadRun(runId: string): RequestRecord[] {
  const file = path.resolve("runs", `${runId}.jsonl`);
  if (!fs.existsSync(file)) {
    throw new Error(`Run data not found: ${file}. Run a workload first.`);
  }
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as RequestRecord);
}

export function resolveRunId(arg: string): string {
  const runsDir = path.resolve("runs");
  const files = fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : [];
  const ids = files.filter((f) => f.endsWith(".jsonl")).map((f) => f.replace(".jsonl", ""));

  // Exact match
  if (ids.includes(arg)) return arg;

  // Policy-name match: pick the largest run for that policy
  const policy = arg.replace(/-/g, "_");
  const matches = ids
    .filter((id) => id.startsWith(`run_${policy}_`))
    .sort((a, b) => b.length - a.length);
  if (matches.length > 0) return matches[0];

  throw new Error(`No run found for "${arg}". Available: ${ids.join(", ") || "none"}`);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

/**
 * Builds a temporal causal graph linking observed symptoms back to shared root
 * causes. Every node/edge is backed by trace evidence (peer ids, metrics).
 * Shared roots (long-context burst, batch policy) make this a DAG, not a tree.
 */
export function buildCausalGraph(
  records: RequestRecord[],
  runId: string,
  opts: { focusRequest?: string; maxSymptoms?: number } = {}
): CausalGraph {
  const byId = new Map(records.map((r) => [r.request_id, r]));
  const nodes = new Map<string, CausalNode>();
  const edges: CausalEdge[] = [];
  const edgeSeen = new Set<string>();
  const policy = records[0]?.policy ?? "unknown";

  const addNode = (n: CausalNode) => {
    if (!nodes.has(n.id)) nodes.set(n.id, n);
  };
  const addEdge = (from: string, to: string, label: string) => {
    const key = `${from}->${to}`;
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    edges.push({ from, to, label });
  };

  // Shared root nodes
  const policyNodeId = "trigger_policy";
  addNode({
    id: policyNodeId,
    kind: "trigger",
    label: `Batch formation policy: ${policy}`,
    detail: `Scheduling policy in effect for this run: ${policy}.`,
  });

  // Count long-context bursts: a burst is a window where >=2 long-context
  // requests arrive close together. We attribute a request to a burst node.
  const longArrivals = records
    .filter((r) => r.prompt_tokens >= LONG_PROMPT)
    .sort((a, b) => a.arrival_ms - b.arrival_ms);

  function burstNodeFor(t: number): string | null {
    const inWindow = longArrivals.filter(
      (r) => Math.abs(r.arrival_ms - t) <= BURST_WINDOW_MS
    );
    if (inWindow.length < 2) return null;
    const start = Math.min(...inWindow.map((r) => r.arrival_ms));
    const id = `trigger_burst_${Math.round(start / BURST_WINDOW_MS)}`;
    addNode({
      id,
      kind: "trigger",
      label: `Long-context burst (${inWindow.length} reqs >=${LONG_PROMPT >> 10}k)`,
      detail: `${inWindow.length} long-context requests arrived within ${BURST_WINDOW_MS}ms near t=${start}ms: ${inWindow
        .map((r) => `${r.request_id}(${r.prompt_tokens}tok)`)
        .join(", ")}.`,
    });
    addEdge(id, policyNodeId, "admitted under");
    return id;
  }

  // Determine symptom set
  const valid = records.filter((r) => !r.oom && !r.evicted);
  const p90 = percentile(valid.map((r) => r.ttft_ms), 90);

  const oomReqs = records.filter((r) => r.oom || r.evicted);
  const slowReqs = valid
    .filter((r) => r.ttft_ms >= p90 && r.queue_wait_ms > r.prefill_ms)
    .sort((a, b) => b.ttft_ms - a.ttft_ms);

  let symptoms: RequestRecord[];
  if (opts.focusRequest) {
    const f = byId.get(opts.focusRequest);
    if (!f) throw new Error(`Request ${opts.focusRequest} not found in ${runId}`);
    symptoms = [f];
  } else {
    const max = opts.maxSymptoms ?? 8;
    symptoms = [...oomReqs.slice(0, max), ...slowReqs.slice(0, max)];
  }

  for (const r of symptoms) {
    // --- OOM / eviction lineage ---
    if (r.oom || r.evicted) {
      const symId = `sym_oom_${r.request_id}`;
      addNode({
        id: symId,
        kind: "symptom",
        label: `${r.evicted ? "Evicted" : "OOM"}: ${r.request_id}`,
        detail: `${r.request_id} needed ${r.kv_pages_used} KV pages; KV utilization would reach ${r.kv_util_pct}%. Prompt=${r.prompt_tokens} tokens.`,
      });

      const kvId = `mech_kv_exhaustion`;
      addNode({
        id: kvId,
        kind: "mechanism",
        label: "KV cache exhaustion",
        detail: `Aggregate KV demand exceeded capacity (per-request util up to ${r.kv_util_pct}%).`,
      });
      addEdge(symId, kvId, `kv_util ${r.kv_util_pct}%`);

      // concurrent big-prompt peers holding pages
      const bigPeers = (r.batch_peers || [])
        .map((id) => byId.get(id))
        .filter((p): p is RequestRecord => !!p && p.prompt_tokens >= BIG_PREFILL_PEER);
      const condId = `cond_concurrent_big_${r.request_id}`;
      if (bigPeers.length > 0) {
        addNode({
          id: condId,
          kind: "condition",
          label: `Concurrent large prompts (${bigPeers.length})`,
          detail: `Active peers holding KV pages: ${bigPeers
            .map((p) => `${p.request_id}(${p.prompt_tokens}tok)`)
            .join(", ")}.`,
        });
        addEdge(kvId, condId, "pages held by");
      }

      const burstId = burstNodeFor(r.arrival_ms);
      if (burstId) {
        addEdge(bigPeers.length > 0 ? condId : kvId, burstId, "during burst");
      } else {
        addEdge(kvId, policyNodeId, "under policy");
      }
      continue;
    }

    // --- TTFT spike lineage ---
    const symId = `sym_ttft_${r.request_id}`;
    addNode({
      id: symId,
      kind: "symptom",
      label: `TTFT spike: ${r.request_id} (${r.ttft_ms}ms)`,
      detail: `${r.request_id} TTFT=${r.ttft_ms}ms (queue ${r.queue_wait_ms}ms + prefill ${r.prefill_ms}ms). Prompt=${r.prompt_tokens} tokens, batch_size=${r.batch_size}, KV ${r.kv_util_pct}%.`,
    });

    const queueId = `mech_queue_${r.request_id}`;
    addNode({
      id: queueId,
      kind: "mechanism",
      label: `Queue buildup (${r.queue_wait_ms}ms)`,
      detail: `Queue wait of ${r.queue_wait_ms}ms dominated TTFT (prefill was only ${r.prefill_ms}ms).`,
    });
    addEdge(symId, queueId, `queue ${r.queue_wait_ms}ms`);

    // condition A: long-prefill peers ahead
    const longPeers = (r.batch_peers || [])
      .map((id) => byId.get(id))
      .filter((p): p is RequestRecord => !!p && p.prompt_tokens >= BIG_PREFILL_PEER);
    let linkedToBurstFrom: string = queueId;
    if (longPeers.length > 0) {
      const condId = `cond_longpeers_${r.request_id}`;
      addNode({
        id: condId,
        kind: "condition",
        label: `Long-prefill peers ahead (${longPeers.length})`,
        detail: `Blocked behind: ${longPeers
          .map((p) => `${p.request_id}(${p.prompt_tokens}tok, prefill ${p.prefill_ms}ms)`)
          .join(", ")}.`,
      });
      addEdge(queueId, condId, `blocked by ${longPeers.length}`);
      linkedToBurstFrom = condId;
    }

    // condition B: dense decode batch (continuous batching signature)
    if (r.batch_size >= DENSE_BATCH) {
      const denseId = `cond_dense_batch`;
      addNode({
        id: denseId,
        kind: "condition",
        label: "Dense decode batch",
        detail: `Decode batches ran dense (batch_size>=${DENSE_BATCH}), delaying admission of new prefills.`,
      });
      addEdge(queueId, denseId, `batch_size ${r.batch_size}`);
      addEdge(denseId, policyNodeId, "caused by");
    }

    // condition C: KV pressure also implicated
    if (r.kv_util_pct >= KV_PRESSURE) {
      const kvId = `mech_kv_exhaustion`;
      addNode({
        id: kvId,
        kind: "mechanism",
        label: "KV cache exhaustion",
        detail: `KV utilization at ${r.kv_util_pct}% constrained scheduling headroom.`,
      });
      addEdge(symId, kvId, `kv_util ${r.kv_util_pct}%`);
    }

    const burstId = burstNodeFor(r.arrival_ms);
    if (burstId) {
      addEdge(linkedToBurstFrom, burstId, "during burst");
    } else {
      addEdge(linkedToBurstFrom, policyNodeId, "under policy");
    }
  }

  return {
    runId,
    focus: opts.focusRequest,
    nodes: [...nodes.values()],
    edges,
  };
}
