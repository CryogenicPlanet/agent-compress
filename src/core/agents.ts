/** Where each agent keeps its chats, relative to the home directory. */
export interface Agent {
  readonly name: string;
  readonly roots: ReadonlyArray<string>;
}

export const AGENTS: ReadonlyArray<Agent> = [
  { name: "Codex", roots: [".codex/sessions", ".codex/archived_sessions"] },
  { name: "Claude", roots: [".claude/projects"] },
  { name: "Pi", roots: [".pi/agent/sessions", ".pi/agent/logs"] },
  { name: "Antigravity", roots: [".t3/userdata/providers/antigravity"] },
];

export const TEXT_EXTENSIONS = ["jsonl", "json", "log", "txt", "md", "db", "exit"] as const;
/** Codex zstd-compresses its oldest chats itself. We count them but leave them alone. */
export const OTHER_EXTENSIONS = ["zst"] as const;
export const MEDIA_EXTENSIONS = [
  "mp4",
  "mov",
  "webm",
  "mp3",
  "wav",
  "m4a",
  "png",
  "jpg",
  "jpeg",
  "webp",
] as const;

/** What a file is to us. Dependencies installed inside a chat's folder are not ours to touch. */
export type Role = "log" | "database" | "text" | "media" | "ignore";

export const roleOf = (path: string): Role => {
  if (/\/(node_modules|\.?venv|\.git)\//.test(path)) return "ignore";
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (extension === "jsonl") return "log";
  if (extension === "db") return "database";
  if (TEXT_EXTENSIONS.some((e) => e === extension)) return "text";
  return MEDIA_EXTENSIONS.some((e) => e === extension) ? "media" : "ignore";
};
