# Working on agent-compress

This tool rewrites people's only copy of their chats. Being correct comes before being fast or small.

## Rules that protect data

- Never edit an agent's file in place. Clone it into the staging folder, change the clone, prove it is
  equivalent to the original, then swap it in with `Files.swap`, which refuses if the original changed.
- Store media before anything points to it, and sync it to disk first.
- A placeholder is exactly as long as what it replaces. Codex keeps byte offsets into its logs in SQLite.
- The pointer format (`agent-media:<sha256>`) and the store layout (`<ab>/<sha256>.<kind>`) are on disk in
  thousands of chats. They can gain new kinds, but existing ones must stay readable forever.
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

`src/platform/compress-worker.ts` is a second entry point, run as a thread. `bun run build` bundles both into
`dist/`, which is all that gets published, so every package is a dev dependency.

## Before you finish

```sh
bun fmt
bun run check   # format, lint, types, layers, tests
bun run bench   # when touching anything on the hot path
```

Tests run the real CLI against a throwaway home folder. When you add a kind of media or an agent, add a test
that strips and restores it.
