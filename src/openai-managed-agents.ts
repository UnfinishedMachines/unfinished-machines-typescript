// Records OpenAI Agents API sessions: `wrapOpenAIManagedAgents(client, { um, userId })`.
//
// A session's agent runs at OpenAI, so there is nothing in this process to trace. What the
// app does see is the input it sends and the events it reads. The wrapper watches both, on
// the `openai` client it is given, and records each turn as one event: its prompt, its final
// answer, its token usage, and a span for each tool the agent used.
import type { Interaction, UnfinishedMachines } from "./index.ts";

export interface OpenAIManagedAgentsOptions {
  /** The client that sends what is recorded. */
  um: UnfinishedMachines;
  userId: string;
  /** Default: the session's ID. */
  convoId?: string;
  /** The event's name. Default "openai_agent_turn". */
  event?: string;
  properties?: Record<string, unknown>;
}

export interface OpenAIManagedAgentsRecorder {
  /** Finish the turns still open, as they are. Call it when the app stops reading. */
  close(): void;
}

const EVENT = "openai_agent_turn";
const TURN_SPAN = "openai.agent.turn";
const MAX_DONE = 10_000;
const TURN_ENDS: Record<string, string> = {
  "agent.session.turn.completed": "completed", "agent.session.turn.failed": "failed",
  "agent.session.turn.cancelled": "cancelled" };

type Any = any;   // the vendor's objects are read by field, not by type: the package is not a dependency

interface Turn {
  interaction: Interaction;
  answer: string;
  commentary: string;
  started: Map<string, number>;                                            // item id -> when it was first seen
  calls: Map<string, { name: string; input: unknown; start: number }>;     // function calls waiting for a result
  answered: Set<string>;                                                   // function calls whose result is recorded
}

/** The text of a string, or of a list of content parts. */
function words(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => part?.text).filter((t) => typeof t === "string").join("\n");
}

/** The text of what an app gives as input: a string, or a list of user messages. */
function inputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((message) => words(message?.content)).filter(Boolean).join("\n");
}

const said = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));
const seconds = (value: unknown): number | undefined => (typeof value === "number" && value > 0 ? Math.round(value * 1000) : undefined);

class Recorder implements OpenAIManagedAgentsRecorder {
  private readonly turns = new Map<string, Turn>();
  private readonly sessionOf = new Map<string, string>();    // turn id -> session id
  private readonly inputs = new Map<string, string>();       // session id -> input not yet in a turn
  private readonly models = new Map<string, string>();
  private readonly done = new Set<string>();                 // turns already finished
  private unsent = "";                                       // input given before the session had an id

  private readonly options: OpenAIManagedAgentsOptions;

  constructor(options: OpenAIManagedAgentsOptions) { this.options = options; }

  // --- what the app sends ---

  session(session: Any): void {
    const id = session?.id, model = session?.agent?.model;
    if (typeof id === "string" && typeof model === "string") this.models.set(id, model);
    if (typeof id === "string" && this.unsent) { this.inputs.set(id, this.unsent); this.unsent = ""; }
  }

  creating(body: Any): void {
    const given = inputText(body?.input);
    if (given) this.unsent = given;
  }

  sent(sessionId: string, events: unknown): void {
    for (const event of Array.isArray(events) ? events : []) {
      if (event?.type === "agent.session.input.message") {
        const given = inputText(event.input);
        if (given) this.inputs.set(sessionId, this.inputs.has(sessionId) ? `${this.inputs.get(sessionId)}\n${given}` : given);
      } else if (event?.type === "agent.session.input.tool_result") {
        const turn = this.turns.get(event.turn_id ?? "");
        if (turn) this.result(turn, event.call_id, event.output == null ? "" : words(event.output) || said(event.output), event.success === false);
      }
    }
  }

  // --- what the stream shows ---

  saw = (event: Any): void => {
    try { this.see(event); } catch { /* recording must never break the app */ }
  };

  private see(event: Any): void {
    const kind = event?.type;
    if (typeof kind !== "string") return;
    if (event.session != null) return this.session(event.session);       // created, idle, requires_action, ...
    const item = event.item;
    const turnId: string | undefined = event.turn_id || item?.turn_id;
    const sessionId: string = event.session_id || this.sessionOf.get(turnId ?? "") || "";
    if (kind === "error") {
      const message = String(event.error?.message || event.error?.type || "error").slice(0, 2000);
      for (const [openId, openSession] of this.sessionOf)
        if (openSession === sessionId) this.turns.get(openId)?.interaction.setProperty("error", message);
      return;
    }
    if (!turnId || this.done.has(turnId)) return;
    const turn = this.turn(turnId, sessionId, event.turn);
    if (kind === "agent.session.turn.item.added" && item?.id && !turn.started.has(item.id)) turn.started.set(item.id, Date.now());
    if (kind === "agent.session.turn.item.added" || kind === "agent.session.turn.item.done") this.item(turn, item, kind.endsWith(".done"));
    else if (kind in TURN_ENDS) this.finish(turnId, TURN_ENDS[kind]!, event.turn, event.usage);
  }

  private turn(turnId: string, sessionId: string, described: Any): Turn {
    const open = this.turns.get(turnId);
    if (open) return open;
    const properties: Record<string, unknown> = { ...this.options.properties, "openai.session.id": sessionId, "openai.turn.id": turnId };
    let input: string | undefined;
    if (described?.subagent_id) properties["openai.subagent.id"] = described.subagent_id;   // its prompt came from another agent
    else { input = this.inputs.get(sessionId); this.inputs.delete(sessionId); }
    const interaction = this.options.um.begin({
      userId: this.options.userId, event: this.options.event ?? EVENT, input,
      convoId: this.options.convoId || sessionId || undefined, model: this.models.get(sessionId), properties });
    const turn: Turn = { interaction, answer: "", commentary: "", started: new Map(), calls: new Map(), answered: new Set() };
    this.turns.set(turnId, turn);
    this.sessionOf.set(turnId, sessionId);
    return turn;
  }

  private item(turn: Turn, item: Any, done: boolean): void {
    const kind: unknown = item?.type, id: string = item?.id ?? "";
    const now = Date.now();
    let start = turn.started.get(id) ?? now;
    const failed = item?.status === "failed" || item?.status === "incomplete";
    if (kind === "function_call_output") {                                 // arrives as an item of its own
      return this.result(turn, item.call_id, item.output == null ? "" : words(item.output) || said(item.output),
                         failed || Boolean(item.error), item.error ? said(item.error) : "");
    }
    if (kind === "function_call") {                                        // shown when added and again when done
      const callId: string = item.call_id || id;
      if (!turn.answered.has(callId))
        turn.calls.set(callId, { name: item.name || "function", input: item.arguments, start: turn.calls.get(callId)?.start ?? start });
      return;
    }
    if (!done) return;
    const type = { "openai.tool.type": String(kind) };
    if (kind === "message") {
      if (item.role !== "assistant") return;
      const text = words(item.content);
      if (item.phase === "commentary") turn.commentary = text || turn.commentary;
      else turn.answer = text || turn.answer;
    } else if (kind === "mcp_call") {
      const name = item.server_label ? `${item.server_label}.${item.name}` : item.name;
      turn.interaction.recordStep("tool", name || "mcp_call", {
        input: item.arguments, output: item.output ?? undefined, start, end: now, attributes: type,
        failure: item.error || failed ? (item.error ? said(item.error) : "the call failed") : undefined });
    } else if (kind === "command_execution") {
      if (typeof item.duration_ms === "number" && item.duration_ms >= 0) start = now - Math.round(item.duration_ms);
      const code = item.exit_code;
      const bad = failed || (Number.isInteger(code) && code !== 0);
      turn.interaction.recordStep("tool", "command_execution", {
        input: item.command, output: item.output ?? undefined, start, end: now, failure: bad ? `exit code ${code}` : undefined,
        attributes: Number.isInteger(code) ? { ...type, "openai.command.exit_code": String(code) } : type });
    } else if (kind === "web_search_call") {
      turn.interaction.recordStep("tool", "web_search", {
        input: item.action, start, end: now, attributes: type, failure: failed ? "the search failed" : undefined });
    } else if (typeof kind === "string" && kind.endsWith("_call")) {       // sub-agent operations, computer use
      const { id: _id, turn_id: _turn, type: _type, status: _status, output: _output, ...detail } = item;
      turn.interaction.recordStep("tool", kind.slice(0, -5), {
        input: Object.keys(detail).length ? detail : undefined, start, end: now, attributes: type,
        failure: failed ? "the call failed" : undefined });
    }
  }

  private result(turn: Turn, callId: unknown, output: string, failed: boolean, error = ""): void {
    const call = typeof callId === "string" ? turn.calls.get(callId) : undefined;
    if (!call) return;
    turn.calls.delete(callId as string);
    turn.answered.add(callId as string);
    turn.interaction.recordStep("tool", call.name, {
      input: call.input, output, start: call.start, end: Date.now(), attributes: { "openai.tool.type": "function_call" },
      failure: failed ? error || output || "the call failed" : undefined });
  }

  private finish(turnId: string, status: string, described?: Any, usage?: Any): void {
    const turn = this.turns.get(turnId);
    const sessionId = this.sessionOf.get(turnId) ?? "";
    this.turns.delete(turnId);
    this.sessionOf.delete(turnId);
    this.done.add(turnId);
    if (this.done.size > MAX_DONE) this.done.delete(this.done.values().next().value as string);
    if (!turn) return;
    const now = Date.now();
    for (const call of turn.calls.values())
      turn.interaction.recordStep("tool", call.name, {
        input: call.input, start: call.start, end: call.start, failure: "no result arrived",
        attributes: { "openai.tool.type": "function_call" } });
    usage = usage ?? described?.usage;
    const model = this.models.get(sessionId) ?? "";
    const properties: Record<string, unknown> = { "openai.turn.status": status };
    if (described?.error) properties.error = String(described.error.message || said(described.error)).slice(0, 2000);
    if (usage != null) {
      // The service does not show its separate model requests, so the turn's own usage goes
      // on one span that stands for all of them.
      const attributes: Record<string, string> = {
        "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai",
        "gen_ai.usage.input_tokens": String(Math.trunc(usage.input_tokens || 0)),
        "gen_ai.usage.output_tokens": String(Math.trunc(usage.output_tokens || 0)) };
      const cached = usage.input_tokens_details?.cached_tokens;
      if (cached) attributes["gen_ai.usage.cache_read.input_tokens"] = String(Math.trunc(cached));
      const reasoning = usage.output_tokens_details?.reasoning_tokens;
      if (reasoning) attributes["gen_ai.usage.reasoning.output_tokens"] = String(Math.trunc(reasoning));
      if (model) attributes["gen_ai.request.model"] = model;
      turn.interaction.recordStep("llm", TURN_SPAN, {
        start: seconds(described?.started_at) ?? seconds(described?.created_at) ?? now,
        end: seconds(described?.completed_at) ?? now, attributes,
        failure: status === "failed" ? String(properties.error ?? "the turn failed") : undefined });
    }
    void turn.interaction.finish({ output: turn.answer || turn.commentary || undefined, model: model || undefined, properties });
  }

  close(): void {
    for (const turnId of [...this.turns.keys()]) {
      try { this.finish(turnId, "not_finished"); } catch { /* nothing more to do */ }
    }
  }
}

/** `stream`, showing each event to `see` before the app gets it. The app gets the object it always got. */
function watched(stream: Any, see: (event: Any) => void): Any {
  if (stream && typeof stream.iterator === "function") {
    // The client's stream reads everything through this one function (iteration, tee, the helpers).
    const original = stream.iterator.bind(stream);
    stream.iterator = async function* () {
      for await (const event of original()) { see(event); yield event; }
    };
    return stream;
  }
  if (stream && typeof stream[Symbol.asyncIterator] === "function") {
    return new Proxy(stream, { get(target, key) {
      if (key === Symbol.asyncIterator) return async function* () {
        for await (const event of target as AsyncIterable<Any>) { see(event); yield event; }
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }
  return stream;
}

/** `promise` with `then` applied to its value, kept as the client's own kind of promise when it has one. */
function chained(promise: Any, then: (value: Any) => Any): Any {
  return typeof promise?._thenUnwrap === "function" ? promise._thenUnwrap(then) : Promise.resolve(promise).then(then);
}

/**
 * Record the Agents API sessions that `client` (an `OpenAI`) drives.
 *
 * Changes `client` in place: `beta.agents.sessions.create` and `retrieve`, and the session's
 * `events.create` and `events.stream`, go on working as before and are watched (the
 * `sessions.stream` helper uses them). Returns the recorder, whose `close()` finishes any
 * turn that is still open.
 */
export function wrapOpenAIManagedAgents(client: Any, options: OpenAIManagedAgentsOptions): OpenAIManagedAgentsRecorder {
  const recorder = new Recorder(options);
  const quietly = (action: () => void): void => { try { action(); } catch { /* recording must never break the app */ } };
  const sessions = client.beta.agents.sessions;
  const events = sessions.events;
  const create = sessions.create.bind(sessions), retrieve = sessions.retrieve.bind(sessions);
  const send = events.create.bind(events), stream = events.stream.bind(events);

  sessions.create = (body: Any, ...rest: Any[]) => {
    quietly(() => recorder.creating(body));
    return chained(create(body, ...rest), (result) => {
      if (body?.stream) return watched(result, recorder.saw);
      quietly(() => recorder.session(result));
      return result;
    });
  };
  sessions.retrieve = (...args: Any[]) => chained(retrieve(...args), (session) => {
    quietly(() => recorder.session(session));
    return session;
  });
  events.create = (sessionId: string, params: Any, ...rest: Any[]) => {
    quietly(() => recorder.sent(sessionId, params?.events));
    return send(sessionId, params, ...rest);
  };
  events.stream = (...args: Any[]) => chained(stream(...args), (result) => watched(result, recorder.saw));
  return recorder;
}
