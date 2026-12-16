import { ConfigError, env } from "@/lib/env";
import { DeepSeekProvider } from "./deepseek";
import { E5Embedder, MockEmbedder } from "./embedder";
import { MockLLMProvider } from "./mock-llm";
import { GroqTranscriber, MockTranscriber } from "./transcriber";
import type { Embedder, LLMProvider, Transcriber } from "./types";

export * from "./types";

const cache = globalThis as unknown as { __bsAi?: { llm?: LLMProvider; transcriber?: Transcriber; embedder?: Embedder } };
const ai = (cache.__bsAi ??= {});

export function getLLM(): LLMProvider {
  if (env.llmProvider() === "mock" && env.channel() !== "mock") {
    throw new Error(`LLM_PROVIDER=mock cannot talk to real people on CHANNEL=${env.channel()}`);
  }
  return (ai.llm ??= env.llmProvider() === "deepseek" ? new DeepSeekProvider() : new MockLLMProvider());
}

export function getTranscriber(): Transcriber {
  // The mock only knows the sample files: on a live channel every real voice note would look "unclear".
  if (env.transcriber() === "mock" && env.channel() !== "mock") {
    throw new ConfigError(`TRANSCRIBER=mock cannot understand real voice notes on CHANNEL=${env.channel()}: set TRANSCRIBER=groq and GROQ_API_KEY`);
  }
  return (ai.transcriber ??= env.transcriber() === "groq" ? new GroqTranscriber() : new MockTranscriber());
}

export function getEmbedder(): Embedder {
  return (ai.embedder ??= env.embedder() === "e5" ? new E5Embedder() : new MockEmbedder());
}

/** Test hook for injecting failing or scripted providers. */
export function setAiForTests(overrides: Partial<NonNullable<typeof cache.__bsAi>>) {
  Object.assign(ai, overrides);
}
