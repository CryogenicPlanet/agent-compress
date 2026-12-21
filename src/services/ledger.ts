import { Context, Effect, Layer, Option, Schema } from "effect";
import { AppConfig } from "../config.ts";
import { Files } from "../platform/files.ts";
import type { Found } from "../platform/tools.ts";

/**
 * Work we should not repeat until the file changes. "references" replaced "media" when references did, so that
 * chats finished by an older version are looked at once more.
 */
export const Stage = Schema.Literals(["references", "compress", "dedupe"]);
export type Stage = typeof Stage.Type;

const Entry = Schema.Struct({
  stage: Stage,
  path: Schema.String,
  size: Schema.Finite,
  modified: Schema.Finite,
});
const EntryLine = Schema.fromJsonString(Entry);
const decodeLine = Schema.decodeUnknownOption(EntryLine, { onExcessProperty: "error" });
const encodeLine = Schema.encodeSync(EntryLine);

type Identity = Pick<Found, "path" | "size" | "modified">;
const keyOf = (stage: Stage, f: Identity): string => `${stage}|${f.size}|${f.modified}|${f.path}`;

const make = Effect.gen(function* () {
  const files = yield* Files;
  const path = `${(yield* AppConfig).state}/ledger.jsonl`;

  /** A torn last line from a crash just means that file is looked at again. */
  const load = files.readText(path).pipe(
    Effect.map((text) => {
      const seen = new Set(
        text
          .split("\n")
          .flatMap((line) => Option.toArray(decodeLine(line)))
          .map((entry) => keyOf(entry.stage, entry)),
      );
      return { has: (stage: Stage, file: Identity): boolean => seen.has(keyOf(stage, file)) };
    }),
  );

  const record = (stage: Stage, done: ReadonlyArray<Identity>) =>
    done.length === 0
      ? Effect.void
      : files.appendText(
          path,
          done
            .map((f) => encodeLine({ stage, path: f.path, size: f.size, modified: f.modified }))
            .join("\n") + "\n",
        );

  return { load, record };
});

/** Remembers finished files between runs, so a nightly run only looks at what is new. */
export class Ledger extends Context.Service<Ledger, Effect.Success<typeof make>>()(
  "agent-compress/Ledger",
) {
  static readonly layer = Layer.effect(Ledger, make);
}
