// How the client behaves when the server is slow, down, or fails on one item.
// Each test talks to a scripted stand-in on localhost, not to the real server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { encode, RETRY_WAITS, sampled, UnfinishedMachines, type Options } from "../src/index.ts";

type Verdict = number | { hangMs: number };
interface Seen { path: string; items: any[]; headers: Record<string, unknown>; verdict: Verdict; size: number }

let http: Server;
let url = "";
let decide: (path: string, items: any[], size: number) => Verdict = () => 200;
let seen: Seen[] = [];
const logs: string[] = [];
const logger = { warn: (m: string) => logs.push("warn " + m), error: (m: string) => logs.push("error " + m) };
const sdkPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));

before(async () => {
  RETRY_WAITS[0] = 10; RETRY_WAITS[1] = 10;
  http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let raw = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") raw = gunzipSync(raw);
      const data = JSON.parse(raw.toString("utf8"));
      const items = Array.isArray(data) ? data : [data];
      const verdict = decide(req.url ?? "", items, raw.length);
      seen.push({ path: req.url ?? "", items, headers: req.headers, verdict, size: raw.length });
      const reply = () => { res.statusCode = typeof verdict === "number" ? verdict : 200; res.end(JSON.stringify({ accepted: items.length })); };
      if (typeof verdict === "number") reply();
      else setTimeout(reply, verdict.hangMs).unref();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(http.address() as { port: number }).port}/v1`;
});
after(() => { http.closeAllConnections(); http.close(); });
beforeEach(() => { decide = () => 200; seen = []; logs.length = 0; });

const make = (options: Options = {}) => new UnfinishedMachines({
  writeKey: "um_wk_test", endpoint: url, tracing: false, uploadIntervalMs: 60_000, logger, handleSigterm: false, ...options });
const delivered = () => seen.filter((s) => s.verdict === 200).flatMap((s) => s.items.map((i) => i.event_id)).sort();
const hasBad = (items: any[]) => items.some((i) => i.event_id === "bad");

// --- one bad item must not block the others (review finding 3) ---

test("an item the server fails on does not block the rest", async () => {
  decide = (_p, items) => (hasBad(items) ? 500 : 200);
  const um = make({ maxRetryAgeMs: 1500 });
  for (const id of ["a", "b", "bad", "c", "d"]) um.trackAi({ userId: "u", event: "chat", input: "x", output: "y", eventId: id });
  // A 500 is more often the server's trouble: the batch is tried whole for three rounds first.
  for (let round = 0; round < 2; round++) {
    const kept = await um.flush(10_000);
    assert.deepEqual([kept.pending, kept.dropped], [5, 0]);
    assert.deepEqual(delivered(), []);
  }
  const third = await um.flush(10_000);         // then split, to find the item
  assert.deepEqual(delivered(), ["a", "b", "c", "d"]);
  assert.equal(third.pending, 1);                 // the bad one is kept, alone
  assert.equal(third.dropped, 0);
  um.trackAi({ userId: "u", event: "chat", input: "x", output: "y", eventId: "later" });
  const fourth = await um.flush(10_000);
  assert.ok(delivered().includes("later"));       // it holds up nothing
  assert.equal(fourth.pending, 1);
  assert.ok(seen.slice(-2).some((s) => s.items.length === 1 && s.items[0].event_id === "bad"));
  await new Promise((r) => setTimeout(r, 1600));
  assert.equal((await um.flush(10_000)).dropped, 1);       // too old: given up on
  const posts = seen.length;
  assert.equal((await um.flush()).pending, 0);
  assert.equal(seen.length, posts);               // and it is never sent again
  await um.close();
});

test("a 400 for a batch is narrowed to the item, and a wrong key is not split", async () => {
  decide = (_p, items) => (hasBad(items) ? 400 : 200);
  const um = make();
  for (const id of ["a", "bad", "b"]) um.trackAi({ userId: "u", event: "chat", input: "x", output: "y", eventId: id });
  const result = await um.flush(10_000);
  assert.deepEqual(delivered(), ["a", "b"]);
  assert.equal(result.dropped, 1);
  assert.equal(result.pending, 0);
  seen = [];
  decide = () => 401;
  for (const id of ["a", "b", "c"]) um.trackAi({ userId: "u", event: "chat", input: "x", output: "y", eventId: id });
  assert.equal((await um.flush()).dropped, 3);
  assert.equal(seen.length, 1);
  await um.close();
});

test("an unreachable server keeps items until they are too old", async () => {
  const um = make({ endpoint: "http://127.0.0.1:1/v1", maxRetryAgeMs: 200 });
  um.trackAi({ userId: "u", event: "chat", input: "x", output: "y" });
  const first = await um.flush(2000);
  assert.equal(first.pending, 1);
  assert.equal(first.dropped, 0);
  await new Promise((r) => setTimeout(r, 300));
  const second = await um.flush(2000);
  assert.equal(second.pending, 0);
  assert.equal(second.dropped, 1);
  await um.close();
});

// --- flush keeps its promise about time (finding 4) ---

test("flush returns within its timeout while a send is stuck", async () => {
  decide = () => ({ hangMs: 8000 });
  const um = make();
  const turn = um.begin({ userId: "u", event: "chat", input: "x" });     // sent at once; it hangs
  await new Promise((r) => setTimeout(r, 200));
  um.trackAi({ userId: "u", event: "chat", input: "x", output: "y" });
  const started = Date.now();
  const result = await um.flush(1000);
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started}`);
  assert.equal(result.delivered, false);
  assert.ok(result.pending >= 1);
  const closing = Date.now();
  await um.close(300);
  assert.ok(Date.now() - closing < 1000);
  void turn;
});

function run(body: string, env: Record<string, string> = {}): Promise<{ code: number | null; signal: string | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", body], {
      env: { ...process.env, UM_WRITE_KEY: "um_wk_test", UM_ENDPOINT: url, SDK: sdkPath, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => { out += c; if (out.includes("ready") && env.KILL) child.kill(env.KILL as NodeJS.Signals); });
    child.stderr.on("data", (c) => { out += c; });
    child.on("exit", (code, signal) => resolve({ code, signal, out }));
  });
}
const quiet = `const logger = { warn() {}, error() {} };`;

test("awaiting finish() never ends the process early, with the server down or hanging", async () => {
  const script = `
    const { UnfinishedMachines } = await import(process.env.SDK);
    ${quiet}
    const um = new UnfinishedMachines({ tracing: false, logger, flushTimeoutMs: 1500 });
    const turn = um.begin({ userId: "u", event: "chat", input: "x" });
    await turn.finish({ output: "y" });
    await um.flush(500);
    console.log("after the awaits");
    await um.close(200);
    process.exit(0);`;
  const down = await run(script, { UM_ENDPOINT: "http://127.0.0.1:1/v1" });
  assert.equal(down.code, 0, down.out);
  assert.ok(down.out.includes("after the awaits"));
  decide = () => ({ hangMs: 8000 });
  const hanging = await run(script);
  assert.equal(hanging.code, 0, hanging.out);
  assert.ok(hanging.out.includes("after the awaits"));
});

// --- sizes (finding 7) ---

test("batches are capped by bytes, compressed, and a 413 drops only what is too large", async () => {
  const um = make();
  for (let i = 0; i < 6; i++) um.trackAi({ userId: "u", event: "chat", input: "é".repeat(500_000), output: "y", eventId: `big-${i}` });
  assert.equal((await um.flush(20_000)).delivered, true);
  assert.equal(seen.length, 2);                   // 1 MB of UTF-8 each: three per request, not six
  for (const s of seen) {
    assert.ok(s.size <= 4 * 1024 * 1024);
    assert.equal(s.headers["content-encoding"], "gzip");
  }
  um.trackAi({ userId: "u", event: "chat", input: "small", output: "y" });
  await um.flush();
  assert.equal(seen.at(-1)!.headers["content-encoding"], undefined);

  seen = [];
  decide = (_p, _items, size) => (size > 50_000 ? 413 : 200);
  for (const [id, n] of [["a", 10], ["huge", 80_000], ["b", 10], ["c", 30_000], ["d", 30_000]] as const) {
    um.trackAi({ userId: "u", event: "chat", input: "x".repeat(n), output: "y", eventId: id });
  }
  const result = await um.flush(10_000);
  assert.deepEqual(delivered(), ["a", "b", "c", "d"]);
  assert.equal(result.dropped, 1);
  assert.equal(result.pending, 0);
  await um.close();
});

test("text is never cut inside a character, and half a pair never reaches the wire", async () => {
  const um = make();
  const long = "a".repeat(999_985) + "😀".repeat(20);         // the cut lands inside an emoji
  um.trackAi({ userId: "u", event: "chat", input: long, output: "half \ud83d", eventId: "cut", properties: { n: NaN } });
  assert.equal((await um.flush()).delivered, true);
  const item = seen.find((s) => s.items[0]?.event_id === "cut")!.items[0];      // after one question about an upload
  assert.equal(item.ai_data.input.isWellFormed(), true);
  assert.ok(item.ai_data.input.endsWith("...[truncated]"));
  assert.equal(item.ai_data.output, "half �");
  assert.equal(item.properties.n, null);
  assert.equal(encode({ s: "\udc00x" }), '{"s":"�x"}');
  await um.close();
});

// --- the queue (finding 11) ---

test("the queue is capped by bytes and drops the oldest", async () => {
  const um = make({ maxQueueBytes: 250_000 });
  for (let i = 0; i < 5; i++) um.trackAi({ userId: "u", event: "chat", input: "x".repeat(100_000), output: "y", eventId: `q-${i}` });
  const result = await um.flush();
  assert.equal(result.dropped, 3);
  assert.deepEqual(delivered(), ["q-3", "q-4"]);
  await um.close();
});

test("a mask is applied before queueing and a throwing mask drops the field", async () => {
  const mask = (value: unknown) => {
    if (value === "explode") throw new Error("mask bug");
    return typeof value === "string" ? value.replaceAll("secret", "***") : value;
  };
  const um = make({ mask, tracing: true });
  um.trackAi({ userId: "u", event: "chat", input: "my secret", output: "explode", eventId: "m", properties: { note: "secret too", n: 3 } });
  const turn = um.begin({ userId: "u", event: "chat", input: "a secret", eventId: "p" });
  await turn.withTool("lookup", { input: "the secret" }, () => "explode");
  await turn.finish({ output: "explode" });
  assert.equal((await um.flush()).delivered, true);
  const event = seen.flatMap((s) => s.items).find((i) => i.event_id === "m");
  assert.deepEqual(event.ai_data, { input: "my ***" });
  assert.equal(event.properties.note, "*** too");
  assert.equal(event.properties.n, 3);
  const patches = seen.filter((s) => s.path.endsWith("track_partial")).flatMap((s) => s.items);
  assert.deepEqual(patches.map((p) => p.ai_data?.input).filter(Boolean), ["a ***"]);
  assert.ok(patches.every((p) => p.ai_data?.output === undefined));
  const wire = JSON.stringify(seen);
  assert.ok(!wire.includes("secret") && !wire.includes("explode"));
  assert.ok(wire.includes("the ***"));
  await um.close();
});

test("an indicator goes to the indicators route with its fields", async () => {
  const um = make();
  um.trackIndicator({ eventId: "e-ind", name: "thumbs_down", type: "feedback", sentiment: "NEGATIVE", comment: "slow" });
  um.trackIndicator({ eventId: "e-ind", name: "resolved" });
  assert.equal((await um.flush(10_000)).delivered, true);
  assert.deepEqual(seen.map((s) => s.path), ["/v1/indicators/track"]);
  const [first, second] = seen[0]!.items;
  assert.deepEqual([first.indicator_name, first.indicator_type, first.sentiment], ["thumbs_down", "feedback", "NEGATIVE"]);
  assert.deepEqual(first.properties, { comment: "slow" });
  assert.deepEqual([second.indicator_name, second.indicator_type], ["resolved", "default"]);
  assert.ok(seen[0]!.items.every((i) => Object.keys(i).every((k) => !k.startsWith("signal"))));
  assert.equal((um as any).trackSignal, undefined);
  await um.close();
});

test("sampling decides once per event, the same way as the Python SDK", async () => {
  // zlib.crc32(b"event-1") / 2**32 and friends, from Python.
  assert.equal(sampled("event-1", 0.5), true);
  assert.equal(sampled("event-2", 0.5), false);
  assert.equal(sampled("événement-3", 0.5), true);
  const um = make({ sampleRate: 0.3 });
  const kept: string[] = [];
  for (let i = 0; i < 300; i++) {
    const id = `s-${i}`;
    if (sampled(id, 0.3)) kept.push(id);
    const turn = um.begin({ userId: "u", event: "chat", input: "x", eventId: id });
    void turn.finish({ output: "y" });
    um.trackIndicator({ eventId: id, name: "thumbs_up" });
  }
  assert.ok(kept.length > 60 && kept.length < 120, String(kept.length));
  assert.equal((await um.flush(20_000)).delivered, true);
  assert.deepEqual([...new Set(seen.flatMap((s) => s.items.map((i) => i.event_id)))].sort(), kept.sort());
  await um.close();
});

test("patches say when they were made", async () => {
  const um = make();
  const turn = um.begin({ userId: "u", event: "chat", input: "x", eventId: "seq" });
  await um.flush();
  turn.setProperty("k", 1);
  await um.flush();
  await turn.finish({ output: "y" });
  const made: string[] = seen.map((s) => s.items[0].sent_at);
  assert.equal(made.length, 3);
  assert.ok(made.every((m) => /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(m)), made.join(" "));
  assert.ok(made[0]! < made[1]! && made[1]! < made[2]!);
  await um.close();
});

// --- process lifetime (finding 10) ---

test("SIGTERM flushes and the process still dies of it", async () => {
  const result = await run(`
    const { UnfinishedMachines } = await import(process.env.SDK);
    ${quiet}
    const um = new UnfinishedMachines({ tracing: false, logger, uploadIntervalMs: 60000 });
    um.trackAi({ userId: "u", event: "chat", input: "x", output: "y", eventId: "term" });
    console.log("ready");
    setTimeout(() => {}, 30000);`, { KILL: "SIGTERM" });
  assert.equal(result.signal, "SIGTERM", result.out);
  assert.deepEqual(delivered(), ["term"]);
});

test("SIGTERM leaves the application's own handler in charge", async () => {
  const result = await run(`
    const { UnfinishedMachines } = await import(process.env.SDK);
    ${quiet}
    const um = new UnfinishedMachines({ tracing: false, logger, uploadIntervalMs: 60000 });
    process.on("SIGTERM", () => { console.log("mine"); setTimeout(() => process.exit(7), 500); });
    um.trackAi({ userId: "u", event: "chat", input: "x", output: "y", eventId: "chained" });
    console.log("ready");
    setTimeout(() => {}, 30000);`, { KILL: "SIGTERM" });
  assert.equal(result.code, 7, result.out);
  assert.ok(result.out.includes("mine"));
  assert.deepEqual(delivered(), ["chained"]);
});

test("on a serverless runtime events are sent at once, and waitUntil gets the work", async () => {
  const result = await run(`
    const { UnfinishedMachines } = await import(process.env.SDK);
    ${quiet}
    const um = new UnfinishedMachines({ tracing: false, logger, uploadIntervalMs: 60000 });
    um.trackAi({ userId: "u", event: "chat", input: "x", output: "y", eventId: "lambda" });
    await new Promise((r) => setTimeout(r, 800));
    process.reallyExit?.(0);          // frozen: no exit hook runs
    process.exit(0);`, { AWS_LAMBDA_FUNCTION_NAME: "handler" });
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(delivered(), ["lambda"]);

  seen = [];
  const work: Promise<unknown>[] = [];
  const um = make({ waitUntil: (p) => { work.push(p); } });
  um.trackAi({ userId: "u", event: "chat", input: "x", output: "y", eventId: "edge" });
  assert.equal(work.length, 1);
  await Promise.all(work);
  assert.deepEqual(delivered(), ["edge"]);
  await um.close();
});
