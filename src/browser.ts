/**
 * Unfinished Machines for the browser.
 *
 *   import { UnfinishedMachines } from "unfinished-machines/browser";
 *   const um = new UnfinishedMachines({ writeKey: "um_wk_..." });
 *   const turn = um.begin({ userId, event: "chat", input });
 *   await turn.finish({ output });
 *
 * It uses `fetch` and nothing else: no Node APIs and no dependency. There is no queue.
 * Each call makes one request, tries it again until the call's time is up, and resolves
 * when the server has answered. The calls on one turn are sent one at a time, in order,
 * and each says when it was made (`sent_at`), so one that arrives late changes nothing newer.
 *
 * A request small enough is sent with `keepalive`, which lets the browser finish it after
 * the page has gone. While a call is unanswered the client also listens for the page being
 * hidden or closed, and then hands the browser whatever it does not hold yet: whole if it
 * fits what is left of the 64 KiB a page may leave behind, and an event that does not fit
 * with its text cut. When no call is unanswered there is no listener and no timer. Nothing
 * is kept for the next visit. `navigator.sendBeacon` is not used: it cannot send the header
 * the write key travels in, which is the only place the server reads a key from.
 *
 * No call rejects or throws because of a delivery problem.
 */

export interface BrowserOptions {
  /** A write key. It is visible to anyone who opens the page. */
  writeKey: string;
  /**
   * Default: https://api.unfinishedmachines.com/v1. It must be https, unless the host is local
   * (localhost, a private address, a name with no dot, or one ending in .local or .internal) or
   * `allowHttp` is set; otherwise the client logs one error and sends nothing.
   */
  endpoint?: string;
  /** Let the write key go over plain http to any host. Default false. */
  allowHttp?: boolean;
  /** Send nothing; every call still works. */
  disabled?: boolean;
  /** How long one call may take, retries included. Default 30,000 ms. */
  timeoutMs?: number;
  /** Longer text is cut. Default 1,000,000 characters. */
  maxTextChars?: number;
  /**
   * Called with each piece of content (input, output, each property, each trait, an indicator's
   * comment and edited text) before it leaves the page; what it returns is sent. If it throws,
   * that field is left out.
   */
  mask?: (value: unknown) => unknown;
  /** The share of events to send, from 0 to 1. One event is kept or left out as a whole. Default 1. */
  sampleRate?: number;
  logger?: { warn(message: string): void; error(message: string): void };
}

export interface Delivery {
  /** True if the server accepted the request. */
  delivered: boolean;
  /** Why not, when it was not delivered. */
  reason?: string;
  /** The event's ID, for calls about an event. */
  eventId?: string;
}

export interface TurnOptions {
  userId: string;
  event: string;
  input?: unknown;
  eventId?: string;
  convoId?: string;
  model?: string;
  properties?: Record<string, unknown>;
  timestamp?: Date | string;
}

export interface EventOptions extends TurnOptions { output?: unknown }

export interface FinishOptions {
  output?: unknown;
  model?: string;
  properties?: Record<string, unknown>;
}

export interface IndicatorOptions {
  eventId: string;
  name: string;
  type?: "default" | "feedback" | "edit";
  sentiment?: "POSITIVE" | "NEGATIVE";
  comment?: string;
  /** For an edit: the text after the user changed it. */
  after?: string;
  properties?: Record<string, unknown>;
  timestamp?: Date | string;
}

type Json = Record<string, unknown>;
type Path = "events/track" | "events/track_partial" | "indicators/track" | "users/identify";

const DEFAULT_ENDPOINT = "https://api.unfinishedmachines.com/v1";
/** The end of a text longer than `maxTextChars`, as in the other SDKs. */
const TRUNCATED = "...[truncated]";
/** The end of a text cut to make its event fit, and the property set on that event: as the server marks one it cuts. */
const CUT = "…[truncated]";
const CUT_FLAG = "um.truncated";
/** The server takes 1 MiB for one event. */
const MAX_EVENT_BYTES = 1024 * 1024 - 1024;
/**
 * A browser lets one page leave at most 64 KiB of `keepalive` request bodies in flight.
 * The rest is left for the page's other scripts.
 */
const KEEPALIVE_BYTES = 60 * 1024;
/** Bytes of `keepalive` requests the browser holds now, for every client on the page: the allowance is the page's. */
let inFlight = 0;
const TOO_LARGE = "it is larger than 1 MiB even with its text cut";
const NOT_OPEN = "the turn is not open";
const NOT_SAMPLED = "not in the sample";
/**
 * @internal Milliseconds: the pause before the second attempt (it doubles, up to `maxRetryMs`,
 * and each pause is between half of that and all of it), the longest one attempt may take,
 * and the longest `Retry-After` that is honoured. Tests shorten them.
 */
export const TIMING = { retryMs: 500, maxRetryMs: 8000, attemptMs: 15_000, maxRetryAfterMs: 30_000 };

/** Refusals in a row after which one louder error says that nothing is being delivered. */
const REFUSALS = 3;
/** Statuses that mean an outage or a busy server: tried again within the call's time. Any other 5xx is too. */
const OUTAGE = [408, 425, 429, 502, 503, 504];
/** Statuses that mean the key or the address is wrong. Any 3xx is one too. */
const REFUSED = [401, 403, 404, 405];

const blank = (value: unknown): boolean => typeof value !== "string" || value.trim() === "";
const utf8 = new TextEncoder();

/** The four numbers of a dotted IPv4 address, or undefined. */
function ipv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const numbers = parts.map((part) => (part !== "" && part.length <= 3 && [...part].every((c) => c >= "0" && c <= "9") ? Number(part) : NaN));
  return numbers.every((n) => n >= 0 && n <= 255) ? numbers : undefined;
}

/**
 * @internal Whether the write key may go to this address: https, or http to a local host (this
 * machine, a private network address, a name with no dot, or a name ending in .localhost, .local or
 * .internal), or http anywhere when `allowHttp` says so. The same rule as the Node client's.
 */
export function safeAddress(url: string, allowHttp: boolean): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol !== "http:") return false;
  if (allowHttp) return true;
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host) return false;
  if (host === "localhost" || host === "::1") return true;
  if (host.includes(":")) {                               // IPv6: unique local addresses, fc00::/7
    const first = host.split(":")[0]!;
    return first.length === 4 && (first.startsWith("fc") || first.startsWith("fd"));
  }
  const ip = ipv4(host);
  if (ip) {
    const [a, b] = ip as [number, number];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return !host.includes(".") || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal");
}

/** An address to name in a log line: without any user name or password in it. */
function shown(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch { return JSON.stringify(url.slice(0, 200)); }
}
const byteLength = (value: string): number => utf8.encode(value).length;

function newId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  // Pages served over plain HTTP have no randomUUID.
  const bytes = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function iso(value: Date | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** A time in microseconds since 1970 as the server reads `sent_at`: UTC, six decimals. */
function stamp(micros: number): string {
  return new Date(Math.floor(micros / 1000)).toISOString().replace("Z", `${String(micros % 1000).padStart(3, "0")}Z`);
}

/** The string with half of a surrogate pair replaced: the server cannot store one. */
function wellFormed(value: string): string {
  const s = value as string & { isWellFormed?: () => boolean; toWellFormed?: () => string };
  if (s.isWellFormed && s.toWellFormed) return s.isWellFormed() ? value : s.toWellFormed();
  // Whole pairs are matched first and kept. No lookbehind: older Safari cannot parse one.
  return value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (found) => (found.length === 2 ? found : "\uFFFD"));
}

/** JSON with no half surrogate pairs. NaN and infinity are already null in JSON.stringify. */
function encode(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === "string" ? wellFormed(item) : item));
}

const jsonBytes = (value: unknown): number => byteLength(encode(value));

/** The first `length` UTF-16 units of `text`, or one fewer rather than keep half of a pair. */
function head(text: string, length: number): string {
  if (length <= 0) return "";
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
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

/** @internal True if this event is in the sample: the same answer in every page, process and SDK. */
export function sampled(eventId: string, rate: number): boolean {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  let crc = 0xffffffff;
  for (const byte of utf8.encode(wellFormed(eventId))) crc = CRC[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return ((crc ^ 0xffffffff) >>> 0) / 4294967296 < rate;
}

const CUT_BYTES = byteLength(CUT);

/** `text` cut to at most `bytes` bytes as JSON, the marker included, and never through a pair. */
function cut(text: string, bytes: number): string {
  if (text.endsWith(CUT)) text = text.slice(0, -CUT.length);
  const room = bytes - CUT_BYTES - 2;                 // less the marker and the two quotes
  let keep = text.length;
  let size = jsonBytes(text) - 2;
  while (keep > 0 && size > room) {
    keep = Math.max(0, Math.min(keep - 1, Math.floor(keep * room / size)));
    size = jsonBytes(text.slice(0, keep)) - 2;
  }
  return head(text, keep) + CUT;
}

/** Never cut: they say which event this is and when. */
const FIXED = new Set(["event_id", "user_id", "event", "timestamp", "sent_at", "is_pending"]);

/**
 * Cut the longest strings inside `item`, in place, until it is at most `limit` bytes as JSON:
 * the longest first, down to a common size and never below `floor` bytes, as the server does.
 * Returns whether it fits now.
 */
function shrink(item: Json, limit: number, floor: number): boolean {
  for (let round = 0; round < 4; round++) {
    const size = jsonBytes(item);
    if (size <= limit) return true;
    const leaves: { node: Json; key: string; bytes: number }[] = [];
    const walk = (node: unknown, top: boolean): void => {
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (top && FIXED.has(key)) continue;
        if (typeof value !== "string") { walk(value, false); continue; }
        if (value.length * 6 <= floor) continue;      // too short to be over the floor, however it is escaped
        const bytes = jsonBytes(value);
        if (bytes > floor) leaves.push({ node: node as Json, key, bytes });
      }
    };
    walk(item, true);
    if (!leaves.length) return false;
    const excess = size - limit + 64;
    // The size every longer string is cut down to: the largest that removes enough.
    let low = floor;
    let high = leaves.reduce((most, leaf) => Math.max(most, leaf.bytes), floor);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (leaves.reduce((sum, leaf) => sum + Math.max(0, leaf.bytes - mid), 0) >= excess) low = mid;
      else high = mid - 1;
    }
    for (const leaf of leaves) if (leaf.bytes > low) leaf.node[leaf.key] = cut(leaf.node[leaf.key] as string, low);
  }
  return jsonBytes(item) <= limit;
}

/** Mark an event as one whose text was cut. */
function flag(event: Json): void {
  const properties = event.properties;
  event.properties = { ...(properties && typeof properties === "object" && !Array.isArray(properties) ? properties : {}), [CUT_FLAG]: true };
}

/** The item with every piece of content passed through `mask`. A value the mask throws on is left out. */
function maskItem(item: Json, mask: (value: unknown) => unknown, log: { error(message: string): void },
                  text: (value: unknown) => string | undefined): Json {
  const over = (source: Json, keys: string[], asText: boolean): Json => {
    const out: Json = { ...source };
    for (const key of keys) {
      if (out[key] === undefined || out[key] === null) continue;
      try {
        const masked = mask(out[key]);
        out[key] = asText ? text(masked) : masked;
      } catch { delete out[key]; log.error("the mask threw; the field is left out"); }
    }
    return out;
  };
  const out: Json = { ...item };
  if (out.ai_data && typeof out.ai_data === "object") out.ai_data = over(out.ai_data as Json, ["input", "output"], true);
  for (const field of ["properties", "traits"]) {
    const value = out[field];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[field] = over(value as Json, Object.keys(value).filter((key) => key !== "$context" && key !== CUT_FLAG), false);
    }
  }
  return out;
}

/**
 * What one request led to: `true`, or why not and whether trying again could help. `quiet`: the
 * key or the address is wrong, and the louder error about that has been logged already.
 */
type Answer = true | { retry: boolean; reason: string; unreachable?: boolean; quiet?: boolean };

/** One call the server has not answered. */
interface Pending {
  path: Path;
  body: string;
  /** Bytes of `body` as UTF-8, which is what the browser counts for `keepalive`. */
  size: number;
  eventId?: string;
  /** For an event or a patch: its `sent_at`, in microseconds. */
  made?: number;
  /** Its text was cut to fit 1 MiB when it was made. */
  cut: boolean;
  /** `keepalive` requests for it that the browser holds now. */
  flying: number;
  /** The browser refused a `keepalive` request for it: send without, while the page is open. */
  plain: boolean;
  /** The request made when the page was hidden, and whether the server took it. */
  last?: Promise<boolean>;
  /** The server took a shortened copy of it. */
  shortTaken: boolean;
  done: boolean;
  /** Ends the pause it is in. */
  wake?: () => void;
  result: Promise<Delivery>;
  settle: (delivery: Delivery) => void;
}

/** One open event. Made by `begin`. */
export class Turn {
  readonly eventId: string;
  /** Resolves when the server has the start of the turn. */
  readonly started: Promise<Delivery>;
  private client: UnfinishedMachines;
  private closed: string | undefined;          // why nothing more is sent, once that is so
  private last: Promise<unknown>;

  /** @internal */
  constructor(client: UnfinishedMachines, eventId: string, closed: string | undefined, first: Promise<Delivery>) {
    this.client = client; this.eventId = eventId; this.closed = closed; this.last = first;
    this.started = first;
  }

  /** Add properties while the turn is open. */
  setProperties(properties: Record<string, unknown>): Promise<Delivery> {
    return this.patch(() => ({ properties }), true);
  }

  /** Close the event. */
  finish(options: FinishOptions = {}): Promise<Delivery> {
    const result = this.patch(() => ({
      ai_data: { output: this.client.text(options?.output), model: options?.model },
      properties: options?.properties,
    }), false);
    this.closed ??= NOT_OPEN;
    return result;
  }

  private patch(fields: () => Json, pending: boolean): Promise<Delivery> {
    if (this.closed) return Promise.resolve({ delivered: false, reason: this.closed, eventId: this.eventId });
    try {
      // One request at a time for an event, in the order the calls were made.
      const sent = this.client.send(
        "events/track_partial", { event_id: this.eventId, ...fields(), is_pending: pending }, this.eventId, this.last);
      this.last = sent;
      return sent;
    } catch (error) {
      return Promise.resolve({ delivered: false, reason: String(error), eventId: this.eventId });
    }
  }
}

export class UnfinishedMachines {
  private key: string;
  private endpoint: string;
  private disabled: boolean;
  /** Why nothing is sent, when nothing is. */
  private off = "disabled";
  private timeoutMs: number;
  private maxText: number;
  private mask: ((value: unknown) => unknown) | undefined;
  private sampleRate: number;
  private log: { warn(message: string): void; error(message: string): void };
  private pauseUntil = 0;                      // set by a 429 or 503 with Retry-After
  private seq = 0;                             // the last sent_at given out, in microseconds
  private waiting = new Set<Pending>();        // calls the server has not answered
  private listening = false;
  private refusals = 0;                        // requests refused in a row
  private refusedLogged = false;               // the louder error about them has been logged

  constructor(options: BrowserOptions) {
    this.key = options?.writeKey ?? "";
    this.endpoint = (options?.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
    this.timeoutMs = options?.timeoutMs ?? 30_000;
    this.maxText = options?.maxTextChars ?? 1_000_000;
    this.mask = typeof options?.mask === "function" ? options.mask : undefined;
    this.sampleRate = typeof options?.sampleRate === "number" ? options.sampleRate : 1;
    const logger = options?.logger ?? {
      warn: (m) => console.warn(`[unfinished-machines] ${m}`),
      error: (m) => console.error(`[unfinished-machines] ${m}`),
    };
    // A logger that throws must not become a delivery problem.
    this.log = {
      warn: (m) => { try { logger.warn(m); } catch { /* the page's logger */ } },
      error: (m) => { try { logger.error(m); } catch { /* the page's logger */ } },
    };
    this.disabled = options?.disabled === true;
    if (!this.disabled && blank(this.key)) {
      this.log.error("no write key; nothing will be sent");
      this.disabled = true;
    }
    // The key must not cross a network in the clear: an http endpoint is refused unless it is local.
    if (!this.disabled && !safeAddress(this.endpoint, options?.allowHttp === true)) {
      this.log.error(`the endpoint ${shown(this.endpoint)} is not https and its host is not local; nothing will be sent `
        + "(use https, or set allowHttp if the network in between is your own)");
      this.disabled = true;
      this.off = "the endpoint is not https";
    }
  }

  /** Open an event and send it at once. */
  begin(options: TurnOptions): Turn {
    let eventId = "";
    try {
      eventId = blank(options?.eventId) ? newId() : options.eventId!;
      if (blank(options?.userId) || blank(options?.event)) {
        this.log.error("begin needs a userId and an event; this turn is not sent");
        return new Turn(this, eventId, NOT_OPEN, Promise.resolve({ delivered: false, reason: "userId and event are required", eventId }));
      }
      if (this.leftOut(eventId)) {
        return new Turn(this, eventId, NOT_SAMPLED, Promise.resolve({ delivered: false, reason: NOT_SAMPLED, eventId }));
      }
      const first = this.send("events/track_partial", {
        event_id: eventId, user_id: options.userId, event: options.event, timestamp: iso(options.timestamp),
        ai_data: { input: this.text(options.input), model: options.model, convo_id: options.convoId },
        properties: options.properties, is_pending: true,
      }, eventId);
      return new Turn(this, eventId, undefined, first);
    } catch (error) {
      return new Turn(this, eventId, NOT_OPEN, Promise.resolve(this.lost("begin", String(error), eventId)));
    }
  }

  /** A whole event in one request. */
  trackAi(options: EventOptions): Promise<Delivery> {
    let eventId: string | undefined;
    try {
      eventId = blank(options?.eventId) ? newId() : options.eventId!;
      if (blank(options?.userId) || blank(options?.event)) {
        this.log.error("trackAi needs a userId and an event; not sent");
        return Promise.resolve({ delivered: false, reason: "userId and event are required", eventId });
      }
      if (this.leftOut(eventId)) return Promise.resolve({ delivered: false, reason: NOT_SAMPLED, eventId });
      return this.send("events/track", {
        event_id: eventId, user_id: options.userId, event: options.event,
        timestamp: iso(options.timestamp) ?? new Date().toISOString(),
        ai_data: { input: this.text(options.input), output: this.text(options.output), model: options.model,
                   convo_id: options.convoId },
        properties: options.properties,
      }, eventId);
    } catch (error) {
      return Promise.resolve(this.lost("trackAi", String(error), eventId));
    }
  }

  /** An indicator on an event: feedback, an edit of its output, or a named outcome. */
  trackIndicator(options: IndicatorOptions): Promise<Delivery> {
    try {
      if (blank(options?.eventId) || blank(options?.name)) {
        this.log.error("trackIndicator needs an eventId and a name; not sent");
        return Promise.resolve({ delivered: false, reason: "eventId and name are required" });
      }
      // An indicator goes with its event: one that was left out of the sample has nothing to attach to.
      if (this.leftOut(options.eventId)) return Promise.resolve({ delivered: false, reason: NOT_SAMPLED, eventId: options.eventId });
      return this.send("indicators/track", {
        event_id: options.eventId, indicator_name: options.name, indicator_type: options.type ?? "default",
        sentiment: options.sentiment, timestamp: iso(options.timestamp),
        properties: { ...options.properties, comment: this.text(options.comment), after: this.text(options.after) },
      }, options.eventId);
    } catch (error) {
      return Promise.resolve(this.lost("trackIndicator", String(error), options?.eventId));
    }
  }

  /** Facts about a user. */
  identify(userId: string, traits: Record<string, unknown>): Promise<Delivery> {
    try {
      if (blank(userId) || !traits || typeof traits !== "object") {
        this.log.error("identify needs a userId and a traits object; not sent");
        return Promise.resolve({ delivered: false, reason: "userId and traits are required" });
      }
      return this.send("users/identify", { user_id: userId, traits });
    } catch (error) {
      return Promise.resolve(this.lost("identify", String(error)));
    }
  }

  /**
   * Resolves when every call made so far has been answered, or after `timeoutMs` (default: the
   * client's `timeoutMs`). `pending` counts those still unanswered. Never rejects.
   */
  async flush(timeoutMs?: number): Promise<{ delivered: boolean; pending: number }> {
    const calls = [...this.waiting];
    if (!calls.length) return { delivered: true, pending: 0 };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs ?? this.timeoutMs)); });
    const all = Promise.all(calls.map((call) => call.result)).then((answers) => answers.every((answer) => answer.delivered));
    const delivered = await Promise.race([all, late]);
    clearTimeout(timer);
    return { delivered, pending: calls.filter((call) => !call.done).length };
  }

  /** @internal Any value as text no longer than the limit, cut between characters. Never throws. */
  text(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    let out: string;
    if (typeof value === "string") out = value;
    else {
      try { out = JSON.stringify(value) ?? String(value); }
      catch { try { out = String(value); } catch { out = ""; } }
    }
    if (out.length <= this.maxText) return out;
    return head(out, Math.max(0, this.maxText - TRUNCATED.length)) + TRUNCATED;
  }

  /**
   * @internal One request for one item, retried within the time limit, after the request `after`
   * has been answered. Never rejects.
   */
  send(path: Path, item: Json, eventId?: string, after?: Promise<unknown>): Promise<Delivery> {
    if (this.disabled) return Promise.resolve({ delivered: false, reason: this.off, eventId });
    let call: Pending;
    try { call = this.prepare(path, item, eventId); }
    catch (error) {
      const tooLarge = error instanceof Error && error.message === TOO_LARGE;
      return Promise.resolve(this.lost(path, tooLarge ? TOO_LARGE : "the data cannot be written as JSON", eventId));
    }
    this.waiting.add(call);
    this.listen(true);
    void this.run(call, after).catch((error) => this.settle(call, this.lost(path, String(error), eventId)));
    // A hidden page may be gone before any other event: the browser gets this call now.
    if (this.hidden() && !call.flying && !call.done) {
      try { this.handOver(call, KEEPALIVE_BYTES - inFlight); } catch { /* the call goes on as usual */ }
    }
    return call.result;
  }

  // --- one call ---

  private leftOut(eventId: string): boolean {
    return !this.disabled && !sampled(eventId, this.sampleRate);
  }

  private lost(what: string, reason: string, eventId?: string): Delivery {
    this.log.warn(`${what} was not delivered: ${reason}`);
    return { delivered: false, reason, eventId };
  }

  /** When a patch was made: UTC in microseconds, never the same twice, with room for one before each. */
  private nextMade(): number {
    this.seq = Math.max(this.seq + 2, Date.now() * 1000);
    return this.seq;
  }

  /** The request for `item`: masked, dated, and cut to what the server takes for one event. */
  private prepare(path: Path, item: Json, eventId: string | undefined): Pending {
    if (this.mask) item = maskItem(item, this.mask, this.log, (value) => this.text(value));
    const isEvent = path === "events/track" || path === "events/track_partial";
    const listed = path !== "events/track_partial";
    let made: number | undefined;
    if (isEvent) { made = this.nextMade(); item = { ...item, sent_at: stamp(made) }; }
    let body = encode(listed ? [item] : item);
    let size = byteLength(body);
    const wasCut = isEvent && size > MAX_EVENT_BYTES;
    if (wasCut) {
      // The server would cut it the same way, if the request got that far: it reads 5 MiB at most.
      const copy = JSON.parse(body) as Json | Json[];
      const own = (Array.isArray(copy) ? copy[0] : copy) as Json;
      flag(own);
      if (!shrink(own, MAX_EVENT_BYTES - 2, 1024)) throw new Error(TOO_LARGE);
      body = encode(copy);
      size = byteLength(body);
      this.log.warn(`${path}: the event was larger than 1 MiB; its longest text was cut`);
    }
    let settle!: (delivery: Delivery) => void;
    const result = new Promise<Delivery>((resolve) => { settle = resolve; });
    return { path, body, size, eventId, made, cut: wasCut, flying: 0, plain: false, shortTaken: false, done: false, result, settle };
  }

  private settle(call: Pending, delivery: Delivery): void {
    if (call.done) return;
    call.done = true;
    call.wake?.();
    this.waiting.delete(call);
    if (!this.waiting.size) this.listen(false);
    call.settle(delivery);
  }

  private async run(call: Pending, after: Promise<unknown> | undefined): Promise<void> {
    if (after) await after;
    if (call.done) return;                       // sent when the page was hidden, and taken
    const deadline = Date.now() + this.timeoutMs;
    let reason = "timed out";
    for (let attempt = 0; ; attempt++) {
      // Each pause is between half and all of a time that doubles, so that pages do not retry in step.
      const backoff = attempt ? Math.min(TIMING.retryMs * 2 ** (attempt - 1), TIMING.maxRetryMs) * (0.5 + Math.random() / 2) : 0;
      const wait = Math.max(this.pauseUntil - Date.now(), backoff);
      if (Date.now() + wait >= deadline) break;
      if (wait > 0) await this.pause(call, wait);
      if (call.last) await call.last;            // handed over when the page was hidden: see how that went
      if (call.done) return;
      const left = Math.min(TIMING.attemptMs, deadline - Date.now());
      if (left <= 0) break;
      const keepalive = !call.plain && call.size <= KEEPALIVE_BYTES - inFlight;
      let answer = await this.post(call, call.body, keepalive ? call.size : 0, left);
      if (answer !== true && answer.unreachable && keepalive && !call.done) {
        // The browser may have refused it for the keepalive allowance, which every script on the page shares.
        call.plain = true;
        answer = await this.post(call, call.body, 0, Math.max(1, Math.min(TIMING.attemptMs, deadline - Date.now())));
      }
      if (call.done) return;
      if (answer === true) {
        this.settle(call, { delivered: true, eventId: call.eventId });
        this.uncut(call);
        return;
      }
      if (!answer.retry) {
        // After the louder error about refusals, each refused call is not logged one by one.
        if (answer.quiet) this.settle(call, { delivered: false, reason: answer.reason, eventId: call.eventId });
        else this.settle(call, this.lost(call.path, answer.reason, call.eventId));
        return;
      }
      reason = answer.reason;
    }
    if (call.last) await call.last;
    if (call.shortTaken) this.settle(call, { delivered: true, eventId: call.eventId });   // the server has it, with its text cut
    else this.settle(call, this.lost(call.path, reason, call.eventId));
  }

  private pause(call: Pending, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => { clearTimeout(timer); call.wake = undefined; resolve(); };
      const timer = setTimeout(done, ms);
      call.wake = done;
    });
  }

  /**
   * One POST and what it led to. `held` is the bytes it takes of the keepalive allowance: 0 sends
   * it without `keepalive`. Never rejects, and never takes longer than `ms` while the page is open.
   */
  private async post(call: Pending, body: string, held: number, ms: number): Promise<Answer> {
    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), ms);
    if (held) { inFlight += held; call.flying += 1; }
    try {
      // A redirect is never followed: it would take the body somewhere else. A browser answers
      // one with an opaque response (status 0) that says nothing more.
      const response = await fetch(`${this.endpoint}/${call.path}`, {
        method: "POST", body, keepalive: held > 0, signal: control.signal, redirect: "manual",
        headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
      });
      const status = response.status;
      if (response.type === "opaqueredirect" || (status >= 300 && status < 400)) {
        let where = "";
        try { const location = response.headers.get("Location"); if (location) where = ` to ${new URL(location, this.endpoint).host}`; } catch { /* no address */ }
        void response.arrayBuffer().catch(() => undefined);       // release the connection
        const reason = `the server answered with a redirect (${status || "opaque"})${where}, which is not followed; check the endpoint`;
        const quiet = this.refused(reason);
        return { retry: false, reason, quiet };
      }
      if (response.ok) {
        this.refusals = 0;
        this.refusedLogged = false;
        // 200 means the request was stored. The answer still names an item the server did not take.
        let answer: { rejected?: { issues?: { path?: string; message?: string }[] }[]; warnings?: unknown[] } | undefined;
        try { answer = await response.json(); } catch { /* no body */ }
        const issue = answer?.rejected?.[0]?.issues?.[0];
        if (answer?.rejected?.length) {
          return { retry: false, reason: `the server rejected it${issue ? `: ${[issue.path, issue.message].filter(Boolean).join(" ")}` : ""}` };
        }
        if (answer?.warnings?.length) this.log.warn(`${call.path}: the server changed it: ${JSON.stringify(answer.warnings).slice(0, 300)}`);
        return true;
      }
      if (OUTAGE.includes(status) || status >= 500) {
        const header = response.headers.get("Retry-After");
        let after = Number(header) * 1000;
        if (header && Number.isNaN(after)) after = Date.parse(header) - Date.now();
        if (after > 0) this.pauseUntil = Date.now() + Math.min(after, TIMING.maxRetryAfterMs);
        void response.arrayBuffer().catch(() => undefined);       // release the connection
        return { retry: true, reason: `the server answered ${status}` };
      }
      let message = "";
      try { message = (await response.json())?.error?.message ?? ""; } catch { /* no body */ }
      const reason = `the server refused it (${status})${message ? `: ${message}` : ""}`;
      if (!REFUSED.includes(status)) return { retry: false, reason };
      const quiet = this.refused(reason);
      return { retry: false, reason, quiet };
    } catch {
      return control.signal.aborted ? { retry: true, reason: "timed out" }
        : { retry: true, reason: "the server could not be reached", unreachable: true };
    } finally {
      clearTimeout(timer);
      if (held) { inFlight -= held; call.flying -= 1; }
    }
  }

  /**
   * Count a refusal. After REFUSALS in a row, one louder error says that nothing gets through
   * until the key or the endpoint is fixed; the calls refused after it are not logged one by one.
   * True if this call is one of those, so that its own line is left out.
   */
  private refused(reason: string): boolean {
    this.refusals += 1;
    if (this.refusedLogged) return true;
    if (this.refusals < REFUSALS) return false;
    this.refusedLogged = true;
    this.log.error(`${this.refusals} requests in a row were refused (the last: ${reason}): nothing will be delivered `
      + `until the write key or the endpoint (${shown(this.endpoint)}) is fixed`);
    return false;
  }

  // --- the page going away ---

  private hidden(): boolean {
    return (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === "hidden";
  }

  /** Listen for the page being hidden or closed while a call is unanswered, and at no other time. */
  private listen(on: boolean): void {
    if (on === this.listening) return;
    this.listening = on;
    type Target = { addEventListener?: (type: string, listener: () => void) => void;
                    removeEventListener?: (type: string, listener: () => void) => void };
    const page = globalThis as Target & { document?: Target };
    try {
      if (on) {
        page.addEventListener?.("pagehide", this.onLeave);
        page.document?.addEventListener?.("visibilitychange", this.onVisibility);
      } else {
        page.removeEventListener?.("pagehide", this.onLeave);
        page.document?.removeEventListener?.("visibilitychange", this.onVisibility);
      }
    } catch { /* not a page */ }
  }

  private onVisibility = (): void => { if (this.hidden()) this.onLeave(); };

  /**
   * The page is hidden or going away: hand the browser every call it does not hold yet. The
   * smallest go first and whole; what is left of the allowance is shared between the others.
   */
  private onLeave = (): void => {
    const calls = [...this.waiting].filter((call) => !call.done && !call.flying).sort((a, b) => a.size - b.size);
    for (let i = 0; i < calls.length; i++) {
      try {
        this.handOver(calls[i]!, Math.floor((KEEPALIVE_BYTES - inFlight) / (calls.length - i)));
      } catch { /* an event handler must not throw */ }
    }
  };

  /**
   * Send `call` now with `keepalive`, whatever it was waiting for. If it is larger than `room`
   * bytes and it is an event, a copy with its text cut to fit goes instead, dated just before
   * the whole one, which therefore still wins if it arrives as well.
   */
  private handOver(call: Pending, room: number): void {
    let body = call.body;
    let size = call.size;
    const short = size > room;
    if (short) {
      // Only an event has an order between its writes; and one shortened copy of it is enough.
      if (call.made === undefined || call.shortTaken) return;
      const copy = JSON.parse(call.body) as Json | Json[];
      const own = (Array.isArray(copy) ? copy[0] : copy) as Json;
      own.sent_at = stamp(call.made - 1);
      flag(own);
      if (!shrink(own, room - 2, 256)) return;
      body = encode(copy);
      size = byteLength(body);
    }
    call.last = this.post(call, body, size, TIMING.attemptMs).then((answer) => {
      if (answer !== true) return false;
      if (short) call.shortTaken = true;
      else this.settle(call, { delivered: true, eventId: call.eventId });
      return true;
    });
  }

  /** The whole of an event arrived after a shortened copy of it did: the event is not cut after all. */
  private uncut(call: Pending): void {
    if (!call.last || call.cut || !call.eventId) return;
    const eventId = call.eventId;
    void call.last.then(() => {
      if (call.shortTaken) void this.send("events/track_partial", { event_id: eventId, properties: { [CUT_FLAG]: false } }, eventId);
    });
  }
}
