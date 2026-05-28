import type { RequestRecord, Incident } from "../types.js";

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

function avg(values: number[]): number {
  return values.length > 0 ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : 0;
}

export function detectIncidents(records: RequestRecord[], runId: string): Incident[] {
  const incidents: Incident[] = [];
  const valid = records.filter((r) => !r.oom && !r.evicted);
  if (valid.length === 0) return incidents;

  const ttfts = valid.map((r) => r.ttft_ms);
  const p99 = percentile(ttfts, 99);
  const p90 = percentile(ttfts, 90);

  // Incident 1: TTFT spikes from queue contention behind long-prefill requests
  const slowFromQueue = valid.filter(
    (r) => r.ttft_ms >= p90 && r.queue_wait_ms > r.prefill_ms
  );
  if (slowFromQueue.length >= 2) {
    const longPromptSlow = slowFromQueue.filter((r) =>
      r.batch_peers.length > 0 || r.queue_wait_ms > 200
    );
    incidents.push({
      id: `${runId}_ttft_queue_contention`,
      affected_requests: longPromptSlow.map((r) => r.request_id),
      root_cause: "prefill queue contention",
      suggested_fix:
        "Disaggregate prefill and decode phases, or add prompt-length-aware scheduling to prevent long-context requests from blocking short ones.",
      summary: `TTFT spikes (p90=${p90}ms, p99=${p99}ms) driven by queue contention. ${longPromptSlow.length} requests waited behind long-prefill jobs. Queue wait dominated TTFT in these cases.`,
      metrics: {
        avg_ttft_ms: avg(longPromptSlow.map((r) => r.ttft_ms)),
        avg_queue_wait_ms: avg(longPromptSlow.map((r) => r.queue_wait_ms)),
        avg_prompt_tokens: avg(longPromptSlow.map((r) => r.prompt_tokens)),
        count: longPromptSlow.length,
      },
    });
  }

  // Incident 2: Memory pressure — high KV utilization correlated with slow requests
  const highKV = valid.filter((r) => r.kv_util_pct >= 85);
  if (highKV.length >= 2) {
    incidents.push({
      id: `${runId}_kv_pressure`,
      affected_requests: highKV.map((r) => r.request_id),
      root_cause: "KV cache memory pressure",
      suggested_fix:
        "Increase KV cache capacity, implement prefix-aware eviction, or add admission control that gates new requests when KV utilization exceeds 80%.",
      summary: `${highKV.length} requests ran with KV utilization >= 85%. These requests had avg TTFT ${avg(highKV.map((r) => r.ttft_ms))}ms, ${avg(highKV.map((r) => r.kv_util_pct))}% avg KV usage.`,
      metrics: {
        avg_ttft_ms: avg(highKV.map((r) => r.ttft_ms)),
        avg_queue_wait_ms: avg(highKV.map((r) => r.queue_wait_ms)),
        avg_prompt_tokens: avg(highKV.map((r) => r.prompt_tokens)),
        count: highKV.length,
      },
    });
  }

  // Incident 3: OOM / eviction events
  const oomReqs = records.filter((r) => r.oom || r.evicted);
  if (oomReqs.length > 0) {
    incidents.push({
      id: `${runId}_oom_events`,
      affected_requests: oomReqs.map((r) => r.request_id),
      root_cause: "GPU memory exhaustion",
      suggested_fix:
        "Implement preemptive eviction with priority queues, reduce max batch size, or add admission control based on projected KV page consumption.",
      summary: `${oomReqs.length} requests hit OOM or were evicted. Avg prompt tokens: ${avg(oomReqs.map((r) => r.prompt_tokens))}.`,
      metrics: {
        avg_ttft_ms: avg(oomReqs.map((r) => r.ttft_ms)),
        avg_queue_wait_ms: avg(oomReqs.map((r) => r.queue_wait_ms)),
        avg_prompt_tokens: avg(oomReqs.map((r) => r.prompt_tokens)),
        count: oomReqs.length,
      },
    });
  }

  // Incident 4: Long-context requests starving short ones
  const shortReqs = valid.filter((r) => r.prompt_tokens < 2048);
  const longReqs = valid.filter((r) => r.prompt_tokens >= 8192);
  const starvedShort = shortReqs.filter(
    (r) => r.queue_wait_ms > 300 && r.ttft_ms >= p90
  );
  if (starvedShort.length >= 2 && longReqs.length >= 2) {
    incidents.push({
      id: `${runId}_long_starving_short`,
      affected_requests: starvedShort.map((r) => r.request_id),
      root_cause: "long-context requests starving short prompt requests",
      suggested_fix:
        "Reserve scheduling lanes for short prompts, or implement shortest-prefill-first policy to prioritize quick prefills.",
      summary: `${starvedShort.length} short-prompt requests (< 2k tokens) had elevated TTFT (avg ${avg(starvedShort.map((r) => r.ttft_ms))}ms) due to queuing behind ${longReqs.length} long-context requests (>= 8k tokens).`,
      metrics: {
        avg_ttft_ms: avg(starvedShort.map((r) => r.ttft_ms)),
        avg_queue_wait_ms: avg(starvedShort.map((r) => r.queue_wait_ms)),
        avg_prompt_tokens: avg(starvedShort.map((r) => r.prompt_tokens)),
        count: starvedShort.length,
      },
    });
  }

  return incidents;
}
