// Fails when code crosses a layer boundary described in AGENTS.md.
import * as fs from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");
const files = [...new Bun.Glob("src/**/*.ts").scanSync({ cwd: root, absolute: true })];

const rules: ReadonlyArray<{
  readonly applies: (path: string) => boolean;
  readonly banned: RegExp;
  readonly why: string;
}> = [
  {
    applies: (p) => p.startsWith("src/core/"),
    banned: /from "(effect|@effect|node:|bun:|\.\.\/)/,
    why: "core is pure: no Effect, no I/O and no imports from other layers",
  },
  {
    applies: (p) => !p.startsWith("src/platform/"),
    banned: /from "(node:|bun:)/,
    why: "only src/platform may use node: or bun: modules",
  },
  {
    applies: (p) => p.startsWith("src/platform/"),
    banned: /from "\.\.\/services\//,
    why: "platform must not depend on services",
  },
  {
    applies: (p) => p !== "src/config.ts",
    banned: /process\.env/,
    why: "read the environment only in src/config.ts",
  },
  { applies: () => true, banned: /\bimport\("/, why: "no inline import() types" },
  { applies: () => true, banned: /^\s*(throw |try \{)/m, why: "errors are values" },
  { applies: () => true, banned: /^(let|var) /m, why: "no module-level mutable state" },
  { applies: () => true, banned: /from ".*repos\//, why: "repos/ is reference only" },
];

const failures = files.flatMap((file) => {
  const path = relative(root, file);
  const text = fs.readFileSync(file, "utf8");
  return rules
    .filter((r) => r.applies(path) && r.banned.test(text))
    .map((r) => `${path}: ${r.why}`);
});
failures.forEach((f) => console.error(f));
if (failures.length > 0) process.exitCode = 1;
else console.log(`${files.length} files keep to the layers`);
