import { memory, USER_ID } from "../config.js";
import type { RequestRecord, Incident, RunResult } from "../types.js";
import * as fs from "fs";
import * as path from "path";

const CONCURRENCY = 5;
const INGEST_TIMEOUT_MS = 60_000;

async function pMap<T, R>(items: T[], fn: (item: T) => Promise<R>, concurrency: number): Promise<R[]> {
  const results: R[] = [];
  let idx = 0;

  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

function requestToMessage(r: RequestRecord): string {
  if (r.oom) {
    return `Request ${r.request_id} hit OOM. KV pages needed: ${r.kv_pages_used}, KV utilization would have been ${r.kv_util_pct}%. ${r.evicted ? "Request was evicted." : "Request failed."} Prompt had ${r.prompt_tokens} tokens.`;
  }

  const parts = [`Request ${r.request_id} completed with TTFT ${r.ttft_ms}ms.`];

  if (r.queue_wait_ms > r.prefill_ms) {
    parts.push(`Queue wait was ${r.queue_wait_ms}ms (dominant), prefill was ${r.prefill_ms}ms.`);
  } else {
    parts.push(`Prefill took ${r.prefill_ms}ms, queue wait was ${r.queue_wait_ms}ms.`);
  }

  parts.push(`Prompt: ${r.prompt_tokens} tokens, output: ${r.output_tokens} tokens, TPOT: ${r.tpot_ms}ms.`);
  parts.push(`Batch size: ${r.batch_size}, KV utilization: ${r.kv_util_pct}%.`);

  if (r.cache_hit) parts.push("Prefix cache hit.");
  if (r.kv_util_pct >= 85) parts.push("High memory pressure during this request.");

  return parts.join(" ");
}

function requestMetadata(r: RequestRecord, runId: string) {
  return {
    mem_type: "request_summary",
    run_id: runId,
    policy: r.policy,
    request_id: r.request_id,
    prompt_tokens: r.prompt_tokens,
    output_tokens: r.output_tokens,
    ttft_ms: r.ttft_ms,
    tpot_ms: r.tpot_ms,
    queue_wait_ms: r.queue_wait_ms,
    prefill_ms: r.prefill_ms,
    decode_ms: r.decode_ms,
    kv_pages_used: r.kv_pages_used,
    kv_util_pct: r.kv_util_pct,
    batch_size: r.batch_size,
    cache_hit: r.cache_hit,
    oom: r.oom,
    evicted: r.evicted,
    gpu: r.gpu,
  };
}

function incidentToMessage(inc: Incident): string {
  return `${inc.summary} Root cause: ${inc.root_cause}. Suggested fix: ${inc.suggested_fix}`;
}

function incidentMetadata(inc: Incident, runId: string, policy: string) {
  return {
    mem_type: "incident",
    run_id: runId,
    policy,
    incident_id: inc.id,
    root_cause: inc.root_cause,
    affected_count: inc.metrics.count,
    avg_ttft_ms: inc.metrics.avg_ttft_ms,
    avg_queue_wait_ms: inc.metrics.avg_queue_wait_ms,
    avg_prompt_tokens: inc.metrics.avg_prompt_tokens,
  };
}

export async function ingestRun(run: RunResult): Promise<{ created: number; failed: number }> {
  const convId = run.run_id;
  let created = 0;
  let failed = 0;

  // Save raw data to disk
  const runsDir = path.resolve("runs");
  if (!fs.existsSync(runsDir)) fs.mkdirSync(runsDir, { recursive: true });
  const jsonlPath = path.join(runsDir, `${run.run_id}.jsonl`);
  const lines = run.requests.map((r) => JSON.stringify(r)).join("\n");
  fs.writeFileSync(jsonlPath, lines + "\n");
  console.log(`  Saved raw data to ${jsonlPath}`);

  // Ingest request summaries
  console.log(`  Ingesting ${run.requests.length} request memories (concurrency=${CONCURRENCY})...`);

  const reqResults = await pMap(
    run.requests,
    async (r) => {
      try {
        const job = await memory.memories.ingest(
          {
            messages: [
              { role: "user", content: requestToMessage(r) },
              { role: "assistant", content: `Logged ${r.request_id} under policy ${r.policy}.` },
            ],
            user_id: USER_ID,
            conv_id: convId,
            metadata: requestMetadata(r, run.run_id),
          },
          { wait: true }
        );

        if (job.status === "succeeded") {
          return job.result?.memories_created?.length ?? 0;
        } else if (job.status === "failed") {
          console.error(`  Failed ingest for ${r.request_id}: ${(job as any).error?.message}`);
          return -1;
        } else {
          // Fell back to async — poll
          const done = await memory.memories.jobs.pollUntilDone(job.id);
          if (done.status === "succeeded") {
            return done.result?.memories_created?.length ?? 0;
          }
          return -1;
        }
      } catch (e: any) {
        console.error(`  Ingest error for ${r.request_id}: ${e.message}`);
        return -1;
      }
    },
    CONCURRENCY
  );

  for (const r of reqResults) {
    if (r >= 0) created += r;
    else failed++;
  }

  // Ingest incidents
  if (run.incidents.length > 0) {
    console.log(`  Ingesting ${run.incidents.length} incident memories...`);

    const incResults = await pMap(
      run.incidents,
      async (inc) => {
        try {
          const job = await memory.memories.ingest(
            {
              messages: [
                { role: "user", content: incidentToMessage(inc) },
                { role: "assistant", content: `Incident ${inc.id} logged for ${run.policy} run.` },
              ],
              user_id: USER_ID,
              conv_id: convId,
              metadata: incidentMetadata(inc, run.run_id, run.policy),
            },
            { wait: true }
          );

          if (job.status === "succeeded") {
            return job.result?.memories_created?.length ?? 0;
          }
          // Fallback poll
          const done = await memory.memories.jobs.pollUntilDone(job.id);
          return done.status === "succeeded" ? (done.result?.memories_created?.length ?? 0) : -1;
        } catch (e: any) {
          console.error(`  Ingest error for incident ${inc.id}: ${e.message}`);
          return -1;
        }
      },
      CONCURRENCY
    );

    for (const r of incResults) {
      if (r >= 0) created += r;
      else failed++;
    }
  }

  // Ingest run-level stats summary
  try {
    const statsMsg = `Run ${run.run_id} completed with policy ${run.policy}. ${run.stats.total_requests} requests, p50 TTFT ${run.stats.p50_ttft_ms}ms, p99 TTFT ${run.stats.p99_ttft_ms}ms, avg TPOT ${run.stats.avg_tpot_ms}ms, throughput ${run.stats.throughput_rps} req/s. ${run.stats.oom_count} OOMs, ${run.stats.eviction_count} evictions.`;
    const job = await memory.memories.ingest(
      {
        messages: [
          { role: "user", content: statsMsg },
          { role: "assistant", content: `Run stats for ${run.run_id} recorded.` },
        ],
        user_id: USER_ID,
        conv_id: convId,
        metadata: {
          mem_type: "run_stats",
          run_id: run.run_id,
          policy: run.policy,
          total_requests: run.stats.total_requests,
          p50_ttft_ms: run.stats.p50_ttft_ms,
          p99_ttft_ms: run.stats.p99_ttft_ms,
          avg_tpot_ms: run.stats.avg_tpot_ms,
          throughput_rps: run.stats.throughput_rps,
          oom_count: run.stats.oom_count,
          eviction_count: run.stats.eviction_count,
        },
      },
      { wait: true }
    );
    if (job.status === "succeeded") created += job.result?.memories_created?.length ?? 0;
  } catch (e: any) {
    console.error(`  Ingest error for run stats: ${e.message}`);
    failed++;
  }

  return { created, failed };
}
