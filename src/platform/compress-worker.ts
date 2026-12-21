// The entry point of a worker thread. Handles compression, media rewrites, pointer scans and media checks.
import { Effect } from "effect";
import { describe, type FileError } from "../errors.ts";
import type { Reply, Request, SerializedFileError } from "./compressor.ts";
import { makeLzfseEngine } from "./lzfse.ts";
import { makeMediaEngine } from "./media-io.ts";
import { makeScanner } from "./scan.ts";

declare const self: Worker;

const lzfseEngine = Effect.runSync(Effect.cached(makeLzfseEngine));
const mediaEngine = Effect.runSync(Effect.cached(makeMediaEngine));
const scanner = Effect.runSync(Effect.cached(makeScanner));

const serializeError = (error: FileError): SerializedFileError => {
  switch (error._tag) {
    case "IoError":
      return {
        _tag: "IoError",
        operation: error.operation,
        path: error.path,
        cause: error.cause instanceof Error ? error.cause.message : String(error.cause),
      };
    case "VerifyError":
      return { _tag: "VerifyError", path: error.path, reason: error.reason };
    case "ChangedError":
      return { _tag: "ChangedError", path: error.path };
  }
};

const handle = (request: Request): Effect.Effect<Reply> => {
  switch (request._tag) {
    case "Compress":
      return Effect.flatMap(lzfseEngine, (e) =>
        e.compressTo(request.source, request.target, request.beforeAllocated),
      ).pipe(
        Effect.match({
          onFailure: (error): Reply => ({ _tag: "Failed", reason: describe(error) }),
          onSuccess: (result): Reply => ({ _tag: "CompressReply", result }),
        }),
      );
    case "Rewrite":
      return Effect.flatMap(mediaEngine, (e) =>
        e.rewriteFile(request.direction, request.path, request.store, request.stageDir),
      ).pipe(
        Effect.match({
          onFailure: (error): Reply => ({ _tag: "FileFailed", error: serializeError(error) }),
          onSuccess: (moved): Reply => ({ _tag: "Rewritten", moved }),
        }),
      );
    case "Pointers":
      return Effect.flatMap(mediaEngine, (e) =>
        e.scanPointers(request.path, request.store, request.stageDir),
      ).pipe(
        Effect.match({
          onFailure: (error): Reply => ({ _tag: "Failed", reason: describe(error) }),
          onSuccess: (pointers): Reply => ({ _tag: "PointersReply", pointers }),
        }),
      );
    case "VerifyMedia":
      return Effect.flatMap(mediaEngine, (e) =>
        e.verifyMediaBatch(request.store, request.items),
      ).pipe(
        Effect.match({
          onFailure: (error): Reply => ({ _tag: "Failed", reason: describe(error) }),
          onSuccess: (broken): Reply => ({ _tag: "VerifiedMedia", broken }),
        }),
      );
    case "Scan":
      return Effect.flatMap(scanner, (scan) => scan(request.root, request.minBytes)).pipe(
        Effect.match({
          onFailure: (error): Reply => ({ _tag: "Failed", reason: describe(error) }),
          onSuccess: (found): Reply => ({ _tag: "Scanned", found }),
        }),
      );
  }
};

self.addEventListener("message", (event: MessageEvent<Request>) => {
  const reply = Effect.runSync(handle(event.data));
  self.postMessage(reply);
  if (event.data._tag === "Rewrite" && reply._tag === "Rewritten" && reply.moved.bytes > 0) {
    Bun.gc(false);
  }
});
