#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Data, Effect, Layer, Result } from "effect";
import { Argument, Command, Flag } from "effect/unstable/cli";
import { AppConfig } from "./config.ts";
import { describe } from "./errors.ts";
import { Files } from "./platform/files.ts";
import { Tools } from "./platform/tools.ts";
import { Ledger } from "./services/ledger.ts";
import { MediaStore } from "./services/media-store.ts";
import { formatBytes, Pipeline } from "./services/pipeline.ts";
import { type Direction, Rewriter } from "./services/rewriter.ts";
import { Shrinker } from "./services/shrinker.ts";

class CommandFailed extends Data.TaggedError("CommandFailed")<{ readonly message: string }> {}

const exitWith = (message: string) =>
  Effect.andThen(
    Console.error(message),
    Effect.sync(() => {
      process.exitCode = 1;
    }),
  );

const chats = Argument.String("chat").pipe(
  Argument.withDescription("A chat log (.jsonl) or chat database (.db)"),
  Argument.atLeast(1),
);

const run = Command.make(
  "run",
  {
    days: Flag.Int("days").pipe(
      Flag.withDescription("Only touch chats idle for this many days"),
      Flag.withDefault(7),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Show what would be done and change nothing"),
      Flag.withDefault(false),
    ),
    threads: Flag.Int("threads").pipe(
      Flag.withDescription("Compression threads"),
      Flag.withDefault(4),
    ),
  },
  Effect.fn(function* (options) {
    if (!options.dryRun && !(yield* (yield* Tools).hasCompressor)) {
      return yield* new CommandFailed({ message: "afsctool is missing: brew install afsctool" });
    }
    yield* (yield* Pipeline).run(options);
  }),
).pipe(Command.withDescription("Shrink every idle chat (this is the nightly job)"));

const rewriteEach = Effect.fn("rewriteEach")(function* (
  direction: Direction,
  paths: ReadonlyArray<string>,
) {
  const rewriter = yield* Rewriter;
  const results = yield* Effect.forEach(paths, (path) =>
    Effect.gen(function* () {
      const result = yield* Effect.result(rewriter.rewrite(direction, path));
      const line = Result.isFailure(result)
        ? `FAILED: ${describe(result.failure)}`
        : `${direction === "strip" ? "moved out" : "put back"} ${result.success.count} items, ${formatBytes(result.success.bytes)}`;
      yield* Console.log(`${line}: ${path}`);
      return result;
    }),
  );
  const failed = results.filter(Result.isFailure).length;
  if (failed > 0)
    return yield* new CommandFailed({ message: `${failed} of ${paths.length} failed` });
});

const strip = Command.make("strip", { chats }, ({ chats }) => rewriteEach("strip", chats)).pipe(
  Command.withDescription("Move media out of specific chats now"),
);
const restore = Command.make("restore", { chats }, ({ chats }) =>
  rewriteEach("restore", chats),
).pipe(Command.withDescription("Put the original media back into specific chats"));

const media = Command.make(
  "media",
  { chats },
  Effect.fn(function* ({ chats }) {
    const [rewriter, store] = [yield* Rewriter, yield* MediaStore];
    yield* Effect.forEach(chats, (path) =>
      Effect.flatMap(rewriter.pointers(path), (pointers) =>
        Effect.forEach(pointers, (p) => Console.log(store.pathOf(p.hash, p.kind))),
      ),
    );
  }),
).pipe(Command.withDescription("List the stored files behind a chat's placeholders"));

const status = Command.make(
  "status",
  {},
  Effect.fn(function* () {
    const rows = yield* (yield* Pipeline).usage();
    yield* Console.log(
      `${"".padEnd(12)}${"files".padStart(8)}${"contents".padStart(12)}${"on disk".padStart(12)}`,
    );
    yield* Effect.forEach(rows, (r) =>
      Console.log(
        r.name.padEnd(12) +
          String(r.files).padStart(8) +
          formatBytes(r.size).padStart(12) +
          formatBytes(r.allocated).padStart(12),
      ),
    );
  }),
).pipe(Command.withDescription("Show how much space each agent's chats use"));

const verify = Command.make(
  "verify",
  {},
  Effect.fn(function* () {
    const report = yield* (yield* Pipeline).verify();
    yield* Effect.forEach(report.broken, (line) => Console.log(`BROKEN ${line}`));
    yield* Console.log(
      `${report.chats} chats point to ${report.unique} stored files (${report.pointers} pointers), ${report.broken.length} broken`,
    );
    if (report.broken.length > 0)
      return yield* new CommandFailed({ message: "some media is lost" });
  }),
).pipe(Command.withDescription("Check that every placeholder can still be restored"));

const cli = Command.make("agent-compress").pipe(
  Command.withDescription("Keep every AI agent chat, at a fraction of the disk space"),
  Command.withSubcommands([run, strip, restore, media, status, verify]),
);

const Platform = Layer.mergeAll(Files.layer, Tools.layer).pipe(
  Layer.provideMerge(AppConfig.layer),
  Layer.provideMerge(BunServices.layer),
);
const Stores = Layer.mergeAll(MediaStore.layer, Ledger.layer).pipe(Layer.provideMerge(Platform));
const Engines = Layer.mergeAll(Rewriter.layer, Shrinker.layer).pipe(Layer.provideMerge(Stores));
const App = Pipeline.layer.pipe(Layer.provideMerge(Engines));

Command.run(cli, { version: "0.1.0" }).pipe(
  Effect.catchTags({
    CommandFailed: (e) => exitWith(e.message),
    AlreadyRunning: () => exitWith("another run is in progress"),
  }),
  Effect.provide(App),
  BunRuntime.runMain,
);
