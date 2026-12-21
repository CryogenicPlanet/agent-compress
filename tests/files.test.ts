import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, Layer, Result } from "effect";
import * as fs from "node:fs";
import { AppConfig } from "../src/config.ts";
import { Files } from "../src/platform/files.ts";
import { makeWorld } from "./fixtures.ts";

test("a chat written to while we worked on it keeps the agent's version", async () => {
  using w = makeWorld();
  const chat = w.write("chat.jsonl", "one\n");
  const replacement = w.write("staged.jsonl", "ONE\n");
  const config = Layer.succeed(AppConfig, {
    home: w.home,
    store: w.path("store"),
    state: w.path("state"),
  });

  const result = await Effect.gen(function* () {
    const files = yield* Files;
    const before = yield* files.stat(chat);
    fs.appendFileSync(chat, "two\n");
    return yield* Effect.result(files.swap(replacement, chat, before));
  }).pipe(
    Effect.provide(Files.layer.pipe(Layer.provide(Layer.merge(config, BunServices.layer)))),
    Effect.runPromise,
  );

  expect(Result.isFailure(result) && result.failure._tag).toBe("ChangedError");
  expect(fs.readFileSync(chat, "utf8")).toBe("one\ntwo\n");
});
