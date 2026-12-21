import { Data } from "effect";

/** A disk or database operation failed. The original file is untouched. */
export class IoError extends Data.TaggedError("IoError")<{
  readonly operation: string;
  readonly path: string;
  readonly cause: unknown;
}> {}

/** We could not prove the new file is equivalent to the original, so it was thrown away. */
export class VerifyError extends Data.TaggedError("VerifyError")<{
  readonly path: string;
  readonly reason: string;
}> {}

/** The agent wrote to the file while we were working on a copy. */
export class ChangedError extends Data.TaggedError("ChangedError")<{ readonly path: string }> {}

export class AlreadyRunning extends Data.TaggedError("AlreadyRunning")<{ readonly lock: string }> {}

export type FileError = IoError | VerifyError | ChangedError;

const causeText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

export const describe = (error: FileError): string => {
  switch (error._tag) {
    case "IoError":
      return `${error.operation}: ${causeText(error.cause)}`;
    case "VerifyError":
      return error.reason;
    case "ChangedError":
      return "changed while we were working on it";
  }
};
