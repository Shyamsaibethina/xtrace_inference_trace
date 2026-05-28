import { memory, USER_ID } from "../config.js";

export interface SearchOpts {
  query: string;
  filters?: Record<string, any>;
  limit?: number;
  includeContextPrompt?: boolean;
  convId?: string;
  postFilter?: (hit: MemoryHit) => boolean;
}

export interface MemoryHit {
  id: string;
  text: string;
  type: string;
  score: number | null;
  metadata: Record<string, any>;
}

/**
 * Core filterable fields (v1): user_id, agent_id, conv_id, app_id, type, created_at.
 * Custom metadata is stored + returned but NOT filterable in v1.
 * Strategy: filter on core fields, then post-filter on metadata client-side.
 */
export async function searchMemories(opts: SearchOpts): Promise<MemoryHit[]> {
  const filters: Record<string, any> = {
    user_id: USER_ID,
    ...opts.filters,
  };

  const include: ("context_prompt" | "full_content")[] = [];
  if (opts.includeContextPrompt && opts.convId) {
    include.push("context_prompt");
    filters.conv_id = opts.convId;
  }

  const result = await memory.memories.search({
    query: opts.query,
    filters,
    limit: opts.limit ?? 20,
    ...(include.length > 0 ? { include } : {}),
  });

  let hits: MemoryHit[] = (result.data ?? []).map((m: any) => ({
    id: m.id,
    text: m.text,
    type: m.type,
    score: m.score ?? null,
    metadata: m.metadata ?? {},
  }));

  if (opts.postFilter) {
    hits = hits.filter(opts.postFilter);
  }

  return hits;
}

export async function searchByRequestId(requestId: string): Promise<MemoryHit[]> {
  return searchMemories({
    query: `Request ${requestId} performance latency TTFT queue wait`,
    limit: 20,
    postFilter: (h) =>
      h.metadata.request_id === requestId ||
      h.text.toLowerCase().includes(requestId.toLowerCase()),
  });
}

export async function searchByRunId(query: string, runId: string, limit = 15): Promise<MemoryHit[]> {
  return searchMemories({
    query,
    filters: { conv_id: runId },
    limit,
  });
}

export async function searchIncidents(query: string, runId?: string): Promise<MemoryHit[]> {
  const filters: Record<string, any> = {};
  if (runId) filters.conv_id = runId;
  return searchMemories({
    query: `${query} incident root cause`,
    filters,
    limit: 15,
    postFilter: (h) => h.metadata.mem_type === "incident" || h.text.toLowerCase().includes("incident"),
  });
}

export async function searchHighLatency(limit = 20): Promise<MemoryHit[]> {
  return searchMemories({
    query: "high TTFT slow latency spike queue wait prefill contention",
    limit,
    postFilter: (h) => {
      const ttft = h.metadata.ttft_ms;
      return ttft === undefined || ttft >= 200 || h.metadata.mem_type === "incident";
    },
  });
}

export async function searchMemoryPressure(limit = 20): Promise<MemoryHit[]> {
  return searchMemories({
    query: "OOM memory pressure KV cache utilization evicted out of memory",
    limit,
    postFilter: (h) =>
      h.metadata.oom === true ||
      h.metadata.evicted === true ||
      (h.metadata.kv_util_pct !== undefined && h.metadata.kv_util_pct >= 80) ||
      h.metadata.mem_type === "incident" ||
      h.text.toLowerCase().includes("oom") ||
      h.text.toLowerCase().includes("memory") ||
      h.text.toLowerCase().includes("kv"),
  });
}

export async function comparePolicies(
  query: string,
  runIdA: string,
  runIdB: string
): Promise<{ a: MemoryHit[]; b: MemoryHit[] }> {
  const [a, b] = await Promise.all([
    searchByRunId(query, runIdA, 15),
    searchByRunId(query, runIdB, 15),
  ]);
  return { a, b };
}

export async function broadSearch(query: string, limit = 20): Promise<MemoryHit[]> {
  return searchMemories({ query, limit });
}
