// `unfinished-machines simulate`: run a simulation where your code is.
//
// A simulation replays production events against a changed agent. This command is for when
// no address runs the code you want to test. It runs in your CI, on the pull request's
// checkout:
//
//   npx unfinished-machines simulate --agent support --entry ./src/replay.ts#replay --fail-on-findings
//
// `--entry` names a function a file exports, `file#function`, with the contract of a replay
// endpoint: it takes the request (`{input, event, simulation}`; read it with
// `Simulation.fromRequest`) and returns `{output, tool_calls}`, or just the answer as text.
// It may be async. The command asks the server for the agent's newest production events,
// calls the function for each, sends back what it did, and prints the server's review.
//
// It reads a **read key** from UM_READ_KEY and the server from UM_ENDPOINT. In GitHub Actions
// on a pull request it names that pull request by itself, so the review is posted there.
// Inside a World it is given a run instead (UM_RUN_ID, UM_RUN_TOKEN, UM_ENTRY) and drives
// that. Exit status: 0 when the review is done; 1 with --fail-on-findings when it has
// findings; 2 when the run could not be made or nothing could be replayed.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { isRedirect, redirectHost, safeAddress, shown, yes } from "./address.ts";

const DEFAULT_ENDPOINT = "https://api.unfinishedmachines.com/v1";
const PULL = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
export const SIMULATE_USAGE = `usage: unfinished-machines simulate --agent NAME --entry FILE#FUNCTION [--events N]
           [--pull-request OWNER/REPO#N --sha COMMIT | --no-pull-request] [--label TEXT]
           [--fail-on-findings] [--read-key KEY] [--endpoint URL] [--timeout SECONDS] [--json]`;

class Problem extends Error {}

type Env = Record<string, string | undefined>;
type Entry = (request: Record<string, unknown>) => unknown;
export interface PullRequest { repo: string; number: number; head_sha: string }

/** The pull request a CI job is running for, from what GitHub Actions puts in the
 *  environment; undefined when the job is not for a pull request. */
export function pullRequestFromEnv(env: Env): PullRequest | undefined {
  const repo = env.GITHUB_REPOSITORY ?? "";
  let number = Number(/^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF ?? "")?.[1] ?? 0);
  let sha = "";
  if (env.GITHUB_EVENT_PATH) {
    try {
      const pull = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))?.pull_request;
      if (pull && typeof pull === "object") {
        if (Number.isInteger(pull.number) && pull.number > 0) number = pull.number;
        if (typeof pull.head?.sha === "string") sha = pull.head.sha;       // the commit pushed, not the merge commit
      }
    } catch { /* no event to read */ }
  }
  sha ||= env.GITHUB_SHA ?? "";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !number || !/^[0-9a-fA-F]{7,64}$/.test(sha)) return undefined;
  return { repo, number, head_sha: sha };
}

/** The function `file#function` names. The file is looked for from the working directory. */
async function load(entry: string): Promise<Entry> {
  const at = entry.lastIndexOf("#");
  if (at <= 0 || at === entry.length - 1) throw new Problem("--entry must be file#function, such as ./src/replay.ts#replay");
  const file = resolve(process.cwd(), entry.slice(0, at)), name = entry.slice(at + 1);
  let module: Record<string, unknown>;
  try {
    module = await import(pathToFileURL(file).href);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (!/\.[mc]?ts$/.test(file) || (code !== "ERR_UNKNOWN_FILE_EXTENSION" && code !== "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING")) {
      throw new Problem(`could not load ${entry}: ${(error as Error).name}: ${(error as Error).message}`);
    }
    // This Node does not read TypeScript by itself. Use the project's tsx if it has one.
    try {
      const tsx = createRequire(resolve(process.cwd(), "package.json")).resolve("tsx/esm/api");
      module = await (await import(pathToFileURL(tsx).href)).tsImport(pathToFileURL(file).href, import.meta.url);
    } catch {
      throw new Problem(`could not load ${entry}: Node ${process.versions.node} does not run TypeScript files. ` +
        "Use Node 22.18 or later, add tsx to the project, or point --entry at a JavaScript file");
    }
  }
  let target: unknown = module[name];
  if (target === undefined && module.default && typeof module.default === "object") target = (module.default as Record<string, unknown>)[name];
  if (target === undefined) throw new Problem(`could not load ${entry}: the file exports no ${name}`);
  if (typeof target !== "function") throw new Problem(`${entry} is not a function`);
  return target as Entry;
}

/** What the entry function returned, as the result the server takes. */
function answerOf(result: unknown): Record<string, unknown> {
  if (typeof result === "string") return { output: result };
  const given = result as { output?: unknown; tool_calls?: unknown; model?: unknown } | null;
  if (given && typeof given === "object" && typeof given.output === "string") {
    return { output: given.output,
      ...(Array.isArray(given.tool_calls) ? { tool_calls: given.tool_calls.filter((t) => t && typeof t === "object" && !Array.isArray(t)) } : {}),
      ...(typeof given.model === "string" ? { model: given.model } : {}) };
  }
  return { error: 'the entry function must return text, or an object with a text "output"' };
}

class Server {
  endpoint: string; key: string; timeoutMs: number;
  constructor(endpoint: string, key: string, timeoutMs: number) { this.endpoint = endpoint; this.key = key; this.timeoutMs = timeoutMs; }

  async call(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    let response: Response;
    try {
      // A redirect is never followed: the key would go with it.
      response = await fetch(`${this.endpoint}/${path}`, {
        method, redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs),
        headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json",
          "User-Agent": "unfinished-machines-node-simulate/1" },
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}) });
    } catch (error) {
      throw new Problem(`could not reach the server (${(error as Error).name})`);
    }
    if (isRedirect(response)) {
      throw new Problem(`the server answered with a redirect (${response.status}) to ${redirectHost(response)}, `
        + "which is not followed; check the endpoint");
    }
    const raw = await response.text();
    let data: any = {};
    try { data = JSON.parse(raw); } catch { /* not JSON */ }
    if (!response.ok) throw new Problem(`the server answered ${response.status}: ${data?.error?.message ?? raw.slice(0, 200)}`);
    return data;
  }
}

export async function simulate(argv: string[], env: Env = process.env): Promise<number> {
  let flags: Record<string, string | boolean | undefined>;
  try {
    flags = parseArgs({ args: argv, options: {
      agent: { type: "string" }, entry: { type: "string" }, events: { type: "string" },
      "pull-request": { type: "string" }, sha: { type: "string" }, "no-pull-request": { type: "boolean" },
      label: { type: "string" }, "fail-on-findings": { type: "boolean" }, "read-key": { type: "string" },
      endpoint: { type: "string" }, timeout: { type: "string" }, json: { type: "boolean" } } }).values;
  } catch (error) {
    console.error(`${(error as Error).message}\n${SIMULATE_USAGE}`);
    return 2;
  }
  // A World hands this command one run and a credential that works for that run only.
  const world = env.UM_RUN_ID && env.UM_RUN_TOKEN ? { runId: env.UM_RUN_ID, token: env.UM_RUN_TOKEN } : undefined;
  const key = world ? world.token : String(flags["read-key"] || env.UM_READ_KEY || "");
  const entryName = String(flags.entry || (world && env.UM_ENTRY) || "");
  if (!key) { console.error("set UM_READ_KEY (a read key of the project), or pass --read-key"); return 2; }
  if (!entryName || (!world && !flags.agent)) { console.error(`--agent and --entry are required\n${SIMULATE_USAGE}`); return 2; }
  const endpoint = String(flags.endpoint || env.UM_ENDPOINT || DEFAULT_ENDPOINT).replace(/\/+$/, "");
  // The key, and the tools token handed to the entry function, must not cross a network in the clear.
  if (!safeAddress(endpoint, yes(env.UM_ALLOW_HTTP))) {
    console.error(`the endpoint ${shown(endpoint)} is not https and its host is not local: the key would cross the network `
      + "in the clear. Use https, or set UM_ALLOW_HTTP=1 if the network in between is your own");
    return 2;
  }
  const seconds = flags.timeout === undefined ? 60 : Number(flags.timeout);
  let finished: any;
  try {
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Problem("--timeout must be a number of seconds");
    const entry = await load(entryName);
    const server = new Server(endpoint, key, seconds * 1000);
    let run: any, runId: string, toolsToken: string;
    if (world) {
      runId = world.runId; toolsToken = world.token;
      run = await server.call("GET", `simulations/client-runs/${encodeURIComponent(runId)}`);
    } else {
      const opening: Record<string, unknown> = { agent: flags.agent };
      if (flags.events !== undefined) {
        if (!/^\d+$/.test(String(flags.events))) throw new Problem("--events must be a number, 1 to 10");
        opening.events = Number(flags.events);
      }
      if (flags.label) opening.label = flags.label;
      const here = flags["no-pull-request"] ? undefined : pullRequestFromEnv(env);
      if (flags["pull-request"]) {
        const found = PULL.exec(String(flags["pull-request"]));
        const same = found && here && here.repo.toLowerCase() === found[1]!.toLowerCase() && here.number === Number(found[2]);
        const sha = flags.sha || (same ? here.head_sha : undefined);
        if (!found || !sha) {
          throw new Problem("--pull-request must be owner/repo#number, and needs --sha with the commit that is checked out");
        }
        opening.pull_request = { repo: found[1], number: Number(found[2]), head_sha: sha };
      } else if (here) {
        opening.pull_request = { ...here, ...(flags.sha ? { head_sha: flags.sha } : {}) };
      }
      run = await server.call("POST", "simulations/client-runs", opening);
      runId = run.run_id; toolsToken = run.tools_token;
    }
    const base = `simulations/client-runs/${encodeURIComponent(runId)}`;
    try {
      for (const replay of run.replays as any[]) {
        if ((replay.status ?? "pending") !== "pending") continue;
        const one = `${base}/replays/${encodeURIComponent(replay.replay_id)}`;
        await server.call("POST", `${one}/start`);
        // The tools token goes only to the server this command was pointed at.
        const simulation = { run_id: runId, replay_id: replay.replay_id, production_event_id: replay.production_event_id,
          tools_url: `${endpoint}/simulations/tools`, tools_token: toolsToken,
          ...(run.pull_request ? { pull_request: run.pull_request } : {}) };
        let result: Record<string, unknown>;
        try {
          result = answerOf(await entry({ input: replay.input, event: run.event, simulation }));
        } catch (error) {                                   // the agent failing is a result, not a crash
          if (!flags.json) console.error(error);
          result = { error: `the agent raised ${(error as Error)?.name ?? "Error"}: ${(error as Error)?.message ?? String(error)}`.slice(0, 500) };
        }
        await server.call("POST", `${one}/result`, result);
      }
    } finally {
      finished = await server.call("POST", `${base}/finish`);
    }
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    console.error(error.message);
    return 2;
  }
  const review = finished.run;
  if (flags.json) {
    console.log(JSON.stringify(finished, null, 2));
  } else {
    console.log(finished.review);
    const context = review.context ?? {};
    if (context.comment_url) console.log(`\nPosted on the pull request: ${context.comment_url}`);
    else if (context.comment_error) console.error(`\n${context.comment_error}`);
  }
  if (review.result === "incomplete" || review.result === "failed") return 2;
  return flags["fail-on-findings"] && finished.findings ? 1 : 0;
}
