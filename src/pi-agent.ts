// Records a Pi agent (`@earendil-works/pi-agent-core`): `subscribePiAgent(agent, { um, userId })`.
//
// Pi's `Agent` reports what it does to its subscribers: the messages of a run, each model
// answer with its usage, each tool it executes. One call of `agent.prompt()` is one run
// (`agent_start` to `agent_end`), and is recorded as one event with a span for each model
// call and each tool. Nothing of the agent is changed; the listener only reads.
import { UnfinishedMachines, type Interaction } from "./index.ts";

export interface PiAgentOptions {
  userId: string;
  /** The conversation. Default: the agent's `sessionId`, if it has one. */
  convoId?: string;
  /** The event's name. Default: "pi_agent_prompt". */
  event?: string;
  properties?: Record<string, unknown>;
  /** Keep the system prompt in each model call's input. Default: false. */
  captureSystemPrompt?: boolean;
  /** The client to record with. Default: a new one, configured from the environment. */
  um?: UnfinishedMachines;
}

export interface PiAgentRecorder {
  /** Stop listening, and finish the run that is open, as it is. */
  close(): Promise<void>;
}

// The parts of Pi's types that are read here (pi-agent-core's AgentEvent, pi-ai's messages).
interface PiMessage {
  role?: string;
  content?: unknown;
  model?: string;
  responseModel?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  stopReason?: string;
  errorMessage?: string;
  timestamp?: number;
  durationMs?: number;
}
interface PiEvent {
  type: string;
  message?: PiMessage;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: { content?: unknown } | unknown;
  isError?: boolean;
  durationMs?: number;
}
interface PiAgent {
  subscribe(listener: (event: any) => void | Promise<void>): () => void;
  sessionId?: string;
  state?: { systemPrompt?: string; messages?: unknown[] };
}

/** The text of a message's content: a string, or the text blocks of a list. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b && typeof b === "object" && typeof (b as any).text === "string")
    .map((b) => (b as any).text).join("\n");
}

/** A message as it is shown on a model call: its role and its content, nothing else of Pi's. */
function shown(message: unknown): unknown {
  const m = (message ?? {}) as PiMessage;
  return { role: m.role, content: m.content };
}

interface Run {
  turn: Interaction;
  answer: string;
  model?: string;
  stop?: string;
  error?: string;
  seen: unknown[];                                   // the transcript of this run so far
  tools: Map<string, { name: string; args: unknown; start: number }>;
}

export function subscribePiAgent(agent: PiAgent, options: PiAgentOptions): PiAgentRecorder {
  const um = options.um ?? new UnfinishedMachines();
  let run: Run | undefined;
  let before: unknown[] = [];                        // what the agent already held when the run began

  const begin = (input: string): Run => {
    const turn = um.begin({
      userId: options.userId, event: options.event ?? "pi_agent_prompt", input,
      convoId: options.convoId ?? agent.sessionId, properties: options.properties,
    });
    return { turn, answer: "", seen: [], tools: new Map() };
  };

  const finish = async (reason?: string): Promise<void> => {
    const current = run;
    if (!current) return;
    run = undefined;
    for (const [id, call] of current.tools)          // started and never ended: the run was cut short
      current.turn.trackTool({ name: call.name, id, input: call.args, error: "no result arrived" });
    const properties: Record<string, unknown> = { stop_reason: reason ?? current.stop ?? "stop" };
    if (current.error) properties.error = current.error.slice(0, 2000);
    await current.turn.finish({ output: current.answer || undefined, model: current.model, properties });
  };

  const see = (event: PiEvent): void | Promise<void> => {
    switch (event.type) {
      case "agent_start":
        before = [...(agent.state?.messages ?? [])].map(shown);
        return;
      case "message_end": {
        const message = event.message ?? {};
        if (message.role === "user") {
          run ??= begin(textOf(message.content));
          run.seen.push(shown(message));
          return;
        }
        if (!run && message.role === "system") {     // the Pi command line reports its system prompt
          before.push(shown(message));               // before the user's message: it opens no event
          return;
        }
        run ??= begin("");                           // a run continued without a new user message
        if (message.role !== "assistant") { run.seen.push(shown(message)); return; }
        const usage = message.usage ?? {};
        const failed = message.stopReason === "error" || message.stopReason === "aborted";
        const model = message.responseModel ?? message.model ?? "";
        // Pi keeps the system prompt as the transcript's first message. It is left out unless asked for.
        const input = [...before, ...run.seen].filter((m) => options.captureSystemPrompt || (m as PiMessage).role !== "system");
        run.turn.trackModelCall({
          model, input, output: [shown(message)],
          // As in OpenTelemetry's conventions, input tokens include the cache's.
          inputTokens: (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
          outputTokens: usage.output ?? 0,
          durationMs: message.durationMs,
          endedAt: message.timestamp !== undefined ? message.timestamp + (message.durationMs ?? 0) : undefined,
          error: failed ? (message.errorMessage ?? message.stopReason) : undefined,
        });
        run.seen.push(shown(message));
        run.model = model || run.model;
        run.stop = message.stopReason;
        if (failed) run.error = message.errorMessage ?? message.stopReason;
        run.answer = textOf(message.content) || run.answer;
        return;
      }
      case "tool_execution_start":
        if (run && event.toolCallId)
          run.tools.set(event.toolCallId, { name: event.toolName ?? "tool", args: event.args, start: Date.now() });
        return;
      case "tool_execution_end": {
        if (!run) return;
        const call = event.toolCallId ? run.tools.get(event.toolCallId) : undefined;
        if (event.toolCallId) run.tools.delete(event.toolCallId);
        const output = textOf((event.result as any)?.content) || event.result;
        const end = Date.now();
        run.turn.trackTool({
          name: event.toolName ?? call?.name ?? "tool", id: event.toolCallId, input: call?.args ?? event.args, output,
          durationMs: event.durationMs ?? (call ? end - call.start : 0), endedAt: end,
          error: event.isError ? (typeof output === "string" && output ? output : "the tool failed") : undefined,
        });
        return;
      }
      case "agent_end":
        return finish();
    }
  };

  const unsubscribe = agent.subscribe((event: PiEvent) => {
    try {
      const done = see(event);
      if (done) return done.catch(() => {});
    } catch {
      // Recording must never break the agent.
    }
  });

  return {
    close: async () => {
      unsubscribe();
      await finish("not_finished");
    },
  };
}
