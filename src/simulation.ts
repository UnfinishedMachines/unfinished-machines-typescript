// Simulations: tell a replay from real traffic, and use production's tool results.
//
// A simulation run gives your agent production inputs, by posting them to the endpoint you
// gave it or by calling the function you named for `unfinished-machines simulate`. There:
//
//   import { Simulation } from "unfinished-machines/simulation";
//
//   export async function replay(body: unknown) {            // the request, as JSON
//     const sim = Simulation.fromRequest(body, { server: "https://um.example.com" });
//     if (sim === null) return realTraffic(body);            // not a simulation
//     const status = await sim.toolOr("lookup_order", { order_id: id }, () => realLookup(id));
//     return { output: await myAgent(sim.input, status), tool_calls: sim.toolCalls };
//   }
//
// `toolOr` gives what production got back for that call, or runs the real tool when
// production never made it. Nothing here needs the SDK to be set up, and only `fetch` is used.

import { isRedirect, safeAddress, yes } from "./address.ts";

/** The tool failed in production, so it fails in the replay: the message is production's. */
export class SimulatedToolError extends Error {
  constructor(message: string) { super(message); this.name = "SimulatedToolError"; }
}

export interface ToolResult {
  matched: boolean;          // production called this tool; `output` is what it returned
  output: string;
  error?: string;            // set when the call failed in production
  exact: boolean;            // the arguments were the same as production's
  reason: string;            // when not matched: why
}

export interface ToolCall { name: string; simulated?: boolean; error?: string; [key: string]: unknown }

export interface SimulationOptions {
  /** The address of your Unfinished Machines server. Given, simulated tools are asked for
   *  only there: a request that names another address gets no simulated tools. */
  server?: string;
  timeoutMs?: number;
  /** Ask for simulated tools over plain http on any host. Default: UM_ALLOW_HTTP; otherwise only
   *  https, or http to a local host, is used. */
  allowHttp?: boolean;
}

const text = (value: unknown): string => (typeof value === "string" ? value : value == null ? "" : String(value));

/** One replay, as read from the request a simulation run sent. */
export class Simulation {
  input = "";
  runId = "";
  replayId = "";
  productionEventId = "";
  event = "";
  systemPrompt: string | undefined;                        // a prompt to try, from the playground
  pullRequest: Record<string, unknown> | undefined;        // {repo, number, head_sha, ...} for a pull request run
  toolsUrl = "";
  timeoutMs = 10_000;
  toolCalls: ToolCall[] = [];                              // for the answer's "tool_calls"
  #toolsToken = "";

  /** The replay a request body describes, or null when the body is not a simulation's.
   *  Check the request's bearer token yourself before trusting any of it. */
  static fromRequest(body: unknown, options: SimulationOptions = {}): Simulation | null {
    const request = body as { input?: unknown; event?: unknown; system_prompt?: unknown; simulation?: unknown } | null;
    const marker = request && typeof request === "object" ? request.simulation : undefined;
    if (!marker || typeof marker !== "object" || Array.isArray(marker) || typeof request!.input !== "string") return null;
    const from = marker as Record<string, unknown>;
    let url = text(from.tools_url), token = text(from.tools_token);
    if (options.server !== undefined && !url.startsWith(options.server.replace(/\/+$/, "") + "/")) { url = ""; token = ""; }
    if (!/^https?:\/\//.test(url)) { url = ""; token = ""; }
    // The token must not cross a network in the clear: https, or http to a local host.
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    if (url && !safeAddress(url, options.allowHttp ?? yes(env.UM_ALLOW_HTTP))) { url = ""; token = ""; }
    const made = new Simulation();
    made.input = request!.input as string;
    made.runId = text(from.run_id);
    made.replayId = text(from.replay_id);
    made.productionEventId = text(from.production_event_id);
    made.event = text(request!.event);
    const prompt = request!.system_prompt;
    made.systemPrompt = typeof prompt === "string" && prompt.trim() ? prompt : undefined;
    const pull = from.pull_request;
    made.pullRequest = pull && typeof pull === "object" && !Array.isArray(pull) ? (pull as Record<string, unknown>) : undefined;
    made.toolsUrl = url;
    made.#toolsToken = token;
    if (options.timeoutMs !== undefined) made.timeoutMs = options.timeoutMs;
    return made;
  }

  get canSimulateTools(): boolean {
    return Boolean(this.toolsUrl && this.#toolsToken && this.replayId);
  }

  /** What production got back from the tool `name` for the closest arguments. Never throws
   *  for a missing or unreachable result: `matched` is false and `reason` says why. The
   *  request is recorded on the run either way. */
  async tool(name: string, args: unknown = null): Promise<ToolResult> {
    const none = (reason: string): ToolResult => ({ matched: false, output: "", exact: false, reason });
    if (!this.canSimulateTools) return none("this request carries no simulated tools");
    let data: any;
    try {
      const response = await fetch(this.toolsUrl, {
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs),       // never followed: the token would go too
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.#toolsToken}`,
          "User-Agent": "unfinished-machines-node-simulation/1" },
        body: JSON.stringify({ replay_id: this.replayId, name, arguments: args ?? null }) });
      if (isRedirect(response)) return none(`the server answered with a redirect (${response.status}), which is not followed`);
      if (!response.ok) return none(`the server answered with status ${response.status}`);
      data = await response.json();
    } catch (error) {
      return none(`the server could not be reached (${(error as Error).name})`);
    }
    if (!data || typeof data !== "object" || !data.matched) return none(text(data?.reason) || "production did not call this tool");
    return { matched: true, output: text(data.output), exact: Boolean(data.exact), reason: "",
      ...(data.error ? { error: text(data.error) } : {}) };
  }

  /** Production's result for the tool if there is one, else the result of `call()`. A call
   *  that failed in production throws SimulatedToolError. Each use is added to `toolCalls`,
   *  ready to return as the answer's "tool_calls". */
  async toolOr<T>(name: string, args: unknown, call: () => T | Promise<T>): Promise<T | string> {
    const found = await this.tool(name, args);
    if (found.matched) {
      this.toolCalls.push({ name, simulated: true, ...(found.error ? { error: found.error } : {}) });
      if (found.error) throw new SimulatedToolError(found.error);
      return found.output;
    }
    try {
      const result = await call();
      this.toolCalls.push({ name, simulated: false });
      return result;
    } catch (error) {
      this.toolCalls.push({ name, simulated: false, error: (text((error as Error)?.message) || "Error").slice(0, 500) });
      throw error;
    }
  }
}
