export type SchedulerPolicy = "fifo" | "shortest_prefill_first" | "continuous_batching";

export interface IncomingRequest {
  request_id: string;
  arrival_ms: number;
  prompt_tokens: number;
  output_tokens: number;
  prefix_hash: string;
}

export interface RequestRecord {
  request_id: string;
  arrival_ms: number;
  prompt_tokens: number;
  output_tokens: number;
  prefix_hash: string;

  queue_wait_ms: number;
  prefill_ms: number;
  decode_ms: number;
  ttft_ms: number;
  tpot_ms: number;

  kv_pages_used: number;
  kv_util_pct: number;
  batch_size: number;
  batch_peers: string[];
  cache_hit: boolean;
  oom: boolean;
  evicted: boolean;

  start_ms: number;
  end_ms: number;
  policy: SchedulerPolicy;
  gpu: string;
  notes: string;
}

export interface Incident {
  id: string;
  affected_requests: string[];
  root_cause: string;
  suggested_fix: string;
  summary: string;
  metrics: {
    avg_ttft_ms: number;
    avg_queue_wait_ms: number;
    avg_prompt_tokens: number;
    count: number;
  };
}

export interface RunResult {
  run_id: string;
  policy: SchedulerPolicy;
  seed: number;
  requests: RequestRecord[];
  incidents: Incident[];
  stats: {
    total_requests: number;
    p50_ttft_ms: number;
    p99_ttft_ms: number;
    avg_tpot_ms: number;
    throughput_rps: number;
    oom_count: number;
    eviction_count: number;
  };
}
