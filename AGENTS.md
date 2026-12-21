# Working on agent-compress

This tool rewrites people's only copy of their chats. Being correct comes before being fast or small.

## Rules that protect data

- Never edit an agent's file in place. Build the new version in the staging folder, prove it is equivalent to the
  original by reading both back from disk, then swap it in only if the original hasn't changed.
- A swap replaces the whole file, so call `copyMetadata` first. It keeps the dates (creation date included), mode,
  ACL and extended attributes.
- Store media before anything points to it, and sync it to disk first.
- A placeholder is exactly as long as what it replaces. Codex keeps byte offsets into its logs in SQLite.
- Two pointer formats are on disk in thousands of chats and must stay readable forever: references in logs
  (`ac:0x01:<sha256>:<letter>`, `src/core/reference.ts`) and hashes inside stand-in media (`agent-media:<sha256>`,
  `src/core/placeholder.ts`). The store layout (`<ab>/<sha256>.<kind>`) is just as permanent.
- You can add letters to a reference's layouts. Never change what one means. Any other change needs a new version.
- Agents act on the introduction in `src/core/reference.ts`. If you reword it, test it on real ones: show an agent an
  image, `strip` the chat, resume it, and ask about a detail that never came up.
- Skip files that are open, recent, hard-linked, or databases with a non-empty `-wal`.
- Compression writes macOS's own on-disk format (`src/core/decmpfs.ts`). Only ever do that to a staged copy, and
  compare every byte before swapping it in.

## Layers

| Folder         | What it may do                                                              |
| -------------- | --------------------------------------------------------------------------- |
| `src/core`     | Pure functions on bytes. No Effect, no I/O, no imports from other layers.   |
| `src/platform` | The only place for `node:`, `bun:` and command-line tools. Wraps in Effect. |
| `src/services` | The work itself, as `Context.Service`s with their `Layer` in the same file. |
| `src/main.ts`  | The commands, and where all layers are wired together.                      |

`src/config.ts` alone reads the environment. Errors are `Data.TaggedError` values in `src/errors.ts`; there
is no `try` or `throw`. `bun run invariants` checks all of this.

`src/platform/compress-worker.ts` is a second entry point, run as a thread. It compresses, rewrites, scans and
verifies. `bun run build` bundles both entry points into
`dist/`, which is all that gets published, so every package is a dev dependency.

## Before you finish

```sh
bun fmt
bun run check   # format, lint, types, layers, tests
bun run bench   # when touching anything on the hot path
```

Tests run the real CLI against a throwaway home folder. When you add a kind of media or an agent, add a test
that strips and restores it.
