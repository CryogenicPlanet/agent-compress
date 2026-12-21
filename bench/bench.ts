// Times the real CLI against copies of real chats, next to a plain read of the same bytes.
//   bun run bench [--chats 150]
// Clones are free on APFS, so this neither touches the originals nor needs space for copies.
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const flag = process.argv.indexOf("--chats");
const count = flag === -1 ? 150 : Number(process.argv[flag + 1]);
const main = join(import.meta.dir, "../src/main.ts");

const sample = (root: string, extension: string, take: number): ReadonlyArray<string> => {
  const base = join(homedir(), root);
  if (!fs.existsSync(base)) return [];
  const files = [
    ...new Bun.Glob(`**/*${extension}`).scanSync({ cwd: base, absolute: true, dot: true }),
  ]
    .map((path) => ({ path, size: fs.statSync(path).size }))
    .filter((f) => f.size > 100_000 && f.size < 300_000_000)
    .sort((a, b) => a.path.localeCompare(b.path));
  const step = Math.max(1, Math.floor(files.length / take));
  return files
    .filter((_, i) => i % step === 0)
    .slice(0, take)
    .map((f) => f.path);
};

const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "agent-compress-bench-")));
const place = (paths: ReadonlyArray<string>, dir: string): ReadonlyArray<string> => {
  fs.mkdirSync(join(home, dir), { recursive: true });
  return paths.map((path, i) => {
    const to = join(home, dir, `${i}${path.slice(path.lastIndexOf("."))}`);
    // Plain, uncompressed copies: the state a chat is in the first time we see it.
    fs.writeFileSync(to, fs.readFileSync(path));
    fs.utimesSync(to, 1_700_000_000, 1_700_000_000);
    return to;
  });
};

const cli = (...args: ReadonlyArray<string>) => {
  const start = performance.now();
  const child = Bun.spawnSync(["bun", main, ...args], {
    env: { HOME: home, PATH: process.env["PATH"] ?? "" },
  });
  if (child.exitCode !== 0) throw new Error(child.stdout.toString() + child.stderr.toString());
  return {
    seconds: (performance.now() - start) / 1000,
    memory: (child.resourceUsage?.maxRSS ?? 0) / 1e6,
    out: child.stdout.toString(),
  };
};
const digest = (paths: ReadonlyArray<string>) => paths.map((p) => Bun.hash(fs.readFileSync(p)));

try {
  const logs = [
    ...place(sample(".codex/sessions", ".jsonl", count), ".codex/sessions"),
    ...place(sample(".claude/projects", ".jsonl", count), ".claude/projects"),
    ...place(sample(".pi/agent", ".log", count), ".pi/agent/logs"),
  ];
  const databases = place(
    sample(".t3/userdata/providers/antigravity", ".db", Math.ceil(count / 3)),
    ".t3/userdata/providers/antigravity/conversations",
  );
  const all = [...logs, ...databases];
  // The originals may already hold placeholders. Put real media back where the store has it.
  const store = process.env["AGENT_MEDIA_STORE"] ?? join(homedir(), ".local/share/agent-media");
  if (fs.existsSync(store)) {
    Bun.spawnSync(["bun", main, "restore", ...all], {
      env: { HOME: home, PATH: process.env["PATH"] ?? "", AGENT_MEDIA_STORE: store },
    });
  }
  const size = all.reduce((sum, p) => sum + fs.statSync(p).size, 0);
  const before = digest(logs);

  const readStart = performance.now();
  for (const path of all) fs.readFileSync(path);
  const read = (performance.now() - readStart) / 1000;

  const startup = cli("--version");
  const first = cli("run");
  const second = cli("run");
  const allocated = all.reduce((sum, p) => sum + fs.statSync(p).blocks * 512, 0);
  const stored = [
    ...new Bun.Glob("**/*").scanSync({ cwd: join(home, ".local/share"), absolute: true }),
  ].reduce((sum, p) => sum + fs.statSync(p).size, 0);
  const restore = cli("restore", ...all);
  const same = digest(logs).every((hash, i) => hash === before[i]);

  const row = (name: string, r: { seconds: number; memory: number }) =>
    console.log(
      `${name.padEnd(22)}${r.seconds.toFixed(2).padStart(7)} s ${(size / 1e6 / r.seconds).toFixed(0).padStart(7)} MB/s ${r.memory.toFixed(0).padStart(6)} MB peak memory`,
    );
  console.log(`${all.length} chats, ${(size / 1e6).toFixed(0)} MB`);
  row("plain read", { seconds: read, memory: 0 });
  row("first run", first);
  row("run, nothing to do", second);
  row("restore everything", restore);
  console.log(`startup ${(startup.seconds * 1000).toFixed(0)} ms`);
  console.log(
    `${(size / 1e6).toFixed(0)} MB -> ${((allocated + stored) / 1e6).toFixed(0)} MB (${(stored / 1e6).toFixed(0)} MB of it stored media), restored logs identical: ${same}`,
  );
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
