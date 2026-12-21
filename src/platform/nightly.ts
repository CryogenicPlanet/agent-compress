import { Context, Effect, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { AppConfig } from "../config.ts";
import { IoError } from "../errors.ts";

const LABEL = "com.cryogenicplanet.agent-compress";

const escapeXml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const make = Effect.gen(function* () {
  const config = yield* AppConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const command = join(config.home, ".local/bin/agent-compress");
  const program = join(config.home, ".local/share/agent-compress");
  const plist = join(config.home, "Library/LaunchAgents", `${LABEL}.plist`);
  const log = join(config.home, "Library/Logs/agent-compress.log");
  const domain = `gui/${process.getuid?.() ?? 501}`;

  const attempt = <A>(operation: string, path: string, run: () => A) =>
    Effect.try({ try: run, catch: (cause) => new IoError({ operation, path, cause }) });
  const launchctl = (...args: ReadonlyArray<string>) =>
    spawner
      .exitCode(
        ChildProcess.make("/bin/launchctl", [...args], { stdout: "ignore", stderr: "ignore" }),
      )
      .pipe(
        Effect.mapError((cause) => new IoError({ operation: "launchctl", path: plist, cause })),
      );

  const plistFor = (main: string): string => {
    const text = (value: string) => `<string>${escapeXml(value)}</string>`;
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${text(LABEL)}
  <key>ProgramArguments</key>
  <array>${[process.execPath, main, "run"].map(text).join("")}</array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AGENT_MEDIA_STORE</key>${text(config.store)}
    <key>AGENT_COMPRESS_STATE</key>${text(config.state)}
  </dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>4</integer><key>Minute</key><integer>30</integer></dict>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key>${text(log)}
  <key>StandardErrorPath</key>${text(log)}
</dict>
</plist>
`;
  };

  /** bunx runs from a temporary folder, so keep a copy that lasts. A checkout runs from where it is. */
  const settle = attempt("install", program, () => {
    const running = fs.realpathSync(Bun.main);
    if (running.endsWith(".ts") || dirname(running) === program) return running;
    fs.mkdirSync(program, { recursive: true });
    for (const file of [basename(running), "compress-worker.js"]) {
      fs.copyFileSync(join(dirname(running), file), join(program, file));
    }
    return join(program, basename(running));
  });

  const install = Effect.fn("Nightly.install")(function* () {
    const main = yield* settle;
    yield* attempt("install", command, () => {
      fs.chmodSync(main, 0o755);
      for (const path of [command, plist, log]) fs.mkdirSync(dirname(path), { recursive: true });
      fs.rmSync(command, { force: true });
      fs.symlinkSync(main, command);
      fs.writeFileSync(plist, plistFor(main));
    });
    yield* launchctl("bootout", `${domain}/${LABEL}`);
    const code = yield* launchctl("bootstrap", domain, plist);
    if (code !== 0) {
      return yield* new IoError({ operation: "schedule", path: plist, cause: `exit code ${code}` });
    }
    return { command, log };
  });

  const remove = Effect.fn("Nightly.remove")(function* () {
    yield* launchctl("bootout", `${domain}/${LABEL}`);
    yield* attempt("remove", command, () => {
      for (const path of [command, plist, program]) {
        fs.rmSync(path, { recursive: true, force: true });
      }
    });
  });

  return { install, remove };
});

/** Installs the command and the job that runs it every night. */
export class Nightly extends Context.Service<Nightly, Effect.Success<typeof make>>()(
  "agent-compress/Nightly",
) {
  static readonly layer = Layer.effect(Nightly, make);
}
