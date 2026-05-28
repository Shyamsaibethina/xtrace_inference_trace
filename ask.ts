import { routeQuery } from "./src/llm/router.js";
import {
  searchByRequestId,
  searchMemoryPressure,
  searchHighLatency,
  comparePolicies,
  broadSearch,
} from "./src/memory/search.js";
import { summarize, summarizeComparison } from "./src/llm/summarize.js";
import * as fs from "fs";
import * as path from "path";

function discoverRunIds(): Map<string, string> {
  const runsDir = path.resolve("runs");
  const map = new Map<string, string>();
  if (!fs.existsSync(runsDir)) return map;
  for (const f of fs.readdirSync(runsDir)) {
    if (!f.endsWith(".jsonl")) continue;
    const runId = f.replace(".jsonl", "");
    // Extract policy from run_id: run_<policy>_s<seed>_n<count>
    const match = runId.match(/^run_(.+)_s\d+_n\d+$/);
    if (match) map.set(match[1], runId);
  }
  return map;
}

async function main() {
  const question = process.argv.slice(2).join(" ");
  if (!question) {
    console.error("Usage: npx tsx ask.ts \"your question here\"");
    console.error("\nExamples:");
    console.error('  npx tsx ask.ts "why was req_5 slow?"');
    console.error('  npx tsx ask.ts "why did p99 TTFT get worse after enabling continuous batching?"');
    console.error('  npx tsx ask.ts "compare fifo vs shortest-prefill-first"');
    console.error('  npx tsx ask.ts "which requests caused memory pressure?"');
    process.exit(1);
  }

  const runIds = discoverRunIds();
  console.log(`\nTraceMem query: "${question}"`);
  console.log(`Known runs: ${[...runIds.entries()].map(([p, r]) => `${p} -> ${r}`).join(", ") || "none"}\n`);

  const parsed = await routeQuery(question);

  console.log(`Router -> intent=${parsed.intent}, query="${parsed.query}"`);
  if (parsed.compare) console.log(`  Compare: ${parsed.compare.policyA} vs ${parsed.compare.policyB}`);
  if (parsed.requestId) console.log(`  Request: ${parsed.requestId}`);
  console.log();

  let answer: string;

  if (parsed.compare) {
    const runA = runIds.get(parsed.compare.policyA);
    const runB = runIds.get(parsed.compare.policyB);

    if (!runA || !runB) {
      console.error(`Missing run data. Need runs for both ${parsed.compare.policyA} and ${parsed.compare.policyB}`);
      console.error(`Available: ${[...runIds.keys()].join(", ")}`);
      process.exit(1);
    }

    const { a, b } = await comparePolicies(parsed.query, runA, runB);
    console.log(`Found ${a.length} results for ${parsed.compare.policyA}, ${b.length} for ${parsed.compare.policyB}\n`);
    answer = await summarizeComparison(
      question,
      a,
      parsed.compare.policyA,
      b,
      parsed.compare.policyB
    );
  } else if (parsed.intent === "request" && parsed.requestId) {
    const hits = await searchByRequestId(parsed.requestId);
    console.log(`Found ${hits.length} memories for ${parsed.requestId}\n`);
    answer = await summarize(question, hits);
  } else if (parsed.intent === "pressure") {
    const hits = await searchMemoryPressure();
    console.log(`Found ${hits.length} memory pressure results\n`);
    answer = await summarize(question, hits);
  } else if (parsed.intent === "latency") {
    const hits = await searchHighLatency();
    console.log(`Found ${hits.length} latency results\n`);
    answer = await summarize(question, hits);
  } else {
    const hits = await broadSearch(parsed.query);
    console.log(`Found ${hits.length} results\n`);
    answer = await summarize(question, hits);
  }

  console.log("━".repeat(60));
  console.log(answer);
  console.log("━".repeat(60));
}

main().catch((e) => {
  console.error("Fatal error:", e);
  process.exit(1);
});
