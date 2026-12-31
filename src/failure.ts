import * as Redacted from "effect/Redacted";
import { z } from "zod";
import { MediaExecutionError } from "./execution-error.js";

/** Short identifiers only: a name or code is never prompt, key or customer text. */
const identifier = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u)
  .optional()
  .catch(undefined);
const errorFacts = z.object({
  name: identifier,
  code: identifier,
  cause: z.object({ name: identifier }).optional().catch(undefined),
});

/** The error's own name and code when each is a short identifier, never its message. */
function safeFacts(cause: unknown) {
  if (!(cause instanceof Error)) return {};
  if (cause instanceof MediaExecutionError && cause.provider !== undefined)
    return {
      ...(cause.outputCode !== undefined && { code: cause.outputCode }),
      provider: cause.providerForLog,
    };
  const { name, code, cause: inner } = errorFacts.parse(cause);
  return {
    ...(cause instanceof MediaExecutionError &&
      cause.outputCode !== undefined && { code: cause.outputCode }),
    ...(name !== undefined && { errorName: name }),
    ...(code !== undefined && { errorCode: code }),
    ...(inner?.name !== undefined && { causeName: inner.name }),
  };
}

/** Retain the original failure without printing provider or customer data. */
export function reportCatchFailure(
  operation: string,
  cause: unknown,
  /** Which call of a multi-call operation failed. */
  where?: Readonly<{ step: string }>,
): void {
  console.error(
    "Media service operation failed",
    {
      operation,
      errorKind: cause instanceof Error ? "error" : "non-error",
      ...safeFacts(cause),
      ...(where !== undefined && { step: where.step }),
    },
    Redacted.make(cause),
  );
}
