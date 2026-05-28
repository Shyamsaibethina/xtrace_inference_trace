import { simulate } from "./src/sim/engine.js";
import { ingestRun } from "./src/memory/ingest.js";
import type { SchedulerPolicy } from "./src/types.js";

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    policy: "fifo" as SchedulerPolicy,
    requests: 40,
    seed: 1,
  };

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--policy" && args[i + 1]) {
      const p = args[i + 1].replace(/-/g, "_");
      if (["fifo", "shortest_prefill_first", "continuous_batching"].includes(p)) {
        opts.policy = p as SchedulerPolicy;
      } else {
        console.error(`Unknown policy: ${args[i + 1]}. Use fifo, shortest-prefill-first, or continuous_batching`);
        process.exit(1);
      }
      i++;
    } else if (args[i] === "--requests" && args[i + 1]) {
      opts.requests = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === "--seed" && args[i + 1]) {
      opts.seed = parseInt(args[i + 1], 10);
      i++;
    }
  }

  return opts;
}

async function main() {
  const opts = parseArgs();

  console.log(`\nTraceMem: Simulating ${opts.requests} requests with policy=${opts.policy}, seed=${opts.seed}\n`);

  const t0 = Date.now();
  const run = simulate(opts.policy, opts.requests, opts.seed);
  const simTime = Date.now() - t0;

  console.log(`Simulation complete in ${simTime}ms`);
  console.log(`  Run ID:    ${run.run_id}`);
  console.log(`  Requests:  ${run.stats.total_requests}`);
  console.log(`  p50 TTFT:  ${run.stats.p50_ttft_ms}ms`);
  console.log(`  p99 TTFT:  ${run.stats.p99_ttft_ms}ms`);
  console.log(`  Avg TPOT:  ${run.stats.avg_tpot_ms}ms`);
  console.log(`  Throughput: ${run.stats.throughput_rps} req/s`);
  console.log(`  OOMs:      ${run.stats.oom_count}`);
  console.log(`  Evictions: ${run.stats.eviction_count}`);
  console.log(`  Incidents: ${run.incidents.length}`);

  if (run.incidents.length > 0) {
    console.log("\nIncidents detected:");
    for (const inc of run.incidents) {
      console.log(`  [${inc.id}] ${inc.root_cause} (${inc.affected_requests.length} requests)`);
    }
  }

  console.log("\nIngesting into XTrace...");
  const t1 = Date.now();
  const { created, failed } = await ingestRun(run);
  const ingestTime = Date.now() - t1;

  console.log(`\nIngest complete in ${(ingestTime / 1000).toFixed(1)}s`);
  console.log(`  Memories created: ${created}`);
  if (failed > 0) console.log(`  Failed ingests: ${failed}`);
  console.log(`\nDone. Query with: npx tsx ask.ts "why was req_5 slow?"`);
}

main().catch((e) => {
  console.error("Fatal error:", e);
  process.exit(1);
});
