import * as fs from "fs";
import * as path from "path";
import { buildCausalGraph, loadRun, resolveRunId } from "./src/graph/causal.js";
import { toHtml, toMermaid } from "./src/graph/render.js";
import type { CausalGraph } from "./src/graph/causal.js";

interface Opts {
  run?: string;
  request?: string;
  format: "html" | "mermaid" | "both";
  out?: string;
  ingest: boolean;
  maxSymptoms: number;
}

function parseArgs(): Opts {
  const args = process.argv.slice(2);
  const opts: Opts = { format: "html", ingest: false, maxSymptoms: 8 };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--run") opts.run = args[++i];
    else if (a === "--request") opts.request = args[++i];
    else if (a === "--format") opts.format = args[++i] as Opts["format"];
    else if (a === "--out") opts.out = args[++i];
    else if (a === "--ingest") opts.ingest = true;
    else if (a === "--max") opts.maxSymptoms = parseInt(args[++i], 10);
  }
  return opts;
}

// Walk a symptom node down to its trigger roots, producing a linear causal story.
function chainsFromGraph(graph: CausalGraph): string[] {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const out = new Map<string, { from: string; label: string }[]>();
  for (const e of graph.edges) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from)!.push({ from: e.to, label: e.label });
  }

  const symptoms = graph.nodes.filter((n) => n.kind === "symptom");
  const stories: string[] = [];

  for (const s of symptoms) {
    // DFS to the deepest trigger, take first path
    const path: string[] = [];
    let cur: string | undefined = s.id;
    const guard = new Set<string>();
    while (cur && !guard.has(cur)) {
      guard.add(cur);
      const node = nodeById.get(cur)!;
      path.push(node.label);
      const next = out.get(cur);
      cur = next && next.length > 0 ? next[0].from : undefined;
    }
    stories.push(path.join("  ->  caused by  ->  "));
  }
  return stories;
}

async function ingestCausalLinks(graph: CausalGraph) {
  const { memory, USER_ID } = await import("./src/config.js");
  const stories = chainsFromGraph(graph);
  console.log(`  Ingesting ${stories.length} causal-chain memories...`);

  let created = 0;
  for (const story of stories) {
    try {
      const job = await memory.memories.ingest(
        {
          messages: [
            { role: "user", content: `Causal chain in ${graph.runId}: ${story}` },
            { role: "assistant", content: `Causal lineage recorded for ${graph.runId}.` },
          ],
          user_id: USER_ID,
          conv_id: graph.runId,
          metadata: { mem_type: "causal_link", run_id: graph.runId },
        },
        { wait: true }
      );
      if (job.status === "succeeded") created += job.result?.memories_created?.length ?? 0;
    } catch (e: any) {
      console.error(`  Causal ingest error: ${e.message}`);
    }
  }
  console.log(`  Causal memories created: ${created}`);
}

async function main() {
  const opts = parseArgs();
  if (!opts.run) {
    console.error('Usage: npx tsx graph.ts --run <policy|run_id> [--request req_30] [--format html|mermaid|both] [--out file] [--ingest]');
    console.error("\nExamples:");
    console.error('  npx tsx graph.ts --run continuous_batching');
    console.error('  npx tsx graph.ts --run continuous_batching --request req_30 --format both');
    console.error('  npx tsx graph.ts --run fifo --ingest');
    process.exit(1);
  }

  const runId = resolveRunId(opts.run);
  const records = loadRun(runId);
  const graph = buildCausalGraph(records, runId, {
    focusRequest: opts.request,
    maxSymptoms: opts.maxSymptoms,
  });

  console.log(`\nCausal graph for ${runId}${opts.request ? ` (focus ${opts.request})` : ""}`);
  console.log(`  ${graph.nodes.length} nodes, ${graph.edges.length} edges`);

  const graphsDir = path.resolve("graphs");
  if (!fs.existsSync(graphsDir)) fs.mkdirSync(graphsDir, { recursive: true });
  const base = opts.request ? `${runId}_${opts.request}` : runId;

  if (opts.format === "html" || opts.format === "both") {
    const file = opts.out && opts.format !== "both" ? opts.out : path.join(graphsDir, `${base}.html`);
    fs.writeFileSync(file, toHtml(graph));
    console.log(`  HTML:    ${file}`);
  }

  if (opts.format === "mermaid" || opts.format === "both") {
    const mermaid = toMermaid(graph);
    const file = opts.out && opts.format === "mermaid" ? opts.out : path.join(graphsDir, `${base}.mmd`);
    fs.writeFileSync(file, mermaid);
    console.log(`  Mermaid: ${file}`);
    console.log("\n--- Mermaid ---\n");
    console.log(mermaid);
    console.log("\n---------------\n");
  }

  if (opts.ingest) {
    await ingestCausalLinks(graph);
  }
}

main().catch((e) => {
  console.error("Fatal error:", e);
  process.exit(1);
});
