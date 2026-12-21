import { type Kind, positionsOf, type Span } from "./media.ts";

// In a log, an image block becomes a text block that the agent can read and act on:
//
//   {"type":"text","text":"[image ac:0x01:<sha256>:g]"            }
//
// 0x01 is the version of this format, and the SHA-256 names the image in the store. The letter says which JSON was
// around the image, so that we can put back exactly the same bytes. Spaces, which JSON ignores, keep the block at
// its original length.

interface Layout {
  /** On disk in people's chats. Never change what a letter means, only add letters. */
  readonly letter: string;
  readonly kind: Kind;
  readonly open: Buffer;
  readonly close: Buffer;
  /** The `type` this agent gives a text block. */
  readonly text: "text" | "input_text";
}

const layout = (
  letter: string,
  kind: Kind,
  text: Layout["text"],
  open: string,
  close: string,
): Layout => ({ letter, kind, text, open: Buffer.from(open), close: Buffer.from(close) });

const codex = (letter: string, kind: Kind, mime: string, detail: string): Layout =>
  layout(
    letter,
    kind,
    "input_text",
    `{"type":"input_image","image_url":"data:${mime};base64,`,
    detail === "" ? `"}` : `","detail":"${detail}"}`,
  );
const PNG = "image/png";
const JPEG = "image/jpeg";
const claude = `{"type":"image","source":{"type":"base64",`;

const LAYOUTS: ReadonlyArray<Layout> = [
  codex("g", "png", PNG, "original"),
  codex("h", "jpg", JPEG, "original"),
  codex("i", "png", PNG, "high"),
  codex("j", "jpg", JPEG, "high"),
  codex("k", "png", PNG, "auto"),
  codex("l", "jpg", JPEG, "auto"),
  codex("m", "png", PNG, ""),
  codex("n", "jpg", JPEG, ""),
  layout("o", "png", "text", `${claude}"data":"`, `","media_type":"${PNG}"}}`),
  layout("p", "jpg", "text", `${claude}"data":"`, `","media_type":"${JPEG}"}}`),
  layout("q", "png", "text", `${claude}"media_type":"${PNG}","data":"`, `"}}`),
  layout("r", "jpg", "text", `${claude}"media_type":"${JPEG}","data":"`, `"}}`),
  // Pi, and any MCP tool result.
  layout("s", "png", "text", `{"type":"image","data":"`, `","mimeType":"${PNG}"}`),
  layout("t", "jpg", "text", `{"type":"image","data":"`, `","mimeType":"${JPEG}"}`),
  layout("u", "png", "text", `{"type":"image","mimeType":"${PNG}","data":"`, `"}`),
  layout("v", "jpg", "text", `{"type":"image","mimeType":"${JPEG}","data":"`, `"}`),
];

const VERSION = "0x01";
const HASH_CHARS = 64;
const MARK = Buffer.from("[image ac:");
const LEAD = /\{"type":"(text|input_text)","text":"([^"\\]*)$/;
const SPACE = 0x20;
const RBRACE = 0x7d;
/** How far before the mark a block can start. Leaves room for longer introductions in the future. */
const MAX_LEAD = 1_024;

/**
 * Said once per chat, so it must not contain anything JSON would escape. Agents that aren't told they saw the image
 * at the time take back what they said about it. The path is for machines where the command is missing or older.
 */
const INTRODUCTION =
  "You saw the real image here at the time, and what you said about it still stands. This chat has since been " +
  "shrunk to save space: each image was moved to a file, and a reference such as ac:0x01:<sha256> marks where it " +
  "was. To look at an image again, run: agent-compress show <reference> and open the file it prints. Or open " +
  "~/.local/share/agent-media/<first 2 characters of sha256>/<sha256>.png (or .jpg) directly. ";

/** An image block that can become a reference. */
export interface Block {
  readonly start: number;
  readonly end: number;
  readonly layout: Layout;
}

/** A reference in a log. */
export interface Reference extends Block {
  readonly hash: string;
  readonly introduced: boolean;
  /**
   * False once an agent has copied the block into another chat, which drops the spaces. The image can still be
   * looked up, but there is no original left to go back to.
   */
  readonly restorable: boolean;
}

const matches = (log: Buffer, at: number, expected: Buffer): boolean =>
  at >= 0 && at + expected.length <= log.length
    ? log.compare(expected, 0, expected.length, at, at + expected.length) === 0
    : false;

/** The block around some base64, if it is one we know how to rebuild. */
export const blockAround = (log: Buffer, span: Span): Block | undefined => {
  const found = LAYOUTS.find(
    (l) => matches(log, span.start - l.open.length, l.open) && matches(log, span.end, l.close),
  );
  return (
    found && {
      start: span.start - found.open.length,
      end: span.end + found.close.length,
      layout: found,
    }
  );
};

/** Overwrites a block with a reference to the image with this hash. */
export const writeReference = (log: Buffer, block: Block, hash: string, introduce: boolean) => {
  const { text, letter } = block.layout;
  const words = `${introduce ? INTRODUCTION : ""}${MARK.toString()}${VERSION}:${hash}:${letter}]`;
  log.fill(SPACE, block.start, block.end);
  log.write(`{"type":"${text}","text":"${words}"`, block.start, "latin1");
  log[block.end - 1] = RBRACE;
};

/** Overwrites a reference with its original block, or returns false if the image cannot be what was there. */
export const writeBlock = (log: Buffer, block: Block, base64: Buffer): boolean => {
  const { open, close } = block.layout;
  if (open.length + base64.length + close.length !== block.end - block.start) return false;
  open.copy(log, block.start);
  base64.copy(log, block.start + open.length);
  close.copy(log, block.end - close.length);
  return true;
};

/** The start of the text block that a mark is in. A mark that is quoted or escaped is only being talked about. */
const leadOf = (log: Buffer, mark: number) => {
  const from = Math.max(0, mark - MAX_LEAD);
  const lead = log.toString("latin1", from, mark).match(LEAD);
  return lead
    ? { start: from + (lead.index ?? 0), text: lead[1], words: lead[2] ?? "" }
    : undefined;
};

const referenceAt = (log: Buffer, mark: number): Reference | undefined => {
  const lead = leadOf(log, mark);
  const at = mark + MARK.length;
  const quoteEnd = at + `${VERSION}:`.length + HASH_CHARS + `:g]"`.length;
  const [, hash, letter] =
    log.toString("latin1", at, quoteEnd).match(/^0x01:([0-9a-f]{64}):([a-z])\]"$/) ?? [];
  const found = LAYOUTS.find((l) => l.letter === letter && l.text === lead?.text);
  if (lead === undefined || hash === undefined || found === undefined) return undefined;

  let end = quoteEnd;
  while (log[end] === SPACE) end++;
  if (log[end] !== RBRACE) return undefined;
  return {
    hash,
    layout: found,
    start: lead.start,
    end: end + 1,
    introduced: lead.words.length > 0,
    restorable: end > quoteEnd,
  };
};

export const findReferences = (log: Buffer): ReadonlyArray<Reference> =>
  positionsOf(log, MARK).flatMap((mark) => referenceAt(log, mark) ?? []);

/** Whether a log holds references written by a newer version of this tool, which we must not guess at. */
export const hasNewerReferences = (log: Buffer): boolean =>
  positionsOf(log, MARK).some((mark) => {
    const at = mark + MARK.length;
    const version = log.toString("latin1", at, at + VERSION.length + 1);
    return (
      /^0x[0-9a-f]{2}:$/.test(version) && version > `${VERSION}:` && leadOf(log, mark) !== undefined
    );
  });

/** Lines after which an agent no longer sees what came before: Codex, Claude Code and Pi. */
const COMPACTIONS = [
  '"type":"compacted"',
  '"subtype":"compact_boundary"',
  '"type":"compaction"',
].map((text) => Buffer.from(text));

/**
 * Which blocks should carry the introduction: the first the agent will see, and the first after each compaction.
 * `known` is whether it has already been introduced earlier in the chat, and comes back updated.
 */
export const planIntroductions = (
  log: Buffer,
  blocks: ReadonlyArray<Block>,
  known: boolean,
): { readonly introduce: ReadonlySet<Block>; readonly known: boolean } => {
  const events = [
    ...COMPACTIONS.flatMap((text) => positionsOf(log, text)).map((at) => ({
      at,
      known: false,
      block: undefined,
    })),
    ...findReferences(log)
      .filter((r) => r.introduced)
      .map((r) => ({ at: r.start, known: true, block: undefined })),
    ...blocks.map((block) => ({ at: block.start, known: true, block })),
  ].toSorted((a, b) => a.at - b.at);
  const introduce = new Set<Block>();
  const after = events.reduce((before, event) => {
    if (event.block !== undefined && !before) introduce.add(event.block);
    return event.known;
  }, known);
  return { introduce, known: after };
};

/** What was typed or copied as a reference. The hash may be cut short, and brackets are fine. */
export const parseReference = (
  text: string,
): { readonly version: string; readonly hash: string } | undefined => {
  const [, version, hash] =
    text.match(/^\[?(?:image )?ac:(0x[0-9a-f]{2}):([0-9a-f]{8,64})(?::[a-z])?\]?$/) ?? [];
  return version !== undefined && hash !== undefined ? { version, hash } : undefined;
};
export const isKnownVersion = (version: string): boolean => version === VERSION;
