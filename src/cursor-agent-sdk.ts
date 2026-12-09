// Records runs of the Cursor Agent SDK: `wrapCursorAgentSdk(cursor, { um, userId })`.
//
// `@cursor/sdk` starts an agent (on this machine or in Cursor's cloud) and hands the app a
// run to read. The wrapper returns the same module with `Agent.create`, `Agent.resume` and
// `Agent.prompt` watched: each run becomes one event, with a span for each tool call and
// each block of thinking the run reports, and one model-call span with the run's tokens.
// Whatever the app reads (`run.stream()`, `run.wait()`, `run.conversation()`) is passed on
// unchanged, and a run is recorded once, however many of them the app uses.
import type { Interaction, UnfinishedMachines } from "./index.ts";

export interface CursorAgentSdkOptions {
  /** The client to record with. */
  um: UnfinishedMachines;
  userId: string;
  /** The conversation. Default: the agent's ID, so the runs of one agent are one conversation. */
  convoId?: string;
  /** The event's name. Default: "cursor_agent_run". */
  event?: string;
  properties?: Record<string, unknown>;
}

// The parts of `@cursor/sdk` that are used here (its run.d.ts, messages.d.ts, agent.d.ts).
interface Usage { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }
interface Model { id: string }
interface RunResult { id?: string; status?: string; result?: string; error?: { message?: string; code?: string }; model?: Model; usage?: Usage; durationMs?: number }
interface Run extends RunResult {
  id: string;
  agentId: string;
  stream(): AsyncGenerator<any, void>;
  wait(): Promise<RunResult>;
  conversation(): Promise<any>;
}
interface SdkAgent {
  agentId: string;
  model?: Model;
  send(message: any, options?: any): Promise<Run>;
}
interface AgentStatics {
  create(options: any): Promise<SdkAgent>;
  resume(agentId: string, options?: any): Promise<SdkAgent>;
  prompt(message: string, options?: any): Promise<RunResult>;
}

/** One message of `run.stream()` (an `SDKMessage`). */
interface Message {
  type?: string;
  model?: Model;
  message?: { content?: unknown };
  call_id?: string;
  name?: string;
  status?: string;
  args?: unknown;
  result?: unknown;
  text?: string;
  thinking_duration_ms?: number;
  usage?: Usage;
}

const EVENT = "cursor_agent_run";
const ENDED = new Set(["FINISHED", "ERROR", "CANCELLED", "EXPIRED"]);

/** A view of `target` with some members replaced. Everything else runs on `target` itself. */
function over<T extends object>(target: T, replaced: Record<string, unknown>): T {
  return new Proxy(target, {
    get(inner, key) {
      if (typeof key === "string" && key in replaced) return replaced[key];
      const value = Reflect.get(inner, key, inner);
      return typeof value === "function" && !/^class\s/.test(Function.prototype.toString.call(value)) ? value.bind(inner) : value;
    },
  });
}

/** The text an assistant message holds. */
function words(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("");
}

class RunRecord {
  private readonly interaction: Interaction;
  private readonly started = Date.now();
  private readonly tools = new Map<string, { name: string; input: unknown; start: number }>();
  private answer = "";
  private usage: Usage | undefined;
  private model: string | undefined;
  private reported = "";
  private done = false;

  constructor(interaction: Interaction, model: string | undefined) {
    this.interaction = interaction;
    this.model = model;
  }

  saw(message: Message): void {
    try { this.read(message); } catch { /* recording never breaks the app */ }
  }

  private read(message: Message): void {
    const now = Date.now();
    if (message.type === "system") {
      if (message.model?.id) this.model = message.model.id;
    } else if (message.type === "assistant") {
      this.answer += words(message.message?.content);
    } else if (message.type === "tool_call" && message.call_id) {
      if (message.status === "running") {
        if (!this.tools.has(message.call_id))
          this.tools.set(message.call_id, { name: message.name ?? "tool", input: message.args, start: now });
        else if (message.args !== undefined) this.tools.get(message.call_id)!.input = message.args;
        return;
      }
      // A call that was never seen running is recorded with no duration.
      const call = this.tools.get(message.call_id) ?? { name: message.name ?? "tool", input: message.args, start: now };
      this.tools.delete(message.call_id);
      const failed = message.status === "error";
      this.interaction.recordStep("tool", call.name, {
        input: message.args ?? call.input, output: message.result, start: call.start, end: now,
        failure: failed ? (typeof message.result === "string" ? message.result : JSON.stringify(message.result ?? "the tool failed")) : undefined,
      });
    } else if (message.type === "thinking" && message.text) {
      this.interaction.recordStep("task", "thinking", {
        output: message.text, start: now - (message.thinking_duration_ms ?? 0), end: now });
    } else if (message.type === "usage") {
      this.usage = message.usage;
    } else if (message.type === "status" && message.status && ENDED.has(message.status)) {
      this.reported = message.status.toLowerCase();
    }
  }

  /** Close the event, once. `run` is the run or its result, read for what the stream did not say. */
  async finish(run: RunResult | undefined, fallback: string, failure?: unknown): Promise<void> {
    if (this.done) return;
    this.done = true;
    try {
      const now = Date.now();
      for (const call of this.tools.values())
        this.interaction.recordStep("tool", call.name, { input: call.input, start: call.start, end: now, failure: "no result arrived" });
      const usage = run?.usage ?? this.usage;
      const model = run?.model?.id ?? this.model;
      let status = run?.status && run.status !== "running" ? run.status : this.reported || fallback;
      if (failure !== undefined) status = "error";
      const error = failure !== undefined ? String(failure instanceof Error ? failure.message : failure) : run?.error?.message;
      if (usage || model) {
        const attributes: Record<string, string> = { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "cursor" };
        if (model) attributes["gen_ai.request.model"] = model;
        for (const [name, value] of [
          ["gen_ai.usage.input_tokens", usage?.inputTokens], ["gen_ai.usage.output_tokens", usage?.outputTokens],
          ["gen_ai.usage.cache_read.input_tokens", usage?.cacheReadTokens],
          ["gen_ai.usage.cache_write.input_tokens", usage?.cacheWriteTokens],
          ["gen_ai.usage.reasoning.output_tokens", usage?.reasoningTokens]] as const)
          if (typeof value === "number") attributes[name] = String(value);
        // Cursor reports tokens for the run, not for each model request inside it.
        this.interaction.recordStep("llm", `chat ${model ?? "cursor"}`, {
          start: run?.durationMs !== undefined ? now - run.durationMs : this.started, end: now,
          failure: status === "error" ? error ?? "the run failed" : undefined, attributes });
      }
      const properties: Record<string, unknown> = { status };
      if (error) properties.error = error.slice(0, 2000);
      if (run?.error?.code) properties.error_code = run.error.code;
      if (run?.id) properties["cursor.run_id"] = run.id;
      await this.interaction.finish({ output: (run?.result ?? this.answer) || undefined, model, properties });
    } catch { /* recording never breaks the app */ }
  }
}

/**
 * The `@cursor/sdk` module with its runs recorded. Use what it returns in place of the module:
 * `const cursor = wrapCursorAgentSdk(await import("@cursor/sdk"), { um, userId })`.
 * For another user or conversation, wrap again.
 */
export function wrapCursorAgentSdk<T extends { Agent: AgentStatics }>(cursor: T, options: CursorAgentSdkOptions): T {
  const { um, userId } = options;
  const event = options.event ?? EVENT;

  const begin = (input: unknown, agentId: string | undefined, model: string | undefined): RunRecord => {
    const text = typeof input === "string" ? input : typeof (input as any)?.text === "string" ? (input as any).text : undefined;
    const interaction = um.begin({
      userId, event, input: text, convoId: options.convoId ?? agentId, model,
      properties: { ...options.properties, ...(agentId ? { "cursor.agent_id": agentId } : {}) } });
    return new RunRecord(interaction, model);
  };

  const watchedRun = (run: Run, record: RunRecord): Run => over(run, {
    stream: () => (async function* () {
      let failure: unknown;
      let ended = false;
      try {
        for await (const message of run.stream()) { record.saw(message); yield message; }
        ended = true;
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        // An app that stops reading early leaves the run going: say so, not that it finished.
        await record.finish(ended || failure !== undefined ? run : undefined, "not_finished", failure);
      }
    })(),
    wait: async () => {
      try {
        const result = await run.wait();
        await record.finish(result, "finished");
        return result;
      } catch (error) {
        await record.finish(run, "error", error);
        throw error;
      }
    },
    conversation: async () => {
      try {
        const turns = await run.conversation();
        await record.finish(run, "finished");
        return turns;
      } catch (error) {
        await record.finish(run, "error", error);
        throw error;
      }
    },
  });

  const watchedAgent = (agent: SdkAgent): SdkAgent => over(agent, {
    send: async (message: unknown, sendOptions?: { model?: Model }) => {
      const record = begin(message, agent.agentId, sendOptions?.model?.id ?? agent.model?.id);
      let run: Run;
      try {
        run = await agent.send(message, sendOptions);
      } catch (error) {
        await record.finish(undefined, "error", error);
        throw error;
      }
      return watchedRun(run, record);
    },
  });

  const agentClass = over(cursor.Agent, {
    create: async (createOptions: any) => watchedAgent(await cursor.Agent.create(createOptions)),
    resume: async (agentId: string, resumeOptions?: any) => watchedAgent(await cursor.Agent.resume(agentId, resumeOptions)),
    prompt: async (message: string, promptOptions?: { model?: Model }) => {
      const record = begin(message, undefined, promptOptions?.model?.id);
      try {
        const result = await cursor.Agent.prompt(message, promptOptions);
        await record.finish(result, "finished");
        return result;
      } catch (error) {
        await record.finish(undefined, "error", error);
        throw error;
      }
    },
  });

  // A module namespace cannot be changed, so the wrapped module is a copy with `Agent` replaced.
  return { ...cursor, Agent: agentClass };
}
