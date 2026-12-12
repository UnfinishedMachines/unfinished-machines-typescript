# TypeScript SDK

`unfinished-machines` for Node 18 or later. It has no dependencies.

It needs `fetch` and Node's `AsyncLocalStorage` (`node:async_hooks`). We test it on Node. Bun, Deno, and edge runtimes with Node compatibility turned on provide both. It does not run in a browser, and a write key should not be put in one.

```sh
npm install unfinished-machines
```

```sh
export UM_WRITE_KEY="um_wk_..."
export UM_ENDPOINT="https://um.example.com/v1"   # your server. Leave unset only for the hosted service
```

**Where it sends.** The SDK sends to `UM_ENDPOINT`, or to the `endpoint` option of `new UnfinishedMachines({ ... })`. With neither, it sends to the hosted service, `https://api.unfinishedmachines.com/v1`. For any other deployment (a server you run, a data plane in your own cloud, a development server) you must set it, to that server's address ending in `/v1`: otherwise your events go to the hosted service, which does not know your key and refuses them.

```ts
import { UnfinishedMachines } from "unfinished-machines";

const um = new UnfinishedMachines();          // reads UM_WRITE_KEY

const turn = um.begin({
  userId: "user_123",
  event: "support_agent",
  input: "Where is my order?",
  convoId: "conversation_42",
});

const order = await turn.withTool("lookup_order", { input: { orderId: "A-1001" } }, async () => {
  return { status: "shipped", eta: "Friday" };          // your tool runs here
});

await turn.finish({ output: `Your order ${order.status} and arrives ${order.eta}.`, model: "claude-fable-5-2" });
await um.flush();          // before a serverless handler returns
```

## Configuration

`new UnfinishedMachines(options)`

| Option | Environment variable | Default | Meaning |
|---|---|---|---|
| `writeKey` | `UM_WRITE_KEY` | none | Your project's write key. Without one, nothing is sent and every call does nothing |
| `endpoint` | `UM_ENDPOINT` | `https://api.unfinishedmachines.com/v1` | Where to send. It must be `https`, unless the host is local. See [Plain http](#plain-http) |
| `allowHttp` | `UM_ALLOW_HTTP=1` | `false` | Allow a plain `http` endpoint on any host |
| `projectId` | `UM_PROJECT_ID` | the key's project | A project slug, sent as a header. Must match the key's project |
| `tracing` | | `true` | Record spans for tools and tasks |
| `serviceName` | | none | The `service.name` on spans |
| `flushTimeoutMs` | | `10000` | Milliseconds `flush()` and `close()` may take |
| `maxQueueSize` | | `10000` | Items held in memory. When full, the oldest are dropped and counted |
| `maxQueueBytes` | | `67108864` | Bytes of JSON held in memory (64 MiB). When full, the oldest items are dropped and counted |
| `maxRetryAgeMs` | | `300000` | Milliseconds an item is kept while the server cannot be reached. After that it is dropped and counted |
| `mask` | | none | A function called with each piece of content before it is queued. See [Masking](#masking) |
| `sampleRate` | | `1` | The share of events to send, from 0 to 1. See [Sampling](#sampling) |
| `immediate` | | on serverless | Send each item as soon as it is queued. See [Serverless and signals](#serverless-and-signals) |
| `waitUntil` | | Vercel's, on Vercel | Your platform's function that keeps a request alive until background work ends |
| `handleSigterm` | | `true` | Flush on `SIGTERM` |
| `uploadSize` | | `10` | Events per request |
| `uploadIntervalMs` | | `1000` | Milliseconds between sends |
| `uploads` | | `true` | Upload large attachments and long text as objects. See [Large attachments and long text](#large-attachments-and-long-text) |
| `uploadThreshold` | | `32768` | Bytes of UTF-8 above which an attachment's string value is uploaded (32 KiB) |
| `logger` | | `console` | An object with `warn(message)` and `error(message)`, and optionally `info(message)`. A logger that throws is ignored |
| `redactPii` | | `false` | Redact emails, card numbers, phone numbers, SSNs and secrets before sending. See [PII redaction](https://unfinishedmachines.com/docs/security/pii-redaction) |
| `disabled` | `UM_DISABLED=1` | `false` | Turn everything off. `UM_DISABLED` set to `1`, `true` or `yes` turns the client off whatever the code says: nothing is sent or uploaded, and one line is logged |
| | `UM_FAILED_DIR` | none | A directory where what is given up on is written. See [Kept on disk](#kept-on-disk) |
| | `UM_FAILED_DIR_MAX_MB` | `100` | The most that directory may hold, in MB |

## Turns

### `um.begin(options)`

Opens an event and returns an interaction. The event is sent at once, marked pending.

| Option | Meaning |
|---|---|
| `userId` | Required. The end user |
| `event` | Required. A name such as `support_agent` |
| `input` | The user's input |
| `eventId` | Your own ID for the turn. One is made if you omit it |
| `convoId` | Groups turns into a conversation |
| `model` | The model name |
| `properties` | An object of anything else |
| `featureFlags` | The feature flags the turn ran with, such as `{ new_prompt: true }`. Each becomes the property `flag.<name>`; see [Compare](https://unfinishedmachines.com/docs/platform/compare) |
| `attachments` | A list of `{ type: "text" | "code" | "image" | "iframe", value, name?, role?, language? }`. `value` is a string, a `Uint8Array` (a `Buffer` is one) or an `ArrayBuffer`; for a file, give `path` in its place. See [Large attachments and long text](#large-attachments-and-long-text) |
| `timestamp` | A `Date` or ISO-8601 string, if the turn started earlier than now. The steps recorded in the turn are dated from it; see [Model calls](#model-calls) |

If `userId` or `event` is blank, an error is logged and the returned interaction does nothing.

### The interaction

```ts
import { UnfinishedMachines } from "unfinished-machines";

const um = new UnfinishedMachines();
const turn = um.begin({ userId: "user_123", event: "support_agent", input: "Cancel my order" });
console.log(turn.eventId);

turn.setProperty("orderId", "A-1001");
turn.setProperties({ plan: "pro", region: "eu" });
turn.setModel("claude-fable-5-2");
turn.addAttachments([{ type: "text", name: "policy", value: "Orders can be cancelled within 24 hours.", role: "context" }]);

await turn.finish({ output: "Your order is cancelled." });
await um.flush();
```

| Member | Meaning |
|---|---|
| `eventId` | The event's ID (an empty string if `begin` failed) |
| `setInput(text)`, `setModel(name)` | Set a field after `begin` |
| `setProperty(key, value)`, `setProperties(object)` | Add properties. Nested objects merge |
| `addAttachments(list)` | Add attachments |
| `withTool`, `withTask`, `trackTool` | Record steps; see below |
| `trackModelCall({ model, inputTokens?, outputTokens?, input?, output?, error?, durationMs?, endedAt? })` | Record a model call that has already happened. See [Model calls](#model-calls) |
| `finish({ output?, model?, properties? })` | Close the event. The promise resolves once the closing update has been sent; it never rejects |

### `um.resume(eventId, { userId?, event?, convoId? })`

Returns an interaction for an event that another process began. It sends nothing until you call a method on it.

## A turn as a function

`um.withInteraction(options, fn)` opens the event, runs `fn`, and closes the event. It takes the options of `begin`.

- What `fn` returns is the output. A value that is not a string is recorded as JSON. If `fn` returns nothing, no output is recorded.
- If `fn` throws, the error is recorded in the event's `error` property, the event is closed, and the error is rethrown.
- Inside `fn`, and in every function it calls, `currentInteraction()` returns the turn. You do not have to pass the turn down.

```ts
import { currentInteraction, UnfinishedMachines } from "unfinished-machines";

const um = new UnfinishedMachines();

async function lookupOrder(orderId: string): Promise<string> {
  // No turn is passed in: this finds the one that is running.
  return currentInteraction().withTool("lookup_order", { input: orderId }, async () => "shipped");
}

const answer = await um.withInteraction(
  { userId: "user_321", event: "support_agent", input: "Where is my order A-1001?" },
  async () => `Your order has ${await lookupOrder("A-1001")}.`,
);
console.log(answer);
```

Outside `withInteraction`, `currentInteraction()` returns a turn that records nothing, so a helper that calls it is safe to run anywhere. Turns that run at the same time each see their own.

## Tools and tasks

`turn.withTool(name, { input }, fn)` runs `fn`, records how long it took, and returns what `fn` returns. The recorded output is the returned value, unless you call `step.setOutput(...)`. If `fn` throws, the call is recorded as failed, the `tool_error` indicator is set on the event, and the error is rethrown.

`turn.withTask` is the same for a step that is not a tool call. Steps nest: a tool run inside a task is its child.

`turn.trackTool({ name, input, output, error, durationMs })` records a call that has already happened.

```ts
import { UnfinishedMachines } from "unfinished-machines";

const um = new UnfinishedMachines();
const turn = um.begin({ userId: "user_123", event: "support_agent", input: "Where is my order?" });

await turn.withTask("plan", {}, async (step) => {
  await turn.withTool("lookup_order", { input: "A-1001" }, async () => "shipped");
  step.setOutput("answer directly");
});
turn.trackTool({ name: "send_email", input: { to: "user_123" }, error: "SMTP timeout", durationMs: 5000 });

await turn.finish({ output: "It has shipped, but I could not email you." });
await um.flush();
```

## Model calls

The SDK does not record calls made with a model client by itself. Record each call on its turn with `turn.trackModelCall(...)`, with the token counts the client gave you. The call becomes a step of that turn's event, never an event of its own, and its token counts are what [Usage and cost](https://unfinishedmachines.com/docs/platform/cost-tracking) is worked out from.

```ts
import { UnfinishedMachines } from "unfinished-machines";

const um = new UnfinishedMachines();
const turn = um.begin({ userId: "user_123", event: "support_agent", input: "Where is my order?" });
turn.trackModelCall({ model: "claude-fable-5-2", inputTokens: 1200, outputTokens: 300, durationMs: 1800 });
await turn.finish({ output: "It arrives Friday." });
await um.flush();
```

`trackAi` sends an event with no model calls, so it has no token counts and its cost can only be estimated. To record a past turn with its model calls, open it with `begin` and give it the time it happened. The steps you record in it are dated from that time: a step recorded one second after `begin` is dated one second after `timestamp`. A step you give its own `endedAt` (milliseconds since 1970) keeps it.

```ts
import { UnfinishedMachines } from "unfinished-machines";

const um = new UnfinishedMachines();
const turn = um.begin({ userId: "user_123", event: "support_agent", input: "Where is my order?",
                        timestamp: "2026-12-01T09:30:00Z" });
turn.trackTool({ name: "lookup_order", input: "A-1001", output: "shipped", durationMs: 120 });
turn.trackModelCall({ model: "claude-fable-5-2", inputTokens: 1200, outputTokens: 300 });
await turn.finish({ output: "It arrives Friday." });
await um.flush();
```

## One-shot events, indicators and users

```ts
import { UnfinishedMachines } from "unfinished-machines";

const um = new UnfinishedMachines();

const eventId = um.trackAi({
  userId: "user_123",
  event: "support_agent",
  input: "Where is my order?",
  output: "It arrives Friday.",
  model: "claude-fable-5-2",
  toolCalls: [{ name: "lookup_order", input: "A-1001", output: "shipped", durationMs: 120 }],
});

um.trackIndicator({ eventId: eventId!, name: "thumbs_down", type: "feedback", sentiment: "NEGATIVE",
                 comment: "Did not answer the question" });
um.identify("user_123", { plan: "team", company: "Acme" });

const result = await um.flush();
console.log(result.delivered, result.pending, result.dropped, result.timedOut);
```

`trackAi` needs an `input` or an `output` and returns the event's ID, or `undefined` if it was not sent.

## Large attachments and long text

An event is at most 1 MiB. Larger content is uploaded as an object by the background sender, and the event names it. Your call returns before any of it is read, hashed or sent.

```ts
import { UnfinishedMachines } from "unfinished-machines";

const um = new UnfinishedMachines();

um.trackAi({
  userId: "user_123",
  event: "support_agent",
  input: "What does this receipt say?",
  output: "Two coffees, 7.40 in total.",
  attachments: [{ type: "image", name: "receipt.png", value: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), role: "input" }],
});
await um.flush();
```

| Uploaded | Detail |
|---|---|
| Bytes | An attachment whose `value` is a `Uint8Array` or an `ArrayBuffer` |
| A file | An attachment with `path: "report.pdf"` in place of `value`. The file is read by the sender, not by your call. `name` defaults to the file's name |
| A long string | An attachment whose `value` is over `uploadThreshold`. A base64 `data:` address is uploaded as the bytes it holds |
| A long input or output | Text over 1,000,000 characters is cut in the event, and the whole text is attached as `input.txt` or `output.txt`. The same is done when an event would be over 1 MiB, the most the server takes for one event: the longest of its input and output is cut until the event fits, and the event's properties hold `um.truncated` |

The type sent with an object is the attachment's `contentType` if it has one, or else the type its name suggests.

| Behaviour | Detail |
|---|---|
| Limits | 25 MiB per object. 20 objects and 100 MiB of them per event |
| Retries | 3 attempts and 60 seconds per object, and 60 seconds for all the objects of one event. Bytes the project already has are not sent again |
| When something is not uploaded | The event is always sent. A string stays in the event, as it did before there were uploads; bytes and files are left out; a cut input or output keeps its start. The event's properties then hold `um.upload_failed`, a list such as `[{ "name": "receipt.png", "reason": "failed" }]`. The reasons are `failed`, `too_large`, `too_many`, `redaction_on`, `unsupported` and `uploads_off`. A string that stays in the event is cut if the event would otherwise be over 1 MiB, and the properties then hold `um.truncated`. One line is logged per cause, not per event |
| A server without uploads | A server from before uploads answers `404`, `405` or `501`. The SDK asks once, then not again for 10 minutes; the reason is `unsupported` |
| After a failure | Once an object could not be uploaded, no upload is tried for 60 seconds, then for twice as long each time the first one after the pause fails too, up to 10 minutes; one upload that works makes it 60 seconds again. Until then strings stay in the event and bytes and files are left out, with the reason `failed`, so that a store that cannot be reached does not hold back your events |
| Order | An event is sent after its uploads. One slow upload delays the events queued behind it |
| Masking | `mask` is called with a string or bytes value before it is uploaded. A file's contents are not passed to it |
| Redaction | With `redactPii`, text is redacted before it is uploaded; bytes and files are left out, with the reason `redaction_on`. A project with redaction on takes no uploads, and its text stays in the event, where the server redacts it: the SDK asks once, then not again for 10 minutes |
| Sampling | An event that is sampled out uploads nothing |
| Queue full | Bytes waiting to be uploaded count against `maxQueueBytes`. When it is full, the bytes of attachments are dropped first, before any event. A string stays with its event |
| `flush()` and `close()` | `flush()` waits for uploads, within its timeout. In `close()`, and with `immediate`, uploads get half of the time; the events then go without what is missing |
| `uploads: false` | Nothing is uploaded: a long string stays in the event, long text is cut, and bytes and files are left out with the reason `uploads_off` |

## Delivery

| Behaviour | Detail |
|---|---|
| When it sends | `begin` and `finish` at once, together with everything queued; everything else within `uploadIntervalMs` |
| Retries | Up to 3 attempts per send, on network errors and on `408`, `425`, `429` and `5xx`. Each wait is between half and all of a time that doubles, so that many processes do not retry together. `Retry-After` (in seconds) pauses every send of the client, up to 30 seconds |
| Server unreachable | Network errors, timeouts, `408`, `425`, `429`, `502`, `503` and `504`: items stay queued and are tried again, with a wait that doubles up to 30 seconds. An item still undelivered after `maxRetryAgeMs` (5 minutes) is dropped and counted |
| `500` | The batch is tried whole for 3 rounds. Then it is sent again in halves, so that the others get through. The item that still gets `500` alone is kept and tried alone until `maxRetryAgeMs`, then dropped and counted. It holds back nothing else |
| Bad item | On `400` or `422` the batch is sent again in halves, down to the item the server will not read, which is dropped and counted |
| Too large | On `413` the batch is split the same way. A single item the server will not take is dropped and counted |
| Refusals | `401`, `403`, `404`, `405` and any redirect (`3xx`) are not retried or split. The batch is logged and counted as dropped. After 3 refusals in a row, one error says that nothing will be delivered until the key or the endpoint is fixed; later refusals are not logged one by one |
| Redirects | No redirect is followed, for sends or uploads. A redirect usually means the endpoint is wrong, for example `http` where the server wants `https` |
| Request size | A request holds at most `uploadSize` events (50 spans) and 4 MiB of JSON. Bodies over 1 KB are sent gzip-compressed where `CompressionStream` exists (Node 18 and later) |
| Queue full | Past `maxQueueSize` items or `maxQueueBytes`, the oldest items are dropped and counted. One line is logged, at most every 10 seconds |
| Text | Text over 1,000,000 characters is cut, never inside a character; a cut input or output is also [attached whole](#large-attachments-and-long-text). Half of a surrogate pair is sent as U+FFFD; `NaN` and infinity as `null` |
| Spans | Spans use the same queue and the same rules as events |
| Awaiting | `await turn.finish()` and `await um.flush()` hold the process open until they resolve, and resolve within the flush timeout even when the server is down or hangs |
| Exit | When the event loop runs dry with items queued, they are sent once before the process exits. `process.exit()` and `SIGKILL` skip this |

`um.flush(timeoutMs?)` resolves to `{ delivered, pending, dropped, timedOut }`, within its timeout; `pending` counts what is queued or being sent. `um.close(timeoutMs?)` flushes and then stops the client. Neither rejects.

### Plain http

The write key travels in a header, so the endpoint must use `https`. Plain `http` is allowed only to a local host: `localhost`, a loopback or private address (`127.x`, `10.x`, `172.16.x` to `172.31.x`, `192.168.x`, `169.254.x`, `::1`, `fc00::/7`), a name with no dot (such as a container or service name, `server`), or a name ending in `.localhost`, `.local` or `.internal`. Any other `http` endpoint logs one error naming it, and the client sends nothing.

If your data plane sits behind a dotted internal name over plain `http`, such as `http://ingest.corp.example:8000/v1`, set `UM_ALLOW_HTTP=1` (or `allowHttp: true`). Do this only when the network between your process and the server is your own.

Upload addresses that the server hands out follow the same rule. An upload address that breaks it gets no bytes; the event is sent without the object and lists it under `um.upload_failed`.

Everything else in the package that sends a key follows it too, and none of it follows a redirect:

- `new Reader(...)` throws, and a redirect is a `ReadError` with the code `redirect`. `allowHttp: true` is its option.
- The `unfinished-machines` command (`check`, `simulate`) prints the problem and exits with status 2.
- `Simulation.fromRequest` gives no simulated tools for an address that breaks the rule. `allowHttp: true` is its option.

For all three, `UM_ALLOW_HTTP=1` lifts the rule.

### Kept on disk

Set `UM_FAILED_DIR=/path/to/dir` to keep what the client gives up on: requests the server refused, items older than `maxRetryAgeMs`, items dropped from a full queue, items the server will not read, and what `close()` could not send. Each request body is written to its own file, named `<unix-ms>-<random>-<path>.json` and holding `{"path": "events/track", "body": ...}`, the body exactly as it would have been sent, after masking and redaction. The write key is never written.

The directory is created with owner-only permissions (`0700`) if it does not exist, and each file is written owner-only (`0600`) under a temporary name, then renamed. When the directory holds more than `UM_FAILED_DIR_MAX_MB` (100 MB), the oldest files are deleted to make room, and one warning is logged. A file that cannot be written is skipped.

With `UM_FAILED_DIR` set, your users' content (inputs, outputs, tool calls) is at rest on that machine's disk until you send or delete the files. Send them later with `python -m unfinished_machines resend <dir>`, which deletes each file the server accepts. Without `UM_FAILED_DIR`, nothing is written to disk.

## Serverless and signals

On AWS Lambda, Vercel, Cloud Functions, Cloud Run and Azure Functions the process is frozen once the request ends. The SDK detects these from the environment and sends each item as soon as it is queued. Set `immediate: true` to get this anywhere, or `immediate: false` to turn it off.

A send that has started is still lost if the platform freezes the process first. Do one of these:

- `await um.flush()` before the handler returns.
- Pass your platform's `waitUntil`. Each send is handed to it, so the platform keeps the request alive until the send ends. On Vercel the SDK finds `waitUntil` by itself.

```ts
import { UnfinishedMachines } from "unfinished-machines";

// Your platform's request context: `ctx` on Cloudflare, or `waitUntil` from `@vercel/functions`.
const ctx = { waitUntil(work: Promise<unknown>) { void work; } };

const um = new UnfinishedMachines({ waitUntil: (work) => ctx.waitUntil(work) });
um.trackAi({ userId: "user_123", event: "support_agent", input: "hi", output: "hello" });
```

On `SIGTERM` the SDK closes each client, taking at most 5 seconds. If your program has no `SIGTERM` listener of its own, the process then ends of the signal, as it would have. If it has one, that listener decides when to exit: a listener that calls `process.exit()` at once cuts the flush short, so `await um.close()` in it first. Turn this off with `handleSigterm: false`.

## Masking

`mask` is called with each piece of content before it is queued: the input, the output, each tool call's input, output and error, each attachment's value, each property value, and the input and output of spans. What it returns is sent.

```ts
import { UnfinishedMachines } from "unfinished-machines";

const um = new UnfinishedMachines({
  mask: (value) => (typeof value === "string" ? value.replaceAll("4111 1111 1111 1111", "[card]") : value),
});
```

If `mask` throws, that field is left out and an error is logged.

## Sampling

`sampleRate: 0.25` sends a quarter of events. The choice is made from the event ID, so an event is kept or left out as a whole: its patches, its indicators and its spans go together, and every SDK makes the same choice for the same ID. `identify` is always sent.

## Errors

No call throws or rejects, except that `withTool` and `withTask` rethrow what your own function throws. Problems go to the `logger`. The write key is never logged.

## OpenTelemetry

This SDK sends its own spans and does not read your OpenTelemetry context. To send spans from OpenTelemetry instrumentation as well, export them to the [traces endpoint](https://unfinishedmachines.com/docs/sdk/opentelemetry) and set the attribute `traceloop.association.properties.event_id` to `turn.eventId` on them. If you use the Vercel AI SDK, see its [guide](https://unfinishedmachines.com/docs/integrations/vercel-ai-sdk): its telemetry can be sent with no SDK of ours.

## Documentation

The full documentation is at https://unfinishedmachines.com/docs/ ; this page is [https://unfinishedmachines.com/docs/sdk/typescript](https://unfinishedmachines.com/docs/sdk/typescript).

## This repository

This repository is exported, at each release, from the repository the SDK is developed in, so
its history is one commit per release. Issues are welcome here. A pull request is read, and
if it is taken, the change is made where the SDK is developed and arrives here with the next
release.

## Licence

MIT: see [LICENSE](LICENSE).
