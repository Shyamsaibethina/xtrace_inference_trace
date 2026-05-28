import type { IncomingRequest, RequestRecord, SchedulerPolicy, RunResult } from "../types.js";
import { GPU_NAME } from "../config.js";
import { generateWorkload } from "./workload.js";
import { detectIncidents } from "./incidents.js";

// H100-class GPU model constants
const TOTAL_KV_PAGES = 2048;
const TOKENS_PER_KV_PAGE = 16;
const PREFILL_MS_PER_TOKEN = 0.04; // ~40us/token prefill on H100
const DECODE_MS_PER_TOKEN = 15; // ~15ms TPOT baseline
const MAX_BATCH_SIZE = 16;
const DECODE_BATCH_OVERHEAD_MS = 3; // per extra request in batch

// Prefix cache: tracks recently-seen prefix hashes
const prefixCache = new Set<string>();
const CACHE_SPEEDUP = 0.6; // prefill 40% faster on cache hit

function kvPagesForRequest(prompt_tokens: number, output_tokens: number): number {
  return Math.ceil((prompt_tokens + output_tokens) / TOKENS_PER_KV_PAGE);
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

interface QueueEntry {
  req: IncomingRequest;
  enqueued_ms: number;
}

export function simulate(
  policy: SchedulerPolicy,
  count: number,
  seed: number
): RunResult {
  const incoming = generateWorkload(count, seed);
  const results: RequestRecord[] = [];

  let kvPagesInUse = 0;
  let clock = 0;
  const queue: QueueEntry[] = [];
  // Active decode slots: requests currently generating tokens
  const activeDecodes: { rec: RequestRecord; finish_ms: number; kvPages: number }[] = [];

  let reqIdx = 0;

  // Main event loop
  while (reqIdx < incoming.length || queue.length > 0 || activeDecodes.length > 0) {
    // 1. Enqueue any arrived requests
    while (reqIdx < incoming.length && incoming[reqIdx].arrival_ms <= clock) {
      queue.push({ req: incoming[reqIdx], enqueued_ms: clock });
      reqIdx++;
    }

    // 2. Retire finished decodes
    const nowFinished = activeDecodes.filter((d) => d.finish_ms <= clock);
    for (const done of nowFinished) {
      kvPagesInUse -= done.kvPages;
      results.push(done.rec);
    }
    if (nowFinished.length > 0) {
      activeDecodes.splice(0, activeDecodes.length, ...activeDecodes.filter((d) => d.finish_ms > clock));
    }

    // 3. Schedule from queue: pick next request(s) to prefill
    if (queue.length > 0 && activeDecodes.length < MAX_BATCH_SIZE) {
      // Sort queue by policy
      if (policy === "shortest_prefill_first") {
        queue.sort((a, b) => a.req.prompt_tokens - b.req.prompt_tokens);
      }
      // fifo and continuous_batching use arrival order (already ordered)

      // For continuous_batching, delay new prefills if decode batch is large
      const prefillBlocked =
        policy === "continuous_batching" && activeDecodes.length >= MAX_BATCH_SIZE * 0.5;

      if (!prefillBlocked) {
        const slotsAvailable = MAX_BATCH_SIZE - activeDecodes.length;
        const toSchedule = Math.min(slotsAvailable, queue.length);

        for (let i = 0; i < toSchedule; i++) {
          const entry = queue.shift()!;
          const req = entry.req;

          const kvPages = kvPagesForRequest(req.prompt_tokens, req.output_tokens);
          const kvUtilAfter = ((kvPagesInUse + kvPages) / TOTAL_KV_PAGES) * 100;

          // OOM check
          if (kvPagesInUse + kvPages > TOTAL_KV_PAGES) {
            // Evict or OOM
            const evicted = kvPagesInUse + kvPages > TOTAL_KV_PAGES * 1.1;
            const rec: RequestRecord = {
              request_id: req.request_id,
              arrival_ms: req.arrival_ms,
              prompt_tokens: req.prompt_tokens,
              output_tokens: 0,
              prefix_hash: req.prefix_hash,
              queue_wait_ms: clock - entry.enqueued_ms,
              prefill_ms: 0,
              decode_ms: 0,
              ttft_ms: clock - entry.enqueued_ms,
              tpot_ms: 0,
              kv_pages_used: kvPages,
              kv_util_pct: Math.round(kvUtilAfter),
              batch_size: activeDecodes.length + 1,
              batch_peers: activeDecodes.map((d) => d.rec.request_id),
              cache_hit: false,
              oom: true,
              evicted,
              start_ms: clock,
              end_ms: clock,
              policy,
              gpu: GPU_NAME,
              notes: evicted
                ? `Evicted: KV usage would exceed ${Math.round(kvUtilAfter)}%`
                : `OOM: KV pages needed ${kvPages}, available ${TOTAL_KV_PAGES - kvPagesInUse}`,
            };
            results.push(rec);
            continue;
          }

          // Prefix cache check
          const cacheHit = prefixCache.has(req.prefix_hash);
          prefixCache.add(req.prefix_hash);

          const prefillBase = req.prompt_tokens * PREFILL_MS_PER_TOKEN;
          const prefill_ms = Math.round(cacheHit ? prefillBase * CACHE_SPEEDUP : prefillBase);

          const queueWait = clock - entry.enqueued_ms;

          // Decode: TPOT scales slightly with batch size
          const batchSize = activeDecodes.length + 1;
          const tpot_ms = Math.round(
            DECODE_MS_PER_TOKEN + (batchSize - 1) * DECODE_BATCH_OVERHEAD_MS
          );
          const decode_ms = tpot_ms * req.output_tokens;

          const ttft_ms = queueWait + prefill_ms;

          kvPagesInUse += kvPages;

          const batchPeers = activeDecodes.map((d) => d.rec.request_id);
          const longPeers = batchPeers.filter((id) => {
            const peer = activeDecodes.find((d) => d.rec.request_id === id);
            return peer && peer.rec.prompt_tokens > 8000;
          });

          let notes = `Batched with ${batchSize - 1} other requests`;
          if (queueWait > prefill_ms && queueWait > 200) {
            notes = `High queue wait (${queueWait}ms) behind ${longPeers.length} long-context requests`;
          }
          if (cacheHit) notes += "; prefix cache hit";

          const rec: RequestRecord = {
            request_id: req.request_id,
            arrival_ms: req.arrival_ms,
            prompt_tokens: req.prompt_tokens,
            output_tokens: req.output_tokens,
            prefix_hash: req.prefix_hash,
            queue_wait_ms: queueWait,
            prefill_ms,
            decode_ms,
            ttft_ms,
            tpot_ms,
            kv_pages_used: kvPages,
            kv_util_pct: Math.round((kvPagesInUse / TOTAL_KV_PAGES) * 100),
            batch_size: batchSize,
            batch_peers: batchPeers,
            cache_hit: cacheHit,
            oom: false,
            evicted: false,
            start_ms: clock,
            end_ms: clock + prefill_ms + decode_ms,
            policy,
            gpu: GPU_NAME,
            notes,
          };

          activeDecodes.push({
            rec,
            finish_ms: clock + prefill_ms + decode_ms,
            kvPages,
          });
        }
      }
    }

    // 4. Advance clock to next meaningful event
    const nextEvents: number[] = [];
    if (reqIdx < incoming.length) nextEvents.push(incoming[reqIdx].arrival_ms);
    if (activeDecodes.length > 0) nextEvents.push(Math.min(...activeDecodes.map((d) => d.finish_ms)));
    if (nextEvents.length === 0) break;

    const nextTick = Math.min(...nextEvents);
    if (nextTick <= clock) {
      clock++;
    } else {
      clock = nextTick;
    }
  }

  // Sort results by request_id for consistency
  results.sort((a, b) => {
    const ai = parseInt(a.request_id.split("_")[1]);
    const bi = parseInt(b.request_id.split("_")[1]);
    return ai - bi;
  });

  const ttfts = results.filter((r) => !r.oom).map((r) => r.ttft_ms);
  const tpots = results.filter((r) => !r.oom && r.tpot_ms > 0).map((r) => r.tpot_ms);
  const totalTime = Math.max(...results.map((r) => r.end_ms)) - Math.min(...results.map((r) => r.arrival_ms));

  const run_id = `run_${policy}_s${seed}_n${count}`;

  const incidents = detectIncidents(results, run_id);

  return {
    run_id,
    policy,
    seed,
    requests: results,
    incidents,
    stats: {
      total_requests: results.length,
      p50_ttft_ms: percentile(ttfts, 50),
      p99_ttft_ms: percentile(ttfts, 99),
      avg_tpot_ms: tpots.length > 0 ? Math.round(tpots.reduce((a, b) => a + b, 0) / tpots.length) : 0,
      throughput_rps: totalTime > 0 ? Math.round((results.length / (totalTime / 1000)) * 100) / 100 : 0,
      oom_count: results.filter((r) => r.oom).length,
      eviction_count: results.filter((r) => r.evicted).length,
    },
  };
}
