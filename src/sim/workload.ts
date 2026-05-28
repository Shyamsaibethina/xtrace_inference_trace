import type { IncomingRequest } from "../types.js";

// Mulberry32 PRNG — deterministic from seed
function mulberry32(seed: number) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PREFIX_POOL = [
  "system_chat", "system_code", "system_summarize",
  "rag_retrieve", "rag_qa", "tool_use",
  "translate", "extract", "classify",
];

export function generateWorkload(count: number, seed: number): IncomingRequest[] {
  const rng = mulberry32(seed);
  const requests: IncomingRequest[] = [];
  let clock = 0;

  for (let i = 0; i < count; i++) {
    // Bimodal prompt length: 70% short (256-2048), 30% long (4096-16384)
    const isLong = rng() < 0.3;
    const prompt_tokens = isLong
      ? Math.floor(4096 + rng() * 12288)
      : Math.floor(256 + rng() * 1792);

    const output_tokens = Math.floor(32 + rng() * 480);

    // Poisson-ish inter-arrival: exponential with mean ~200ms
    clock += Math.floor(-Math.log(1 - rng()) * 200);

    const prefix_hash = PREFIX_POOL[Math.floor(rng() * PREFIX_POOL.length)];

    requests.push({
      request_id: `req_${i}`,
      arrival_ms: clock,
      prompt_tokens,
      output_tokens,
      prefix_hash,
    });
  }

  return requests;
}
