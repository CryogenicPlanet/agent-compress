import { Config, Context, Effect, Layer } from "effect";

/** The only place that reads the environment. */
export class AppConfig extends Context.Service<
  AppConfig,
  {
    readonly home: string;
    /** One copy of every image and clip. Old chats point here, so it must outlive them. */
    readonly store: string;
    /** Lock, ledger and staging area. Must be on the same volume as the chats. */
    readonly state: string;
  }
>()("agent-compress/AppConfig") {
  static readonly layer = Layer.effect(
    AppConfig,
    Effect.gen(function* () {
      const home = yield* Config.NonEmptyString("HOME");
      const store = yield* Config.NonEmptyString("AGENT_MEDIA_STORE").pipe(
        Config.withDefault(`${home}/.local/share/agent-media`),
      );
      const state = yield* Config.NonEmptyString("AGENT_COMPRESS_STATE").pipe(
        Config.withDefault(`${home}/.local/state/agent-compress`),
      );
      return { home, store, state };
    }),
  );
}
