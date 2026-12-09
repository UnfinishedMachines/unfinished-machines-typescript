// Records Claude Managed Agents sessions: `wrapManagedAgents(client, { userId })`.
//
// The agent runs at Anthropic, so there is nothing in this process to trace. What the app
// does see is the session's events: the messages it sends and the stream it reads. The
// wrapper watches both, on the client it is given, and records each turn as one event with
// a span for each model request and each tool call.
import { UnfinishedMachines, type Interaction } from "./index.ts";

export interface ManagedAgentsOptions {
  userId: string;
  /** The conversation. Default: the session's ID. */
  convoId?: string;
  /** The event's name. Default: "managed_agent_session". */
  event?: string;
  properties?: Record<string, unknown>;
  /** The client to record with. Default: a new one, configured from the environment. */
  um?: UnfinishedMachines;
}

export interface ManagedAgentsRecorder {
  /** Finish the turns still open, as they are. Call it when the app stops watching. */
  close(): Promise<void>;
}

// The parts of a session event that are read here (`@anthropic-ai/sdk`, resources/beta/sessions/events).
interface SessionEvent {
  type?: string;
  id?: string;
  processed_at?: string | null;
  content?: unknown;
  name?: string;
  mcp_server_name?: string;
  input?: unknown;
  tool_use_id?: string;
  mcp_tool_use_id?: string;
  custom_tool_use_id?: string;
  is_error?: boolean | null;
  model_request_start_id?: string;
  model_usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  error?: { message?: string; type?: string };
  stop_reason?: { type?: string };
}

interface Turn {
  interaction: Interaction;
  answer: string;
  tools: Map<string, { name: string; input: unknown; start?: number }>;
  requests: Map<string, number | undefined>;
  error: string;
}

const TOOL_USES = new Set(["agent.tool_use", "agent.mcp_tool_use", "agent.custom_tool_use"]);
// For each kind of result, the field that names its call.
const TOOL_RESULTS: Record<string, "tool_use_id" | "mcp_tool_use_id" | "custom_tool_use_id"> = {
  "agent.tool_result": "tool_use_id", "agent.mcp_tool_result": "mcp_tool_use_id",
  "user.custom_tool_result": "custom_tool_use_id", "user.tool_result": "tool_use_id",
};
const MAX_SEEN = 20_000;

function millis(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

/** The text of a list of content blocks. */
function words(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (block && typeof block.text === "string" ? block.text : null))
    .filter((part): part is string => part !== null).join("\n");
}

class Recorder implements ManagedAgentsRecorder {
  private readonly turns = new Map<string, Turn>();
  private readonly models = new Map<string, string>();
  private readonly seen = new Set<string>();
  private readonly um: UnfinishedMachines;
  private readonly options: ManagedAgentsOptions;

  constructor(um: UnfinishedMachines, options: ManagedAgentsOptions) {
    this.um = um;
    this.options = options;
  }

  sessionCreated(session: any): void {
    const model = session?.agent?.model;
    const id = typeof model === "string" ? model : model?.id;
    if (typeof id === "string" && typeof session?.id === "string") this.models.set(session.id, id);
  }

  sent(sessionId: string, events: unknown): void {
    if (!Array.isArray(events)) return;
    for (const event of events) if (event?.type === "user.message") this.begin(sessionId, words(event.content));
  }

  private begin(sessionId: string, input: string): void {
    if (this.turns.has(sessionId)) return;             // queued behind a turn that is still open
    const interaction = this.um.begin({
      userId: this.options.userId, event: this.options.event ?? "managed_agent_session", input,
      convoId: this.options.convoId ?? sessionId,
      properties: { ...this.options.properties, "anthropic.session.id": sessionId },
    });
    this.turns.set(sessionId, { interaction, answer: "", tools: new Map(), requests: new Map(), error: "" });
  }

  saw(sessionId: string, event: SessionEvent): void {
    const kind = event?.type;
    if (typeof kind !== "string") return;
    if (event.id) {                                    // a history fetch shown to us might repeat the stream
      if (this.seen.has(event.id)) return;
      this.seen.add(event.id);
      if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value!);
    }
    const at = millis(event.processed_at);
    if (kind === "user.message") return this.begin(sessionId, words(event.content));
    const turn = this.turns.get(sessionId);
    if (!turn) return;
    if (kind === "agent.message") {
      turn.answer = words(event.content) || turn.answer;
    } else if (TOOL_USES.has(kind)) {
      let name = event.name || "tool";
      if (kind === "agent.mcp_tool_use" && event.mcp_server_name) name = `${event.mcp_server_name}.${name}`;
      turn.tools.set(event.id ?? "", { name, input: event.input, start: at });
    } else if (kind in TOOL_RESULTS) {
      const id = event[TOOL_RESULTS[kind]!] ?? "";
      const call = turn.tools.get(id);
      if (!call) return;
      turn.tools.delete(id);
      const said = words(event.content);
      const end = at ?? call.start ?? Date.now();
      turn.interaction.trackTool({
        name: call.name, id, input: call.input, endedAt: end, durationMs: end - (call.start ?? end),
        ...(event.is_error ? { error: said || "the tool failed" } : { output: said }) });
    } else if (kind === "span.model_request_start") {
      turn.requests.set(event.id ?? "", at);
    } else if (kind === "span.model_request_end") {
      const usage = event.model_usage ?? {};
      const start = turn.requests.get(event.model_request_start_id ?? "");
      turn.requests.delete(event.model_request_start_id ?? "");
      const end = at ?? start ?? Date.now();
      turn.interaction.trackModelCall({
        model: this.models.get(sessionId) ?? "claude",
        // As in OpenTelemetry's conventions, input tokens include the cache's.
        inputTokens: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
        outputTokens: usage.output_tokens ?? 0,
        endedAt: end, durationMs: end - (start ?? end),
        ...(event.is_error ? { error: "the model request failed" } : {}) });
    } else if (kind === "session.error") {
      turn.error = String(event.error?.message || event.error?.type || "error").slice(0, 2000);
    } else if (kind === "session.status_idle") {
      const reason = event.stop_reason?.type ?? "";
      if (reason !== "requires_action") void this.finish(sessionId, reason);   // that one waits on the app
    } else if (kind === "session.status_terminated") {
      void this.finish(sessionId, "terminated");
    }
  }

  private async finish(sessionId: string, reason: string): Promise<void> {
    const turn = this.turns.get(sessionId);
    if (!turn) return;
    this.turns.delete(sessionId);
    for (const [id, call] of turn.tools) {
      // A call with no result in the stream: denied, or still waiting when the turn ended.
      const end = call.start ?? Date.now();
      turn.interaction.trackTool({ name: call.name, id, input: call.input, endedAt: end, durationMs: 0, error: "no result arrived" });
    }
    const properties: Record<string, unknown> = { stop_reason: reason };
    if (turn.error) properties.error = turn.error;
    await turn.interaction.finish({ output: turn.answer || undefined, model: this.models.get(sessionId), properties });
  }

  async close(): Promise<void> {
    for (const sessionId of [...this.turns.keys()]) await this.finish(sessionId, "not_finished");
  }
}

/** The SDK's stream, with each event shown to the recorder before the app gets it. */
function watchedStream<S extends object>(stream: S, see: (event: SessionEvent) => void): S {
  return new Proxy(stream, {
    get(target, key) {
      if (key === Symbol.asyncIterator) {
        return async function* () {
          for await (const event of target as unknown as AsyncIterable<SessionEvent>) {
            try { see(event); } catch { /* recording must never break the app */ }
            yield event;
          }
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Record the Managed Agents sessions that `client` (an `Anthropic` from `@anthropic-ai/sdk`) drives.
 *
 * Changes `client` in place: its `beta.sessions.create`, `beta.sessions.events.send` and
 * `beta.sessions.events.stream` go on working as before and are watched.
 */
export function wrapManagedAgents(client: any, options: ManagedAgentsOptions): ManagedAgentsRecorder {
  const recorder = new Recorder(options.um ?? new UnfinishedMachines(), options);
  const sessions = client.beta.sessions;
  const events = sessions.events;
  const create = sessions.create.bind(sessions);
  const send = events.send.bind(events);
  const stream = events.stream.bind(events);
  const quietly = (fn: () => void) => { try { fn(); } catch { /* recording must never break the app */ } };

  /** The SDK's promise, with what it resolves to passed through `seen` first. Its other members stay. */
  const watched = <P extends object>(promise: P, seen: (value: any) => any): P => new Proxy(promise, {
    get(target, key) {
      if (key === "then") {
        return (onFulfilled?: (value: any) => unknown, onRejected?: (reason: unknown) => unknown) =>
          (target as unknown as Promise<unknown>).then((value) => {
            let out = value;
            try { out = seen(value) ?? value; } catch { /* keep the SDK's value */ }
            return onFulfilled ? onFulfilled(out) : out;
          }, onRejected);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  sessions.create = (params: any, ...rest: unknown[]) => watched(create(params, ...rest), (session) => {
    recorder.sessionCreated(session);
    recorder.sent(session?.id, params?.initial_events);
  });
  events.send = (sessionId: string, params: any, ...rest: unknown[]) => {
    quietly(() => recorder.sent(sessionId, params?.events));
    return send(sessionId, params, ...rest);
  };
  events.stream = (sessionId: string, ...rest: unknown[]) =>
    watched(stream(sessionId, ...rest), (inner) => watchedStream(inner, (event) => recorder.saw(sessionId, event)));
  return recorder;
}
