/**
 * Send agent events and traces to Unfinished Machines.
 *
 *   import { UnfinishedMachines } from "unfinished-machines";
 *   const um = new UnfinishedMachines();           // reads UM_WRITE_KEY
 *   const turn = um.begin({ userId: "user_1", event: "chat_message", input: "hello" });
 *   await turn.finish({ output: "hi there" });
 *
 * No call here throws or rejects. What cannot be delivered is logged and counted,
 * and `flush()` reports the count. The package has no dependencies; it needs
 * `fetch` and `node:async_hooks` (Node 18 or later; tested on Node only).
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { isRedirect, redirectHost, safeAddress, shown, yes } from "./address.ts";

export { localHost, loopbackHost, safeAddress } from "./address.ts";

export const VERSION = "0.1.1";
const DEFAULT_ENDPOINT = "https://api.unfinishedmachines.com/v1";
const ASSOC = "traceloop.association.properties.";
const MAX_TEXT = 1_000_000;
const TRUNCATED = "...[truncated]";
const ATTEMPTS = 3;
/** @internal Milliseconds before the second and third attempt of one request. Tests shorten it. */
export const RETRY_WAITS = [500, 1000];
const MAX_RETRY_AFTER = 30_000;
const SPAN_BATCH = 50;
/**
 * Rounds of ATTEMPTS a batch gets when the server answers 500 (or another 5xx that is not an
 * outage), before it is split to find the item the server fails on.
 */
const ROUNDS = 3;
/** Refusals in a row after which one louder error says that nothing is being delivered. */
const REFUSALS = 3;
/** Statuses that mean an outage or a busy server: the request is fine, so it is kept for later. */
const OUTAGE = [408, 425, 429, 502, 503, 504];
/** Statuses that mean the key or the address is wrong: dropped at once. Any 3xx is one too. */
const REFUSED = [401, 403, 404, 405];
/** The server reads at most 5 MiB. */
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const GZIP_OVER = 1024;
/** One background pass over the queue never takes longer. */
const SEND_BUDGET = 60_000;
const MAX_BACKOFF = 30_000;
const SERVERLESS_ENV = ["AWS_LAMBDA_FUNCTION_NAME", "VERCEL", "FUNCTION_TARGET", "K_SERVICE", "CLOUD_RUN_JOB", "FUNCTIONS_WORKER_RUNTIME"];
/** How an attachment names an uploaded object. */
const REF = "um-object://";
/** The property that lists the attachments an event was sent without. */
const FAILED_FLAG = "um.upload_failed";
/**
 * @internal The limits of uploads. Tests change them.
 * One object is at most `maxObjectBytes`; one event names at most `maxEventObjects` objects and
 * `maxEventObjectBytes` of them. An object gets `attempts` attempts, each starting again from the
 * request, `waits` apart, inside `ms` from its first attempt; all the objects of one event together
 * get `eventMs`. Once the server says it takes no uploads (the project redacts, or the server is
 * from before uploads), none is tried for `refusedPauseMs`. Once an object could not be uploaded,
 * none is tried for `failurePauseMs`, then twice as long each time the next one fails too, up to
 * `maxFailurePauseMs`, so that the events behind it do not wait for the same failure.
 */
export const UPLOADS = {
  maxObjectBytes: 25 * 1024 * 1024, maxEventObjects: 20, maxEventObjectBytes: 100 * 1024 * 1024,
  attempts: 3, waits: [500, 2000], ms: 60_000, eventMs: 60_000, refusedPauseMs: 600_000,
  failurePauseMs: 60_000, maxFailurePauseMs: 600_000, remembered: 1000,
};
/** The server takes 1 MiB for one event. */
const MAX_EVENT_BYTES = 1024 * 1024 - 1024;
/** The end of a text cut to make its event fit, and the property set on that event: as the server marks one it cuts. */
const CUT = "…[truncated]";
const CUT_FLAG = "um.truncated";
/** A text is never cut shorter than this to make an event fit. */
const KEEP_BYTES = 1024;

export interface Options {
  /** Your project's write key. Default: the UM_WRITE_KEY environment variable. */
  writeKey?: string;
  /**
   * Default: UM_ENDPOINT, else https://api.unfinishedmachines.com/v1. It must be https, unless the
   * host is local (localhost, a private address, a name with no dot, or one ending in .local or
   * .internal) or `allowHttp` is set; otherwise the client logs one error and sends nothing.
   */
  endpoint?: string;
  /** Let the write key go over plain http to any host. Default: UM_ALLOW_HTTP, else false. */
  allowHttp?: boolean;
  /** A project slug, sent as a header. Must match the key's project. */
  projectId?: string;
  /** Record spans for tools and tasks. Default true. */
  tracing?: boolean;
  /** The service.name on spans. */
  serviceName?: string;
  /** Milliseconds flush() and close() may take. Default 10000. */
  flushTimeoutMs?: number;
  /** Items held in memory; when full, the oldest are dropped. Default 10000. */
  maxQueueSize?: number;
  /** Bytes of JSON held in memory; when full, the oldest items are dropped. Default 64 MiB. */
  maxQueueBytes?: number;
  /** Milliseconds an item is kept while the server cannot be reached. Default 300000. */
  maxRetryAgeMs?: number;
  /**
   * Called with each piece of content (input, output, tool input and output, attachment values,
   * property values) before it is queued; what it returns is sent. If it throws, that field is left out.
   */
  mask?: (value: unknown) => unknown;
  /** The share of events to send, from 0 to 1. One event is kept or left out as a whole. Default 1. */
  sampleRate?: number;
  /**
   * Send each item as soon as it is queued. Default: true on AWS Lambda, Vercel, Cloud Functions,
   * Cloud Run and Azure Functions, where a process is frozen once the request ends.
   */
  immediate?: boolean;
  /**
   * Your platform's way to keep a request alive until background work ends, such as `waitUntil`
   * from `@vercel/functions` or `ctx.waitUntil` on Cloudflare. Each send is handed to it.
   */
  waitUntil?: (work: Promise<unknown>) => void;
  /** Flush on SIGTERM, then let the process end as it would have. Default true. */
  handleSigterm?: boolean;
  /** Events per request. Default 10. */
  uploadSize?: number;
  /** Milliseconds between sends. Default 1000. */
  uploadIntervalMs?: number;
  /**
   * Where problems are reported. Default: console.warn and console.error. `info`, if given, gets
   * the one line that says the client is turned off; without it that line goes to `warn`.
   */
  logger?: { warn(message: string): void; error(message: string): void; info?(message: string): void };
  /** Turn everything off. UM_DISABLED=1 turns it off too, whatever this says. */
  disabled?: boolean;
  /** Redact emails, card numbers, phone numbers, SSNs and secrets from inputs, outputs and tool calls before sending. Default false. */
  redactPii?: boolean;
  /**
   * Upload what is too large for an event: attachments given as bytes or as a file, attachment text
   * over `uploadThreshold`, and the whole of an input or output that had to be cut. Default true.
   */
  uploads?: boolean;
  /** Attachment text of more than this many bytes of UTF-8 is uploaded. Default 32768. */
  uploadThreshold?: number;
}

export interface Attachment {
  type: "code" | "text" | "image" | "iframe";
  /** Text, or bytes to upload. Leave it out when `path` is given. */
  value?: string | Uint8Array | ArrayBuffer;
  /** A file to upload. It is read when the event is sent, not when it is queued. */
  path?: string;
  /** The media type of uploaded bytes. Default: what the name ends in suggests. */
  contentType?: string;
  name?: string;
  role?: "input" | "output" | "context";
  language?: string;
}

export interface ToolCallRecord {
  name: string;
  id?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  durationMs?: number;
  /** When the call ended, in milliseconds since 1970. Default: now. */
  endedAt?: number;
}

export interface ModelCallRecord {
  model: string;
  input?: unknown;
  output?: unknown;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
  durationMs?: number;
  /** When the call ended, in milliseconds since 1970. Default: now. */
  endedAt?: number;
}

export interface BeginOptions {
  userId: string;
  event: string;
  input?: string;
  eventId?: string;
  convoId?: string;
  model?: string;
  properties?: Record<string, unknown>;
  attachments?: Attachment[];
  /** The feature flags this turn ran with, such as { new_prompt: true }. Compare groups of events by one. */
  featureFlags?: Record<string, string | number | boolean>;
  timestamp?: string | Date;
}

export interface TrackAiOptions extends BeginOptions {
  output?: string;
  toolCalls?: ToolCallRecord[];
}

export interface IndicatorOptions {
  eventId: string;
  name: string;
  type?: "default" | "feedback" | "edit" | "standard";
  sentiment?: "POSITIVE" | "NEGATIVE" | "OTHER";
  comment?: string;
  after?: string;
  properties?: Record<string, unknown>;
  timestamp?: string | Date;
}

export interface FlushResult {
  /** True if everything queued before the call was accepted by the server. */
  delivered: boolean;
  pending: number;
  dropped: number;
  timedOut: boolean;
}

type Kind = "events" | "indicators" | "identify" | "partial" | "spans";
type Json = Record<string, unknown>;
type Reason = "failed" | "too_large" | "too_many" | "redaction_on" | "unsupported" | "uploads_off";
interface Lost { name: string; reason: Reason }
/** One object an event waits for. `slot` is the attachment that will name it. */
interface Pending {
  slot: Json; name: string; contentType: string;
  /** What to upload: bytes, text (encoded when it is sent), or a file (read when it is sent). */
  data?: Uint8Array; text?: string; path?: string;
  /**
   * The text is an attachment's own value: if it is not uploaded it goes back into the event,
   * where it was before there were uploads.
   */
  inline?: boolean;
  /** Bytes kept in memory for it, counted against the queue's limit. */
  held: number;
  sha?: string; tries: number; started?: number; ref?: string; reason?: Reason;
}
/**
 * One queued item: its JSON, and for a patch the object too, so patches for one event can merge.
 * An item that waits for uploads keeps its object as well, with the objects it waits for and the
 * bytes of them it knows of; its JSON is written again once they are settled.
 */
interface Item {
  kind: Kind; data: string; body?: Json; size: number; firstFail?: number;
  /**
   * Rounds its batch was answered 500. Up to ROUNDS the batch is tried again whole (`group` is
   * the same for its items); from ROUNDS on, the item has been split out and travels alone.
   */
  tries: number; group?: object;
  uploads?: Pending[]; lost?: Lost[]; objectBytes?: number;
  /** When the first of its uploads began. */
  uploading?: number;
}
/**
 * What staging an item gave: the `body` to queue; the objects it waits for; what will not be
 * uploaded; the attachments whose text is in the event though it was to be uploaded (`inline`);
 * the bytes of the objects, as far as they are known; and `attach`, which has the whole text of a
 * cut input or output uploaded as one more attachment of the body it is given.
 */
interface Staged {
  body: Json; pending: Pending[]; lost: Lost[]; inline: Json[]; bytes: () => number;
  attach: (body: Json, role: string, whole: string) => void;
}
type Outcome = "ok" | "later" | "error" | "large" | "bad" | "refused";
interface Identity { event_id: string; user_id: string; event: string; convo_id: string }
interface SpanContext { traceId: string; spanId: string }

const PATHS: Record<Kind, string> = {
  events: "events/track", indicators: "indicators/track", identify: "users/identify",
  partial: "events/track_partial", spans: "traces",
};

const spanStore = new AsyncLocalStorage<SpanContext>();
const turnStore = new AsyncLocalStorage<Interaction>();

const blank = (value: unknown): boolean => typeof value !== "string" || value.trim() === "";
const iso = (value?: string | Date): string =>
  value instanceof Date ? value.toISOString() : value ?? new Date().toISOString();

// Timers that are waiting to retry. They keep the process alive only while a caller is
// awaiting flush(), close() or finish(): a process must not exit under an await, and must
// not be kept alive just to send telemetry.
type Timer = ReturnType<typeof setTimeout> & { ref?: () => void; unref?: () => void };
const timers = new Set<Timer>();
let waiters = 0;
const sleep = (ms: number) => new Promise<void>((resolve) => {
  const timer: Timer = setTimeout(() => { timers.delete(timer); resolve(); }, ms);
  timers.add(timer);
  if (waiters === 0) timer.unref?.();
});
/** Run `work` with every retry timer holding the process open. */
async function held<T>(work: () => Promise<T>): Promise<T> {
  if (waiters++ === 0) for (const timer of timers) timer.ref?.();
  try { return await work(); }
  finally { if (--waiters === 0) for (const timer of timers) timer.unref?.(); }
}
/** `work`, or `otherwise` once `ms` have passed. The timer holds the process open. */
function within<T>(work: Promise<T>, ms: number, otherwise: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(otherwise), Math.max(0, ms));
    void work.then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(otherwise); });
  });
}

/**
 * @internal A wait before trying again: `base` doubled `n` times, no more than `cap`, then a random
 * share of it between a half and all of it, so that many processes do not retry in step.
 */
export function backoff(base: number, cap: number, n: number): number {
  return Math.min(cap, base * 2 ** Math.min(n, 30)) * (0.5 + Math.random() / 2);
}

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** The string with half of a surrogate pair replaced: the server cannot store one. */
function wellFormed(value: string): string {
  const s = value as string & { isWellFormed?: () => boolean; toWellFormed?: () => string };
  if (s.isWellFormed) return s.isWellFormed() ? value : s.toWellFormed!();
  return value.replace(LONE, "\uFFFD");
}
/** @internal JSON with no half surrogate pairs. NaN and infinity are already null in JSON.stringify. */
export function encode(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === "string" ? wellFormed(item) : item));
}
const utf8 = new TextEncoder();
function byteLength(value: string): number {
  const buffer = (globalThis as { Buffer?: { byteLength(s: string): number } }).Buffer;
  return buffer ? buffer.byteLength(value) : utf8.encode(value).length;
}

const CRC = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
/** True if this event is in the sample: the same answer in every process and every SDK. */
export function sampled(eventId: string, rate: number): boolean {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  let crc = 0xffffffff;
  for (const byte of utf8.encode(wellFormed(eventId))) crc = CRC[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return ((crc ^ 0xffffffff) >>> 0) / 4294967296 < rate;
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array | undefined> {
  const Stream = (globalThis as { CompressionStream?: new (format: string) => unknown }).CompressionStream;
  if (!Stream) return undefined;
  try {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new Stream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch { return undefined; }
}

function hex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (b) => b.toString(16).padStart(2, "0")).join("");
}

function text(value: unknown, limit = MAX_TEXT): string {
  let out: string;
  if (typeof value === "string") out = value;
  else {
    try { out = JSON.stringify(value) ?? String(value); } catch { out = String(value); }
  }
  if (out.length <= limit) return out;
  let cut = limit - TRUNCATED.length;
  const last = out.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;       // never keep half of a pair
  return out.slice(0, cut) + TRUNCATED;
}

/** Drop undefined, null and empty containers, at any depth. */
function prune(value: Json): Json {
  const out: Json = {};
  for (const [key, raw] of Object.entries(value)) {
    let item = raw;
    if (item && typeof item === "object" && !Array.isArray(item)) item = prune(item as Json);
    if (item === undefined || item === null) continue;
    if (Array.isArray(item) && item.length === 0) continue;
    if (typeof item === "object" && !Array.isArray(item) && Object.keys(item as Json).length === 0) continue;
    out[key] = item;
  }
  return out;
}

/** Two patches for one event as one, with the server's merge rules. */
export function mergePatch(base: Json, patch: Json): Json {
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null) continue;
    const have = out[key];
    if ((key === "attachments" || key === FAILED_FLAG) && Array.isArray(have) && Array.isArray(value)) out[key] = [...have, ...value];
    else if (key === "is_pending") out[key] = (have ?? true) === true && value === true;
    else if (key === "timestamp" && key in out) continue;
    else if (have && typeof have === "object" && !Array.isArray(have) && typeof value === "object" && !Array.isArray(value)) {
      out[key] = key === "ai_data" ? { ...(have as Json), ...(value as Json) } : mergePatch(have as Json, value as Json);
    } else out[key] = value;
  }
  return out;
}

// --- uploads: bytes that are too large for an event go up once, and the event names them ---

const SHA256 = /^[0-9a-f]{64}$/;
const MEDIA_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}$/;
const DATA_URL = /^data:([^;,]*)(?:;[^;,]*)*?;base64,/i;
const BY_ENDING: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  pdf: "application/pdf", json: "application/json", txt: "text/plain", md: "text/markdown", csv: "text/csv",
  html: "text/html", htm: "text/html", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", mp4: "video/mp4",
  webm: "video/webm", zip: "application/zip",
};

const isRef = (value: unknown): boolean =>
  typeof value === "string" && value.startsWith(REF) && SHA256.test(value.slice(REF.length));

/** A media type the server takes: the one given, or the one the name ends in, or `otherwise`. */
function mediaType(given: unknown, name: string, otherwise: string): string {
  const ending = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  for (const candidate of [given, ending ? BY_ENDING[ending] : undefined, otherwise]) {
    if (typeof candidate !== "string") continue;
    const type = candidate.split(";")[0]!.trim();
    if (MEDIA_TYPE.test(type)) return type;
  }
  return "application/octet-stream";
}

/** The bytes of strict base64, or undefined if the text is not that. */
function fromBase64(value: string): Uint8Array | undefined {
  if (value.length % 4 !== 0) return undefined;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const expected = (value.length / 4) * 3 - padding;
  const buffer = (globalThis as { Buffer?: { from(s: string, encoding: string): Uint8Array } }).Buffer;
  try {
    const bytes = buffer ? buffer.from(value, "base64") : Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    return bytes.byteLength === expected ? bytes : undefined;      // Buffer skips what is not base64
  } catch { return undefined; }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * What the attachments of an item need uploaded. `enabled` is false when uploads are off; `binary`
 * is false when the client redacts, since bytes cannot be redacted. The caller's attachments are
 * not changed.
 */
function stageUploads(body: Json, threshold: number, enabled: boolean, binary: boolean): Staged {
  const attachments = Array.isArray(body.attachments) ? (body.attachments as unknown[]) : [];
  const kept: unknown[] = [];
  const pending: Pending[] = [];
  const lost: Lost[] = [];
  const inline: Json[] = [];
  let count = 0;
  let bytes = 0;
  /**
   * Have one object uploaded. False, with the reason listed, if it cannot be. `size` is undefined
   * for a file: it is measured when it is read.
   */
  const admit = (slot: Json, name: string, source: { data?: Uint8Array; text?: string; path?: string; inline?: boolean },
                 size: number | undefined, contentType: string): boolean => {
    let reason: Reason | undefined;
    if (!enabled) reason = "uploads_off";
    else if (source.text === undefined && !binary) reason = "redaction_on";
    else if (size !== undefined && size < 1) reason = "failed";
    else if (size !== undefined && size > UPLOADS.maxObjectBytes) reason = "too_large";
    else if (count >= UPLOADS.maxEventObjects || bytes + (size ?? 0) > UPLOADS.maxEventObjectBytes) reason = "too_many";
    if (reason) { lost.push({ name, reason }); return false; }
    count += 1;
    bytes += size ?? 0;
    const held = source.data ? source.data.byteLength : source.text !== undefined ? byteLength(source.text) : 0;
    // A copy of the bytes: they are sent later, and the caller may reuse its buffer before then.
    const data = source.data ? { data: new Uint8Array(source.data) } : {};
    pending.push({ slot, name, contentType, ...source, ...data, held, tries: 0 });
    return true;
  };
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) { kept.push(attachment); continue; }
    const { path, contentType, ...slot } = attachment as Json;
    const value = slot.value;
    let label = typeof slot.name === "string" ? slot.name : "";
    const fallback = label || (typeof slot.type === "string" && slot.type ? slot.type : "attachment");
    if (typeof path === "string") {
      delete slot.value;
      if (!label) label = slot.name = path.split(/[\\/]/).pop() || "file";
      if (admit(slot, label, { path }, undefined, mediaType(contentType, label, "application/octet-stream"))) kept.push(slot);
    } else if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
      delete slot.value;
      const data = value instanceof Uint8Array ? value : new Uint8Array(value);
      if (admit(slot, fallback, { data }, data.byteLength, mediaType(contentType, label, "application/octet-stream"))) kept.push(slot);
    } else if (enabled && typeof value === "string" && !isRef(value)
               && (value.length > threshold || (value.length * 3 > threshold && byteLength(value) > threshold))) {
      // A base64 data: address is uploaded as what it holds; other text as the text itself,
      // whatever its name ends in. Which it is, is settled when the text is turned into bytes.
      const declared = DATA_URL.exec(value.slice(0, 200));
      const size = declared ? Math.floor(((value.length - declared[0].length) * 3) / 4) : byteLength(value);
      if (admit(slot, fallback, { text: value, inline: true }, size,
                mediaType(contentType ?? declared?.[1], "", declared?.[1] ? "application/octet-stream" : "text/plain"))) delete slot.value;
      else inline.push(slot);                // not uploaded: it stays in the event, as it always did
      kept.push(slot);
    } else {
      if (isRef(value)) count += 1;          // uploaded by the application; it counts towards the limit
      kept.push(slot);
    }
  }
  const attach = (to: Json, role: string, whole: string): void => {
    const slot: Json = { type: "text", role, name: `${role}.txt` };
    if (admit(slot, `${role}.txt`, { text: whole }, byteLength(whole), "text/plain")) { kept.push(slot); to.attachments = kept; }
  };
  let out = body;
  if (attachments.length) {
    out = { ...body };
    if (kept.length) out.attachments = kept;
    else delete out.attachments;
  }
  return { body: out, pending, lost, inline, bytes: () => bytes, attach };
}

/** How many bytes a text is as a JSON string in UTF-8, quotes included. */
const jsonBytes = (value: string): number => byteLength(encode(value));

/**
 * A text cut to at most `size` bytes as a JSON string, the mark of the cut included. Never inside
 * a character.
 */
function cutTo(value: string, size: number): string {
  const room = size - 2 - byteLength(CUT);
  let keep = value.length;
  let have = jsonBytes(value) - 2;
  while (keep > 0 && have > room) {
    keep = Math.max(0, Math.min(keep - 1, Math.floor((keep * room) / have)));
    have = jsonBytes(value.slice(0, keep)) - 2;
  }
  const last = value.charCodeAt(keep - 1);
  if (last >= 0xd800 && last <= 0xdbff) keep -= 1;      // never keep half of a pair
  return value.slice(0, keep) + CUT;
}

/**
 * Cut the longest of these texts, in place, so that `excess` bytes of JSON go: the longest first,
 * down to a common size and never below KEEP_BYTES, as the server does. Returns the ones cut.
 */
function shrink(leaves: { node: Json; key: string }[], excess: number): { node: Json; key: string }[] {
  const sized: { node: Json; key: string; bytes: number }[] = [];
  for (const { node, key } of leaves) {
    const value = node[key];
    if (typeof value !== "string" || value.length * 6 <= KEEP_BYTES) continue;
    const bytes = jsonBytes(value);
    if (bytes > KEEP_BYTES) sized.push({ node, key, bytes });
  }
  if (!sized.length) return [];
  excess += 64;
  let low = KEEP_BYTES;
  let high = sized.reduce((most, leaf) => Math.max(most, leaf.bytes), KEEP_BYTES);
  while (low < high) {                                  // the largest common size that removes enough
    const mid = Math.ceil((low + high) / 2);
    if (sized.reduce((sum, leaf) => sum + Math.max(0, leaf.bytes - mid), 0) >= excess) low = mid;
    else high = mid - 1;
  }
  const done = sized.filter((leaf) => leaf.bytes > low);
  for (const leaf of done) leaf.node[leaf.key] = cutTo(leaf.node[leaf.key] as string, low);
  return done;
}

/**
 * Make an item fit what the server takes for one event. `size` is its size as JSON now, and
 * `measure(body)` gives it again.
 *
 * Cut first is the text of the attachments in `slots`: text that was to be uploaded and is in the
 * event instead. Then the input and the output, the longest first. `body` is changed in place, and
 * says under `um.truncated` that text was cut from it. Returns the whole of each input or output
 * that was cut, by role.
 */
function fitEvent(body: Json, slots: Json[], size: number, measure: (body: Json) => number): Record<string, string> {
  const whole: Record<string, string> = {};
  let changed = false;
  if (size > MAX_EVENT_BYTES && shrink(slots.map((node) => ({ node, key: "value" })), size - MAX_EVENT_BYTES).length) {
    changed = true;
    size = measure(body);
  }
  if (size > MAX_EVENT_BYTES && body.ai_data && typeof body.ai_data === "object" && !Array.isArray(body.ai_data)) {
    const ai: Json = { ...(body.ai_data as Json) };
    const before: Record<string, string> = {};
    for (const role of ["input", "output"]) if (typeof ai[role] === "string") before[role] = ai[role] as string;
    const done = shrink(Object.keys(before).map((key) => ({ node: ai, key })), size - MAX_EVENT_BYTES);
    if (done.length) {
      changed = true;
      body.ai_data = ai;
      for (const leaf of done) whole[leaf.key] = before[leaf.key]!;
    }
  }
  if (changed) {
    const properties = body.properties;
    body.properties = { ...(properties && typeof properties === "object" && !Array.isArray(properties) ? properties as Json : {}), [CUT_FLAG]: true };
  }
  return whole;
}

/**
 * The item once its uploads are settled: each attachment names its object. What was not uploaded
 * is listed under `um.upload_failed`. An attachment's text then stays in the event, where it was
 * before there were uploads; bytes, a file, and the whole of a cut input or output have no place
 * there and are left out.
 */
function finishUploads(body: Json, pending: Pending[], lost: Lost[]): Json {
  const all = [...lost];
  const gone = new Set<Json>();
  for (const upload of pending) {
    if (upload.ref !== undefined) { upload.slot.value = upload.ref; continue; }
    all.push({ name: upload.name, reason: upload.reason ?? "failed" });
    if (upload.inline && upload.text !== undefined) upload.slot.value = upload.text;
    else gone.add(upload.slot);
  }
  if (gone.size) {
    const kept = (Array.isArray(body.attachments) ? (body.attachments as Json[]) : []).filter((a) => !gone.has(a));
    if (kept.length) body.attachments = kept;
    else delete body.attachments;
  }
  if (all.length) {
    const properties: Json = body.properties && typeof body.properties === "object" && !Array.isArray(body.properties)
      ? { ...(body.properties as Json) } : {};
    const before = properties[FAILED_FLAG];
    properties[FAILED_FLAG] = Array.isArray(before) ? [...before, ...all] : all;
    body.properties = properties;
  }
  return body;
}

function toolCalls(calls?: ToolCallRecord[]): Json[] | undefined {
  return calls?.map((c) => prune({
    name: c.name, id: c.id, error: c.error, duration_ms: c.durationMs,
    input: c.input === undefined ? undefined : text(c.input),
    output: c.output === undefined ? undefined : text(c.output),
  }));
}

// --- redaction: the same rules as the server (one set of test vectors is shared by both) ---

// Every pattern here must take time in proportion to the text, whatever the text is: this
// runs on what users type and tools return, and a slow pattern on one long string stops the
// event loop. A pattern takes time in the square of a long run when it can start at every
// character of the run and read to the run's end each time before it fails. So a pattern
// below either fails within a fixed number of characters, or swallows the run it reads, or
// can start only where a run starts. test/patterns.test.ts times each one.

const SECRET = "<REDACTED_SECRET>";
// Keys with a known prefix.
const KEY = /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\bum_(?:wk|rk)_[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b/g;
// A JSON web token: \beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}
// As one pattern that is slow: in `eyJ-eyJ-eyJ-...` every `eyJ` is a place to start, and from
// each the run is read to its end to find that no dot follows. So it is found in two passes
// that each read the text once. A token starts at an `eyJ` with eight more of its characters
// after it, and only in a run that the two further parts follow.
const JWT_START = /\beyJ(?=[A-Za-z0-9_-]{8})/g;
const JWT_RUN = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{11,}(?=(\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}))/g;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g;
const ASSIGNED = /\b((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|token)["']?\s*[:=]\s*["']?)([^\s"',;}]{4,})/gi;
// An address is [A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}
// The look-behind lets one start only where a run of name characters starts, so a long run
// with no `@` is read once and not once from each of its characters. An address that starts
// in the middle of a run starts where another has just ended (`a@b.io_c@d.io`): the repeat
// takes those, and the replacement counts them.
const EMAIL = /(?<![A-Za-z0-9._%+-])(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})+/g;
const CARD = /(?<![\w-])(?:\d[ -]?){12,18}\d(?![\w-])/g;
const SSN = /(?<![\w-])\d{3}-\d{2}-\d{4}(?![\w-])/g;
const PHONE = /(?<![\w.-])(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w-])|(?<![\w.-])\+\d{8,15}(?!\w)/g;

function luhn(digits: string): boolean {
  let total = 0;
  for (let i = 0; i < digits.length; i++) {
    let value = Number(digits[digits.length - 1 - i]);
    if (i % 2) { value *= 2; if (value > 9) value -= 9; }
    total += value;
  }
  return total % 10 === 0;
}

/** `value` with keys and JSON web tokens replaced: what one pass from the left that looks
 *  for a key or a token at each place would replace. */
function keysAndTokens(value: string): string {
  const spans: [start: number, end: number][] = [];
  for (const match of value.matchAll(KEY)) spans.push([match.index!, match.index! + match[0].length]);
  if (value.includes("eyJ")) {
    const starts = Array.from(value.matchAll(JWT_START), (match) => match.index!);
    let at = 0;
    for (const run of value.matchAll(JWT_RUN)) {
      const end = run.index! + run[0].length;
      while (at < starts.length && starts[at]! < run.index!) at++;
      // From the `eyJ` to the end of the third part.
      for (; at < starts.length && starts[at]! < end; at++) spans.push([starts[at]!, end + run[1]!.length]);
    }
    spans.sort((a, b) => a[0] - b[0]);
  }
  if (spans.length === 0) return value;
  let out = "";
  let done = 0;
  for (const [start, end] of spans) {
    if (start < done) continue;       // one that starts inside the one before is not a match of its own
    out += value.slice(done, start) + SECRET;
    done = end;
  }
  return out + value.slice(done);
}

/** `value` with emails, card numbers, SSNs, phone numbers and secrets replaced by placeholders. */
export function redact(value: string): string {
  if (!value) return value;
  return keysAndTokens(value)
    .replace(BEARER, (_m, lead: string) => lead + SECRET)
    .replace(ASSIGNED, (_m, lead: string, secret: string) => lead + (secret === SECRET ? secret : SECRET))
    .replace(EMAIL, (match) => "<REDACTED_EMAIL>".repeat(match.split("@").length - 1))     // one `@` in each address
    .replace(CARD, (match) => {
      const digits = match.replace(/\D/g, "");
      return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? "<REDACTED_CARD>" : match;
    })
    .replace(SSN, "<REDACTED_SSN>")
    .replace(PHONE, "<REDACTED_PHONE>");
}

/** Redact the text a user or model wrote: input, output, tool calls, attachments. IDs and properties are left alone. */
function redactItem(item: Json): Json {
  const out: Json = { ...item };
  const str = (value: unknown) => (typeof value === "string" ? redact(value) : value);
  if (out.ai_data && typeof out.ai_data === "object") {
    const ai: Json = { ...(out.ai_data as Json) };
    ai.input = str(ai.input);
    ai.output = str(ai.output);
    if (Array.isArray(ai.tool_calls)) {
      ai.tool_calls = (ai.tool_calls as Json[]).map((call) => ({ ...call, input: str(call.input), output: str(call.output), error: str(call.error) }));
    }
    out.ai_data = prune(ai);
  }
  if (Array.isArray(out.attachments)) out.attachments = (out.attachments as Json[]).map((a) => ({ ...a, value: str(a.value) }));
  if (out.properties && typeof out.properties === "object") {
    const props: Json = { ...(out.properties as Json) };
    for (const key of ["comment", "after", "error"]) if (key in props) props[key] = str(props[key]);
    out.properties = props;
  }
  return out;
}

/** A tool call or task in progress. */
export class Step {
  /** @internal */ output: unknown;
  /** Set the step's output. Without it, the value the function returns is used. */
  setOutput(output: unknown): void { this.output = output; }
}

/** One turn of an agent: opened by `begin`, closed by `finish`. */
export class Interaction {
  /** The event's ID, or an empty string if `begin` failed. */
  readonly eventId: string;
  private readonly client: UnfinishedMachines | null;
  private readonly identity: Identity;
  private finished = false;
  /** One trace per turn, so its spans form one tree. */
  private traceId = hex(16);
  /** The span that steps hang under when nothing else is running: set when a trace is continued. */
  private root?: SpanContext;
  /**
   * Milliseconds from the moment of `begin` to the `timestamp` it was given. The steps of a turn
   * that is recorded later than it happened are moved by as much: a tool call made a second
   * after `begin` is recorded a second after `timestamp`.
   */
  private shift = 0;

  /** @internal The turn was begun with a time of its own. */
  datedAt(timestamp: string | Date | undefined): void {
    if (timestamp === undefined) return;
    const at = timestamp instanceof Date ? timestamp.getTime() : Date.parse(timestamp);
    if (Number.isFinite(at)) this.shift = at - Date.now();
  }

  /** @internal Continue a trace that another process started. */
  continueTrace(traceId: string, spanId?: string): void {
    this.traceId = traceId;
    this.root = spanId ? { traceId, spanId } : undefined;
  }

  /** @internal Record a finished span with ids chosen by the caller. */
  recordSpan(kind: "tool" | "task", name: string, start: number, end: number, failure: string | undefined,
             spanId: string, parentSpanId?: string): void {
    if (!this.client?.tracing) return;
    this.emit(kind, name, undefined, undefined, start, end, failure, spanId,
              parentSpanId ? { traceId: this.traceId, spanId: parentSpanId } : undefined);
  }

  /**
   * @internal Record a finished span of any kind with its own times (milliseconds since 1970)
   * and extra attributes. For wrappers that learn of a step only from a vendor's events.
   */
  recordStep(kind: "tool" | "task" | "llm", name: string, step: { input?: unknown; output?: unknown; start: number;
             end: number; failure?: string; attributes?: Record<string, string> }): void {
    if (!this.client?.tracing) return;
    try {
      this.emit(kind, name, step.input, step.output, step.start, step.end, step.failure, hex(8), this.root, step.attributes);
    } catch (error) {
      this.client.log.warn(`could not record a step: ${String(error)}`);
    }
  }

  /** @internal */
  constructor(client: UnfinishedMachines | null, identity: Identity) {
    this.client = client;
    this.identity = identity;
    this.eventId = identity.event_id;
  }

  /** @internal */
  send(fields: Json, pending: boolean, urgent: boolean): void {
    if (!this.client) return;
    try {
      const patch = prune(fields);
      patch.event_id = this.eventId;
      patch.is_pending = pending;
      patch.sent_at = this.client.nextSentAt();
      this.client.enqueue("partial", patch, urgent);
    } catch (error) {
      this.client.log.warn(`could not record an update to event ${this.eventId}: ${String(error)}`);
    }
  }

  setInput(input: string): void { this.send({ ai_data: { input: this.client?.whole(input) } }, true, false); }
  setModel(model: string): void { this.send({ ai_data: { model } }, true, false); }
  setProperty(key: string, value: unknown): void { this.send({ properties: { [key]: value } }, true, false); }
  setProperties(properties: Record<string, unknown>): void { this.send({ properties }, true, false); }
  addAttachments(attachments: Attachment[]): void { this.send({ attachments }, true, false); }

  /**
   * Close the event. The promise resolves once the closing update has been sent
   * (or has failed); it never rejects. You may leave it un-awaited.
   */
  async finish(options: { output?: string; model?: string; properties?: Record<string, unknown> } = {}): Promise<void> {
    if (this.finished) this.client?.log.warn(`finish was called twice on event ${this.eventId}`);
    this.finished = true;
    this.send({
      ai_data: { output: options.output === undefined ? undefined : this.client?.whole(options.output), model: options.model },
      properties: options.properties,
    }, false, true);
    await this.client?.settle();
  }

  /** Run a tool call and record it. If `fn` throws, the call is recorded as failed and the error is rethrown. */
  withTool<T>(name: string, options: { input?: unknown }, fn: (step: Step) => T | Promise<T>): Promise<T> {
    return this.run("tool", name, options.input, fn);
  }

  /** Like `withTool`, for a step that is not a tool call. */
  withTask<T>(name: string, options: { input?: unknown }, fn: (step: Step) => T | Promise<T>): Promise<T> {
    return this.run("task", name, options.input, fn);
  }

  /** Record a tool call that has already happened. */
  trackTool(call: ToolCallRecord): void {
    if (!this.client?.tracing) return;
    try {
      const end = call.endedAt ?? Date.now() + this.shift;
      this.emit("tool", call.name, call.input, call.output, end - (call.durationMs ?? 0), end, call.error, hex(8), spanStore.getStore() ?? this.root);
    } catch (error) {
      this.client.log.warn(`could not record a tool call: ${String(error)}`);
    }
  }

  /** Record a model call that has already happened, for clients nothing instruments. */
  trackModelCall(call: ModelCallRecord): void {
    if (!this.client?.tracing) return;
    try {
      const end = call.endedAt ?? Date.now() + this.shift;
      const more: Record<string, string> = { "gen_ai.operation.name": "chat", "gen_ai.request.model": call.model };
      if (call.inputTokens !== undefined) more["gen_ai.usage.input_tokens"] = String(call.inputTokens);
      if (call.outputTokens !== undefined) more["gen_ai.usage.output_tokens"] = String(call.outputTokens);
      this.emit("llm", `chat ${call.model}`, call.input, call.output, end - (call.durationMs ?? 0), end, call.error,
                hex(8), spanStore.getStore() ?? this.root, more);
    } catch (error) {
      this.client.log.warn(`could not record a model call: ${String(error)}`);
    }
  }

  private async run<T>(kind: "tool" | "task", name: string, input: unknown, fn: (step: Step) => T | Promise<T>): Promise<T> {
    const step = new Step();
    if (!this.client?.tracing) return fn(step);
    const parent = spanStore.getStore() ?? this.root;
    const spanId = hex(8);
    const start = Date.now() + this.shift;
    let failure: string | undefined;
    let result: T | undefined;
    try {
      result = await spanStore.run({ traceId: this.traceId, spanId }, () => fn(step));
      return result;
    } catch (error) {
      failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      throw error;
    } finally {
      try {
        this.emit(kind, name, input, step.output === undefined ? result : step.output, start, Date.now() + this.shift, failure, spanId, parent);
      } catch { /* telemetry must not replace the caller's result or error */ }
    }
  }

  private emit(kind: string, name: string, input: unknown, output: unknown, start: number, end: number,
               failure: string | undefined, spanId: string, parent: SpanContext | undefined,
               more: Record<string, string> = {}): void {
    const attributes: Record<string, string> = { "traceloop.span.kind": kind, "traceloop.entity.name": name, ...more };
    for (const [key, value] of Object.entries(this.identity)) if (value) attributes[ASSOC + key] = value;
    const clean = (value: unknown) => {
      if (this.client?.mask) {
        try { value = this.client.mask(value); }
        catch { this.client.log.error("the mask threw; the field is left out"); return ""; }
      }
      return this.client?.redactPii ? redact(text(value)) : text(value);
    };
    if (input !== undefined) attributes["traceloop.entity.input"] = clean(input);
    if (output !== undefined) attributes["traceloop.entity.output"] = clean(output);
    if (failure !== undefined) failure = clean(failure);
    const sameTrace = parent?.traceId === this.traceId;
    this.client?.enqueue("spans", {
      traceId: this.traceId, spanId, parentSpanId: sameTrace ? parent?.spanId : undefined,
      name: kind === "llm" ? name : `${name}.${kind}`, kind: 1,
      startTimeUnixNano: `${start}000000`, endTimeUnixNano: `${Math.max(end, start)}000000`,
      attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } })),
      status: failure === undefined ? { code: 1 } : { code: 2, message: failure.slice(0, 2000) },
    }, false);
  }
}

export class UnfinishedMachines {
  /** False when there is no write key or `disabled` is set: every call does nothing. */
  readonly enabled: boolean;
  /** @internal */ readonly tracing: boolean;
  /** @internal */ readonly log: { warn(message: string): void; error(message: string): void };
  private readonly key: string;
  private readonly endpoint: string;
  private readonly projectId?: string;
  private readonly serviceName?: string;
  private readonly flushTimeoutMs: number;
  private readonly maxQueue: number;
  private readonly uploadSize: number;
  private readonly intervalMs: number;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private readonly sampleRate: number;
  private readonly immediate: boolean;
  private readonly waitUntil?: (work: Promise<unknown>) => void;
  private readonly allowHttp: boolean;
  /** Where what is given up on is written (UM_FAILED_DIR), and how many bytes the directory may hold. */
  private readonly failedDir?: string;
  private readonly failedMaxBytes: number;
  /** Request bodies given up on that wait to be written to `failedDir`. */
  private toSpill: { kind: Kind; payload: string }[] = [];
  /** The writing of them: flush and close wait for it. */
  private spilling: Promise<void> = Promise.resolve();
  private spillQueued = false;
  private spillWarned = false;
  /** The files in `failedDir`, oldest first, and their bytes: read once, then kept up to date. */
  private spillFiles?: { name: string; size: number }[];
  private spillBytes = 0;
  /** Requests refused in a row, and whether the louder error about them has been logged. */
  private refusals = 0;
  private refusedLogged = false;
  /** An upload address that was not safe has been logged. */
  private unsafeUploadLogged = false;
  /** @internal */ readonly mask?: (value: unknown) => unknown;
  private queue: Item[] = [];
  private queuedBytes = 0;
  private inflight = 0;
  private fails = 0;
  private down = false;
  private seq = 0;
  private dropLogged = 0;
  private dropped = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sending: Promise<boolean> = Promise.resolve(true);
  private pauseUntil = 0;
  private exitFlushed = false;
  private abandoned = false;
  private readonly uploads: boolean;
  private readonly uploadThreshold: number;
  /** Object ids this client has uploaded, oldest first. */
  private readonly uploaded = new Map<string, true>();
  /** No upload is tried before this time, and why. */
  private uploadsPaused = 0;
  private pausedReason: Reason = "failed";
  /** Pauses for failed uploads since one last worked. */
  private uploadFailures = 0;
  /** When each cause of a lost attachment was last logged. */
  private readonly noted = new Map<string, number>();
  /** @internal */ readonly redactPii: boolean;

  constructor(options: Options = {}) {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const key = (options.writeKey ?? env.UM_WRITE_KEY ?? "").trim();
    const endpoint = (options.endpoint ?? env.UM_ENDPOINT ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
    const given = options.logger;
    // A logger that throws must not stop a send halfway, or end the process from a timer.
    this.log = given ? {
      warn: (message) => { try { given.warn(message); } catch { /* the application's logger */ } },
      error: (message) => { try { given.error(message); } catch { /* the application's logger */ } },
    } : {
      warn: (message) => console.warn(`[unfinished-machines] ${message}`),
      error: (message) => console.error(`[unfinished-machines] ${message}`),
    };
    // UM_DISABLED turns everything off, whatever the code says: a switch for whoever runs the process.
    const killed = yes(env.UM_DISABLED);
    const off = killed || options.disabled === true;
    if (killed) {
      const line = "UM_DISABLED is set: nothing will be sent";
      try { if (given) (given.info ?? given.warn).call(given, line); else console.info(`[unfinished-machines] ${line}`); }
      catch { /* the application's logger */ }
    }
    const uploads = options.uploads ?? true;
    this.allowHttp = options.allowHttp ?? yes(env.UM_ALLOW_HTTP);
    // The key must not cross a network in the clear: an http endpoint is refused unless it is local.
    const insecure = !off && key !== "" && !safeAddress(endpoint, this.allowHttp);
    if (insecure) {
      this.log.error(`the endpoint ${shown(endpoint)} is not https and its host is not local; nothing will be sent `
        + "(use https, or set UM_ALLOW_HTTP=1 if the network in between is your own)");
    }
    this.failedDir = env.UM_FAILED_DIR?.trim() || undefined;
    const most = Number(env.UM_FAILED_DIR_MAX_MB);
    this.failedMaxBytes = (env.UM_FAILED_DIR_MAX_MB?.trim() && Number.isFinite(most) && most >= 0 ? most : 100) * 1024 * 1024;
    this.uploads = uploads;
    this.uploadThreshold = Math.max(1, options.uploadThreshold ?? 32 * 1024);
    this.key = key;
    this.endpoint = endpoint;
    this.projectId = options.projectId ?? env.UM_PROJECT_ID;
    this.serviceName = options.serviceName;
    this.tracing = options.tracing ?? true;
    this.redactPii = options.redactPii ?? false;
    this.flushTimeoutMs = options.flushTimeoutMs ?? 10_000;
    this.maxQueue = options.maxQueueSize ?? 10_000;
    this.maxBytes = options.maxQueueBytes ?? 64 * 1024 * 1024;
    this.maxAgeMs = options.maxRetryAgeMs ?? 300_000;
    this.sampleRate = options.sampleRate ?? 1;
    this.mask = options.mask;
    this.immediate = options.immediate ?? SERVERLESS_ENV.some((name) => !!env[name]);
    this.waitUntil = options.waitUntil ?? vercelWaitUntil(env);
    this.uploadSize = Math.max(1, options.uploadSize ?? 10);
    this.intervalMs = options.uploadIntervalMs ?? 1000;
    this.enabled = !off && !insecure && this.key !== "";
    if (!off && this.key === "") this.log.warn("no write key (writeKey or UM_WRITE_KEY): nothing will be sent");
    // When the event loop runs dry with items still queued, send them once before exit.
    const proc = (globalThis as { process?: NodeProcess }).process;
    if (this.enabled && typeof proc?.on === "function") {
      proc.on("beforeExit", () => {
        if (this.queue.length && !this.exitFlushed) { this.exitFlushed = true; void this.flush(); }
      });
      if (options.handleSigterm ?? true) onSigterm(proc, this);
    }
  }

  /** Open an event for one turn. Close it with `finish()`. */
  begin(options: BeginOptions): Interaction {
    try {
      if (!this.enabled) return new Interaction(null, { event_id: "", user_id: "", event: "", convo_id: "" });
      if (blank(options.userId) || blank(options.event)) {
        this.log.error("begin needs a non-blank userId and event; this turn is not tracked");
        return new Interaction(null, { event_id: "", user_id: "", event: "", convo_id: "" });
      }
      const eventId = options.eventId || crypto.randomUUID();
      if (!sampled(eventId, this.sampleRate)) return new Interaction(null, { event_id: eventId, user_id: "", event: "", convo_id: "" });
      const turn = new Interaction(this, { event_id: eventId, user_id: options.userId, event: options.event, convo_id: options.convoId ?? "" });
      turn.datedAt(options.timestamp);
      turn.send({
        user_id: options.userId, event: options.event, timestamp: iso(options.timestamp),
        ai_data: { input: options.input === undefined ? undefined : this.whole(options.input), model: options.model, convo_id: options.convoId },
        properties: this.withContext(options.properties), attachments: options.attachments,
        feature_flags: options.featureFlags,
      }, true, true);
      return turn;
    } catch (error) {
      this.log.warn(`begin failed; this turn is not tracked: ${String(error)}`);
      return new Interaction(null, { event_id: "", user_id: "", event: "", convo_id: "" });
    }
  }

  /**
   * Run `fn` as one turn: the event is opened before it and closed after it.
   * What `fn` returns is the output (unless it returns nothing). If `fn` throws,
   * the error is recorded on the event and rethrown. Inside `fn`, and in anything
   * it calls, `currentInteraction()` is this turn.
   */
  async withInteraction<T>(options: BeginOptions, fn: (turn: Interaction) => T | Promise<T>): Promise<T> {
    const turn = this.begin(options);
    let result: T;
    try {
      result = await turnStore.run(turn, () => fn(turn));
    } catch (error) {
      turn.setProperty("error", text(error instanceof Error ? `${error.name}: ${error.message}` : error, 2000));
      void turn.finish();
      throw error;
    }
    void turn.finish(result === undefined || result === null ? {} : { output: text(result, Infinity) });   // finish cuts it
    return result;
  }

  /** An interaction for an event that another process began. Sends nothing by itself. */
  resume(eventId: string, identity: { userId?: string; event?: string; convoId?: string } = {}): Interaction {
    const none = { event_id: "", user_id: "", event: "", convo_id: "" };
    if (!this.enabled || blank(eventId)) return new Interaction(null, none);
    if (!sampled(eventId, this.sampleRate)) return new Interaction(null, { ...none, event_id: eventId });
    return new Interaction(this, { event_id: eventId, user_id: identity.userId ?? "", event: identity.event ?? "", convo_id: identity.convoId ?? "" });
  }

  /** Send a complete event in one call. Returns its ID, or undefined if it was not sent. */
  trackAi(options: TrackAiOptions): string | undefined {
    try {
      if (!this.enabled) return undefined;
      if (blank(options.userId) || blank(options.event) || (blank(options.input) && blank(options.output))) {
        this.log.error("trackAi needs a userId, an event and an input or output; not sent");
        return undefined;
      }
      const eventId = options.eventId || crypto.randomUUID();
      if (!sampled(eventId, this.sampleRate)) return eventId;
      this.enqueue("events", prune({
        event_id: eventId, user_id: options.userId, event: options.event, timestamp: iso(options.timestamp),
        ai_data: {
          input: options.input === undefined ? undefined : this.whole(options.input),
          output: options.output === undefined ? undefined : this.whole(options.output),
          model: options.model, convo_id: options.convoId, tool_calls: toolCalls(options.toolCalls),
        },
        properties: this.withContext(options.properties), attachments: options.attachments,
        feature_flags: options.featureFlags,
      }), false);
      return eventId;
    } catch (error) {
      this.log.warn(`trackAi failed: ${String(error)}`);
      return undefined;
    }
  }

  /** Attach an indicator to an event: feedback such as a thumbs-down, an edit, or a named outcome. */
  trackIndicator(options: IndicatorOptions): void {
    try {
      if (!this.enabled) return;
      if (blank(options.eventId) || blank(options.name)) {
        this.log.error("trackIndicator needs an eventId and a name; not sent");
        return;
      }
      if (!sampled(options.eventId, this.sampleRate)) return;
      this.enqueue("indicators", prune({
        event_id: options.eventId, indicator_name: options.name, indicator_type: options.type ?? "default",
        sentiment: options.sentiment, timestamp: iso(options.timestamp),
        properties: { ...options.properties, comment: options.comment, after: options.after },
      }), false);
    } catch (error) {
      this.log.warn(`trackIndicator failed: ${String(error)}`);
    }
  }

  /** Record facts about a user. */
  identify(userId: string, traits: Record<string, unknown>): void {
    if (!this.enabled) return;
    if (blank(userId) || !traits || typeof traits !== "object") {
      this.log.error("identify needs a userId and a traits object; not sent");
      return;
    }
    this.enqueue("identify", { user_id: userId, traits }, false);
  }

  /** Send everything queued so far. Call it before a serverless handler returns. Never rejects, and never takes longer than its timeout. */
  async flush(timeoutMs?: number): Promise<FlushResult> {
    if (!this.enabled) return { delivered: true, pending: 0, dropped: 0, timedOut: false };
    const limit = timeoutMs ?? this.flushTimeoutMs;
    const deadline = Date.now() + limit;
    let sent = false;
    try {
      // The sender ahead of us may be stuck in a request: wait for our turn no longer than the timeout.
      sent = await held(() => within(this.drain(deadline), limit, false));
    } catch (error) { this.log.warn(`flush failed: ${String(error)}`); }
    // What was given up on is on disk before the caller goes on, if there is time.
    if (this.failedDir) await held(() => within(this.spilling, deadline - Date.now(), undefined));
    const dropped = this.dropped;
    this.dropped = 0;
    const pending = this.queue.length + this.inflight;
    return { delivered: sent && pending === 0 && dropped === 0, pending, dropped, timedOut: Date.now() >= deadline };
  }

  /** Flush, then stop. Whatever is still unsent after the timeout is dropped. */
  async close(timeoutMs?: number): Promise<FlushResult> {
    if (this.closed) return { delivered: true, pending: 0, dropped: 0, timedOut: false };
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    const result = await this.flush(timeoutMs);
    // What a send still holds is lost too: it is not put back once the client is closed.
    const lost = this.queue.length + this.inflight;
    this.abandoned = true;
    const left = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    if (left.length && this.failedDir) {
      this.spill(left);
      await held(() => within(this.spilling, 2000, undefined));
    }
    if (lost) {
      this.log.warn(`close dropped ${lost} unsent item(s)`);
      return { delivered: false, pending: 0, dropped: result.dropped + lost, timedOut: result.timedOut };
    }
    return result;
  }

  // --- queueing ---

  private withContext(properties?: Record<string, unknown>): Json {
    return { ...properties, $context: { library: { name: "unfinished-machines-js", version: VERSION } } };
  }

  /**
   * @internal When a patch was made, for the server to order the patches of one event:
   * UTC to the microsecond, and never the same twice from one client.
   */
  nextSentAt(): string {
    this.seq = Math.max(this.seq + 1, Date.now() * 1000);
    const micros = this.seq % 1000;
    return new Date(Math.floor(this.seq / 1000)).toISOString().replace("Z", `${String(micros).padStart(3, "0")}Z`);
  }

  /**
   * @internal An input or output as text. With uploads on it is not cut here: it is cut when it is
   * queued, after the mask, and the whole of it is uploaded.
   */
  whole(value: unknown): string { return text(value, this.uploads ? Infinity : MAX_TEXT); }

  /**
   * Find what the item needs uploaded, and make it fit. An input or output that is too long, on its
   * own or for the event to be one the server takes whole, is cut, and the whole of it is uploaded.
   * Returns the item, the objects it waits for, what will not be uploaded, the bytes of the objects
   * as far as they are known, and the item as JSON.
   */
  private stage(body: Json): { body: Json; pending: Pending[]; lost: Lost[]; bytes: number; data: string } {
    const staged = stageUploads(body, this.uploadThreshold, this.uploads, !this.redactPii);
    body = staged.body;
    let data: string | undefined;
    if (this.uploads) {
      const full: Record<string, string> = {};
      if (body.ai_data && typeof body.ai_data === "object") {
        const ai: Json = { ...(body.ai_data as Json) };
        for (const role of ["input", "output"]) {
          const value = ai[role];
          if (typeof value === "string" && value.length > MAX_TEXT) { full[role] = value; ai[role] = text(value); }
        }
        if (Object.keys(full).length) body = { ...body, ai_data: ai };
      }
      data = encode(body);
      // What the item may grow by once its uploads are settled: a reference or a line under
      // `um.upload_failed` for each object, and room for an input and an output to be attached.
      const reserve = 512 + staged.pending.reduce((sum, upload) => sum + 140 + jsonBytes(upload.name), 0)
        + staged.lost.reduce((sum, lost) => sum + 60 + jsonBytes(lost.name), 0);
      const size = byteLength(data) + reserve;
      if (size > MAX_EVENT_BYTES) {
        body = { ...body };
        const cut = fitEvent(body, staged.inline, size, (it) => byteLength(encode(it)) + reserve);
        for (const [role, whole] of Object.entries(cut)) full[role] ??= whole;
        data = undefined;
      }
      if (Object.keys(full).length) {
        body = { ...body };
        for (const role of ["input", "output"]) if (full[role] !== undefined) staged.attach(body, role, full[role]!);
        data = undefined;
      }
    }
    for (const lost of staged.lost) this.note(lost.reason);
    return { body, pending: staged.pending, lost: staged.lost, bytes: staged.bytes(), data: data ?? encode(body) };
  }

  /** Log why something is not being uploaded: once per cause, then again after ten minutes. */
  private note(cause: Reason | "queue"): void {
    const now = Date.now();
    if (now - (this.noted.get(cause) ?? -Infinity) < 600_000) return;
    this.noted.set(cause, now);
    const why = {
      failed: "an attachment could not be uploaded",
      too_large: `an attachment is over ${UPLOADS.maxObjectBytes} bytes`,
      too_many: `an event has more than ${UPLOADS.maxEventObjects} uploaded attachments, or more than ${UPLOADS.maxEventObjectBytes} bytes of them`,
      redaction_on: "redaction is on, and uploaded bytes cannot be redacted",
      unsupported: "the server does not take uploads",
      queue: "the queue is full, so the bytes of an attachment were dropped",
      uploads_off: "uploads are off, so an attachment given as bytes or as a file was not sent",
    }[cause];
    this.log.error(`${why}; the event is sent and lists it under ${FAILED_FLAG}. Text stays in the event; bytes and files are left out`);
  }

  /** @internal */
  enqueue(kind: Kind, body: Json, urgent: boolean): void {
    let item: Item;
    try {
      if (kind !== "spans") {            // spans are masked and redacted where they are made
        if (this.mask) body = maskItem(body, this.mask, this.log);
        if (this.redactPii) body = redactItem(body);
      }
      let pending: Pending[] = [];
      let lost: Lost[] = [];
      let bytes = 0;
      let data: string;
      if (kind === "events" || kind === "partial") {
        ({ body, pending, lost, bytes, data } = this.stage(body));
        if (lost.length && !pending.length) { body = finishUploads(body, [], lost); data = encode(body); }     // nothing to wait for
      } else data = encode(body);
      item = { kind, data, body: kind === "partial" || pending.length ? body : undefined, size: byteLength(data), tries: 0 };
      if (pending.length) {
        item.uploads = pending;
        item.lost = lost;
        item.objectBytes = bytes;
        for (const upload of pending) item.size += upload.held;
      }
    } catch {
      // Never send what could not be masked, redacted or written as JSON.
      this.dropped += 1;
      this.log.error(`masking or redaction failed, or the item is not JSON; dropped one ${kind} item`);
      return;
    }
    this.queue.push(item);
    this.queuedBytes += item.size;
    this.trim();
    this.exitFlushed = false;
    if (this.closed) { void this.drain(Date.now() + 5000); return; }
    if (this.waitUntil) {
      try { this.waitUntil(this.settle()); return; } catch { /* the platform's hook failed: send as usual */ }
    }
    if (urgent || this.immediate) void this.drainSoon();
    else this.schedule(this.intervalMs);
  }

  /**
   * Keep the queue inside its limits: first by dropping the bytes of attachments that wait to be
   * uploaded, then by dropping the oldest items. An attachment's text is not dropped: it is part
   * of its event, as it was before there were uploads.
   */
  private trim(): void {
    if (this.queuedBytes > this.maxBytes) {
      let freed = false;
      scan: for (const item of this.queue) {
        for (const upload of item.uploads ?? []) {
          if (!upload.held || upload.inline || upload.ref !== undefined || upload.reason !== undefined) continue;
          upload.reason = "failed";
          upload.data = upload.text = undefined;
          item.size -= upload.held;
          this.queuedBytes -= upload.held;
          upload.held = 0;
          freed = true;
          if (this.queuedBytes <= this.maxBytes) break scan;
        }
      }
      if (freed) this.note("queue");
    }
    let lost = 0;
    const gone: Item[] = [];
    while (this.queue.length && (this.queue.length > this.maxQueue || this.queuedBytes > this.maxBytes)) {
      const item = this.queue.shift()!;
      this.queuedBytes -= item.size;
      if (this.failedDir) gone.push(item);
      lost += 1;
    }
    if (!lost) return;
    if (gone.length) this.spill(gone);
    this.dropped += lost;
    if (Date.now() - this.dropLogged > 10_000) {
      this.dropLogged = Date.now();
      this.log.error(`queue full (${this.maxQueue} items, ${this.maxBytes} bytes): dropping the oldest`);
    }
  }

  /** @internal Send what is queued now, after anything already being sent. */
  drainSoon(): Promise<boolean> {
    return this.drain(Date.now() + SEND_BUDGET).then((ok) => {
      if (!ok && this.queue.length) this.backOff();
      return ok;
    });
  }

  /** @internal What `finish()` awaits: the send, for no longer than the flush timeout, with the process held open. */
  settle(): Promise<boolean> {
    return held(() => within(this.drainSoon(), this.flushTimeoutMs, false));
  }

  private backOff(): void {
    this.fails += 1;
    this.schedule(backoff(this.intervalMs, MAX_BACKOFF, Math.min(this.fails, 10)));
  }

  private schedule(ms: number): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain(Date.now() + SEND_BUDGET).then((ok) => {
        if (ok) this.fails = 0;
        else if (this.queue.length) this.backOff();
      });
    }, ms);
    // Do not keep the process alive just to send telemetry.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /**
   * Requests for what is queued, in order: batches (capped by count and by bytes), and the
   * patches of one event together. A batch the server answered 500 stays together for its
   * rounds; an item split out of one travels alone.
   */
  private take(): { kind: Kind; items: Item[] }[] {
    const items = this.queue;
    this.queue = [];
    this.queuedBytes = 0;
    const requests: { kind: Kind; items: Item[] }[] = [];
    const patches = new Map<string, { items: Item[]; bytes: number }>();
    let batch: Item[] = [];
    let size = 0;
    for (const item of items) {
      if (item.kind === "partial") {
        batch = [];
        const id = item.body!.event_id as string;
        // Patches are merged only while the result is one the server takes whole: sent apart,
        // each is, and the server puts them together.
        const most = Math.min(MAX_EVENT_BYTES, byteLength(item.data)
          + (item.uploads ?? []).reduce((sum, upload) => sum + 140 + (upload.inline ? upload.held : 0), 0));
        const have = patches.get(id);
        if (have && (!this.uploads || have.bytes + most <= MAX_EVENT_BYTES)) { have.items.push(item); have.bytes += most; }
        else { const list = [item]; patches.set(id, { items: list, bytes: most }); requests.push({ kind: "partial", items: list }); }
        continue;
      }
      const limit = item.kind === "spans" ? SPAN_BATCH : this.uploadSize;
      const fits = batch.length > 0 && batch[0]!.kind === item.kind && batch.length < limit
        && size + item.size + 1 <= MAX_BATCH_BYTES && item.group === batch[0]!.group
        && item.tries < ROUNDS && batch[0]!.tries < ROUNDS;
      if (!fits) { batch = []; size = 200; requests.push({ kind: item.kind, items: batch }); }
      batch.push(item);
      size += item.size + 1;
    }
    return requests;
  }

  private drain(deadline: number): Promise<boolean> {
    // One sender at a time, so requests for one event keep their order.
    this.sending = this.sending.then(async () => {
      const pending = this.take();
      this.inflight = pending.length;
      let held: Item[] = [];
      // Where this may be the last chance to send (the client is closing, or the process may be
      // frozen once a request ends), uploads get the first half of the time, and no more than half
      // of `flushTimeoutMs`. What is not uploaded by then is given up on, and the events go without it.
      const last = this.closed || this.immediate;
      const uploadsBy = last ? Date.now() + Math.max(0, Math.min(deadline - Date.now(), this.flushTimeoutMs) / 2) : deadline;
      try {
        for (let i = 0; i < pending.length; i++) {
          this.down = false;
          // An item is sent only once the objects it names are uploaded or given up on.
          if (pending[i]!.items.some((item) => item.uploads) && !(await this.settleUploads(pending[i]!.items, uploadsBy, last))) {
            for (const rest of pending.slice(i)) held = held.concat(rest.items);     // out of time: these wait, in order
            break;
          }
          held = held.concat(await this.deliver(pending[i]!.kind, pending[i]!.items, deadline));
          this.inflight = pending.length - i - 1;
          if (this.down) {
            for (const rest of pending.slice(i + 1)) held = held.concat(rest.items);
            break;
          }
        }
      } finally {
        this.inflight = 0;
        if (held.length && !this.abandoned) {
          this.queue = [...held, ...this.queue];
          for (const item of held) this.queuedBytes += item.size;
          this.trim();
        } else if (held.length && this.failedDir) this.spill(held);      // the client closed meanwhile
      }
      return held.length === 0;
    }).catch((error) => { this.log.warn(`send failed: ${String(error)}`); return false; });
    return this.sending;
  }

  /** Send one request. Returns the items to keep for a later try. */
  private async deliver(kind: Kind, items: Item[], deadline: number): Promise<Item[]> {
    const outcome = await this.post(kind, this.payload(kind, items), deadline);
    if (outcome === "ok") return [];
    if (outcome === "later") { this.down = true; return this.aged(kind, items); }
    if (outcome === "refused") { this.lose(kind, items, "the server refused it", this.refusedLogged); return []; }
    if (outcome === "error" && kind !== "partial" && items.length > 1 && items[0]!.tries + 1 < ROUNDS) {
      // A 500 is more often the server's trouble than one item's: the batch is tried again whole,
      // after the backoff, without holding up the batches behind it.
      const group = items[0]!.group ?? {};
      for (const item of items) { item.tries += 1; item.group = group; }
      return this.aged(kind, items);
    }
    // The server answered this body with an error. One item may be the cause:
    // send the halves separately so that the others get through.
    if (kind !== "partial" && items.length > 1) {
      if (outcome === "error") for (const item of items) { item.tries = ROUNDS; item.group = undefined; }
      const mid = items.length >> 1;
      const left = await this.deliver(kind, items.slice(0, mid), deadline);
      if (this.down) return left.concat(items.slice(mid));
      return left.concat(await this.deliver(kind, items.slice(mid), deadline));
    }
    if (outcome === "error") {
      // One item the server keeps failing on: it is kept until it is too old, and tried alone
      // each time, so that it holds up nothing else.
      for (const item of items) { item.tries = ROUNDS; item.group = undefined; }
      return this.aged(kind, items);
    }
    this.lose(kind, items, outcome === "large" ? "it is too large for the server" : "the server could not read it");
    return [];
  }

  // --- uploads ---

  /**
   * Upload what these items wait for. False if the time ran out first; with `last`, what is not
   * uploaded in time is given up on instead, so the answer is always true.
   */
  private async settleUploads(items: Item[], deadline: number, last: boolean): Promise<boolean> {
    for (const item of items) {
      if (!item.uploads) continue;
      for (const upload of item.uploads) {
        if (upload.ref === undefined && upload.reason === undefined) {
          item.uploading ??= Date.now();
          let done: boolean;
          try { done = await this.upload(item, upload, deadline, item.uploading + UPLOADS.eventMs); }
          catch { this.giveUp(upload, "failed"); done = true; }             // an upload must never cost the event
          if (!done) {
            if (!last) return false;
            if (upload.tries) this.failed(upload);                           // tried, and not through in the time there is
            else this.giveUp(upload, "failed");
          }
        }
        if (upload.held) { item.size -= upload.held; upload.held = 0; }      // its bytes are no longer kept
        upload.data = undefined;
      }
      const back = item.uploads.filter((upload) => upload.ref === undefined && upload.inline && upload.text !== undefined)
        .map((upload) => upload.slot);
      const body = finishUploads(item.body ?? {}, item.uploads, item.lost ?? []);
      item.data = encode(body);
      if (byteLength(item.data) > MAX_EVENT_BYTES) {
        // Text that went back into the event must not cost the event: it is cut to fit.
        fitEvent(body, back, byteLength(item.data), (it) => byteLength(encode(it)));
        item.data = encode(body);
      }
      item.size = byteLength(item.data);
      item.uploads = item.lost = undefined;
      if (item.kind !== "partial") item.body = undefined;
    }
    return true;
  }

  private giveUp(upload: Pending, reason: Reason, pauseMs = 0): void {
    upload.reason = reason;
    if (pauseMs > 0) { this.uploadsPaused = Date.now() + pauseMs; this.pausedReason = reason; }
    this.note(reason);
  }

  /**
   * Give up on an object that could not be uploaded in the time it had, and try no upload for a
   * while: a minute, then twice as long each time the first one after the pause fails too, up to
   * ten minutes. One upload that works makes it a minute again.
   *
   * Events wait for their uploads, so without this a store that cannot be reached would hold every
   * event for as long as an upload may take, and a busy queue would overflow.
   */
  private failed(upload: Pending): void {
    const pause = Math.min(UPLOADS.failurePauseMs * 2 ** this.uploadFailures, UPLOADS.maxFailurePauseMs);
    this.uploadFailures = Math.min(this.uploadFailures + 1, 16);
    this.giveUp(upload, "failed", pause);
  }

  /** The bytes to upload: a file's, or text's. A reason if there are none to send. */
  private async bytesOf(item: Item, upload: Pending): Promise<Uint8Array | Reason> {
    if (upload.path === undefined) {
      const value = upload.text ?? "";
      // Only an attachment's value is read as a data: address; an input or output is text.
      const declared = upload.inline ? DATA_URL.exec(value.slice(0, 200)) : null;
      const decoded = declared ? fromBase64(value.slice(declared[0].length)) : undefined;
      if (declared && !decoded) upload.contentType = "text/plain";       // not base64 after all: it goes as text
      return decoded ?? utf8.encode(wellFormed(value));
    }
    try {
      const fs = await import("node:fs/promises");
      const size = (await fs.stat(upload.path)).size;
      if (size > UPLOADS.maxObjectBytes) return "too_large";
      // A file's size is not known when the event is queued, so its share of the event's limit is taken here.
      if ((item.objectBytes ?? 0) + size > UPLOADS.maxEventObjectBytes) return "too_many";
      const data = await fs.readFile(upload.path);
      if (!data.byteLength) return "failed";
      item.objectBytes = (item.objectBytes ?? 0) + data.byteLength;
      return data;
    } catch { return "failed"; }
  }

  /**
   * Upload one object, or give up on it. False if neither happened before `deadline`. `budget` is
   * when the time of the object's event for all its uploads is spent.
   */
  private async upload(item: Item, upload: Pending, deadline: number, budget: number): Promise<boolean> {
    // No uploads for now: until one is tried again, nothing is read, hashed or asked.
    if (Date.now() < this.uploadsPaused) { this.giveUp(upload, this.pausedReason); return true; }
    // The uploads before it took all the time its event has. The events behind it must not each
    // wait that long too.
    if (upload.started === undefined && Date.now() >= budget) { this.failed(upload); return true; }
    if (!upload.data) {
      const bytes = await this.bytesOf(item, upload);
      if (typeof bytes === "string") { this.giveUp(upload, bytes); return true; }
      if (!bytes.byteLength || bytes.byteLength > UPLOADS.maxObjectBytes) { this.giveUp(upload, bytes.byteLength ? "too_large" : "failed"); return true; }
      upload.data = bytes;
    }
    const sha = (upload.sha ??= await sha256(upload.data));
    if (this.uploaded.delete(sha)) {
      this.uploaded.set(sha, true);                     // newest again
      upload.ref = REF + sha;
      return true;
    }
    upload.started ??= Date.now();
    const end = Math.min(upload.started + UPLOADS.ms, budget);
    for (;;) {
      const now = Date.now();
      let wait = Math.max(0, this.pauseUntil - now);
      if (upload.tries) wait = Math.max(wait, UPLOADS.waits[Math.min(upload.tries, UPLOADS.waits.length) - 1] ?? 1000);
      if (upload.tries >= UPLOADS.attempts || now + wait >= end) { this.failed(upload); return true; }
      if (wait) {
        if (now + wait > deadline) return false;
        await sleep(wait);
      }
      const left = Math.min(deadline, end) - Date.now();
      if (left <= 0) {
        if (Date.now() >= deadline) return false;
        continue;
      }
      upload.tries += 1;
      const outcome = await this.uploadOnce(upload, left);
      if (outcome === "again") continue;
      if (outcome === "ok" || outcome === "have") {
        // Only bytes that the store took show that it can be reached. That the project has an
        // object already shows that the server answers, no more.
        if (outcome === "ok") this.uploadFailures = 0;
        this.uploaded.set(sha, true);
        while (this.uploaded.size > UPLOADS.remembered) this.uploaded.delete(this.uploaded.keys().next().value!);
        upload.ref = REF + sha;
      } else if (outcome === "failed") this.failed(upload);          // asking again would get the same answer
      else this.giveUp(upload, outcome, outcome === "redaction_on" || outcome === "unsupported" ? UPLOADS.refusedPauseMs : 0);
      return true;
    }
  }

  /**
   * One attempt: ask where to send the bytes, then send them. "ok" (the bytes were sent and taken),
   * "have" (the project had them already, so none were sent), "again", or why the object will not
   * be taken: "redaction_on", "unsupported" (the server has no uploads), "too_large" or "failed".
   */
  private async uploadOnce(upload: Pending, left: number): Promise<"ok" | "have" | "again" | Reason> {
    const end = Date.now() + left;
    const data = upload.data!;
    let response: Response;
    try {
      response = await fetch(`${this.endpoint}/objects`, {
        method: "POST", headers: this.headers(),
        body: JSON.stringify({ sha256: upload.sha, size: data.byteLength, content_type: upload.contentType }),
        redirect: "manual", signal: AbortSignal.timeout(Math.min(15_000, left)),
      });
    } catch { return "again"; }
    // A redirect is not followed; it falls to "failed" below, as any other answer that is not a slot.
    const status = response.status;
    let slot: { uploaded?: unknown; upload?: { url?: unknown; headers?: unknown }; error?: { code?: unknown } } | undefined;
    try { slot = (await response.json()) as typeof slot; } catch { slot = undefined; }
    if (status === 403) return slot?.error?.code === "redaction_on" ? "redaction_on" : "failed";
    if (status === 413) return "too_large";
    if (status === 404 || status === 405 || status === 501) return "unsupported";      // a server from before uploads
    if (status >= 500 || status === 408 || status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      if (retryAfter > 0) this.pauseUntil = Date.now() + Math.min(retryAfter * 1000, MAX_RETRY_AFTER);
      return "again";
    }
    if (!response.ok) return "failed";
    if (slot && typeof slot === "object" && slot.uploaded === true) return "have";
    const where = slot && typeof slot === "object" ? slot.upload : undefined;
    // It answered, but not as a server with uploads does: it does not know them.
    if (!where || typeof where !== "object" || typeof where.url !== "string") return "unsupported";
    // The address is the permission to write: it must not cross a network in the clear either.
    if (!safeAddress(where.url, this.allowHttp)) {
      if (!this.unsafeUploadLogged) {
        this.unsafeUploadLogged = true;
        this.log.error(`the server gave an upload address that is not https and not local (${shown(where.url)}); `
          + "nothing is uploaded there (set UM_ALLOW_HTTP=1 if the network in between is your own)");
      }
      return "failed";
    }
    // Exactly the headers the server gave. `fetch` writes Content-Length itself, from the bytes.
    const headers: Record<string, string> = {};
    if (where.headers && typeof where.headers === "object") {
      for (const [name, value] of Object.entries(where.headers as Json)) {
        if (name.toLowerCase() !== "content-length") headers[name] = String(value);
      }
    }
    const remaining = end - Date.now();
    if (remaining <= 0) return "again";
    try {
      // The address is the permission: it gets no key, and it is not followed elsewhere.
      const sent = await fetch(where.url, {
        method: "PUT", headers, body: data as BodyInit, redirect: "manual", signal: AbortSignal.timeout(remaining),
      });
      void sent.arrayBuffer().catch(() => undefined);       // release the connection
      if (isRedirect(sent)) return "failed";                // a wrong address: asking again gets the same one
      return sent.ok ? "ok" : "again";
    } catch { return "again"; }
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.key}`, "Content-Type": "application/json",
      "User-Agent": `unfinished-machines-js/${VERSION}`,
    };
    if (this.projectId) headers["X-UM-Project-Id"] = this.projectId;
    return headers;
  }

  /** The items, if they are still young enough to keep. */
  private aged(kind: Kind, items: Item[]): Item[] {
    const now = Date.now();
    let first = now;
    for (const item of items) { item.firstFail ??= now; first = Math.min(first, item.firstFail); }
    if (now - first > this.maxAgeMs) { this.lose(kind, items, `undelivered for ${Math.round(this.maxAgeMs / 1000)} s`); return []; }
    return items;
  }

  /** Give up on one request's items: counted, logged unless `quiet`, and written to UM_FAILED_DIR if it is set. */
  private lose(kind: Kind, items: Item[], why: string, quiet = false): void {
    const count = kind === "partial" ? 1 : items.length;
    this.dropped += count;
    if (!quiet) this.log.error(`dropped ${count} ${PATHS[kind]} item(s): ${why}`);
    if (this.failedDir) this.spill(items, kind);
  }

  // --- what is given up on, on disk (UM_FAILED_DIR) ---

  /**
   * Have items that are given up on written to `failedDir`, one file per request body, as they
   * would have been sent. `kind` says they are one request already; otherwise they are made into
   * requests here. The writing happens later, off the caller's path.
   */
  private spill(items: Item[], kind?: Kind): void {
    try {
      const requests: { kind: Kind; items: Item[]; bytes: number }[] = [];
      if (kind) requests.push({ kind, items, bytes: 0 });
      else {
        for (const item of items) {
          const last = requests[requests.length - 1];
          const limit = item.kind === "spans" ? SPAN_BATCH : this.uploadSize;
          if (last && item.kind !== "partial" && last.kind === item.kind && last.items.length < limit
              && last.bytes + item.size + 1 <= MAX_BATCH_BYTES) { last.items.push(item); last.bytes += item.size + 1; }
          else requests.push({ kind: item.kind, items: [item], bytes: 200 + item.size });
        }
      }
      for (const request of requests) {
        for (const item of request.items) {
          // An item whose uploads never happened goes as it would have: without them, and saying so.
          if (!item.uploads) continue;
          const body = finishUploads(item.body ?? {}, item.uploads, item.lost ?? []);
          item.data = encode(body);
          item.body = body;
          item.uploads = item.lost = undefined;
        }
        this.toSpill.push({ kind: request.kind, payload: this.payload(request.kind, request.items) });
      }
    } catch { return; }       // writing to disk is a fallback: it must never cost anything else
    if (this.spillQueued) return;
    this.spillQueued = true;
    this.spilling = this.spilling.then(() => this.writeSpills()).catch(() => undefined);
  }

  /**
   * Write what waits in `toSpill`. Each file is written under a temporary name, owner-only, then
   * renamed, so that a reader never sees half of one. Past the directory's limit the oldest files
   * go first.
   */
  private async writeSpills(): Promise<void> {
    this.spillQueued = false;
    const list = this.toSpill;
    this.toSpill = [];
    if (!list.length || !this.failedDir) return;
    const dir = this.failedDir;
    const fs = await import("node:fs/promises");
    const join = (name: string) => `${dir.endsWith("/") ? dir.slice(0, -1) : dir}/${name}`;
    try { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); } catch { return; }
    let scanned = false;
    const scan = async (): Promise<void> => {
      scanned = true;
      const files: { name: string; size: number }[] = [];
      let names: string[] = [];
      try { names = (await fs.readdir(dir)).filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort(); } catch { /* none */ }
      for (const name of names) {
        try { files.push({ name, size: (await fs.stat(join(name))).size }); } catch { /* gone meanwhile */ }
      }
      this.spillFiles = files;
      this.spillBytes = files.reduce((sum, file) => sum + file.size, 0);
    };
    if (!this.spillFiles) await scan();
    for (const { kind, payload } of list) {
      const path = PATHS[kind];
      const text = `{"path":${JSON.stringify(path)},"body":${payload}}`;
      const size = byteLength(text);
      if (size > this.failedMaxBytes) continue;
      // Over the limit: look again (files may have been sent and removed since), then delete the oldest.
      if (this.spillBytes + size > this.failedMaxBytes && !scanned) await scan();
      while (this.spillBytes + size > this.failedMaxBytes && this.spillFiles!.length) {
        const oldest = this.spillFiles!.shift()!;
        try { await fs.unlink(join(oldest.name)); } catch { /* gone already */ }
        this.spillBytes -= oldest.size;
        if (!this.spillWarned) {
          this.spillWarned = true;
          this.log.warn(`UM_FAILED_DIR holds ${Math.round(this.failedMaxBytes / 1024 / 1024)} MB (UM_FAILED_DIR_MAX_MB): the oldest files are deleted to make room`);
        }
      }
      const name = `${Date.now()}-${hex(4)}-${path.replaceAll("/", "_")}.json`;
      const temp = join(`.${name}.tmp`);
      try {
        await fs.writeFile(temp, text, { mode: 0o600, flag: "wx" });
        await fs.rename(temp, join(name));
        this.spillFiles!.push({ name, size });
        this.spillBytes += size;
      } catch {
        // A full disk or a directory that cannot be written: the items are counted as dropped, as without it.
        await fs.unlink(temp).catch(() => undefined);
      }
    }
  }

  private payload(kind: Kind, items: Item[]): string {
    if (kind === "partial") {
      if (items.length === 1) return items[0]!.data;
      let merged = { ...items[0]!.body! };
      for (const item of items.slice(1)) merged = mergePatch(merged, item.body!);
      return encode(merged);
    }
    const list = `[${items.map((item) => item.data).join(",")}]`;
    if (kind !== "spans") return list;
    const resource = this.serviceName ? [{ key: "service.name", value: { stringValue: this.serviceName } }] : [];
    const scope = { name: "unfinished-machines-js", version: VERSION };
    return `{"resourceSpans":[{"resource":{"attributes":${encode(resource)}},"scopeSpans":[{"scope":${encode(scope)},"spans":${list}}]}]}`;
  }

  /**
   * "ok"; "later" (not delivered, the request is fine); "error" (the server answered 500, or another
   * 5xx that is not an outage, every time); "large" (413); "bad" (another 4xx about this body);
   * "refused" (the key or address is wrong: 401, 403, 404, 405 or a redirect).
   */
  private async post(kind: Kind, payload: string, deadline: number): Promise<Outcome> {
    const headers = this.headers();
    let body: string | Uint8Array = payload;
    if (payload.length > GZIP_OVER) {
      const packed = await gzip(utf8.encode(payload));
      if (packed) { body = packed; headers["Content-Encoding"] = "gzip"; }
    }
    let outcome: Outcome = "later";
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      let wait = Math.max(0, this.pauseUntil - Date.now());
      // Between half of the wait and all of it, so that many processes do not retry in step.
      if (attempt) wait = Math.max(wait, (RETRY_WAITS[attempt - 1] ?? 1000) * (0.5 + Math.random() / 2));
      if (wait) {
        if (Date.now() + wait > deadline) return "later";
        await sleep(wait);
      }
      const left = Math.min(15_000, deadline - Date.now());
      if (left <= 0) return "later";
      let response: Response;
      try {
        // A redirect is never followed: it would take the body, and maybe the key, somewhere else.
        response = await fetch(`${this.endpoint}/${PATHS[kind]}`, {
          method: "POST", headers, body: body as BodyInit, redirect: "manual", signal: AbortSignal.timeout(left) });
      } catch { outcome = "later"; continue; }
      const status = response.status;
      if (response.ok) {
        this.refusals = 0;
        this.refusedLogged = false;
        await this.report(kind, response);
        return "ok";
      }
      void response.arrayBuffer().catch(() => undefined);     // release the connection
      if (status >= 500 || OUTAGE.includes(status)) {
        const retryAfter = Number(response.headers.get("retry-after"));
        if (retryAfter > 0) this.pauseUntil = Date.now() + Math.min(retryAfter * 1000, MAX_RETRY_AFTER);
        // An outage keeps the request for later; a 500 may be about this body (see deliver).
        outcome = OUTAGE.includes(status) ? "later" : "error";
        continue;
      }
      if (status === 413) return "large";
      if (REFUSED.includes(status) || isRedirect(response)) {
        this.refused(kind, isRedirect(response)
          ? `the server answered a ${PATHS[kind]} request with a redirect (${status || "opaque"}) to ${redirectHost(response)}, which is not followed; check the endpoint`
          : `the server refused a ${PATHS[kind]} request with status ${status}; it is not retried`, status);
        return "refused";
      }
      this.log.error(`the server answered a ${PATHS[kind]} request with status ${status}`);
      return "bad";
    }
    this.log.warn(`could not deliver to ${PATHS[kind]} after ${ATTEMPTS} attempts`);
    return outcome;
  }

  /**
   * Log a refused request. After REFUSALS in a row, one louder error says that nothing gets
   * through, and the refusals after it are not logged one by one: the line would repeat for
   * every request until someone fixes the key or the endpoint.
   */
  private refused(kind: Kind, line: string, status: number): void {
    this.refusals += 1;
    if (this.refusedLogged) return;
    this.log.error(line);
    if (this.refusals < REFUSALS) return;
    this.refusedLogged = true;
    this.log.error(`${this.refusals} requests in a row were refused (the last with ${status || "a redirect"} for ${PATHS[kind]}): `
      + `nothing will be delivered until the write key or the endpoint (${shown(this.endpoint)}) is fixed`);
  }

  private async report(kind: Kind, response: Response): Promise<void> {
    try {
      const body = (await response.json()) as { rejected?: unknown[]; warnings?: unknown[] };
      if (body.rejected?.length) {
        this.dropped += body.rejected.length;
        this.log.error(`the server rejected ${body.rejected.length} ${kind} item(s): ${JSON.stringify(body.rejected.slice(0, 3))}`);
      }
      const warnings = body.warnings ?? [];
      if (warnings.length) this.log.warn(`the server changed ${warnings.length} ${kind} item(s): ${JSON.stringify(warnings.slice(0, 3))}`);
    } catch { /* no body */ }
  }
}

/** The item with every piece of content passed through `mask`. A value the mask throws on is left out. */
function maskItem(item: Json, mask: (value: unknown) => unknown, log: { error(message: string): void }): Json {
  const over = (source: Json, keys: string[]): Json => {
    const out: Json = { ...source };
    for (const key of keys) {
      if (out[key] === undefined || out[key] === null) continue;
      try { out[key] = mask(out[key]); }
      catch { delete out[key]; log.error("the mask threw; the field is left out"); }
    }
    return out;
  };
  const out: Json = { ...item };
  if (out.ai_data && typeof out.ai_data === "object") {
    const ai = over(out.ai_data as Json, ["input", "output"]);
    if (Array.isArray(ai.tool_calls)) ai.tool_calls = (ai.tool_calls as Json[]).map((call) => over(call, ["input", "output", "error"]));
    out.ai_data = ai;
  }
  if (Array.isArray(out.attachments)) out.attachments = (out.attachments as Json[]).map((a) => over(a, ["value"]));
  for (const field of ["properties", "traits"]) {
    const value = out[field];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[field] = over(value as Json, Object.keys(value as Json).filter((key) => key !== "$context"));
    }
  }
  return out;
}

interface NodeProcess {
  pid?: number;
  on?: (event: string, fn: () => void) => void;
  removeListener?: (event: string, fn: () => void) => void;
  listenerCount?: (event: string) => number;
  kill?: (pid: number, signal: string) => void;
}

/** What `waitUntil` from `@vercel/functions` uses, when the code runs on Vercel. */
function vercelWaitUntil(env: Record<string, string | undefined>): ((work: Promise<unknown>) => void) | undefined {
  if (!env.VERCEL) return undefined;
  return (work) => {
    const context = (globalThis as Record<symbol, { get?: () => { waitUntil?: (p: Promise<unknown>) => void } } | undefined>)[Symbol.for("@vercel/request-context")];
    context?.get?.()?.waitUntil?.(work);
  };
}

const sigtermClients = new Set<WeakRef<UnfinishedMachines>>();
let sigtermInstalled = false;

/**
 * Flush on SIGTERM. If the application has no handler of its own, the process then ends of
 * the signal, as it would have; if it has one, that handler runs as before.
 */
function onSigterm(proc: NodeProcess, client: UnfinishedMachines): void {
  sigtermClients.add(new WeakRef(client));
  if (sigtermInstalled || !proc.listenerCount || !proc.removeListener || !proc.kill || proc.pid === undefined) return;
  sigtermInstalled = true;
  const handler = () => {
    const alone = proc.listenerCount!("SIGTERM") === 1;
    const work = [...sigtermClients].map((ref) => ref.deref()?.close(5000).catch(() => undefined));
    if (!alone) return;                   // the application decides when to exit
    void Promise.all(work).then(() => {
      proc.removeListener!("SIGTERM", handler);
      proc.kill!(proc.pid!, "SIGTERM");
    });
  };
  proc.on!("SIGTERM", handler);
}

/**
 * The turn that `withInteraction` is running here, in this async context. Outside
 * one it is a turn that records nothing, so calling it is always safe.
 */
export function currentInteraction(): Interaction {
  return turnStore.getStore() ?? new Interaction(null, { event_id: "", user_id: "", event: "", convo_id: "" });
}

/** A refused or failed read. `status` is 0 if the server could not be reached. */
export class ReadError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(`${status} ${code}: ${message}`);
    this.name = "ReadError";
    this.status = status;
    this.code = code;
  }
}

type Filters = Record<string, string | number | boolean | undefined>;

/**
 * Read your data back through the Query API. Unlike the sending client, a
 * Reader throws: a failed read is a `ReadError`.
 */
export class Reader {
  private readonly key: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;

  /**
   * `endpoint` must be https, unless its host is local or `allowHttp` (default: UM_ALLOW_HTTP) is
   * set, as for the sending client. Otherwise the constructor throws: the read key is not sent.
   */
  constructor(options: { readKey?: string; endpoint?: string; timeoutMs?: number; allowHttp?: boolean } = {}) {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    this.key = options.readKey ?? env.UM_READ_KEY ?? "";
    if (this.key === "") throw new Error("no read key: pass readKey or set UM_READ_KEY");
    this.endpoint = (options.endpoint ?? env.UM_ENDPOINT ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
    if (!safeAddress(this.endpoint, options.allowHttp ?? yes(env.UM_ALLOW_HTTP))) {
      throw new Error(`the endpoint ${shown(this.endpoint)} is not https and its host is not local; the read key is not sent there `
        + "(use https, or set UM_ALLOW_HTTP=1 if the network in between is your own)");
    }
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async get(path: string, params: Filters = {}, raw = false): Promise<any> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") query.set(key, String(value));
    const suffix = query.size ? `?${query}` : "";
    let response: Response;
    try {
      // A redirect is never followed: the read key would go with it.
      response = await fetch(`${this.endpoint}/${path}${suffix}`, {
        headers: { Authorization: `Bearer ${this.key}` }, redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      throw new ReadError(0, "unreachable", error instanceof Error ? error.name : "request failed");
    }
    if (isRedirect(response)) {
      void response.arrayBuffer().catch(() => undefined);
      throw new ReadError(response.status, "redirect",
        `the server answered with a redirect to ${redirectHost(response)}, which is not followed; check the endpoint`);
    }
    if (!response.ok) {
      let code = "error", message = response.statusText;
      try {
        const body = await response.json() as { error?: { code?: string; message?: string } };
        code = body.error?.code ?? code;
        message = body.error?.message ?? message;
      } catch { /* not JSON */ }
      throw new ReadError(response.status, code, message);
    }
    return raw ? response.text() : response.json();
  }

  private static id(value: string): string { return encodeURIComponent(value); }

  /** Matching events, newest first. Pages are fetched as you iterate; `limit` stops early. */
  async *events(options: Filters & { limit?: number; pageSize?: number } = {}): AsyncGenerator<any> {
    const { limit, pageSize = 100, ...filters } = options;
    let cursor: string | undefined;
    let seen = 0;
    while (limit === undefined || seen < limit) {
      const size = limit === undefined ? pageSize : Math.min(pageSize, limit - seen);
      const page = await this.get("events", { ...filters, limit: size, cursor });
      yield* page.events;
      seen += page.events.length;
      cursor = page.next_cursor ?? undefined;
      if (!cursor) return;
    }
  }

  /** One event with its indicators and spans, or null if there is none. */
  async event(eventId: string, options: { wait?: number } = {}): Promise<any | null> {
    try {
      return await this.get(`events/${Reader.id(eventId)}`, { wait: options.wait });
    } catch (error) {
      if (error instanceof ReadError && error.status === 404) return null;
      throw error;
    }
  }

  check(eventId: string, options: { wait?: number } = {}): Promise<any> {
    return this.get(`events/${Reader.id(eventId)}/check`, { wait: options.wait });
  }
  async count(filters: Filters = {}): Promise<number> { return (await this.get("events/count", filters)).count; }
  async timeseries(filters: Filters & { interval?: "hour" | "day" } = {}): Promise<any[]> {
    return (await this.get("events/timeseries", filters)).points;
  }
  /** The export as text: JSON Lines, or CSV with `format: "csv"`. */
  export(filters: Filters & { format?: "jsonl" | "csv"; limit?: number } = {}): Promise<string> {
    return this.get("events/export", filters, true);
  }
  async spans(by: { eventId?: string; traceId?: string }): Promise<any[]> {
    return (await this.get("traces", { event_id: by.eventId, trace_id: by.traceId })).spans;
  }
  async indicators(): Promise<any[]> { return (await this.get("indicators")).indicators; }
  async issues(status?: "open" | "resolved" | "ignored"): Promise<any[]> {
    return (await this.get("issues", { status })).issues;
  }
  usage(range: { start?: string; end?: string } = {}): Promise<any> { return this.get("usage", range); }
  /** Groups of events by the value of a property, with each group's numbers. */
  compare(property: string, filters: Filters = {}): Promise<any> { return this.get("compare", { ...filters, property }); }
  brief(period: "day" | "week" = "day"): Promise<any> { return this.get("brief", { period }); }
  async tools(): Promise<any[]> { return (await this.get("tools")).tools; }
  async datasets(): Promise<any[]> { return (await this.get("datasets")).datasets; }
  /** The rows of a dataset, in the order they were added. */
  async dataset(datasetId: string): Promise<any[]> {
    const lines: string = await this.get(`datasets/${Reader.id(datasetId)}/export`, {}, true);
    return lines.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }
  async users(options: { q?: string; limit?: number } = {}): Promise<any[]> {
    return (await this.get("users", options)).users;
  }
  /** One user, or null if there is none. */
  async user(userId: string): Promise<any | null> {
    try {
      return await this.get(`users/${Reader.id(userId)}`);
    } catch (error) {
      if (error instanceof ReadError && error.status === 404) return null;
      throw error;
    }
  }
  async conversation(convoId: string): Promise<any[]> {
    return (await this.get(`conversations/${Reader.id(convoId)}`)).events;
  }
}

export default UnfinishedMachines;
