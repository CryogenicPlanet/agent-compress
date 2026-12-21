# agent-compress

`agent-compress` shrinks your old AI agent chats by about three quarters and keeps every one of them. It runs
each night on your Mac, and you can still `grep`, `jq`, and resume your chats as before.

Codex, Claude Code, Pi, and Antigravity save every chat in full, including each screenshot and video they
looked at. Here's what that came to on the Mac this was built for, for everything idle for a week or more:

| Agent       |  Before |   After | Reduction |
| ----------- | ------: | ------: | --------: |
| Codex       |  7.7 GB |  0.8 GB |       89% |
| Claude Code |  6.4 GB |  2.0 GB |       69% |
| Pi          | 18.1 GB |  3.2 GB |       82% |
| Antigravity | 12.8 GB |  5.8 GB |       54% |
| **Total**   | 45.0 GB | 11.8 GB |   **74%** |

"After" includes the images and clips, which move to a store of their own. Antigravity shrinks least because
much of it is video, which is already compressed. (Measured on December 20, 2026.)

## Getting started

You need macOS and [Bun](https://bun.sh). See what it would do, without changing anything:

```sh
bunx agent-compress run --dry-run
```

Then install the command and a job that runs every night at 04:30:

```sh
bunx agent-compress setup
agent-compress run   # optional: don't wait for tonight
```

That's it! From here on it runs by itself, and only touches chats you haven't used for seven days.

## Commands

| Command                            | What it does                                        |
| ---------------------------------- | --------------------------------------------------- |
| `agent-compress setup`             | Installs or updates the command and nightly job.    |
| `agent-compress run`               | Shrinks every idle chat. The nightly job runs this. |
| `agent-compress status`            | Shows how much space each agent uses.               |
| `agent-compress verify`            | Checks that every image and clip can be restored.   |
| `agent-compress restore <chat>...` | Puts the original images and clips back.            |
| `agent-compress strip <chat>...`   | Moves images and clips out of a chat right away.    |
| `agent-compress media <chat>...`   | Lists the stored files that a chat points to.       |
| `agent-compress show <reference>`  | Prints where one image is stored.                   |

A `<chat>` is either a file or an ID, such as the one you pass to `codex resume`.

To change how long a chat must sit idle, pass `--days`:

```sh
agent-compress run --days 30
```

## What changes in your chats

Your chats keep their names, locations, sizes, and dates. The text is compressed by macOS itself, which expands
it whenever a program reads the file, so your tools don't need to know.

The images, videos, and audio are different. Each one moves to `~/.local/share/agent-media`, where you can open
it like any other file, and a tiny stand-in takes its place in the chat.

> **Keep `~/.local/share/agent-media`.** It holds the only copy of the media from most of your old chats.

### Resuming an old chat

You can resume a chat without restoring it. In place of each image, the agent reads a reference to it:

```text
[image ac:0x01:e4322b7d89793e99285e9c9a3405c2bb355ee9db8d68f577fcbf4503ed5f3a74:g]
```

The first one in a chat also explains how to look at the image again, which is to run `agent-compress show` and open
the file it prints. We tested this by asking Claude Code and Codex about a detail of an old image that had never come
up. Both fetched the image without being told to, and answered correctly.

Antigravity is the exception. Its media sits in a database rather than in text, so it sees a small grey stand-in.
Restore those chats first if the media matters:

```sh
agent-compress restore <chat>
```

Once you've used the chat, it shrinks again after another idle week.

## How it works

Each run does four things:

1. **Finds idle chats.** It skips anything recent, open in another program, or holding unsaved database changes.
2. **Stores each image and clip once.** Codex saves its whole context again whenever it compacts a chat, so one
   screenshot can appear dozens of times. Files in the store are named by their SHA-256 hash, so repeats take no
   extra space.
3. **Shares duplicate files.** Antigravity also keeps the clips it watched in a working folder. Identical files
   become copy-on-write clones, which are separate files that share the same space on disk.
4. **Compresses the text** with the LZFSE compressor built into macOS, so there's nothing else to install.

### What's in a reference?

`ac:0x01:<sha256>:g` has three parts after the name:

- **`0x01`** is the version of the format. If it ever changes, old references stay readable, and an older
  `agent-compress` that meets a newer one asks you to update.
- **The SHA-256** names the file in the store, and proves that it's the right one.
- **The letter** says how the agent wrote that image down, so `restore` can put back exactly the same bytes.

### Why do stand-ins keep the original size?

Codex looks up messages by their byte position in the log, so nothing in the file can move. References are followed by
spaces, which JSON ignores, up to _exactly_ the original length. The spaces then compress to almost nothing.

Media anywhere else gets a tiny valid image, video, or audio file of the original length instead. That covers
Antigravity's databases, and the extra copies agents keep of what a tool returned. It carries the same hash, as
`agent-media:<sha256>`.

| Agent       | Chats live in                          | Media is embedded as                       |
| ----------- | -------------------------------------- | ------------------------------------------ |
| Codex       | `~/.codex/sessions`                    | base64 in JSON lines                       |
| Claude Code | `~/.claude/projects`                   | base64 in JSON lines                       |
| Pi          | `~/.pi/agent`                          | base64 in JSON lines, beside plain logs    |
| Antigravity | `~/.t3/userdata/providers/antigravity` | raw bytes in protobuf, in SQLite databases |

### How are chats kept safe?

The original is never edited. Every change is made to a separate copy, which replaces the original only after passing
these checks:

- The media is on disk before any chat points to it.
- Restoring the new version gives back the original: every byte of a log, or every value in a database.
- The original hasn't changed in the meantime. If an agent wrote to it, the new version is thrown away.

## Performance

These numbers come from 334 real chats (3.2 GB) across all four agents, on a Mac with 12 performance cores that
was busy with other work:

| Command                         |   Time | Peak memory |
| ------------------------------- | -----: | ----------: |
| `run`, first time               |  5.7 s |      1.9 GB |
| `run`, nothing new to do        |  0.5 s |      0.2 GB |
| `restore`, every chat           |  2.0 s |      1.6 GB |
| `--version` (startup time only) | 0.09 s |             |

The first run works through about 570 MB per second, using half your cores and at most six. To use less memory,
pass a lower `--threads`. From a checkout, you can measure your own chats using temporary copies:

```sh
bun run bench
```

## Limits

- Only PNG, JPEG, MP4, and MP3 media moves out. Other formats stay in the chat.
- Codex compresses its oldest chats itself, as `.jsonl.zst`. `status` counts these, but `run` skips them.
- `status` counts files that share space at full size, so Antigravity uses less than it shows.
- We haven't tested resuming shrunken chats in Pi or Antigravity.
- When you fork a chat, `restore` can't put images back into the copy. `show` still works there.

## Why is there no Linux version?

We looked into it, and it isn't planned. `agent-compress` depends on two things macOS gives every file:
compression that programs don't notice, and copies that share disk space. The filesystem behind most Linux
machines, ext4, has neither.

To see what that costs, we took 800 MB of real chats, with their media already moved out, and measured how much
space they still needed on each filesystem:

| Filesystem                    | Space still used |
| ----------------------------- | ---------------: |
| APFS (macOS)                  |              12% |
| Btrfs (the default on Fedora) |              13% |
| ext4 (the default on Ubuntu)  |             100% |

Stand-ins are as long as the media they replace, so without compression they save nothing in a log. The way
around that on ext4 is to turn old chats into `.zst` files. They'd be smaller still, at 8%, but `grep` and `jq`
couldn't read them directly, and only Codex is known to open chats stored that way. Keeping your chats usable is
the point, so we stopped there.

Btrfs would work well, but few Linux users would benefit. If you're one of them, the macOS-specific code is
nearly all in `src/platform`.

## Uninstalling

```sh
agent-compress setup --remove
```

This removes the command and the nightly job. Your chats keep working, and the media store stays in place.

## Development

```sh
bun install
bun src/main.ts setup   # runs the nightly job from your checkout
bun run check           # formatting, lint, types, layer rules, and tests
```

The code is TypeScript with [Effect](https://effect.website) v4. Read [the contributor guide](AGENTS.md) before
you change anything that writes to a chat.

## License

[MIT](LICENSE)
