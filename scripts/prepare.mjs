// Builds dist/, which is what package.json's "main", "exports" and "bin" point at and
// what is not kept in the repository. npm runs this as the `prepare` script: on `npm ci`
// or `npm install` in this folder, before `npm pack` and `npm publish`, and when the
// package is installed from a folder or a git URL. It does not run when the packed
// package is installed, which has dist/ in it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
if (!existsSync(tsc)) {
  // Installed from the folder of a fresh checkout: npm links the folder and runs this,
  // without installing what the build needs.
  console.error(
    "unfinished-machines: dist/ has to be built, and TypeScript is not installed in\n" +
    `${here} to build it. Run \`npm ci\` in that folder, then install again.`);
  process.exit(1);
}
const built = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: here, stdio: "inherit" });
process.exit(built.status ?? 1);
