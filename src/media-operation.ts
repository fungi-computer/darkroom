import type { MediaVideoBilling } from "./guide-video.js";
import { videoConditioningUsage } from "./guide-video.js";
import type { MediaAssemblyMetadata } from "./media-assembly-contract.js";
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
  MediaSettingsError,
  mediaGenerationSettingsSchema,
  validateMediaGenerationSettings,
  videoAdmissionRefusal,
} from "./index.js";

type GeneratedMedia = Readonly<{
  /** Generated output bytes. */
  bytes: Uint8Array;
  /** Actual output encoding. */
  format: string;
  /** Local composition metadata; provider generations omit it. */
  assembly?: MediaAssemblyMetadata | undefined;
  /** Guided supplier usage captured with the retained result. */
  videoBilling?: MediaVideoBilling | undefined;
}>;

import {
  failedVideoCharge,
  type MediaExecution,
} from "./media-operation-contract.js";

function unchargedFailure(error: MediaExecutionError): MediaExecutionError {
  const options = {
    cause: error.cause,
    outputCode: error.outputCode,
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
    if (!("assembly" in input.request)) {
      const refusal = videoAdmissionRefusal(input.request, input.catalogue);
      // Reuse the owner's scoped existence read. A new unsupported selection
      // never reaches admit, billing or dispatch; an existing id keeps its
      // immutable request and lifecycle, including refusal settlement.
      if (
        refusal !== null &&
        (yield* call(
          () =>
            input.operation.retained(
              input.coordinates.namespace,
              input.requestId,
            ),
          "operation",
        )) === null
      )
        return yield* Effect.fail(
          new MediaExecutionError("estimate", {
            cause: new MediaSettingsError("invalid_settings", refusal),
          }),
        );
    }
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
    if (admission.kind === "erased") return { kind: "interrupted" as const };
    // Someone else is on it: nothing is written now, so the folder is not asked.
    // The call that saves the result asks for it again.
    if (admission.kind === "pending")
      return {
        kind: "pending" as const,
        delivery: admission.operation.delivery,
      };
    yield* call(input.destination.authorize, "destination-authorization");
    const operationId = admission.operation.operationId;
    const settings =
      "assembly" in input.request
        ? null
        : validateMediaGenerationSettings(
            mediaGenerationSettingsSchema.strip().parse(input.request),
            input.catalogue,
          );
    const billing =
      input.metering === "unmetered" || settings === null
        ? null
        : {
            meter: input.metering,
            model: settings.model,
            ...mediaUnits(settings, input.catalogue),
          };
    // Provider video/audio use the durable alarm; local packet composition is inline.
    const background =
      settings !== null &&
      getMediaModel(settings.model, input.catalogue)?.kind !== "image";
    /**
     * Best-effort release; only the meter can confirm no customer charge.
     * A stopped video's earlier receipt or unknown hold can survive failure.
     */
    const settleNothing = (supplierCharge?: "unknown" | "uncharged") =>
      billing === null
        ? Effect.succeed(false)
        : call(
            () =>
              billing.meter.settle(
                supplierCharge !== undefined && billing.unit === "video_second"
                  ? { operationId, units: 0, failedVideo: supplierCharge }
                  : { operationId, units: 0 },
              ),
            "billing",
          ).pipe(
            Effect.match({
              onFailure: () => false,
              onSuccess: (customerCharge) => customerCharge === "none",
            }),
          );
    /**
     * The provider ran but its output can't be used. The owner recorded that
     * durably first, so a replay settles the same nothing and never redispatches.
     */
    const refuseUnusable = () =>
      Effect.gen(function* () {
        const customerCharge =
          billing === null
            ? "unknown"
            : yield* call(
                () =>
                  billing.meter.settle(
                    billing.unit === "video_second"
                      ? { operationId, units: 0, failedVideo: "unknown" }
                      : { operationId, units: 0, unusable: true },
                  ),
                "billing",
              );
        const error = new MediaExecutionError("artifact", {
          cause: new MediaOutputFormatMismatch(),
        });
        return yield* Effect.fail(
          customerCharge === "none" ? unchargedFailure(error) : error,
        );
      });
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
        // Written-only receivers have no settlement yet; completed requests replay the actual charge.
        costMilliunits:
          claim.operation.result?.costMilliunits ??
          claim.operation.estimatedCostMilliunits,
        assembly: claim.operation.image.assembly,
      };
    if (claim.kind === "interrupted" && claim.operation.spentFailure !== null)
      return yield* refuseUnusable();
    if (claim.kind === "interrupted") {
      const uncharged = yield* settleNothing(
        claim.operation.localRefusal !== null
          ? undefined
          : failedVideoCharge(claim.operation),
      );
      if (claim.operation.localRefusal !== null)
        return yield* Effect.fail(
          new MediaExecutionError("estimate", {
            cause: new MediaSettingsError(
              "invalid_settings",
              claim.operation.localRefusal,
            ),
          }),
        );
      const failure = claim.operation.providerFailure;
      if (failure !== null) {
        const error = failure.safetyRefused
          ? new MediaSafetyFilterRefusal({ provider: failure.provider })
          : new MediaExecutionError(failure.stage, {
              outputCode: failure.outputCode,
              provider: failure.provider,
            });
        return yield* Effect.fail(uncharged ? unchargedFailure(error) : error);
      }
    }
    if (claim.kind !== "claimed" || claim.leaseId === undefined)
      return {
        kind: claim.kind === "pending" ? "pending" : "unavailable",
        delivery: claim.operation.delivery,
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
          assembly: claim.operation.image.assembly,
          videoBilling: claim.operation.image.videoBilling,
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
          billing === null
            ? prepared.costMilliunits
            : (yield* call(
                () =>
                  billing.meter.admit({
                    operationId,
                    model: billing.model,
                    ...(settings === null
                      ? { unit: billing.unit, units: billing.units }
                      : mediaUnits(
                          settings,
                          input.catalogue,
                          prepared.references,
                        )),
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
              if (kept === null && billing !== null)
                await billing.meter.settle({ operationId, units: 0 });
            }, "billing").pipe(
              Effect.catch((cause) => {
                reportCatchFailure("media-operation-erased-hold", cause);
                return Effect.void;
              }),
            ),
          ),
        );
        if (background) {
          const dispatchSettings = prepared.settings;
          if (dispatchSettings === undefined)
            return yield* Effect.fail(
              new MediaExecutionError("operation", {
                cause: new Error("Provider dispatch needs captured settings"),
              }),
            );
          // Video outlives one request: the owner's alarm generates, and a
          // retry of this request id saves and charges the retained output.
          yield* call(
            () =>
              input.operation.dispatchInBackground(
                leaseId,
                prepared.references,
                prepared.audioReferences,
                dispatchSettings,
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
              if (settings === null) {
                // No provider ran: a local refusal must release the lease and Agent slot immediately.
                yield* call(
                  () =>
                    input.operation.interruptGeneration(
                      leaseId,
                      undefined,
                      error.cause instanceof MediaSettingsError
                        ? error.cause.message
                        : undefined,
                    ),
                  "operation",
                ).pipe(
                  Effect.catch((cause) => {
                    reportCatchFailure("media-operation-interrupt", cause);
                    return Effect.void;
                  }),
                );
              } else if (stage === "provider" || stage === "normalization") {
                const uncharged = yield* call(
                  () =>
                    input.operation.interruptGeneration(leaseId, {
                      stage,
                      safetyRefused: error instanceof MediaSafetyFilterRefusal,
                      inputRefused: error.inputRefused,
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
              output.assembly,
            ),
          "artifact",
        ).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (
                settings === null &&
                z
                  .object({ code: z.literal("invalid_input") })
                  .safeParse(error.cause).success
              ) {
                yield* call(
                  () =>
                    input.operation.interruptGeneration(
                      leaseId,
                      undefined,
                      "Composition must fit the saved-media limits: 1200 seconds, 40 line timings and 40 voices, with valid recorded video facts.",
                    ),
                  "operation",
                );
                return yield* Effect.fail(
                  new MediaExecutionError("estimate", {
                    cause: new MediaSettingsError(
                      "too_large",
                      "Composition must fit the saved-media limits: 1200 seconds, 40 line timings and 40 voices, with valid recorded video facts.",
                    ),
                  }),
                );
              }
              return yield* Effect.fail(error);
            }),
          ),
        );
        if ("kind" in recorded) return yield* refuseUnusable();
      }

      // Embedded fresh from the recorded (unembedded) bytes on every attempt,
      // including a retry of a "writing" lease: deterministic facts in, so a
      // retry writes byte-identical output. A charged generation is never
      // failed over metadata, so a malformed or truncated provider image is
      // written as-is; embedProvenance never throws.
      // MP3 voice disclosure is an encoded-packet remux; no speech is re-encoded.
      const format = z
        .enum(["png", "jpeg", "gif", "webp", "mp4", "mp3"])
        .safeParse(output.format);
      const provenance: ProvenanceEmbedResult =
        settings === null
          ? { bytes: output.bytes, embedded: true }
          : format.success
            ? yield* call(
                () =>
                  embedProvenance(output.bytes, format.data, {
                    printId: operationId,
                    model: settings.model,
                    prompt: input.embedPrompt === true ? settings.prompt : null,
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
      if (output.assembly !== undefined) image.assembly = output.assembly;
      if (output.videoBilling !== undefined)
        image.videoBilling = output.videoBilling;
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
      if (billing === null) {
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
          assembly: image.assembly,
        };
      }
      yield* call(
        () => input.operation.recordWritten(leaseId, receipt, image),
        "operation",
      ).pipe(Effect.catch(deleteIfErased));
    }
    if (billing === null) return { kind: "unavailable" as const };
    const evidence = image.videoBilling;
    const settled = yield* call(
      () =>
        billing.meter.settle({
          operationId,
          units: evidence?.outputSeconds ?? billing.units,
          ...(evidence !== undefined && {
            videoInput: videoConditioningUsage(evidence),
          }),
        }),
      "billing",
    );
    if (evidence !== undefined) {
      if (settled === "unknown")
        return yield* Effect.fail(new MediaExecutionError("billing"));
      // Spend-limit hosts do not bill customer credit; they deliberately retain
      // their conservative admitted provider estimate against the daily limit.
      if (settled !== "none") costMilliunits = settled.costMilliunits;
    }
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
      assembly: image.assembly,
    };
  });
}
