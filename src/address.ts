// Where a key may be sent, and what counts as a redirect: one rule for every request in this
// package that carries a key (the sending client, the Reader, the command line, simulations).
// It uses no Node API, so that it runs wherever `fetch` and `URL` do. The browser client keeps a
// copy of `safeAddress`: it is served as one file, with no imports.

/** True for "1", "true" or "yes", in any case. */
export const yes = (value: string | undefined): boolean => ["1", "true", "yes"].includes((value ?? "").trim().toLowerCase());

/** The host of a URL without the brackets of an IPv6 address, lower case. Empty if it is not a URL. */
export function hostOf(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  } catch { return ""; }
}

/** The four numbers of a dotted IPv4 address, or undefined. */
function ipv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const numbers = parts.map((part) => (part !== "" && part.length <= 3 && [...part].every((c) => c >= "0" && c <= "9") ? Number(part) : NaN));
  return numbers.every((n) => n >= 0 && n <= 255) ? numbers : undefined;
}

/** @internal This machine only: localhost, 127.0.0.0/8 or ::1. */
export function loopbackHost(host: string): boolean {
  const ip = ipv4(host);
  return host === "localhost" || host === "::1" || (ip !== undefined && ip[0] === 127);
}

/**
 * @internal A host that plain http may go to: this machine, a private network address, a name
 * with no dot (a container or a service), or a name for a local network (`.localhost`, `.local`,
 * `.internal`). Anything else could be read on the way.
 */
export function localHost(host: string): boolean {
  if (!host) return false;
  if (loopbackHost(host)) return true;
  if (host.includes(":")) {                               // IPv6: unique local addresses, fc00::/7
    const first = host.split(":")[0]!;
    return first.length === 4 && (first.startsWith("fc") || first.startsWith("fd"));
  }
  const ip = ipv4(host);
  if (ip) {
    const [a, b] = ip as [number, number];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return !host.includes(".") || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal");
}

/**
 * @internal Whether a key may go to this address: https, or http to a local host, or
 * http anywhere when `allowHttp` says so. Nothing else (no other scheme, no address that is not a URL).
 */
export function safeAddress(url: string, allowHttp: boolean): boolean {
  let protocol: string;
  try { protocol = new URL(url).protocol; } catch { return false; }
  if (protocol === "https:") return true;
  return protocol === "http:" && (allowHttp || localHost(hostOf(url)));
}

/** An address to name in a log line: without any user name or password in it. */
export function shown(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch { return JSON.stringify(url.slice(0, 200)); }
}

/** A redirect, which is never followed: a 3xx, or what `fetch` gives for one with `redirect: "manual"` in a browser. */
export const isRedirect = (response: Response): boolean =>
  response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

/** Where a redirect pointed, for a log line: its host only. */
export function redirectHost(response: Response): string {
  const location = response.headers.get("location");
  if (!location) return "an unknown host";
  try { return new URL(location, response.url || undefined).host || "an unknown host"; } catch { return "an unknown host"; }
}
