import {
  MediaExecutionError,
  MediaOutputFormatMismatch,
  MediaSafetyFilterRefusal,
  type MediaFailureStage,
} from "./execution-error.js";
import * as Effect from "effect/Effect";
import { reportCatchFailure } from "./failure.js";

import { mediaUnits } from "./gateway-models.js";
import { getMediaModel } from "./model-catalog.js";
import { mediaWrittenDigest } from "./media-written.js";
import { embedProvenance, type ProvenanceEmbedResult } from "./provenance.js";
import { z } from "zod";
import type { MediaImage } from "./media-operation-owner.js";
import {
  mediaGenerationSettingsSchema,
  validateMediaGenerationSettings,
} from "./index.js";

type GeneratedMedia = Readonly<{
  /** Generated output bytes. */
  bytes: Uint8Array;
  /** Actual output encoding. */
  format: string;
}>;

import type { MediaExecution } from "./media-operation-contract.js";

function unchargedFailure(error: MediaExecutionError): MediaExecutionError {
  const options = {
    cause: error.cause,
    provider: error.provider,
    customerCharge: "none" as const,
  };
  return error instanceof MediaSafetyFilterRefusal
    ? new MediaSafetyFilterRefusal(options)
    : new MediaExecutionError(error.stage, options);
}

function call<A>(body: () => A | Promise<A>, stage: MediaFailureStage) {
  return Effect.tryPromise({
    try: () => Promise.resolve(body()),
    catch: (cause) =>
      cause instanceof MediaExecutionError
        ? cause
        : new MediaExecutionError(stage, {
            cause: cause instanceof Error ? cause : new Error(String(cause)),
          }),
  });
}

function untilAborted<A>(
  signal: AbortSignal | undefined,
  body: () => Promise<A>,
) {
  if (signal === undefined) return body();
  if (signal.aborted)
    return Promise.reject(
      new Error("Media generation was cancelled", { cause: signal.reason }),
    );
  return new Promise<A>((resolve, reject) => {
    const abort = () => {
      reject(
        new Error("Media generation was cancelled", { cause: signal.reason }),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(body)
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener("abort", abort);
      });
    if (signal.aborted) abort();
  });
}

/**
 * Own one replay-safe Media execution. Network effects stay outside storage
 * transactions; the durable operation hides its transition sequence.
 */
export function executeMediaOperation(input: MediaExecution) {
  return Effect.gen(function* () {
    const admission = yield* call(
      () =>
        input.operation.admit(
          input.actorUserId,
          input.coordinates,
          input.requestId,
          input.request,
        ),
      "operation",
    );
    if (admission.kind === "conflict") return { kind: "conflict" as const };
    yield* call(input.destination.authorize, "destination-authorization");
    const metering = input.metering === "unmetered" ? null : input.metering;
    const operationId = admission.operation.operationId;
    const billed = mediaUnits(
      validateMediaGenerationSettings(
        mediaGenerationSettingsSchema.strip().parse(input.request),
        input.catalogue,
      ),
      input.catalogue,
    );
    // Video and audio run through the durable alarm; only an image is inline.
    const background =
      getMediaModel(input.request.model, input.catalogue)?.kind !== "image";
    /** Best-effort release; true proves customer settlement, not supplier billing. */
    const settleNothing = () =>
      metering === null
        ? Effect.succeed(false)
        : call(
            () => metering.settle({ operationId, units: 0 }),
            "billing",
          ).pipe(
            Effect.match({ onFailure: () => false, onSuccess: () => true }),
          );
    const claim = yield* call(() => input.operation.claim(), "operation");
    if (
      claim.kind === "succeeded" &&
      claim.operation.image !== null &&
      claim.operation.estimatedCostMilliunits !== null
    )
      return {
        kind: "succeeded" as const,
        bytes: claim.operation.image.bytes,
        format: claim.operation.image.format,
        costMilliunits: claim.operation.estimatedCostMilliunits,
      };
    if (claim.kind === "interrupted" && claim.operation.spentFailure !== null) {
      if (metering !== null)
        yield* call(
          () => metering.settle({ operationId, units: billed.units }),
          "billing",
        );
      return yield* Effect.fail(
        new MediaExecutionError("artifact", {
          cause: new MediaOutputFormatMismatch(),
        }),
      );
    }
    if (claim.kind === "interrupted") {
      const uncharged = yield* settleNothing();
      const failure = claim.operation.providerFailure;
      if (failure !== null) {
        const error = failure.safetyRefused
          ? new MediaSafetyFilterRefusal({ provider: failure.provider })
          : new MediaExecutionError(failure.stage, {
              provider: failure.provider,
            });
        return yield* Effect.fail(uncharged ? unchargedFailure(error) : error);
      }
    }
    if (claim.kind !== "claimed" || claim.leaseId === undefined)
      return {
        kind: claim.kind === "pending" ? "pending" : "unavailable",
      } as const;

    const leaseId = claim.leaseId;
    let costMilliunits: number;
    let image: MediaImage;
    if (
      claim.operation.state === "charging" &&
      claim.operation.image !== null &&
      claim.operation.estimatedCostMilliunits !== null
    ) {
      // The save committed; only the idempotent settlement remains.
      image = claim.operation.image;
      costMilliunits = claim.operation.estimatedCostMilliunits;
    } else {
      let output: GeneratedMedia;
      if (
        claim.operation.state === "writing" &&
        claim.operation.image !== null &&
        claim.operation.estimatedCostMilliunits !== null
      ) {
        output = {
          bytes: yield* call(
            () => input.operation.readGenerated(leaseId),
            "artifact",
          ),
          format: claim.operation.image.format,
        };
        costMilliunits = claim.operation.estimatedCostMilliunits;
      } else {
        // A retained save never rereads reference files or recomputes its quote.
        const releaseEstimate = () =>
          call(
            () => input.operation.releaseEstimate(leaseId),
            "operation",
          ).pipe(Effect.ignore);
        const prepared = yield* call(input.generation.prepare, "estimate").pipe(
          Effect.tapError(releaseEstimate),
        );
        // Billing admission is the last gate before durable dispatch. A refusal
        // returns the request to admitted, so the same request id can retry.
        costMilliunits =
          metering === null
            ? prepared.costMilliunits
            : (yield* call(
                () =>
                  metering.admit({
                    operationId,
                    model: input.request.model,
                    unit: billed.unit,
                    units: billed.units,
                    providerCostMilliunits: prepared.costMilliunits,
                  }),
                "billing",
              ).pipe(Effect.tapError(releaseEstimate))).priceMilliunits;
        yield* call(
          () => input.operation.recordEstimate(leaseId, costMilliunits),
          "estimate",
        ).pipe(
          // Erasure settled its hold before this admit ran, so the hold just
          // opened belongs to nobody: release it rather than leave it to expire.
          Effect.tapError(() =>
            call(async () => {
              const kept = await input.operation.retained(
                input.coordinates.namespace,
                input.requestId,
              );
              if (kept === null && metering !== null)
                await metering.settle({ operationId, units: 0 });
            }, "billing").pipe(
              Effect.catch((cause) => {
                reportCatchFailure("media-operation-erased-hold", cause);
                return Effect.void;
              }),
            ),
          ),
        );
        if (background) {
          // Video outlives one request: the owner's alarm generates, and a
          // retry of this request id saves and charges the retained output.
          yield* call(
            () =>
              input.operation.dispatchInBackground(
                leaseId,
                prepared.references,
                prepared.audioReferences,
                prepared.settings,
              ),
            "operation",
          ).pipe(
            Effect.tapError(() =>
              call(
                () => input.operation.interruptGeneration(leaseId),
                "operation",
              ).pipe(Effect.andThen(settleNothing()), Effect.ignore),
            ),
          );
          return { kind: "accepted" as const };
        }
        const generation = yield* call(async () => {
          let output: GeneratedMedia;
          try {
            output = await untilAborted(input.signal, () =>
              prepared.run(input.signal),
            );
          } catch (cause) {
            if (!input.signal?.aborted) throw cause;
            await input.operation.interruptGeneration(leaseId);
            return {
              kind: "interrupted" as const,
            };
          }
          if (input.signal?.aborted) {
            await input.operation.interruptGeneration(leaseId);
            return {
              kind: "interrupted" as const,
            };
          }
          return {
            kind: "generated" as const,
            output,
          };
        }, "provider").pipe(
          // A provider failure delivered nothing and wrote no output: end the
          // request now and release its hold rather than leave it unresolved.
          Effect.catch((error) =>
            Effect.gen(function* () {
              const stage = error.stage;
              if (stage === "provider" || stage === "normalization") {
                const uncharged = yield* call(
                  () =>
                    input.operation.interruptGeneration(leaseId, {
                      stage,
                      safetyRefused: error instanceof MediaSafetyFilterRefusal,
                      provider: error.provider,
                    }),
                  "operation",
                ).pipe(
                  Effect.andThen(settleNothing()),
                  Effect.catch((cause) => {
                    reportCatchFailure("media-operation-interrupt", cause);
                    return Effect.succeed(false);
                  }),
                );
                if (uncharged)
                  return yield* Effect.fail(unchargedFailure(error));
              }
              return yield* Effect.fail(error);
            }),
          ),
        );
        if (generation.kind === "interrupted") {
          yield* settleNothing();
          return { kind: "interrupted" as const };
        }
        output = generation.output;
        const recorded = yield* call(
          () =>
            input.operation.recordGenerated(
              leaseId,
              output.bytes,
              output.format,
            ),
          "artifact",
        );
        if ("kind" in recorded) {
          // The provider ran. The owner recorded a durable spent failure before
          // this idempotent charge, so replay cannot refund or redispatch it.
          if (metering !== null)
            yield* call(
              () => metering.settle({ operationId, units: billed.units }),
              "billing",
            );
          return yield* Effect.fail(
            new MediaExecutionError("artifact", {
              cause: new MediaOutputFormatMismatch(),
            }),
          );
        }
      }

      // Embedded fresh from the recorded (unembedded) bytes on every attempt,
      // including a retry of a "writing" lease: deterministic facts in, so a
      // retry writes byte-identical output. A charged generation is never
      // failed over metadata, so a malformed or truncated provider image is
      // written as-is; embedProvenance never throws.
      // MP3 is not listed: audio carries no embedded provenance, like MP4.
      const format = z
        .enum(["png", "jpeg", "gif", "webp", "mp4"])
        .safeParse(output.format);
      const provenance: ProvenanceEmbedResult = format.success
        ? yield* call(
            () =>
              embedProvenance(output.bytes, format.data, {
                printId: operationId,
                model: input.request.model,
                prompt:
                  input.embedPrompt === true ? input.request.prompt : null,
                createdAt: admission.operation.createdAt,
              }),
            "operation",
          )
        : {
            bytes: output.bytes,
            embedded: false,
            reason: "unsupported-format",
          };
      // Formats with no embed path (MP4, GIF) are expected; only a real failure warns.
      if (!provenance.embedded && provenance.reason !== "unsupported-format")
        console.warn("Media provenance not embedded", {
          format: output.format,
          reason: provenance.reason,
        });
      // The digest of what is about to land is durable before it lands, so an
      // erasure knows which file is this operation's and refuses the write.
      const digest = yield* call(
        () => mediaWrittenDigest(provenance.bytes),
        "operation",
      );
      const receipt = `sha256:${digest}`;
      yield* call(
        () => input.operation.recordWriteIntent(leaseId, digest),
        "operation",
      );
      yield* call(
        () => input.destination.write(provenance.bytes),
        "destination-write",
      ).pipe(
        Effect.tapError(() =>
          call(() => input.operation.releaseWrite(leaseId), "operation").pipe(
            Effect.ignore,
          ),
        ),
      );
      image = {
        bytes: provenance.bytes.byteLength,
        format: output.format,
      };
      // The write landed. If erasure won the race the operation can no longer
      // record it, and nothing else points at the file: delete what landed.
      const deleteIfErased = <E>(error: E) =>
        call(async () => {
          const kept = await input.operation.retained(
            input.coordinates.namespace,
            input.requestId,
          );
          if (kept === null) await input.destination.remove(digest);
        }, "destination-write").pipe(
          Effect.catch((cause) => {
            reportCatchFailure("media-operation-erased-write", cause);
            return Effect.void;
          }),
          Effect.andThen(Effect.fail(error)),
        );
      if (metering === null) {
        yield* call(
          () =>
            input.operation.recordWrittenWithoutSettlement(
              leaseId,
              receipt,
              image,
            ),
          "operation",
        ).pipe(Effect.catch(deleteIfErased));
        return {
          kind: "succeeded" as const,
          bytes: image.bytes,
          format: image.format,
          costMilliunits,
        };
      }
      yield* call(
        () => input.operation.recordWritten(leaseId, receipt, image),
        "operation",
      ).pipe(Effect.catch(deleteIfErased));
    }
    if (metering === null) return { kind: "unavailable" as const };
    yield* call(
      () => metering.settle({ operationId, units: billed.units }),
      "billing",
    );
    yield* call(
      () =>
        input.operation.recordSucceeded(leaseId, {
          generationId: operationId,
          bytes: image.bytes,
          format: image.format,
          costMilliunits,
        }),
      "operation",
    );
    return {
      kind: "succeeded" as const,
      bytes: image.bytes,
      format: image.format,
      costMilliunits,
    };
  });
}
