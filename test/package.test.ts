// The package as someone gets it who installs it: packed from a checkout that has no
// dist/, installed into an empty project, and imported. The repository keeps no dist/,
// so without the `prepare` script the packed package has nothing in it to import.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
// Exports that need a package of the customer's own to load, which an empty project lacks.
const NEEDS: Record<string, string> = { "./temporal/workflow-interceptors": "@temporalio/workflow" };

let tmp: string, checkout: string, app: string, installed: string;

function run(command: string, args: string[], cwd: string) {
  const done = spawnSync(command, args, { cwd, encoding: "utf8", env: { ...process.env, npm_config_update_notifier: "false" } });
  return { status: done.status, out: `${done.stdout}\n${done.stderr}` };
}

/** A copy of the package as a fresh checkout has it: no dist/, no node_modules/. */
function fresh(name: string): string {
  const to = join(tmp, name);
  mkdirSync(to);
  for (const item of ["src", "scripts", "package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json"]) {
    cpSync(join(root, item), join(to, item), { recursive: true });
  }
  return to;
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "um-package-"));
  // The checkout after `npm ci`: the build's own packages are there. (Linked, not installed
  // again: the suite must not need the network.)
  checkout = fresh("checkout");
  symlinkSync(join(root, "node_modules"), join(checkout, "node_modules"), "dir");
  const packed = run(npm, ["pack", "--pack-destination", tmp], checkout);
  assert.equal(packed.status, 0, packed.out);
  const tarball = join(tmp, `${manifest.name}-${manifest.version}.tgz`);
  assert.ok(existsSync(tarball), packed.out);

  app = join(tmp, "app");
  mkdirSync(app);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "app", private: true }));
  // The SDK has no dependencies, so this needs no registry.
  const added = run(npm, ["install", "--offline", "--no-audit", "--no-fund", tarball], app);
  assert.equal(added.status, 0, added.out);
  installed = join(app, "node_modules", manifest.name);
});
after(() => rmSync(tmp, { recursive: true, force: true }));

test("the packed package holds every file its package.json points at, and no sources", () => {
  for (const [name, target] of Object.entries<Record<string, string>>(manifest.exports)) {
    for (const kind of ["types", "default"]) {
      assert.ok(existsSync(join(installed, target[kind]!)), `${name}: ${kind} ${target[kind]} is not in the package`);
    }
  }
  for (const path of [manifest.main, manifest.types, manifest.bin["unfinished-machines"]]) {
    assert.ok(existsSync(join(installed, path)), `${path} is not in the package`);
  }
  assert.ok(!existsSync(join(installed, "src")) && !existsSync(join(installed, "test")));
});

test("every export can be imported from an empty project", () => {
  for (const name of Object.keys(manifest.exports)) {
    const specifier = manifest.name + name.slice(1);
    const code = `const m = await import(${JSON.stringify(specifier)}); console.log(Object.keys(m).length);`;
    const got = run(process.execPath, ["--input-type=module", "-e", code], app);
    if (NEEDS[name]) {
      assert.ok(got.status !== 0 && got.out.includes(NEEDS[name]), `${name}: ${got.out}`);
    } else {
      assert.equal(got.status, 0, `${name}: ${got.out}`);
      assert.ok(Number(got.out.trim()) > 0, `${name} exports nothing`);
    }
  }
});

test("the client works as imported: ES module, CommonJS, and the command", () => {
  const use = `const um = new UnfinishedMachines({ writeKey: "um_test", endpoint: "http://127.0.0.1:9/v1" });
    if (typeof um.trackAi !== "function" || typeof um.begin !== "function") throw new Error("not the client");
    console.log(VERSION);`;
  const esm = run(process.execPath, ["--input-type=module", "-e",
    `import { UnfinishedMachines, VERSION } from "unfinished-machines";\n${use}\nprocess.exit(0);`], app);
  assert.deepEqual([esm.status, esm.out.trim()], [0, manifest.version], esm.out);
  // The package is an ES module only. Node 22.12 and later load one with require().
  const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
  if (major > 22 || (major === 22 && minor >= 12)) {
    const cjs = run(process.execPath, ["-e",
      `const { UnfinishedMachines, VERSION } = require("unfinished-machines");\n${use}\nprocess.exit(0);`], app);
    assert.deepEqual([cjs.status, cjs.out.trim()], [0, manifest.version], cjs.out);
  }
  const help = run(join(app, "node_modules", ".bin", "unfinished-machines"), ["--help"], app);
  assert.ok(help.out.includes("usage: unfinished-machines"), help.out);
});

test("the folder of a checkout installs once `npm ci` has run there, and says so before", () => {
  // Before: npm links the folder and runs `prepare`, which has nothing to build with.
  const bare = fresh("bare");
  const refused = run(process.execPath, ["scripts/prepare.mjs"], bare);
  assert.equal(refused.status, 1);
  assert.ok(refused.out.includes("npm ci") && !existsSync(join(bare, "dist")), refused.out);
  // After (the checkout above was packed, which built it): the folder itself can be installed.
  const other = join(tmp, "app-from-folder");
  mkdirSync(other);
  writeFileSync(join(other, "package.json"), JSON.stringify({ name: "app", private: true }));
  const added = run(npm, ["install", "--offline", "--no-audit", "--no-fund", checkout], other);
  assert.equal(added.status, 0, added.out);
  const got = run(process.execPath, ["--input-type=module", "-e",
    `import { VERSION } from "unfinished-machines"; console.log(VERSION);`], other);
  assert.deepEqual([got.status, got.out.trim()], [0, manifest.version], got.out);
});
