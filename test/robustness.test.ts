// The delivery rules every SDK follows: the key goes over TLS only, no redirect is followed,
// what is retried and what is not, a switch that turns it all off, what is given up on kept on
// disk. Each test talks to stand-ins on this machine.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { backoff, localHost, ReadError, Reader, RETRY_WAITS, safeAddress, UnfinishedMachines, type Options } from "../src/index.ts";
import { Simulation } from "../src/simulation.ts";
import { safeAddress as browserSafe, TIMING, UnfinishedMachines as BrowserClient } from "../src/browser.ts";

type Reply = number | { status: number; headers?: Record<string, string>; body?: unknown };
interface Hit { path: string; method: string; items: any[] }

/** A server on this machine that answers as `decide` says, and keeps what it was sent. */
async function standIn(host = "127.0.0.1"): Promise<{ server: Server; url: string; port: number; hits: Hit[];
                                                     decide: { fn: (hit: Hit) => Reply } }> {
  const hits: Hit[] = [];
  const decide = { fn: (_hit: Hit): Reply => 200 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let raw = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") raw = gunzipSync(raw);
      let items: any[] = [];
      try { const data = JSON.parse(raw.toString("utf8") || "null"); items = Array.isArray(data) ? data : [data]; } catch { /* bytes */ }
      const hit = { path: req.url ?? "", method: req.method ?? "", items };
      hits.push(hit);
      const reply = decide.fn(hit);
      const { status, headers = {}, body = { accepted: items.length } } = typeof reply === "number" ? { status: reply } : reply;
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const port = (server.address() as { port: number }).port;
  return { server, url: `http://127.0.0.1:${port}/v1`, port, hits, decide };
}

let main: Awaited<ReturnType<typeof standIn>>;
let other: Awaited<ReturnType<typeof standIn>>;
const logs: string[] = [];
const logger = { warn: (m: string) => logs.push("warn " + m), error: (m: string) => logs.push("error " + m),
                 info: (m: string) => logs.push("info " + m) };
const KEY = "um_wk_secret_test_key";
const ENV = ["UM_ALLOW_HTTP", "UM_DISABLED", "UM_FAILED_DIR", "UM_FAILED_DIR_MAX_MB"];
const make = (options: Options = {}) => new UnfinishedMachines({
  writeKey: KEY, endpoint: main.url, tracing: false, uploadIntervalMs: 60_000, logger, handleSigterm: false, ...options });
const track = (um: UnfinishedMachines, eventId: string, input = "x") =>
  um.trackAi({ userId: "u", event: "chat", input, output: "y", eventId });
const ids = (hits: Hit[]) => hits.filter((h) => h.path.endsWith("/events/track")).flatMap((h) => h.items.map((i) => i.event_id));
/** Nothing is ever sent to these: `.invalid` names never resolve. */
const FAR = "http://ingest.example.invalid/v1";

before(async () => {
  RETRY_WAITS[0] = 10; RETRY_WAITS[1] = 10;
  main = await standIn();
  other = await standIn();
});
after(() => { for (const s of [main, other]) { s.server.closeAllConnections(); s.server.close(); } });
beforeEach(() => {
  main.hits.length = 0; other.hits.length = 0; logs.length = 0;
  main.decide.fn = () => 200; other.decide.fn = () => 200;
});
afterEach(() => { for (const name of ENV) delete process.env[name]; });

// --- R1: the key goes over TLS, or stays on a local network ---

test("which hosts plain http may go to", () => {
  for (const host of ["localhost", "api.localhost", "127.0.0.1", "127.8.9.1", "::1", "10.1.2.3", "172.16.0.1",
                      "172.31.255.255", "192.168.1.1", "169.254.169.254", "fd12::1", "fc00::5", "server", "minio",
                      "db.local", "ingest.internal", "ingest.corp.internal"]) {
    assert.equal(localHost(host), true, host);
  }
  for (const host of ["example.com", "8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.1.1", "2001:db8::1", "fe80::1",
                      "api.unfinishedmachines.com", "local.example.com", "internal.example.com", ""]) {
    assert.equal(localHost(host), false, host);
  }
  assert.equal(safeAddress("https://example.com/v1", false), true);
  assert.equal(safeAddress("http://example.com/v1", false), false);
  assert.equal(safeAddress("http://example.com/v1", true), true);
  assert.equal(safeAddress("http://[::1]:8000/v1", false), true);
  assert.equal(safeAddress("http://server:8000/v1", false), true);
  assert.equal(safeAddress("ftp://127.0.0.1/v1", true), false);
  assert.equal(safeAddress("not a url", true), false);
  // The browser client has the same rule.
  for (const [url, allow] of [["http://example.com/v1", false], ["http://10.0.0.2/v1", false], ["https://x.example/v1", false],
                              ["http://example.com/v1", true], ["http://[fd00::1]/v1", false], ["http://app.internal/v1", false]] as const) {
    assert.equal(browserSafe(url, allow), safeAddress(url, allow), url);
  }
});

test("an http endpoint on a host that is not local sends nothing, and says so once without the key", async () => {
  const um = make({ endpoint: "http://user:pw@ingest.example.invalid/v1" });
  assert.equal(um.enabled, false);
  assert.equal(track(um, "e1"), undefined);
  assert.deepEqual(await um.flush(), { delivered: true, pending: 0, dropped: 0, timedOut: false });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /^error the endpoint http:\/\/ingest\.example\.invalid\/v1 is not https/);
  assert.ok(!logs[0]!.includes(KEY) && !logs[0]!.includes("pw"));

  // Allowed with the option, or with UM_ALLOW_HTTP, and for a local host without either.
  assert.equal(make({ endpoint: FAR, allowHttp: true }).enabled, true);
  process.env.UM_ALLOW_HTTP = "1";
  assert.equal(make({ endpoint: FAR }).enabled, true);
  delete process.env.UM_ALLOW_HTTP;
  for (const endpoint of ["http://server:8000/v1", "http://10.0.0.7/v1", "http://ingest.internal/v1", "https://ingest.example.invalid/v1"]) {
    assert.equal(make({ endpoint }).enabled, true, endpoint);
  }
  const local = make();
  track(local, "local");
  assert.equal((await local.flush()).delivered, true);
  assert.deepEqual(ids(main.hits), ["local"]);
  await local.close();
});

test("an upload address that is not https and not local gets no bytes, and the event goes without them", async () => {
  main.decide.fn = (hit) => (hit.path.endsWith("/objects")
    ? { status: 200, body: { uploaded: false, upload: { method: "PUT", url: "http://store.example.invalid/bucket/o?sig=1", headers: {} } } }
    : 200);
  const um = make();
  um.trackAi({ userId: "u", event: "chat", input: "x", eventId: "att",
               attachments: [{ type: "image", name: "a.png", value: new Uint8Array(2000).fill(7) }] });
  assert.equal((await um.flush()).delivered, true);
  const event = main.hits.find((h) => h.path.endsWith("/events/track"))!.items[0];
  assert.deepEqual(event.properties["um.upload_failed"], [{ name: "a.png", reason: "failed" }]);
  assert.equal(main.hits.filter((h) => h.method === "PUT").length, 0);
  assert.equal(logs.filter((l) => l.includes("upload address")).length, 1);
  await um.close();
});

// --- R2: no redirect is followed ---

test("a redirect is not followed and counts as refused; nothing reaches where it points", async () => {
  for (const status of [301, 307, 308]) {
    main.hits.length = 0; logs.length = 0;
    main.decide.fn = () => ({ status, headers: { Location: `http://127.0.0.1:${other.port}/v1/events/track` } });
    const um = make();
    track(um, `r-${status}`);
    track(um, `s-${status}`);
    const result = await um.flush();
    assert.equal(result.dropped, 2, String(status));
    assert.equal(result.pending, 0);
    assert.equal(main.hits.length, 1);                    // refused: not tried again
    assert.ok(logs.some((l) => l.includes(`redirect (${status}) to 127.0.0.1:${other.port}`)), logs.join("\n"));
    await um.close();
  }
  assert.equal(other.hits.length, 0);
});

test("an upload that is redirected is given up on; the bytes go nowhere else", async () => {
  main.decide.fn = (hit) => {
    if (hit.path.endsWith("/objects")) return { status: 200, body: { uploaded: false, upload: { url: `${main.url}/put`, headers: {} } } };
    if (hit.path.endsWith("/put")) return { status: 307, headers: { Location: `http://127.0.0.1:${other.port}/put` } };
    return 200;
  };
  const um = make();
  um.trackAi({ userId: "u", event: "chat", input: "x", eventId: "moved",
               attachments: [{ type: "image", name: "b.png", value: new Uint8Array(2000).fill(9) }] });
  assert.equal((await um.flush()).delivered, true);
  assert.equal(main.hits.filter((h) => h.path.endsWith("/put")).length, 1);
  assert.equal(other.hits.length, 0);
  const event = main.hits.find((h) => h.path.endsWith("/events/track"))!.items[0];
  assert.deepEqual(event.properties["um.upload_failed"], [{ name: "b.png", reason: "failed" }]);
  await um.close();
});

// --- R3: what is retried ---

test("a 500 that passes is retried and delivered; an outage is kept until the server is back", async () => {
  let n = 0;
  main.decide.fn = () => (n++ < 2 ? 500 : 200);
  const um = make();
  track(um, "five-hundred");
  assert.deepEqual(await um.flush(), { delivered: true, pending: 0, dropped: 0, timedOut: false });
  assert.deepEqual(ids(main.hits.slice(-1)), ["five-hundred"]);

  for (const status of [502, 503, 504, 408, 425, 429]) {
    main.decide.fn = () => status;
    track(um, `out-${status}`);
    const kept = await um.flush();
    assert.deepEqual([kept.pending, kept.dropped], [1, 0], String(status));
    main.decide.fn = () => 200;
    assert.equal((await um.flush()).delivered, true, String(status));
  }
  await um.close();
});

test("401 three times in a row gives one louder error, then quiet", async () => {
  main.decide.fn = () => 401;
  const um = make({ uploadSize: 1 });
  for (let i = 0; i < 6; i++) track(um, `k-${i}`);
  assert.equal((await um.flush()).dropped, 6);
  const loud = logs.filter((l) => l.includes("nothing will be delivered until the write key or the endpoint"));
  assert.equal(loud.length, 1);
  assert.equal(logs.filter((l) => l.includes("status 401")).length, 3);           // the first three, then only the louder one
  assert.ok(!logs.join("\n").includes(KEY));
  // Once one gets through, the count starts again.
  main.decide.fn = () => 200;
  track(um, "ok");
  await um.flush();
  main.decide.fn = () => 403;
  logs.length = 0;
  track(um, "again");
  await um.flush();
  assert.equal(logs.filter((l) => l.includes("status 403")).length, 1);
  await um.close();
});

test("405 is refused at once", async () => {
  main.decide.fn = () => 405;
  const um = make();
  track(um, "m");
  assert.equal((await um.flush()).dropped, 1);
  assert.equal(main.hits.length, 1);
  await um.close();
});

test("every wait is between half and all of the doubled base, up to the cap", () => {
  for (let n = 0; n < 12; n++) {
    const full = Math.min(30_000, 1000 * 2 ** n);
    const waits = Array.from({ length: 300 }, () => backoff(1000, 30_000, n));
    assert.ok(waits.every((w) => w >= full / 2 && w <= full), String(n));
    assert.ok(Math.max(...waits) - Math.min(...waits) > full / 5, `no spread at ${n}`);
  }
});

// --- R5: a logger that throws costs nothing ---

test("a logger that throws neither stops delivery nor ends the process", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const bad = { warn() { throw new Error("warn broke"); }, error() { throw new Error("error broke"); } };
    let n = 0;
    main.decide.fn = () => (n++ === 0 ? 401 : 200);
    const um = make({ logger: bad, uploadSize: 1 });
    track(um, "first");                                  // refused, and logged through the broken logger
    track(um, "second");
    const result = await um.flush();
    assert.equal(result.dropped, 1);
    assert.deepEqual(ids(main.hits), ["first", "second"]);
    await um.close();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, []);
  } finally { process.off("unhandledRejection", onUnhandled); }
});

// --- R6: what is given up on, on disk ---

test("UM_FAILED_DIR gets each request given up on, owner-only, without the key", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "um-failed-")), "made");
  process.env.UM_FAILED_DIR = dir;
  main.decide.fn = () => 401;
  const um = make({ mask: (value) => (typeof value === "string" ? value.replaceAll("secret", "***") : value) });
  track(um, "refused-1", "my secret");
  track(um, "refused-2");
  assert.equal((await um.flush()).dropped, 2);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^\d{13}-[0-9a-f]{8}-events_track\.json$/);
  assert.equal(statSync(join(dir, files[0]!)).mode & 0o777, 0o600);
  const text = readFileSync(join(dir, files[0]!), "utf8");
  const saved = JSON.parse(text);
  assert.equal(saved.path, "events/track");
  assert.deepEqual(saved.body.map((e: any) => e.event_id), ["refused-1", "refused-2"]);
  assert.equal(saved.body[0].ai_data.input, "my ***");                // masked, as it was sent
  assert.ok(!text.includes(KEY));
  await um.close();
});

test("UM_FAILED_DIR also gets what the full queue drops, and what close drops", async () => {
  const dir = mkdtempSync(join(tmpdir(), "um-failed-"));
  process.env.UM_FAILED_DIR = dir;
  const um = make({ maxQueueSize: 2 });
  for (let i = 0; i < 4; i++) track(um, `q-${i}`);
  main.decide.fn = () => 503;
  await um.flush(500);
  const result = await um.close(200);
  assert.equal(result.delivered, false);
  const saved = readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
  assert.deepEqual(saved.flatMap((s) => s.body.map((e: any) => e.event_id)).sort(), ["q-0", "q-1", "q-2", "q-3"]);
});

test("past UM_FAILED_DIR_MAX_MB the oldest files are deleted to make room", async () => {
  const dir = mkdtempSync(join(tmpdir(), "um-failed-"));
  process.env.UM_FAILED_DIR = dir;
  process.env.UM_FAILED_DIR_MAX_MB = "0.004";               // about 4 kB
  main.decide.fn = () => 404;
  const um = make({ uploadSize: 1 });
  for (let i = 0; i < 20; i++) track(um, `cap-${String(i).padStart(2, "0")}`, "z".repeat(400));
  assert.equal((await um.flush()).dropped, 20);
  const names = readdirSync(dir).sort();
  const total = names.reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
  assert.ok(total <= 0.004 * 1024 * 1024, String(total));
  assert.ok(names.length >= 3 && names.length < 20, String(names.length));
  const kept = names.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")).body[0].event_id);
  // The newest is kept. Not checked by name order: files written in the same millisecond
  // sort by their random part.
  assert.ok(kept.includes("cap-19"), kept.join(","));
  assert.ok(!kept.includes("cap-00"));
  assert.equal(logs.filter((l) => l.includes("the oldest files are deleted")).length, 1);
  assert.equal(readdirSync(dir).filter((name) => name.endsWith(".tmp")).length, 0);
  await um.close();
});

// --- R7: the switch ---

test("UM_DISABLED sends nothing, uploads nothing, and says so once", async () => {
  for (const value of ["1", "true", "YES"]) {
    process.env.UM_DISABLED = value;
    logs.length = 0;
    const um = make();
    assert.equal(um.enabled, false);
    track(um, "off");
    um.trackAi({ userId: "u", event: "chat", input: "x", attachments: [{ type: "image", value: new Uint8Array(10) }] });
    um.begin({ userId: "u", event: "chat", input: "x" });
    assert.equal((await um.flush()).delivered, true);
    assert.deepEqual(logs, ["info UM_DISABLED is set: nothing will be sent"]);
  }
  // A logger without `info` gets the line as a warning.
  const lines: string[] = [];
  make({ logger: { warn: (m) => lines.push(m), error: (m) => lines.push(m) } });
  assert.deepEqual(lines, ["UM_DISABLED is set: nothing will be sent"]);
  process.env.UM_DISABLED = "0";
  assert.equal(make().enabled, true);
  assert.equal(main.hits.length + other.hits.length, 0);
});

// --- the browser client: the same rules, without environment variables ---

test("browser: an http endpoint that is not local sends nothing; a local one works", async () => {
  const lines: string[] = [];
  const quiet = { warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
  const um = new BrowserClient({ writeKey: KEY, endpoint: FAR, logger: quiet });
  const got = await um.trackAi({ userId: "u", event: "chat" });
  assert.equal(got.delivered, false);
  assert.equal(got.reason, "the endpoint is not https");
  assert.equal(lines.length, 1);
  assert.ok(!lines[0]!.includes(KEY));
  const local = new BrowserClient({ writeKey: KEY, endpoint: main.url, logger: quiet });
  assert.equal((await local.trackAi({ userId: "u", event: "chat", eventId: "b-local" })).delivered, true);
  assert.deepEqual(ids(main.hits), ["b-local"]);
});

test("browser: a redirect is refused and not followed; three refusals give one louder error", async () => {
  const saved = { ...TIMING };
  Object.assign(TIMING, { retryMs: 10, maxRetryMs: 40, attemptMs: 2000 });
  try {
    const lines: string[] = [];
    const quiet = { warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
    main.decide.fn = () => ({ status: 302, headers: { Location: `http://127.0.0.1:${other.port}/v1/events/track` } });
    const um = new BrowserClient({ writeKey: KEY, endpoint: main.url, logger: quiet, timeoutMs: 3000 });
    const got = await um.trackAi({ userId: "u", event: "chat" });
    assert.equal(got.delivered, false);
    assert.match(got.reason!, /redirect \(302\) to 127\.0\.0\.1:\d+/);
    assert.equal(main.hits.length, 1);
    assert.equal(other.hits.length, 0);
    main.decide.fn = () => 401;
    for (let i = 0; i < 4; i++) assert.equal((await um.trackAi({ userId: "u", event: "chat" })).delivered, false);
    assert.equal(lines.filter((l) => l.includes("nothing will be delivered until")).length, 1);
    assert.equal(lines.filter((l) => l.includes("refused it (401)") && !l.includes("in a row")).length, 2);   // then quiet
    let n = 0;
    main.decide.fn = () => (n++ < 2 ? 500 : 200);
    assert.equal((await um.trackAi({ userId: "u", event: "chat" })).delivered, true);
  } finally { Object.assign(TIMING, saved); }
});

// --- every other request in the package that carries a key ---

test("the Reader sends its key over https or to a local host only, and follows no redirect", async () => {
  assert.throws(() => new Reader({ readKey: "um_rk_x", endpoint: FAR }), /is not https and its host is not local/);
  try { new Reader({ readKey: "um_rk_secret", endpoint: FAR }); } catch (error) { assert.ok(!String(error).includes("um_rk_secret")); }
  assert.ok(new Reader({ readKey: "um_rk_x", endpoint: FAR, allowHttp: true }));
  process.env.UM_ALLOW_HTTP = "1";
  assert.ok(new Reader({ readKey: "um_rk_x", endpoint: FAR }));
  delete process.env.UM_ALLOW_HTTP;
  main.decide.fn = () => ({ status: 302, headers: { Location: `http://127.0.0.1:${other.port}/v1/events/count` } });
  const reader = new Reader({ readKey: "um_rk_x", endpoint: main.url });
  const error = await reader.count().then(() => undefined, (e: unknown) => e);
  assert.ok(error instanceof ReadError);
  assert.deepEqual([error.status, error.code], [302, "redirect"]);
  assert.match(error.message, new RegExp(`to 127\\.0\\.0\\.1:${other.port}`));
  assert.equal(other.hits.length, 0);
});

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
function command(args: string[], env: Record<string, string>): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const run = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    run.stdout.on("data", (c) => { out += c; });
    run.stderr.on("data", (c) => { out += c; });
    run.on("exit", (status) => resolve({ status, out }));
  });
}

test("the command line refuses an endpoint that is not https and not local, and follows no redirect", async () => {
  const entry = join(mkdtempSync(join(tmpdir(), "um-cli-")), "entry.mjs");
  writeFileSync(entry, "export function replay() { return 'ok'; }\n");
  const runs: [string[], Record<string, string>][] = [
    [["check"], { UM_WRITE_KEY: KEY }],
    [["signup", "--org-name", "Acme"], {}],
    [["simulate", "--agent", "support", "--entry", `${entry}#replay`, "--no-pull-request"], { UM_READ_KEY: "um_rk_secret" }],
  ];
  for (const [args, env] of runs) {
    const far = await command(args, { ...env, UM_ENDPOINT: FAR });
    assert.equal(far.status, 2, far.out);
    assert.match(far.out, /the endpoint http:\/\/ingest\.example\.invalid\/v1 is not https/);
    assert.ok(!far.out.includes(KEY) && !far.out.includes("um_rk_secret"));
    main.hits.length = 0;
    main.decide.fn = () => ({ status: 307, headers: { Location: `http://127.0.0.1:${other.port}/v1/elsewhere` } });
    const moved = await command(args, { ...env, UM_ENDPOINT: main.url });
    assert.equal(moved.status, 2, moved.out);
    assert.match(moved.out, new RegExp(`redirect \\(307\\) to 127\\.0\\.0\\.1:${other.port}`));
    assert.equal(main.hits.length, 1, args.join(" "));
  }
  // UM_ALLOW_HTTP lets it through: the request is tried, and a `.invalid` name never resolves.
  const allowed = await command(["check"], { UM_WRITE_KEY: KEY, UM_ENDPOINT: FAR, UM_ALLOW_HTTP: "1" });
  assert.equal(allowed.status, 2);
  assert.match(allowed.out, /could not reach the server/);
  assert.equal(other.hits.length, 0);
});

test("simulated tools are asked for over https or on a local host only, and follow no redirect", async () => {
  const body = (url: string) => ({ input: "hi", event: "chat", simulation: { run_id: "r", replay_id: "p", tools_url: url, tools_token: "um_sim_x" } });
  assert.equal(Simulation.fromRequest(body("http://um.example.invalid/v1/simulations/tools"))!.canSimulateTools, false);
  assert.equal(Simulation.fromRequest(body("http://um.example.invalid/v1/simulations/tools"), { allowHttp: true })!.canSimulateTools, true);
  assert.equal(Simulation.fromRequest(body("https://um.example.invalid/v1/simulations/tools"))!.canSimulateTools, true);
  main.decide.fn = () => ({ status: 307, headers: { Location: `http://127.0.0.1:${other.port}/v1/simulations/tools` } });
  const sim = Simulation.fromRequest(body(`${main.url}/simulations/tools`))!;
  assert.equal(sim.canSimulateTools, true);
  const got = await sim.tool("lookup_order", { id: 1 });
  assert.equal(got.matched, false);
  assert.match(got.reason, /redirect \(307\)/);
  assert.equal(main.hits.length, 1);
  assert.equal(other.hits.length, 0);
});
