import { Effect, Result } from "effect";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { decodeHead, decodeSpan, encode, findImages } from "../core/jsonl.ts";
import { type Kind, KINDS, MIN_BYTES, type Span } from "../core/media.ts";
import { HEAD_BYTES, makePlaceholder, pointerIn } from "../core/placeholder.ts";
import { findMedia } from "../core/protobuf.ts";
import {
  type Block,
  blockAround,
  findReferences,
  hasNewerReferences,
  planIntroductions,
  writeBlock,
  writeReference,
} from "../core/reference.ts";
import { ChangedError, describe, type FileError, IoError, VerifyError } from "../errors.ts";
import { makeCopyMetadata } from "./metadata.ts";
import { asBuffer, openDatabase, openDatabaseImmutable, type OpenDatabase } from "./sqlite.ts";

export type Direction = "strip" | "restore";

/** What one file gave up or got back. */
export interface Moved {
  readonly count: number;
  readonly bytes: number;
  /** Stand-ins from an older version, now replaced by a reference. Not part of `count`. */
  readonly updated: number;
}
export const NOTHING: Moved = { count: 0, bytes: 0, updated: 0 };
const changed = (moved: Moved): boolean => moved.count + moved.updated > 0;

export interface MediaPointer {
  readonly hash: string;
  readonly kind: Kind;
}

interface Format {
  readonly find: (container: Buffer) => ReadonlyArray<Span>;
  readonly head: (container: Buffer, span: Span) => Buffer;
  readonly decode: (container: Buffer, span: Span) => Buffer | undefined;
  readonly encode: (media: Buffer) => Buffer;
}

const LOG: Format = {
  find: findImages,
  head: (log, span) => decodeHead(log, span, HEAD_BYTES),
  decode: decodeSpan,
  encode,
};
const BLOB: Format = {
  find: findMedia,
  head: (blob, span) => blob.subarray(span.start, Math.min(span.end, span.start + HEAD_BYTES)),
  decode: (blob, span) => blob.subarray(span.start, span.end),
  encode: (media) => media,
};

const CHUNK_BYTES = 2 * 1024 * 1024;
/** Cap per-pass decoded/encoded media cache so worker RAM stays bounded on media-heavy chats. */
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const NEWLINE = 0x0a;
/** Between two items of a JSON array. */
const ITEM_END = Buffer.from("},{");

/**
 * Where to end a chunk so that it never cuts through an image block or a reference. Neither contains a newline or
 * `},{`. The second lets huge single-line Codex compaction entries stream instead of being read in one piece.
 */
const safeSplitPoint = (view: Buffer): number => {
  const newline = view.lastIndexOf(NEWLINE);
  if (newline !== -1) return newline + 1;
  const item = view.lastIndexOf(ITEM_END);
  return item === -1 ? -1 : item + 1;
};

interface MediaCache {
  readonly get: (key: string) => Buffer | undefined;
  readonly set: (key: string, value: Buffer) => void;
  readonly clear: () => void;
}

const makeMediaCache = (): MediaCache => {
  const map = new Map<string, Buffer>();
  const state = { bytes: 0 };
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      if (value.length > MAX_CACHE_BYTES || map.has(key)) return;
      while (state.bytes + value.length > MAX_CACHE_BYTES && map.size > 0) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        const removed = map.get(oldest.value);
        map.delete(oldest.value);
        if (removed !== undefined) state.bytes -= removed.length;
      }
      map.set(key, value);
      state.bytes += value.length;
    },
    clear: () => {
      map.clear();
      state.bytes = 0;
    },
  };
};

export const hashOf = (bytes: Buffer): string =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export const storePathOf = (store: string, hash: string, kind: Kind): string =>
  `${store}/${hash.slice(0, 2)}/${hash}.${kind}`;

const STORED_NAME = /^([0-9a-f]{64})\.(png|jpg|mp4|mp3)$/;

const add = (a: Moved, b: Moved): Moved => ({
  count: a.count + b.count,
  bytes: a.bytes + b.bytes,
  updated: a.updated + b.updated,
});

const attempt = <A>(operation: string, path: string, run: () => A) =>
  Effect.try({ try: run, catch: (cause) => new IoError({ operation, path, cause }) });

const readExactInto = (fd: number, length: number, reusable: Buffer): Buffer | undefined => {
  const buf = length <= reusable.length ? reusable.subarray(0, length) : Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const n = fs.readSync(fd, buf, filled, length - filled, null);
    if (n === 0) return undefined;
    filled += n;
  }
  return buf;
};

const writeAll = (fd: number, buf: Buffer): void => {
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written, buf.length - written, null);
  }
};

interface LineReader {
  readonly next: Effect.Effect<Buffer | undefined, IoError>;
}

/**
 * Reads a file in `\n`-aligned chunks (~2 MB) so no JSONL line is ever split across chunks.
 * Reuses `scratch` on the common path so callers must consume each chunk before calling `next` again.
 */
const makeLineReader = (fd: number, path: string, scratch: Buffer): LineReader => {
  const state: { pending: Array<Buffer>; eof: boolean } = { pending: [], eof: false };
  return {
    next: attempt("read", path, () => {
      if (state.eof) return undefined;
      for (;;) {
        const n = fs.readSync(fd, scratch, 0, scratch.length, null);
        if (n === 0) {
          state.eof = true;
          if (state.pending.length === 0) return undefined;
          const out = state.pending.length === 1 ? state.pending[0] : Buffer.concat(state.pending);
          state.pending = [];
          return out;
        }
        const view = scratch.subarray(0, n);
        const split = safeSplitPoint(view);
        if (split === -1) {
          state.pending.push(Buffer.from(view));
          continue;
        }
        if (state.pending.length === 0) {
          if (split < n) state.pending = [Buffer.from(view.subarray(split))];
          return view.subarray(0, split);
        }
        const emit = Buffer.concat([...state.pending, view.subarray(0, split)]);
        state.pending = split < n ? [Buffer.from(view.subarray(split))] : [];
        return emit;
      }
    }),
  };
};

/** Returns streaming, disk-verified media rewrite and scan helpers. */
export const makeMediaEngine = Effect.gen(function* () {
  const copyMetadata = yield* makeCopyMetadata;
  const createdDirs = new Set<string>();
  const seq = { next: 0 };
  const tag = randomBytes(4).toString("hex");
  const readScratch = Buffer.allocUnsafe(CHUNK_BYTES);
  const verifyScratch = Buffer.allocUnsafe(CHUNK_BYTES);

  const openFd = (path: string, flags: string, mode?: number) =>
    Effect.acquireRelease(
      attempt("open", path, () => fs.openSync(path, flags, mode)),
      (fd) => Effect.sync(() => fs.closeSync(fd)),
    );

  const statVersion = (path: string) =>
    attempt("stat", path, () => {
      const s = fs.statSync(path, { bigint: true });
      return { size: Number(s.size), mtimeNs: s.mtimeNs };
    });

  const swap = (replacement: string, path: string, expected: { size: number; mtimeNs: bigint }) =>
    Effect.gen(function* () {
      const now = yield* statVersion(path);
      if (now.size !== expected.size || now.mtimeNs !== expected.mtimeNs) {
        return yield* new ChangedError({ path });
      }
      yield* attempt("replace", path, () => fs.renameSync(replacement, path));
    });

  const saveMedia = (store: string, hash: string, kind: Kind, bytes: Buffer) =>
    Effect.gen(function* () {
      const path = storePathOf(store, hash, kind);
      const stored = yield* statVersion(path).pipe(Effect.option);
      if (stored._tag === "Some" && stored.value.size === bytes.length) return;
      yield* attempt("write", path, () => {
        const dir = dirname(path);
        if (!createdDirs.has(dir)) {
          fs.mkdirSync(dir, { recursive: true });
          createdDirs.add(dir);
        }
        const temporary = `${path}.${process.pid}.${tag}.${seq.next++}.tmp`;
        const fd = fs.openSync(temporary, "w", 0o600);
        writeAll(fd, bytes);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fs.renameSync(temporary, path);
      });
    });

  /** Read media from disk and prove its SHA-256 matches, caching within one verification/restore pass. */
  const loadMedia = (
    store: string,
    hash: string,
    kind: Kind,
    encodedCache?: MediaCache,
    encodeFn?: (b: Buffer) => Buffer,
  ): Effect.Effect<Buffer, IoError | VerifyError> =>
    Effect.gen(function* () {
      const key = `${hash}.${kind}`;
      const cached = encodedCache?.get(key);
      if (cached !== undefined) return cached;
      const path = storePathOf(store, hash, kind);
      const bytes = yield* attempt("read", path, () => fs.readFileSync(path));
      if (hashOf(bytes) !== hash) {
        return yield* new VerifyError({ path, reason: `stored media ${hash} is damaged` });
      }
      const out = encodeFn ? encodeFn(bytes) : bytes;
      encodedCache?.set(key, out);
      return out;
    });

  /** The stored file whose hash starts with this. Two matches are refused rather than guessed between. */
  const lookUp = (
    store: string,
    prefix: string,
  ): Effect.Effect<MediaPointer, IoError | VerifyError> =>
    Effect.gen(function* () {
      const dir = `${store}/${prefix.slice(0, 2)}`;
      const names = yield* attempt("look up", dir, () =>
        fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.startsWith(prefix)) : [],
      );
      const [match, ...others] = names.flatMap((name) => {
        const [, hash, extension] = name.match(STORED_NAME) ?? [];
        const kind = KINDS.find((k) => k === extension);
        return hash !== undefined && kind !== undefined ? [{ hash, kind }] : [];
      });
      if (match === undefined || others.length > 0) {
        const problem =
          match === undefined ? "is not in the store" : "matches several stored files";
        return yield* new VerifyError({ path: store, reason: `image ${prefix} ${problem}` });
      }
      return match;
    });

  /** Puts back every image block that a reference stands for. */
  const restoreReferences = (
    store: string,
    log: Buffer,
    cache?: MediaCache,
  ): Effect.Effect<Moved, FileError> =>
    Effect.gen(function* () {
      if (hasNewerReferences(log)) {
        return yield* new VerifyError({
          path: store,
          reason: "this chat was shrunk by a newer version of agent-compress, so update it first",
        });
      }
      let moved = NOTHING;
      for (const reference of findReferences(log)) {
        if (!reference.restorable) continue;
        const { hash } = reference;
        const base64 =
          cache?.get(hash) ??
          (yield* Effect.flatMap(lookUp(store, hash), ({ kind }) =>
            loadMedia(store, hash, kind, undefined, encode),
          ));
        cache?.set(hash, base64);
        if (!writeBlock(log, reference, base64)) {
          return yield* new VerifyError({
            path: store,
            reason: `image ${hash} has the wrong size`,
          });
        }
        moved = add(moved, { count: 1, bytes: base64.length, updated: 0 });
      }
      return moved;
    });

  /** Turns image blocks into references. Images anywhere else keep a stand-in of the same type. */
  const refer = (store: string, log: Buffer, chat: { introduced: boolean }) =>
    Effect.gen(function* () {
      const found = findImages(log).flatMap((span) => {
        const block = blockAround(log, span);
        return block ? [{ span, block }] : [];
      });
      if (found.length === 0 && !chat.introduced) return NOTHING;
      let moved = NOTHING;
      const hashes = new Map<Block, string>();
      for (const { span, block } of found) {
        const existing = pointerIn(LOG.head(log, span));
        const media = existing === undefined ? LOG.decode(log, span) : undefined;
        if (media !== undefined) yield* saveMedia(store, hashOf(media), span.kind, media);
        const hash = existing ?? (media && hashOf(media));
        if (hash === undefined) continue;
        hashes.set(block, hash);
        const size = span.end - span.start;
        moved = add(
          moved,
          media ? { count: 1, bytes: size, updated: 0 } : { ...NOTHING, updated: 1 },
        );
      }
      const plan = planIntroductions(log, [...hashes.keys()], chat.introduced);
      chat.introduced = plan.known;
      for (const [block, hash] of hashes) {
        writeReference(log, block, hash, plan.introduce.has(block));
      }
      return moved;
    });

  /** Applies replacements directly into `container` (spans are non-overlapping and same-length). */
  const rewriteContainer = (
    direction: Direction,
    format: Format,
    store: string,
    container: Buffer,
    cache?: MediaCache,
  ): Effect.Effect<Moved, FileError> =>
    Effect.gen(function* () {
      const spans = format.find(container);
      if (spans.length === 0) return NOTHING;
      let count = 0;
      let bytes = 0;
      for (const span of spans) {
        const existingHash = pointerIn(format.head(container, span));
        if (direction === "strip") {
          if (existingHash !== undefined) continue;
          const media = format.decode(container, span);
          if (media === undefined) continue;
          const hash = hashOf(media);
          const placeholder = makePlaceholder(span.kind, hash, media.length);
          if (placeholder === undefined) continue;
          yield* saveMedia(store, hash, span.kind, media);
          const encoded = format.encode(placeholder);
          encoded.copy(container, span.start);
          count++;
          bytes += encoded.length;
        } else {
          if (existingHash === undefined) continue;
          const restored = yield* loadMedia(store, existingHash, span.kind, cache, format.encode);
          if (restored.length !== span.end - span.start) {
            return yield* new VerifyError({
              path: existingHash,
              reason: `stored media ${existingHash} has the wrong size`,
            });
          }
          restored.copy(container, span.start);
          count++;
          bytes += restored.length;
        }
      }
      return { count, bytes, updated: 0 };
    });

  const rewriteChunk = (
    direction: Direction,
    store: string,
    log: Buffer,
    chat: { introduced: boolean },
    cache?: MediaCache,
  ): Effect.Effect<Moved, FileError> =>
    Effect.gen(function* () {
      const references =
        direction === "strip"
          ? yield* refer(store, log, chat)
          : yield* restoreReferences(store, log, cache);
      return add(references, yield* rewriteContainer(direction, LOG, store, log, cache));
    });

  /** Modifies owned buffers `a` and `b` in place when restoring pointers to avoid extra copies. */
  const equivalent = (
    format: Format,
    store: string,
    a: Buffer,
    b: Buffer,
    verifiedCache: MediaCache,
  ): Effect.Effect<boolean, FileError> =>
    Effect.gen(function* () {
      if (a.length !== b.length) return false;
      if (a.equals(b)) return true;
      for (const side of [a, b]) {
        if (format === LOG) yield* restoreReferences(store, side, verifiedCache);
        yield* rewriteContainer("restore", format, store, side, verifiedCache);
      }
      return a.equals(b);
    });

  /** Verify two log files on disk are equivalent chunk-by-chunk, reading all stored media from disk. */
  const verifyLogsEquivalent = (originalPath: string, copyPath: string, store: string) =>
    Effect.gen(function* () {
      const origFd = yield* openFd(originalPath, "r");
      const copyFd = yield* openFd(copyPath, "r");
      const origSize = yield* attempt("stat", originalPath, () => fs.fstatSync(origFd).size);
      const copySize = yield* attempt("stat", copyPath, () => fs.fstatSync(copyFd).size);
      if (origSize !== copySize) return false;

      // Fresh bounded cache per verification pass: every unique hash is read & SHA-256 checked from disk.
      const verifiedCache = makeMediaCache();
      yield* Effect.addFinalizer(() => Effect.sync(() => verifiedCache.clear()));
      const reader = makeLineReader(origFd, originalPath, readScratch);
      for (;;) {
        const origChunk = yield* reader.next;
        if (origChunk === undefined) break;
        const copyChunk = yield* attempt("read", copyPath, () =>
          readExactInto(copyFd, origChunk.length, verifyScratch),
        );
        if (copyChunk === undefined) return false;
        if (origChunk.equals(copyChunk)) continue;
        if (!(yield* equivalent(LOG, store, origChunk, copyChunk, verifiedCache))) return false;
      }
      const trailing = yield* attempt("read", copyPath, () =>
        fs.readSync(copyFd, verifyScratch, 0, 1, null),
      );
      return trailing === 0;
    }).pipe(Effect.scoped);

  /** Stream a log in line-aligned chunks, stage a rewritten copy only if needed, verify from disk, swap. */
  const rewriteLog = (direction: Direction, path: string, store: string, stageDir: string) =>
    Effect.gen(function* () {
      const before = yield* statVersion(path);
      const copy = join(stageDir, `log-${tag}-${seq.next++}`);
      yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(copy, { force: true })));

      const moved = yield* Effect.gen(function* () {
        const srcFd = yield* openFd(path, "r");
        const reader = makeLineReader(srcFd, path, readScratch);
        const restoreCache = direction === "restore" ? makeMediaCache() : undefined;
        let copyFd: number | undefined;
        let bytesBeforeFirstPatch = 0;
        let moved = NOTHING;
        const chat = { introduced: false };

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            restoreCache?.clear();
            if (copyFd !== undefined) fs.closeSync(copyFd);
          }),
        );

        for (;;) {
          const chunk = yield* reader.next;
          if (chunk === undefined) break;
          const m = yield* rewriteChunk(direction, store, chunk, chat, restoreCache);
          if (!changed(m)) {
            if (copyFd === undefined) {
              bytesBeforeFirstPatch += chunk.length;
            } else {
              const fd = copyFd;
              yield* attempt("write", copy, () => writeAll(fd, chunk));
            }
            continue;
          }
          if (copyFd === undefined) {
            const fd = yield* attempt("open", copy, () => fs.openSync(copy, "w", 0o600));
            copyFd = fd;
            if (bytesBeforeFirstPatch > 0) {
              yield* attempt("write", copy, () => {
                const prefixFd = fs.openSync(path, "r");
                let remaining = bytesBeforeFirstPatch;
                let pos = 0;
                while (remaining > 0) {
                  const want = Math.min(verifyScratch.length, remaining);
                  const got = fs.readSync(prefixFd, verifyScratch, 0, want, pos);
                  if (got === 0) break;
                  writeAll(fd, verifyScratch.subarray(0, got));
                  pos += got;
                  remaining -= got;
                }
                fs.closeSync(prefixFd);
              });
            }
          }
          const fd = copyFd;
          yield* attempt("write", copy, () => writeAll(fd, chunk));
          moved = add(moved, m);
        }

        if (copyFd !== undefined) {
          const fd = copyFd;
          copyFd = undefined;
          yield* attempt("sync", copy, () => {
            fs.fsyncSync(fd);
            fs.closeSync(fd);
          });
        }
        return moved;
      }).pipe(Effect.scoped);

      if (!changed(moved)) return NOTHING;
      if (!(yield* verifyLogsEquivalent(path, copy, store))) {
        return yield* new VerifyError({
          path,
          reason: "the rewritten log did not match, kept the original",
        });
      }
      yield* copyMetadata(path, copy);
      yield* swap(copy, path, before);
      return moved;
    }).pipe(Effect.scoped);

  const hasUnsaved = (path: string) =>
    statVersion(`${path}-wal`).pipe(
      Effect.map((wal) => wal.size > 0),
      Effect.orElseSucceed(() => false),
    );

  const rewriteTable = (
    direction: Direction,
    db: OpenDatabase,
    table: string,
    store: string,
    cache?: MediaCache,
  ) =>
    Effect.gen(function* () {
      const columns = yield* db.columns(table);
      let moved = NOTHING;
      for (const column of columns) {
        const rowids = yield* db.bigBlobs(column, MIN_BYTES);
        for (const rowid of rowids) {
          const blob = yield* db.blob(column, rowid);
          const m = yield* rewriteContainer(direction, BLOB, store, blob, cache);
          if (m.count > 0) {
            yield* db.setBlob(column, rowid, blob);
            moved = add(moved, m);
          }
        }
      }
      return moved;
    });

  const sameContents = (
    a: OpenDatabase,
    b: OpenDatabase,
    store: string,
    verifiedCache: MediaCache,
  ): Effect.Effect<boolean, FileError> =>
    Effect.gen(function* () {
      const tables = yield* a.tables;
      if (tables.join("\0") !== (yield* b.tables).join("\0")) return false;
      for (const table of tables) {
        const rowids = yield* a.rowids(table);
        const others = yield* b.rowids(table);
        if (rowids.length !== others.length) return false;
        for (const [i, rowid] of rowids.entries()) {
          if (others[i] !== rowid) return false;
          const [rowA, rowB] = [yield* a.row(table, rowid), yield* b.row(table, rowid)];
          for (const [j, value] of rowA.entries()) {
            const [blobA, blobB] = [asBuffer(value), asBuffer(rowB[j])];
            const ok =
              blobA !== undefined && blobB !== undefined
                ? yield* equivalent(BLOB, store, blobA, blobB, verifiedCache)
                : Object.is(value, rowB[j]);
            if (!ok) return false;
          }
        }
      }
      return true;
    });

  const rewriteDatabase = (direction: Direction, path: string, store: string, stageDir: string) =>
    Effect.gen(function* () {
      if (yield* hasUnsaved(path)) {
        return yield* new VerifyError({
          path,
          reason: "it has unsaved changes (a non-empty -wal file)",
        });
      }
      const before = yield* statVersion(path);
      const sub = yield* attempt("create staging folder", stageDir, () =>
        fs.mkdtempSync(join(stageDir, `db-${tag}-`)),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => fs.rmSync(sub, { recursive: true, force: true })),
      );
      const [original, copy] = [join(sub, "original.db"), join(sub, "copy.db")];
      yield* attempt("clone", path, () => {
        const flags = fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL;
        fs.copyFileSync(path, original, flags);
        fs.copyFileSync(path, copy, flags);
      });

      const moved = yield* Effect.gen(function* () {
        const db = yield* openDatabase(copy);
        yield* db.begin;
        const restoreCache = direction === "restore" ? makeMediaCache() : undefined;
        let sum = NOTHING;
        for (const t of yield* db.tables) {
          sum = add(sum, yield* rewriteTable(direction, db, t, store, restoreCache));
        }
        restoreCache?.clear();
        yield* db.commit;
        if (sum.count === 0) return sum;
        const verifiedCache = makeMediaCache();
        const same = yield* sameContents(yield* openDatabase(original), db, store, verifiedCache);
        verifiedCache.clear();
        if (!same || !(yield* db.intact)) {
          return yield* new VerifyError({
            path,
            reason: "the rewritten database did not match, kept the original",
          });
        }
        return sum;
      }).pipe(Effect.scoped);

      if (moved.count === 0) return moved;
      if (yield* hasUnsaved(copy)) {
        return yield* new VerifyError({
          path,
          reason: "the rewritten database did not close cleanly",
        });
      }
      yield* attempt("sync", copy, () => {
        const fd = fs.openSync(copy, "r+");
        fs.fsyncSync(fd);
        fs.closeSync(fd);
      });
      yield* copyMetadata(path, copy);
      yield* swap(copy, path, before);
      return moved;
    }).pipe(Effect.scoped);

  const rewriteFile = (
    direction: Direction,
    path: string,
    store: string,
    stageDir: string,
  ): Effect.Effect<Moved, FileError> =>
    path.endsWith(".db")
      ? rewriteDatabase(direction, path, store, stageDir)
      : rewriteLog(direction, path, store, stageDir);

  /** Scan a log (streaming in chunks) or database (immutable read-only when clean) for pointers. */
  const scanPointers = (
    path: string,
    store: string,
    stageDir: string,
  ): Effect.Effect<ReadonlyArray<MediaPointer>, IoError> =>
    Effect.gen(function* () {
      const from = (format: Format, container: Buffer): ReadonlyArray<MediaPointer> => {
        const out: Array<MediaPointer> = [];
        for (const span of format.find(container)) {
          const hash = pointerIn(format.head(container, span));
          if (hash !== undefined) out.push({ hash, kind: span.kind });
        }
        return out;
      };
      if (!path.endsWith(".db")) {
        const fd = yield* openFd(path, "r");
        const reader = makeLineReader(fd, path, readScratch);
        const found: Array<MediaPointer> = [];
        for (;;) {
          const chunk = yield* reader.next;
          if (chunk === undefined) break;
          for (const p of from(LOG, chunk)) found.push(p);
          for (const { hash, layout } of findReferences(chunk)) {
            // When it cannot be found, point at where it should be, so that checking it reports it.
            const missing: MediaPointer = { hash, kind: layout.kind };
            found.push(yield* lookUp(store, hash).pipe(Effect.orElseSucceed(() => missing)));
          }
        }
        return found;
      }
      const db = (yield* hasUnsaved(path))
        ? yield* Effect.gen(function* () {
            const sub = yield* attempt("create staging folder", stageDir, () =>
              fs.mkdtempSync(join(stageDir, `ptr-${tag}-`)),
            );
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => fs.rmSync(sub, { recursive: true, force: true })),
            );
            const copy = join(sub, "copy.db");
            yield* attempt("clone", path, () =>
              fs.copyFileSync(
                path,
                copy,
                fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL,
              ),
            );
            return yield* openDatabase(copy);
          })
        : yield* openDatabaseImmutable(path);
      const found: Array<MediaPointer> = [];
      for (const table of yield* db.tables) {
        for (const column of yield* db.columns(table)) {
          for (const rowid of yield* db.bigBlobs(column, MIN_BYTES)) {
            const blob = yield* db.blob(column, rowid);
            for (const p of from(BLOB, blob)) found.push(p);
          }
        }
      }
      return found;
    }).pipe(Effect.scoped);

  /** Verify a batch of stored media files by reading each and checking its SHA-256 hash. */
  const verifyMediaBatch = (
    store: string,
    items: ReadonlyArray<MediaPointer>,
  ): Effect.Effect<ReadonlyArray<string>> =>
    Effect.gen(function* () {
      const broken: Array<string> = [];
      for (const { hash, kind } of items) {
        const path = storePathOf(store, hash, kind);
        const result = yield* attempt("read", path, () => fs.readFileSync(path)).pipe(
          Effect.flatMap((bytes) =>
            hashOf(bytes) === hash
              ? Effect.void
              : Effect.fail(new VerifyError({ path, reason: `stored media ${hash} is damaged` })),
          ),
          Effect.result,
        );
        if (Result.isFailure(result)) broken.push(describe(result.failure));
      }
      return broken;
    });

  return { rewriteFile, scanPointers, verifyMediaBatch, lookUp, loadMedia };
});
