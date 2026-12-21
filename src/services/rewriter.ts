import { Context, Effect, Layer } from "effect";
import { decodeHead, decodeSpan, encode, findImages } from "../core/jsonl.ts";
import { MIN_BYTES, type Span } from "../core/media.ts";
import { HEAD_BYTES, makePlaceholder, pointerIn } from "../core/placeholder.ts";
import { findMedia } from "../core/protobuf.ts";
import { type FileError, VerifyError } from "../errors.ts";
import { Files, type Patch } from "../platform/files.ts";
import { asBuffer, openDatabase, type OpenDatabase } from "../platform/sqlite.ts";
import { hashOf, MediaStore } from "./media-store.ts";

export type Direction = "strip" | "restore";
/** What one file gave up or got back. */
export interface Moved {
  readonly count: number;
  readonly bytes: number;
}
export const NOTHING: Moved = { count: 0, bytes: 0 };

/** How media is laid out in one kind of container. */
interface Format {
  readonly find: (container: Buffer) => ReadonlyArray<Span>;
  readonly head: (container: Buffer, span: Span) => Buffer;
  /** Undefined when we could not write these bytes back identically. */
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

const apply = (container: Buffer, patches: ReadonlyArray<Patch>): Buffer => {
  for (const { at, bytes } of patches) bytes.copy(container, at);
  return container;
};
const total = (patches: ReadonlyArray<Patch>): Moved => ({
  count: patches.length,
  bytes: patches.reduce((sum, p) => sum + p.bytes.length, 0),
});
const add = (a: Moved, b: Moved): Moved => ({ count: a.count + b.count, bytes: a.bytes + b.bytes });

const make = Effect.gen(function* () {
  const files = yield* Files;
  const store = yield* MediaStore;

  const stripSpan = Effect.fn("strip")(function* (format: Format, container: Buffer, span: Span) {
    if (pointerIn(format.head(container, span)) !== undefined) return [];
    const media = format.decode(container, span);
    if (media === undefined) return [];
    const hash = hashOf(media);
    const placeholder = makePlaceholder(span.kind, hash, media.length);
    if (placeholder === undefined) return [];
    yield* store.save(hash, span.kind, media);
    return [{ at: span.start, bytes: format.encode(placeholder) }];
  });

  const restoreSpan = Effect.fn("restore")(function* (
    format: Format,
    container: Buffer,
    span: Span,
  ) {
    const hash = pointerIn(format.head(container, span));
    if (hash === undefined) return [];
    const bytes = format.encode(yield* store.load(hash, span.kind));
    if (bytes.length !== span.end - span.start) {
      return yield* new VerifyError({
        path: hash,
        reason: `stored media ${hash} has the wrong size`,
      });
    }
    return [{ at: span.start, bytes }];
  });

  const patchesFor = (
    direction: Direction,
    format: Format,
    container: Buffer,
  ): Effect.Effect<ReadonlyArray<Patch>, FileError> =>
    Effect.forEach(format.find(container), (span) =>
      direction === "strip"
        ? stripSpan(format, container, span)
        : restoreSpan(format, container, span),
    ).pipe(Effect.map((found) => found.flat()));

  /** Do these two containers hold the same thing once every pointer is followed? */
  const equivalent = Effect.fn("equivalent")(function* (format: Format, a: Buffer, b: Buffer) {
    if (a.length !== b.length) return false;
    if (a.equals(b)) return true;
    const full = (container: Buffer) =>
      patchesFor("restore", format, container).pipe(
        Effect.map((patches) => (patches.length === 0 ? container : apply(container, patches))),
      );
    const [fullA, fullB] = [yield* full(a), yield* full(b)];
    return fullA.equals(fullB);
  });

  const rewriteLog = Effect.fn("rewriteLog")(function* (direction: Direction, path: string) {
    const before = yield* files.stat(path);
    const original = yield* files.read(path);
    const patches = yield* patchesFor(direction, LOG, original);
    if (patches.length === 0) return NOTHING;
    const copy = `${yield* files.stage}/log`;
    yield* files.clone(path, copy);
    yield* files.patch(copy, patches);
    if (!(yield* equivalent(LOG, original, yield* files.read(copy)))) {
      return yield* new VerifyError({
        path,
        reason: "the rewritten log did not match, kept the original",
      });
    }
    yield* files.copyDates(path, copy);
    yield* files.swap(copy, path, before);
    return total(patches);
  }, Effect.scoped);

  const rewriteTable = Effect.fn("rewriteTable")(function* (
    direction: Direction,
    db: OpenDatabase,
    table: string,
  ) {
    const moved = yield* Effect.forEach(yield* db.columns(table), (column) =>
      Effect.gen(function* () {
        const rowids = yield* db.bigBlobs(column, MIN_BYTES);
        return yield* Effect.forEach(rowids, (rowid) =>
          Effect.gen(function* () {
            const blob = yield* db.blob(column, rowid);
            const patches = yield* patchesFor(direction, BLOB, blob);
            if (patches.length > 0) yield* db.setBlob(column, rowid, apply(blob, patches));
            return total(patches);
          }),
        );
      }),
    );
    return moved.flat().reduce(add, NOTHING);
  });

  const sameValue = (a: unknown, b: unknown): Effect.Effect<boolean, FileError> => {
    const [blobA, blobB] = [asBuffer(a), asBuffer(b)];
    return blobA !== undefined && blobB !== undefined
      ? equivalent(BLOB, blobA, blobB)
      : Effect.succeed(Object.is(a, b));
  };

  /** Compare every value of every row, following pointers. */
  const sameContents = Effect.fn("sameContents")(function* (a: OpenDatabase, b: OpenDatabase) {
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
          if (!(yield* sameValue(value, rowB[j]))) return false;
        }
      }
    }
    return true;
  });

  /** SQLite on macOS leaves an empty -wal behind. One with bytes in it holds rows the main file lacks. */
  const hasUnsaved = (path: string) =>
    files.stat(`${path}-wal`).pipe(
      Effect.map((wal) => wal.size > 0),
      Effect.orElseSucceed(() => false),
    );

  const rewriteDatabase = Effect.fn("rewriteDatabase")(function* (
    direction: Direction,
    path: string,
  ) {
    if (yield* hasUnsaved(path)) {
      return yield* new VerifyError({
        path,
        reason: "it has unsaved changes (a non-empty -wal file)",
      });
    }
    const before = yield* files.stat(path);
    const dir = yield* files.stage;
    const [original, copy] = [`${dir}/original.db`, `${dir}/copy.db`];
    yield* files.clone(path, original);
    yield* files.clone(path, copy);
    // The database is closed before its file is moved into place, which also folds its WAL back in.
    const moved = yield* Effect.gen(function* () {
      const db = yield* openDatabase(copy);
      yield* db.begin;
      const tables = yield* Effect.forEach(yield* db.tables, (t) => rewriteTable(direction, db, t));
      yield* db.commit;
      const sum = tables.reduce(add, NOTHING);
      if (sum.count === 0) return sum;
      const same = yield* sameContents(yield* openDatabase(original), db);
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
    yield* files.sync(copy);
    yield* files.copyDates(path, copy);
    yield* files.swap(copy, path, before);
    return moved;
  }, Effect.scoped);

  const rewrite = (direction: Direction, path: string): Effect.Effect<Moved, FileError> =>
    path.endsWith(".db") ? rewriteDatabase(direction, path) : rewriteLog(direction, path);

  /** Hashes of the media a log or database points to. */
  const pointers = Effect.fn("pointers")(function* (path: string) {
    const from = (format: Format, container: Buffer) =>
      format.find(container).flatMap((span) => {
        const hash = pointerIn(format.head(container, span));
        return hash === undefined ? [] : [{ hash, kind: span.kind }];
      });
    if (!path.endsWith(".db")) return from(LOG, yield* files.read(path));
    const copy = `${yield* files.stage}/copy.db`;
    yield* files.clone(path, copy);
    const db = yield* openDatabase(copy);
    const columns = (yield* Effect.forEach(yield* db.tables, db.columns)).flat();
    const found = yield* Effect.forEach(columns, (column) =>
      Effect.flatMap(db.bigBlobs(column, MIN_BYTES), (rowids) =>
        Effect.forEach(rowids, (rowid) =>
          Effect.map(db.blob(column, rowid), (blob) => from(BLOB, blob)),
        ),
      ),
    );
    return found.flat(2);
  }, Effect.scoped);

  return { rewrite, pointers };
});

/** Moves media out of chats and back. A chat is only replaced after its new version is proven equivalent. */
export class Rewriter extends Context.Service<Rewriter, Effect.Success<typeof make>>()(
  "agent-compress/Rewriter",
) {
  static readonly layer = Layer.effect(Rewriter, make);
}
