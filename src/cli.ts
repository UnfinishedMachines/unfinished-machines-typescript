#!/usr/bin/env node
// A small command-line tool for coding agents that set a project up.
//
//   unfinished-machines signup --org-name "Acme"    make an organisation and a write key
//   unfinished-machines check                       is the newest event complete?
//   unfinished-machines simulate --agent support --entry ./replay.ts#replay
//                                                   replay production events against this checkout
//
// `signup` prints the write key and the claim link, as JSON with --json. `check` reads
// UM_WRITE_KEY and exits 0 when the event is healthy, 1 when it is not, 2 on an error.
// `simulate` is described in simulate.ts. All read the server from UM_ENDPOINT, which must be
// https unless its host is local or UM_ALLOW_HTTP=1 is set: a key travels both ways here.
import { parseArgs } from "node:util";

import { isRedirect, redirectHost, safeAddress, shown, yes } from "./address.ts";
import { simulate, SIMULATE_USAGE } from "./simulate.ts";

const DEFAULT_ENDPOINT = "https://api.unfinishedmachines.com/v1";
const USAGE = `usage: unfinished-machines signup --org-name NAME [--source NAME] [--endpoint URL] [--json]
       unfinished-machines check [--write-key KEY] [--endpoint URL] [--json]
       ${SIMULATE_USAGE.replace("usage: ", "")}`;

async function ask(url: string, init: RequestInit): Promise<{ body: any; problem?: string }> {
  let response: Response;
  try {
    // A redirect is never followed: a key, or the one sign-up hands out, would go with it.
    response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    const cause = (error as { cause?: { message?: string } }).cause?.message;
    return { body: {}, problem: `could not reach the server: ${cause ?? String(error)}` };
  }
  if (isRedirect(response)) {
    return { body: {}, problem: `the server answered with a redirect (${response.status}) to ${redirectHost(response)}, `
      + "which is not followed; check the endpoint" };
  }
  const raw = await response.text();
  let body: any = {};
  try { body = JSON.parse(raw); } catch { /* not JSON */ }
  if (response.ok) return { body };
  return { body: {}, problem: `the server answered ${response.status}: ${body?.error?.message ?? raw.slice(0, 200)}` };
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "simulate") return simulate(rest);
  let flags: Record<string, string | boolean | undefined>;
  try {
    flags = parseArgs({ args: rest, options: {
      "org-name": { type: "string" }, source: { type: "string" }, "write-key": { type: "string" },
      endpoint: { type: "string" }, json: { type: "boolean" } } }).values;
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const endpoint = String(flags.endpoint || process.env.UM_ENDPOINT || DEFAULT_ENDPOINT).replace(/\/+$/, "");
  if ((command === "signup" || command === "check") && !safeAddress(endpoint, yes(process.env.UM_ALLOW_HTTP))) {
    console.error(`the endpoint ${shown(endpoint)} is not https and its host is not local: a key would cross the network `
      + "in the clear. Use https, or set UM_ALLOW_HTTP=1 if the network in between is your own");
    return 2;
  }
  if (command === "signup") {
    if (flags["org-name"] === undefined) { console.error(`--org-name is required\n${USAGE}`); return 2; }
    const { body, problem } = await ask(`${endpoint}/agent/signup`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ org_name: flags["org-name"], ...(flags.source ? { source: flags.source } : {}) }) });
    if (problem) { console.error(problem); return 2; }
    if (flags.json) { console.log(JSON.stringify(body, null, 2)); return 0; }
    console.log(`${body.env_var}=${body.write_key}\nUM_ENDPOINT=${body.endpoint}\n`);
    console.log("Save the write key in the app's environment; do not commit it.");
    console.log(`Give this link to the person you are working for. It works once, for ${body.claim_expires_in_hours} hours:`);
    console.log(body.claim_url);
    return 0;
  }
  if (command === "check") {
    const key = flags["write-key"] || process.env.UM_WRITE_KEY;
    if (!key) { console.error("set UM_WRITE_KEY, or pass --write-key"); return 2; }
    const { body, problem } = await ask(`${endpoint}/agent/integration-check`, { headers: { Authorization: `Bearer ${key}` } });
    if (problem) { console.error(problem); return 2; }
    if (flags.json) console.log(JSON.stringify(body, null, 2));
    else { console.log(body.status); if (body.fix) console.log(body.fix); }
    return body.status === "healthy" ? 0 : 1;
  }
  console.error(USAGE);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
