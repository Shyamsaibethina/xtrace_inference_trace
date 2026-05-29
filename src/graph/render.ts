import type { CausalGraph, NodeKind } from "./causal.js";

const KIND_COLOR: Record<NodeKind, string> = {
  symptom: "#ef4444", // red
  mechanism: "#f59e0b", // amber
  condition: "#3b82f6", // blue
  trigger: "#10b981", // green
};

const KIND_SHAPE: Record<NodeKind, string> = {
  symptom: "box",
  mechanism: "box",
  condition: "box",
  trigger: "ellipse",
};

function sanitizeMermaid(text: string): string {
  return text.replace(/"/g, "'").replace(/[\[\]\(\)\{\}]/g, "");
}

export function toMermaid(graph: CausalGraph): string {
  // Stable short ids for mermaid
  const idMap = new Map<string, string>();
  graph.nodes.forEach((n, i) => idMap.set(n.id, `n${i}`));

  const lines: string[] = ["flowchart TD"];

  for (const n of graph.nodes) {
    const mid = idMap.get(n.id)!;
    const label = sanitizeMermaid(n.label);
    // shape by kind: symptom/mechanism/condition rectangles, trigger rounded
    if (n.kind === "trigger") {
      lines.push(`  ${mid}(["${label}"])`);
    } else if (n.kind === "symptom") {
      lines.push(`  ${mid}["${label}"]`);
    } else {
      lines.push(`  ${mid}["${label}"]`);
    }
    lines.push(`  class ${mid} ${n.kind}`);
  }

  for (const e of graph.edges) {
    const from = idMap.get(e.from)!;
    const to = idMap.get(e.to)!;
    const label = sanitizeMermaid(e.label);
    lines.push(`  ${from} -->|"${label}"| ${to}`);
  }

  lines.push(`  classDef symptom fill:#fee2e2,stroke:#ef4444,color:#111;`);
  lines.push(`  classDef mechanism fill:#fef3c7,stroke:#f59e0b,color:#111;`);
  lines.push(`  classDef condition fill:#dbeafe,stroke:#3b82f6,color:#111;`);
  lines.push(`  classDef trigger fill:#d1fae5,stroke:#10b981,color:#111;`);

  return lines.join("\n");
}

export function toHtml(graph: CausalGraph): string {
  const visNodes = graph.nodes.map((n) => ({
    id: n.id,
    label: n.label,
    title: n.detail,
    color: { background: KIND_COLOR[n.kind], border: "#1f2937" },
    shape: KIND_SHAPE[n.kind],
    font: { color: "#ffffff", size: 14, face: "Inter, system-ui, sans-serif" },
    margin: 10,
  }));

  const visEdges = graph.edges.map((e) => ({
    from: e.from,
    to: e.to,
    label: e.label,
    arrows: "to",
    font: { size: 11, color: "#6b7280", strokeWidth: 3, strokeColor: "#ffffff" },
    color: { color: "#9ca3af" },
    smooth: { type: "cubicBezier", forceDirection: "vertical", roundness: 0.5 },
  }));

  const title = graph.focus
    ? `Causal lineage: ${graph.focus} (${graph.runId})`
    : `Causal graph: ${graph.runId}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<script src="https://unpkg.com/vis-network@9.1.9/standalone/umd/vis-network.min.js"></script>
<style>
  html, body { margin: 0; height: 100%; background: #0f172a; color: #e2e8f0; font-family: Inter, system-ui, sans-serif; }
  #header { padding: 14px 20px; border-bottom: 1px solid #1e293b; }
  #header h1 { margin: 0; font-size: 16px; font-weight: 600; }
  #header p { margin: 4px 0 0; font-size: 12px; color: #94a3b8; }
  #legend { display: flex; gap: 16px; margin-top: 10px; font-size: 12px; }
  .chip { display: inline-flex; align-items: center; gap: 6px; }
  .dot { width: 12px; height: 12px; border-radius: 3px; display: inline-block; }
  #net { width: 100%; height: calc(100% - 92px); }
</style>
</head>
<body>
<div id="header">
  <h1>${title}</h1>
  <p>Read top-down: symptoms (red) -> mechanisms (amber) -> conditions (blue) -> triggers (green). Hover a node for trace evidence.</p>
  <div id="legend">
    <span class="chip"><span class="dot" style="background:${KIND_COLOR.symptom}"></span>Symptom</span>
    <span class="chip"><span class="dot" style="background:${KIND_COLOR.mechanism}"></span>Mechanism</span>
    <span class="chip"><span class="dot" style="background:${KIND_COLOR.condition}"></span>Condition</span>
    <span class="chip"><span class="dot" style="background:${KIND_COLOR.trigger}"></span>Trigger / root cause</span>
  </div>
</div>
<div id="net"></div>
<script>
  const nodes = new vis.DataSet(${JSON.stringify(visNodes)});
  const edges = new vis.DataSet(${JSON.stringify(visEdges)});
  const container = document.getElementById('net');
  const options = {
    layout: {
      hierarchical: {
        enabled: true,
        direction: 'UD',
        sortMethod: 'directed',
        levelSeparation: 130,
        nodeSpacing: 180,
        treeSpacing: 220,
      },
    },
    physics: false,
    interaction: { hover: true, tooltipDelay: 100, navigationButtons: true },
    edges: { smooth: true },
  };
  new vis.Network(container, { nodes, edges }, options);
</script>
</body>
</html>`;
}
