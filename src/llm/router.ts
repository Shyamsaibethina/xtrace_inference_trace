import { openai, hasOpenAI } from "../config.js";

export interface ParsedQuery {
  query: string;
  runId?: string;
  requestId?: string;
  compare?: { policyA: string; policyB: string };
  intent: "request" | "compare" | "pressure" | "latency" | "general";
}

const SYSTEM_PROMPT = `You are a query router for TraceMem, an LLM inference debugging memory system.
Given a natural language question about inference performance, extract a JSON object with:
1. "query": a semantic search string optimized for vector similarity search
2. "request_id": if asking about a specific request like "req_5" or "req_42", extract it
3. "compare": if comparing policies, extract { "policyA": "...", "policyB": "..." }
   Valid policies: "fifo", "shortest_prefill_first", "continuous_batching"
4. "intent": one of "request", "compare", "pressure", "latency", "general"
   - "request": asking about a specific request
   - "compare": comparing scheduling policies
   - "pressure": asking about OOM, memory, KV cache issues
   - "latency": asking about TTFT, slow requests, latency spikes
   - "general": anything else

Respond with valid JSON only.`;

export async function routeQuery(question: string): Promise<ParsedQuery> {
  if (hasOpenAI) {
    try {
      const resp = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: question },
        ],
        response_format: { type: "json_object" },
        temperature: 0,
        max_tokens: 300,
      });

      const raw = JSON.parse(resp.choices[0]?.message?.content ?? "{}");
      return {
        query: raw.query ?? question,
        requestId: raw.request_id,
        compare: raw.compare,
        intent: raw.intent ?? "general",
      };
    } catch (e: any) {
      console.error(`LLM router failed, using regex fallback: ${e.message}`);
    }
  }

  return regexRoute(question);
}

function regexRoute(question: string): ParsedQuery {
  const q = question.toLowerCase();
  const parsed: ParsedQuery = {
    query: question,
    intent: "general",
  };

  // Specific request
  const reqMatch = q.match(/req[_-]?(\d+)/);
  if (reqMatch) {
    parsed.requestId = `req_${reqMatch[1]}`;
    parsed.intent = "request";
    parsed.query = `Request ${parsed.requestId} performance latency TTFT`;
  }

  // Compare policies
  if (q.includes("compare") || q.includes(" vs ")) {
    const policies: string[] = [];
    if (q.includes("fifo")) policies.push("fifo");
    if (q.includes("shortest") || q.includes("spf")) policies.push("shortest_prefill_first");
    if (q.includes("continuous") || q.includes("cb")) policies.push("continuous_batching");
    if (policies.length >= 2) {
      parsed.compare = { policyA: policies[0], policyB: policies[1] };
      parsed.intent = "compare";
    }
  }

  // Memory pressure
  if (q.includes("oom") || q.includes("memory") || q.includes("pressure") || q.includes("evict")) {
    parsed.intent = "pressure";
    parsed.query = "OOM memory pressure KV cache utilization evicted";
  }

  // TTFT / latency
  if (q.includes("ttft") || q.includes("slow") || q.includes("latency") || q.includes("spike")) {
    if (!parsed.requestId && parsed.intent !== "compare") {
      parsed.intent = "latency";
      parsed.query = "TTFT spike slow latency queue wait prefill contention";
    }
  }

  // Continuous batching specific
  if (q.includes("continuous batching") && !parsed.compare) {
    parsed.intent = "latency";
    parsed.query = "continuous batching TTFT spike prefill delay queue contention";
  }

  return parsed;
}
