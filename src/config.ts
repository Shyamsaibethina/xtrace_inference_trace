import "dotenv/config";
import { MemoryClient } from "@xtraceai/memory";
import OpenAI from "openai";

const apiKey = process.env.xtrace ?? process.env.XTRACE_API_KEY;
const orgId = process.env.org_id ?? process.env.XTRACE_ORG_ID;

if (!apiKey || !orgId) {
  throw new Error(
    "Missing xtrace credentials. Set xtrace + org_id (or XTRACE_API_KEY + XTRACE_ORG_ID) in .env"
  );
}

export const memory = new MemoryClient({ apiKey, orgId });

const openaiKey = process.env.OPENAI_API_KEY ?? process.env.openai_api_key;

let _openai: OpenAI | null = null;
export const openai: OpenAI = new Proxy({} as OpenAI, {
  get(_target, prop, receiver) {
    if (!_openai) {
      if (!openaiKey) {
        throw new Error("OPENAI_API_KEY not set — LLM features unavailable");
      }
      _openai = new OpenAI({ apiKey: openaiKey });
    }
    return Reflect.get(_openai, prop, receiver);
  },
});

export const hasOpenAI = !!openaiKey;

export const USER_ID = "tracemem";
export const GPU_NAME = "H100-0";
