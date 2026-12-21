// The entry point of a compression thread. It takes a `Request` and answers with a `Reply`.
import { Effect } from "effect";
import { describe } from "../errors.ts";
import type { Reply, Request } from "./compressor.ts";
import { makeLzfseEngine } from "./lzfse.ts";

declare const self: Worker;

const engine = Effect.runSync(Effect.cached(makeLzfseEngine));

self.addEventListener("message", (event: MessageEvent<Request>) => {
  const { source, target, beforeAllocated } = event.data;
  const reply = Effect.flatMap(engine, (e) => e.compressTo(source, target, beforeAllocated)).pipe(
    Effect.match({
      onFailure: (error): Reply => ({ _tag: "Failed", reason: describe(error) }),
      onSuccess: (result): Reply => {
        switch (result._tag) {
          case "Compressed":
            return { _tag: "Compressed", allocated: result.allocated };
          case "Unchanged":
            return { _tag: "Unchanged" };
          case "Mismatch":
            return { _tag: "Mismatch" };
        }
      },
    }),
  );
  self.postMessage(Effect.runSync(reply));
});
