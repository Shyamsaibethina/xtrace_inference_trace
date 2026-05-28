import { openai, hasOpenAI } from "../config.js";
import type { MemoryHit } from "../memory/search.js";

const SYSTEM_PROMPT = `You are an expert LLM inference systems engineer debugging a serving system.
You receive retrieved trace memories from a vector database. Each memory has text (a natural language summary) and metadata (exact numeric metrics).

Your job:
1. Answer the user's question with a causal explanation grounded in the data.
2. Cite specific numbers from metadata (TTFT, queue wait, prompt tokens, KV util, etc.).
3. Identify patterns across multiple requests/incidents.
4. Suggest actionable fixes (disaggregate prefill/decode, scheduling policy changes, admission control, etc.).
5. Be concise but thorough. Use inference-systems terminology accurately.

Format your answer as plain text with clear structure. No markdown headers.`;

function formatHitsForContext(hits: MemoryHit[]): string {
  return hits
    .map((h, i) => {
      const meta = Object.entries(h.metadata)
        .filter(([k]) => !["mem_type", "run_id"].includes(k))
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      return `[${i + 1}] (${h.type}, score=${h.score?.toFixed(2) ?? "?"}) ${h.text}\n    metadata: ${meta}`;
    })
    .join("\n\n");
}

export async function summarize(
  question: string,
  hits: MemoryHit[],
  label?: string
): Promise<string> {
  if (hits.length === 0) {
    return "No matching memories found. Try ingesting a workload first with `npx tsx run_workload.ts`.";
  }

  if (!hasOpenAI) {
    return formatFallback(question, hits, label);
  }

  const context = formatHitsForContext(hits);

  try {
    const resp = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: `Question: ${question}\n\n${label ? `Context label: ${label}\n\n` : ""}Retrieved memories (${hits.length} results):\n${context}`,
        },
      ],
      temperature: 0.3,
      max_tokens: 1000,
    });

    return resp.choices[0]?.message?.content ?? "No response from summarizer.";
  } catch (e: any) {
    console.error(`Summarizer error: ${e.message}`);
    return formatFallback(question, hits, label);
  }
}

export async function summarizeComparison(
  question: string,
  hitsA: MemoryHit[],
  labelA: string,
  hitsB: MemoryHit[],
  labelB: string
): Promise<string> {
  if (!hasOpenAI) {
    return [
      `=== ${labelA} ===`,
      formatFallback(question, hitsA, labelA),
      "",
      `=== ${labelB} ===`,
      formatFallback(question, hitsB, labelB),
    ].join("\n");
  }

  const ctxA = formatHitsForContext(hitsA);
  const ctxB = formatHitsForContext(hitsB);

  try {
    const resp = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: `Question: ${question}\n\nCompare these two scheduling policies:\n\n--- Policy A: ${labelA} (${hitsA.length} results) ---\n${ctxA}\n\n--- Policy B: ${labelB} (${hitsB.length} results) ---\n${ctxB}`,
        },
      ],
      temperature: 0.3,
      max_tokens: 1500,
    });

    return resp.choices[0]?.message?.content ?? "No response from summarizer.";
  } catch (e: any) {
    console.error(`Summarizer error: ${e.message}`);
    return "Comparison failed. Check OPENAI_API_KEY.";
  }
}

function formatFallback(question: string, hits: MemoryHit[], label?: string): string {
  const lines = [`${label ? `[${label}] ` : ""}Found ${hits.length} relevant memories:\n`];

  for (const h of hits.slice(0, 10)) {
    lines.push(`- ${h.text}`);
    const ttft = h.metadata.ttft_ms;
    const qw = h.metadata.queue_wait_ms;
    const pt = h.metadata.prompt_tokens;
    if (ttft !== undefined) {
      lines.push(`  TTFT=${ttft}ms, queue_wait=${qw}ms, prompt_tokens=${pt}, kv_util=${h.metadata.kv_util_pct}%`);
    }
  }

  return lines.join("\n");
}
