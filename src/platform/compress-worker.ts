// The entry point of a compression thread. It takes a path and answers with a `Reply`.
import { Effect } from "effect";
import { describe } from "../errors.ts";
import type { Reply } from "./compressor.ts";
import { makeLzfse } from "./lzfse.ts";

declare const self: Worker;

const compress = Effect.runSync(Effect.cached(makeLzfse));

self.addEventListener("message", (event: MessageEvent<string>) => {
  const path = event.data;
  const reply = Effect.flatMap(compress, (run) => run(path)).pipe(
    Effect.match({
      onFailure: (error): Reply => ({ _tag: "Failed", reason: describe(error) }),
      onSuccess: (shrunk): Reply => ({ _tag: "Done", shrunk }),
    }),
  );
  self.postMessage(Effect.runSync(reply));
});
