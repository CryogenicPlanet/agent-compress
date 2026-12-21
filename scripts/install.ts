// Puts `agent-compress` on the PATH and runs it every night at 04:30.
//   bun run setup            install or update
//   bun run setup --remove   uninstall (chats and stored media are left as they are)
import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const LABEL = "com.cryogenicplanet.agent-compress";
const home = homedir();
const main = join(import.meta.dir, "../src/main.ts");
const link = join(home, ".local/bin/agent-compress");
const plist = join(home, "Library/LaunchAgents", `${LABEL}.plist`);
const log = join(home, "Library/Logs/agent-compress.log");
const domain = `gui/${process.getuid?.() ?? 501}`;

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${process.execPath}</string><string>${main}</string><string>run</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>4</integer><key>Minute</key><integer>30</integer></dict>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;

Bun.spawnSync(["launchctl", "bootout", `${domain}/${LABEL}`]);
fs.rmSync(link, { force: true });
if (process.argv.includes("--remove")) {
  fs.rmSync(plist, { force: true });
  console.log(
    "Removed. Your chats still work, and ~/.local/share/agent-media still holds their media.",
  );
} else {
  if (Bun.which("afsctool") === null) {
    console.error("First run: brew install afsctool");
    process.exit(1);
  }
  fs.mkdirSync(dirname(link), { recursive: true });
  fs.chmodSync(main, 0o755);
  fs.symlinkSync(main, link);
  fs.writeFileSync(plist, xml);
  const loaded = Bun.spawnSync(["launchctl", "bootstrap", domain, plist]);
  if (loaded.exitCode !== 0) {
    console.error(loaded.stderr.toString());
    process.exit(1);
  }
  console.log(`Installed ${link}\nRuns every night at 04:30, logging to ${log}`);
}
