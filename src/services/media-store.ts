import { Context, Effect, Layer } from "effect";
import { AppConfig } from "../config.ts";
import type { Kind } from "../core/media.ts";
import { VerifyError } from "../errors.ts";
import { Files } from "../platform/files.ts";

export const hashOf = (bytes: Buffer): string =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const make = Effect.gen(function* () {
  const files = yield* Files;
  const { store } = yield* AppConfig;

  const pathOf = (hash: string, kind: Kind): string =>
    `${store}/${hash.slice(0, 2)}/${hash}.${kind}`;

  /** Store media once, however many chats contain it. */
  const save = Effect.fn("MediaStore.save")(function* (hash: string, kind: Kind, bytes: Buffer) {
    const path = pathOf(hash, kind);
    const stored = yield* files.stat(path).pipe(Effect.option);
    if (stored._tag === "Some" && stored.value.size === bytes.length) return;
    yield* files.writeOnce(path, bytes);
  });

  /** Read media back, refusing to hand out bytes that no longer match their hash. */
  const load = Effect.fn("MediaStore.load")(function* (hash: string, kind: Kind) {
    const path = pathOf(hash, kind);
    const bytes = yield* files.read(path);
    if (hashOf(bytes) !== hash) {
      return yield* new VerifyError({ path, reason: `stored media ${hash} is damaged` });
    }
    return bytes;
  });

  return { root: store, pathOf, save, load };
});

/** Content-addressed store for images, video and audio lifted out of chats. */
export class MediaStore extends Context.Service<MediaStore, Effect.Success<typeof make>>()(
  "agent-compress/MediaStore",
) {
  static readonly layer = Layer.effect(MediaStore, make);
}
