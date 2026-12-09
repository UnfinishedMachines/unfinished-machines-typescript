// Lifecycle hooks for the OpenRouter Agent SDK (`@openrouter/agent`) that record
// a run's tool calls and model calls on a turn.
import type { Interaction } from "./index.ts";

type Handler<T> = { handler: (payload: T) => void };

export interface OpenRouterHooks {
  PostToolUse: Handler<{ toolName: string; toolInput: unknown; toolOutput: unknown; durationMs: number }>[];
  PostToolUseFailure: Handler<{ toolName: string; toolInput: unknown; error: unknown }>[];
  PostModelCall: Handler<{ model: string; durationMs: number; usage?: { inputTokens: number; outputTokens: number } }>[];
}

/** Pass the result as `hooks` to `callModel`. Merge it with your own hooks by concatenating the lists. */
export function openRouterHooks(turn: Interaction): OpenRouterHooks {
  return {
    PostToolUse: [{ handler: ({ toolName, toolInput, toolOutput, durationMs }) =>
      turn.trackTool({ name: toolName, input: toolInput, output: toolOutput, durationMs }) }],
    PostToolUseFailure: [{ handler: ({ toolName, toolInput, error }) =>
      turn.trackTool({ name: toolName, input: toolInput,
                       error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }) }],
    PostModelCall: [{ handler: ({ model, durationMs, usage }) =>
      turn.trackModelCall({ model, durationMs, inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens }) }],
  };
}
