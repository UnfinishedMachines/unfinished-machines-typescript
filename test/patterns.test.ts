// Every regular expression in the SDK takes time in proportion to its input.
//
// One that backtracks lets a single long string hold the customer's event loop for
// minutes. The patterns are read from the source files with the TypeScript parser, so
// one added later is timed here without a change to this file. Each is timed on 50,000
// and on 200,000 characters built to make it backtrack: it must stay under a fixed time,
// and four times the input must not take more than about six times as long.
// The server's test of the same kind is server/tests/test_pattern_time.py.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { redact } from "../src/index.ts";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const SIZES = [50_000, 200_000] as const;
const LIMIT_MS = 2000;      // for the larger input: 10 microseconds a character
const MAX_GROWTH = 6;       // four times the input may take at most this many times as long
const QUIET_MS = 10;        // below this at the larger size, growth is not measured
const BREAK = "\n\u0000";   // ends a run for nearly every class, and fails `$` and `.` after it

// Patterns that are known to be slow on a long input and are left as they are, with
// where each is allowed to be and how many times. One more use anywhere fails the test.
const LEFT_ALONE: Record<string, { why: string; where: Record<string, number> }> = {
  "/\\/+$/": {
    why: "takes the slashes off the end of the endpoint: a setting the developer writes, read "
      + "once when the client is made, never text from a user",
    where: { "browser.ts": 1, "cli.ts": 1, "index.ts": 2, "simulate.ts": 1, "simulation.ts": 1 },
  },
};

interface Found { where: string; file: string; literal: string; source: string; flags: string }

function findPatterns(): { found: Found[]; built: string[] } {
  const found: Found[] = [];
  const built: string[] = [];
  for (const file of readdirSync(SRC).filter((name) => name.endsWith(".ts")).sort()) {
    const tree = ts.createSourceFile(file, readFileSync(SRC + file, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      if (ts.isRegularExpressionLiteral(node)) {
        const cut = node.text.lastIndexOf("/");
        found.push({ where: `${file}:${line}`, file, literal: node.text, source: node.text.slice(1, cut), flags: node.text.slice(cut + 1) });
      } else if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isIdentifier(node.expression) && node.expression.text === "RegExp") {
        built.push(`${file}:${line}`);      // a pattern made from a value: this file cannot time it
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return { found, built };
}

type Shape = [head: string, unit: string, tail: string];

function build([head, unit, tail]: Shape, size: number): string {
  const room = Math.max(1, size - head.length - tail.length);
  return head + unit.repeat(Math.ceil(room / unit.length)).slice(0, room) + tail;
}

// Runs and repeats that have made real patterns slow, tried on every pattern.
const GENERAL: Shape[] = [
  ...["", BREAK].flatMap((tail) => [
    " ", "\t", "\n", "a", "A", "0", ".", "-", "_", "@", "/", "<", ">", "'", '"', ":", "=", "+", "(", "%", "\\",
    "\uD800", "\uDC00", "é", "a.", "a@", ".a", "a-", "a ", "a_", "1 ", "1-", "1.", "+1", "(1", ":1", "a/", "a/a#",
    "eyJ-", "eyJ.", "-eyJaaaaaaaa", "eyJaaaaaaaa.", "eyJaaaaaaaa.aaaaaaaa.", "a@a.", "a@a.a ", "a.a@", "sk-", "sk-a-",
    "um_wk_", "ghp_", "xoxb-", "AKIA", "Bearer ", "token ", "token=", "token: ", "password",
    "-ghp_aaaaaaaaaaaaaaaaaaaa-eyJ", "eyJ-ghp_a-", "-AKIAAAAAAAAAAAAAAAAA-eyJ", "xoxb-aaaaaaaaaa_-eyJ",
    "aaaaaaaa.aaaaaaaa.", "a@a.aa0", "a@a.aa.",
  ].map((unit): Shape => ["", unit, tail])),
  ...["", "x", BREAK].flatMap((tail) => ([
    ["eyJ", "a"], ["eyJ", "-"], ["eyJaaaaaaaa.", "a"], ["eyJaaaaaaaa.aaaaaaaa.", "a"], ["a@", "a"], ["a@", "."],
    ["a@a", ".a"], ["a@", "a."], ["a@a.", "a"], ["Bearer", " "], ["Bearer ", "a"], ["token", " "], ["token:", " "],
    ["token: ", "a"], ["sk-", "a"], ["sk-", "-"], ["+", "1"], ["(", "1"], ["1", " "], ["1", "-"], [":", "1"],
    ["refs/pull/", "1"], ["a/a#", "1"],
  ] as [string, string][]).map(([head, unit]): Shape => [head, unit, tail])),
];

/** Inputs made from the pattern's own text: runs and pairs of the characters it names, and
 *  each word it spells out followed by those runs. */
function own(source: string): Shape[] {
  const named: string[] = [];
  const words: string[] = [];
  let word = "";
  let inClass = false;
  const literal = (char: string) => {
    named.push(char);
    if (!inClass && /[A-Za-z_-]/.test(char)) word += char;
    else { if (word.length > 1) words.push(word); word = ""; }
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === "\\") {
      const next = source[++i] ?? "";
      if (next === "u") { literal(String.fromCharCode(parseInt(source.slice(i + 1, i + 5), 16))); i += 4; }
      else if (next === "d" || next === "D") literal("0");
      else if (next === "w" || next === "W") literal("a");
      else if (next === "s" || next === "S") literal(" ");
      else if (!"bB".includes(next)) literal(next);
    } else if (char === "[") { inClass = true; literal(""); if (source[i + 1] === "^") i++; }
    else if (char === "]") { inClass = false; literal(""); }
    else if (char === "(" && source[i + 1] === "?") { literal(""); i += source[i + 2] === "<" ? 3 : 2; }
    else if (char === "{" && !inClass) { literal(""); i = source.indexOf("}", i); }
    else if ("()|?*+^$.".includes(char) && !inClass) literal("");
    else literal(char);
  }
  literal("");
  const all = [...new Set(named.filter((char) => char !== ""))];
  const marks = all.filter((char) => !/[A-Za-z0-9]/.test(char));
  const chars = [...marks, ...[/[a-z]/, /[A-Z]/, /[0-9]/].map((kind) => all.find((char) => kind.test(char)) ?? "")]
    .filter((char) => char !== "");
  const out: Shape[] = [];
  for (const tail of ["", BREAK]) {
    for (const a of chars) {
      out.push(["", a, tail]);
      for (const b of chars) if (a !== b) out.push(["", a + b, tail]);
      for (const lead of new Set(words)) out.push([lead, a, tail], ["", lead + a, tail]);
    }
  }
  return out;
}

/** Processor time `run(text)` took, so that other work on the machine does not count. */
function milliseconds(run: (text: string) => unknown, text: string): number {
  const started = process.cpuUsage();
  run(text);
  const used = process.cpuUsage(started);
  return (used.user + used.system) / 1000;
}

/** Each input on which `run` is over the time limit or grows faster than linear allows. */
function slow(run: (text: string) => unknown, shapes: Shape[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const shape of shapes) {
    if (seen.has(shape.join("\u0001"))) continue;
    seen.add(shape.join("\u0001"));
    const texts = SIZES.map((size) => build(shape, size)) as [string, string];
    let small = milliseconds(run, texts[0]);
    // Four times the input cannot fit the limit if this did not fit a quarter of it.
    let large = small > LIMIT_MS / 4 ? small * 4 : milliseconds(run, texts[1]);
    const growsTooFast = () => large >= QUIET_MS && large > MAX_GROWTH * small;
    for (let again = 0; again < 3 && large <= LIMIT_MS && growsTooFast(); again++) {
      // Either it grows too fast or the clock was noisy: the best of several says which.
      small = Math.min(...Array.from({ length: 5 }, () => milliseconds(run, texts[0])));
      large = Math.min(...Array.from({ length: 3 }, () => milliseconds(run, texts[1])));
    }
    let larger: number | undefined;
    if (large <= LIMIT_MS && growsTooFast() && large * 16 <= LIMIT_MS * 4) {
      // A cost paid once looks like this too (the engine's stack of places to go back to is
      // moved to a bigger block). Four times the input again tells the two apart: a square
      // multiplies by sixteen again. When that would take too long to try, it is slow.
      const again = build(shape, SIZES[1] * 4);
      larger = Math.min(milliseconds(run, again), milliseconds(run, again));
    }
    if (large > LIMIT_MS || (growsTooFast() && (larger === undefined || larger > MAX_GROWTH * large))) {
      out.push(`${JSON.stringify(shape[0])} + ${JSON.stringify(shape[1])} repeated + ${JSON.stringify(shape[2])}: `
        + `${small.toFixed(1)} ms at ${SIZES[0]} characters, ${large.toFixed(1)} ms at ${SIZES[1]}`
        + (larger === undefined ? "" : `, ${larger.toFixed(1)} ms at ${SIZES[1] * 4}`));
    }
  }
  return out;
}

const { found, built } = findPatterns();

test("the source files were read", () => {
  assert.ok(found.some((p) => p.file === "index.ts" && p.source.includes("Bearer")), "the redaction patterns were not found");
  assert.deepEqual(built, [], "a pattern built with RegExp(...) cannot be timed by reading the source; write it out");
});

test("a pattern that is left alone is only where it is known to be", () => {
  for (const [literal, { where }] of Object.entries(LEFT_ALONE)) {
    const counts: Record<string, number> = {};
    for (const p of found) if (p.literal === literal) counts[p.file] = (counts[p.file] ?? 0) + 1;
    assert.deepEqual(counts, where, `${literal} is slow on a long input; a new use of it must not see text a user controls`);
  }
});

for (const literal of new Set(found.map((p) => p.literal))) {
  if (literal in LEFT_ALONE) continue;
  const uses = found.filter((p) => p.literal === literal);
  test(`${uses.map((p) => p.where).join(", ")} takes time in proportion to its input: ${literal.slice(0, 60)}`, () => {
    const { source, flags } = uses[0]!;
    const pattern = new RegExp(source, flags.includes("g") ? flags : flags + "g");
    // Replacing every match tries every position: the most a search with this pattern can cost.
    assert.deepEqual(slow((text) => text.replace(pattern, ""), [...own(source), ...GENERAL]), []);
  });
}

test("redaction takes time in proportion to the text", () => {
  const shapes: Shape[] = [
    ...["", " "].flatMap((tail) => [
      "a", "A", "0", ".", "-", "_", "@", " ", "a.", "a@", "eyJ-", "eyJ.", "-eyJaaaaaaaa", "eyJaaaaaaaa.",
      "eyJaaaaaaaa.aaaaaaaa.", "eyJaaaaaaaa.aaaaaaaa.aaaaaaaa.", "a@a.", "a@a.aa", "a@a.aa0", "a@a.aa.", "x@y.zz_",
      "1 ", "1-", "+1", "sk-", "ghp_", "-ghp_aaaaaaaaaaaaaaaaaaaa-eyJ", "eyJ-ghp_a-", "-AKIAAAAAAAAAAAAAAAAA-eyJ",
      "xoxb-aaaaaaaaaa_-eyJ", "token=", "Bearer ", "4111 1111 1111 1111 ",
    ].map((unit): Shape => ["", unit, tail])),
    ...["", "x"].flatMap((tail) => ([
      ["eyJ", "a"], ["eyJ", "-"], ["eyJaaaaaaaa.", "a"], ["eyJaaaaaaaa.aaaaaaaa.", "a"], ["a@", "a"], ["a@", "."],
      ["a@a", ".a"], ["a@a.aa", "0"], ["Bearer", " "], ["token", " "], ["token:", " "], ["-eyJ", "a-eyJ"],
    ] as [string, string][]).map(([head, unit]): Shape => [head, unit, tail])),
  ];
  assert.deepEqual(slow(redact, shapes), []);
});
