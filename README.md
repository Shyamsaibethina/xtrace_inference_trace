# TraceMem: Memory for LLM Inference Debugging

A memory layer that helps inference engineers understand why requests were slow, failed, or inefficient. Uses [XTrace](https://docs.mem.xtrace.ai) as a semantic memory backend for inference traces.

Instead of using XTrace for user/chat memory, TraceMem uses it for **serving-system operational memory** — trace search, root-cause recall, incident clustering, and scheduler debugging.

## Setup

```bash
npm install
```

Add your keys to `.env`:
```
xtrace=xtk_...
org_id=...
OPENAI_API_KEY=sk-...   # optional, enables LLM-powered query routing + summarization
```

## Usage

### 1. Simulate & ingest workloads

```bash
npx tsx run_workload.ts --policy fifo --requests 40 --seed 1
npx tsx run_workload.ts --policy shortest-prefill-first --requests 40 --seed 1
npx tsx run_workload.ts --policy continuous_batching --requests 40 --seed 1
```

Each run:
- Simulates an H100 GPU processing N requests under the given scheduling policy
- Detects incidents (TTFT spikes, KV pressure, OOMs, starvation)
- Ingests per-request summaries + incident memories into XTrace
- Saves raw trace data to `runs/<run_id>.jsonl`

### 2. Ask questions

```bash
npx tsx ask.ts "why was req_5 slow?"
npx tsx ask.ts "why did p99 TTFT get worse after enabling continuous batching?"
npx tsx ask.ts "compare fifo vs shortest-prefill-first"
npx tsx ask.ts "which requests caused memory pressure?"
```

Without `OPENAI_API_KEY`, queries use regex routing and a fallback text summarizer.
With the key, queries use GPT-4o-mini for intent classification and causal root-cause synthesis.

## Architecture

```
Simulator → Trace Events → Incident Detector
                ↓                    ↓
           XTrace Ingest (messages + metadata)
                ↓
           XTrace Memory (vector + metadata store)
                ↑
           ask CLI → Query Router → Vector Search → LLM Summarizer
```

### Scheduling policies

| Policy | Behavior |
|--------|----------|
| `fifo` | Process requests in arrival order |
| `shortest_prefill_first` | Prioritize short prompts to reduce head-of-line blocking |
| `continuous_batching` | Keep decode batches dense; delays new prefills when batch is >50% full |

The `continuous_batching` policy deliberately reproduces a real problem: **p99 TTFT degrades** because new prefill requests queue behind dense decode batches.

### Memory types stored in XTrace

| `mem_type` | Description |
|------------|-------------|
| `request_summary` | One per request. TTFT breakdown, batch info, KV util. |
| `incident` | Clustered pattern: queue contention, KV pressure, OOM, starvation. |
| `run_stats` | Aggregate stats per workload run (p50/p99 TTFT, throughput, OOM count). |

All numeric metrics (`ttft_ms`, `queue_wait_ms`, `prompt_tokens`, `kv_util_pct`, etc.) are stored as XTrace metadata on each memory, returned with search results and used by the summarizer for grounding.

## Project structure

```
src/
  config.ts           # env loading, MemoryClient + OpenAI client
  types.ts            # TypeScript types
  sim/engine.ts       # discrete-event GPU simulator
  sim/workload.ts     # seeded request generator
  sim/incidents.ts    # post-run incident detection
  memory/ingest.ts    # XTrace ingest with concurrency control
  memory/search.ts    # vector search + client-side metadata filtering
  llm/router.ts       # question → intent + query (LLM or regex)
  llm/summarize.ts    # causal root-cause synthesis
run_workload.ts       # CLI entry: simulate + ingest
ask.ts                # CLI entry: query + summarize
```
