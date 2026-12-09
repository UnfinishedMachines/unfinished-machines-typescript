// Records a run of the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) on a turn,
// from the messages that `query()` yields: one span per model call and one per tool call.
import type { Interaction } from "./index.ts";

// The parts of the Agent SDK's messages that are read here.
interface Block { type: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean }
interface Message {
  type: string;
  message?: { id?: string; model?: string; content?: string | Block[] };
  result?: string;
  modelUsage?: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }>;
}
interface ModelCall { model: string; output: Block[]; start: number; end: number }

/**
 * Wrap the messages of `query()`: `for await (const message of claudeAgent(turn, query({...})))`.
 * Every message is passed through unchanged.
 */
export async function* claudeAgent<T>(turn: Interaction, messages: AsyncIterable<T>): AsyncGenerator<T, void, undefined> {
  const calls = new Map<string, ModelCall>();          // by message id: one model call can arrive as several messages
  const tools = new Map<string, { name: string; input: unknown; start: number }>();
  let usage: Message["modelUsage"];
  let last = Date.now();
  try {
    for await (const message of messages) {
      try {
        const m = message as Message;
        const now = Date.now();
        const content = Array.isArray(m.message?.content) ? m.message.content : [];
        if (m.type === "assistant" && m.message) {
          const id = m.message.id ?? `call_${calls.size}`;
          const call = calls.get(id) ?? { model: m.message.model ?? "", output: [], start: last, end: now };
          call.output.push(...content);
          call.end = now;
          calls.set(id, call);
          for (const block of content)
            if (block.type === "tool_use" && block.id) tools.set(block.id, { name: block.name ?? "tool", input: block.input, start: now });
        } else if (m.type === "user") {
          for (const block of content) {
            const tool = block.type === "tool_result" && block.tool_use_id ? tools.get(block.tool_use_id) : undefined;
            if (!tool) continue;
            tools.delete(block.tool_use_id!);
            const said = words(block.content);
            turn.trackTool({ name: tool.name, id: block.tool_use_id, input: tool.input, durationMs: now - tool.start,
                             ...(block.is_error ? { error: said || "the tool failed" } : { output: said }) });
          }
          last = now;
        } else if (m.type === "result") {
          usage = m.modelUsage;
        }
      } catch { /* recording must never break the run */ }
      yield message;
    }
  } finally {
    // Token counts arrive only at the end, as one total per model: they go on that model's last call.
    const lastOf = new Map<string, ModelCall>();
    for (const call of calls.values()) lastOf.set(call.model, call);
    for (const call of calls.values()) {
      const total = lastOf.get(call.model) === call ? usage?.[call.model] : undefined;
      turn.trackModelCall({
        model: call.model, output: call.output, durationMs: call.end - call.start, endedAt: call.end,
        inputTokens: total && total.inputTokens + total.cacheReadInputTokens + total.cacheCreationInputTokens,
        outputTokens: total?.outputTokens });
    }
  }
}

function words(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined ? "" : JSON.stringify(content);
  return content.map((part) => (part?.type === "text" ? String(part.text) : JSON.stringify(part))).join("\n");
}
