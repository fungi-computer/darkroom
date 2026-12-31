import * as Effect from "effect/Effect";
import {
  getMediaModel,
  validateMediaGenerationSettings,
  resolveMediaReferences,
  MediaSettingsError,
} from "./index.js";
import { resolveMediaAudioReferences } from "./audio-references.js";
import { estimate } from "./cloudflare/provider.js";
import { mediaModels } from "./model-catalog.js";
import {
  voiceRefSchema,
  voiceResolveReplySchema,
  voiceLibraryRequestId,
  VoiceResolutionError,
  callVoice,
} from "./voice-operations.js";
import { executeMediaOperation } from "./media-operation.js";
import type { MediaExecution } from "./media-operation-contract.js";
import { MediaExecutionError } from "./execution-error.js";
import { mediaResultSchema } from "./media-operation-contract.js";
import type {
  MediaServiceHost,
  MediaGenerationRequest,
  MediaGenerationOutcome,
} from "./server.js";

/**
 * Validate, admit, dispatch and save one generation against `host`. Shared by
 * the `/generate` Hono route and the Agent image tool so both run the exact
 * same admission, billing and destination-write sequence.
 */
export function runMediaGeneration(
  host: MediaServiceHost,
  request: MediaGenerationRequest,
  signal?: AbortSignal,
): Effect.Effect<
  MediaGenerationOutcome,
  MediaExecutionError | MediaSettingsError
> {
  const catalogue = host.catalogue ?? mediaModels;
  const estimator = host.estimate ?? estimate;
  return Effect.gen(function* () {
    const settings = yield* Effect.try({
      try: () => validateMediaGenerationSettings(request.settings, catalogue),
      catch: (cause) =>
        cause instanceof MediaSettingsError
          ? cause
          : new MediaSettingsError(
              "invalid_settings",
              "Invalid generation settings.",
            ),
    });
    if (
      request.outputFormat !== undefined &&
      !getMediaModel(settings.model, catalogue)?.outputFormats.includes(
        request.outputFormat,
      )
    )
      return yield* Effect.fail(
        new MediaSettingsError(
          "invalid_settings",
          "model cannot produce the requested image format",
        ),
      );
    const path = request.path;
    const beforeAdmit = host.beforeAdmit;
    if (beforeAdmit !== undefined)
      yield* Effect.tryPromise({
        try: () => beforeAdmit(request.requestId),
        catch: (cause) =>
          new MediaExecutionError("generation-authorization", { cause }),
      });
    const execution: Omit<MediaExecution, "signal"> & {
      signal?: AbortSignal;
    } = {
      embedPrompt: request.embedPrompt,
      operation: host.operations.getByName(`media:${request.requestId}`),
      actorUserId: host.scope.actorId,
      coordinates: {
        namespace: host.scope.namespace,
        owner: host.scope.owner,
      },
      requestId: request.requestId,
      catalogue,
      request: {
        ...settings,
        computerId: host.scope.destinationId,
        path,
        outputFormat: request.outputFormat,
      },
      metering: host.metering,
      destination: {
        authorize: () => host.destination.authorize(path),
        write: (bytes) => host.destination.write(path, bytes),
        remove: (sha256) => host.destination.remove(path, { sha256 }),
      },
      generation: {
        prepare: async () => {
          let dispatchSettings = settings;
          if (
            settings.voice !== undefined &&
            voiceRefSchema.safeParse(settings.voice).success
          ) {
            const voices = host.voices;
            const voiceRef = settings.voice;
            if (voices === undefined)
              throw new VoiceResolutionError({
                kind: "refused",
                code: "VOICE_UNAVAILABLE",
                message:
                  "Saved character voices are unavailable on this media host.",
              });
            // The native voice object also owns lifecycle state: roster it before any RPC can open it.
            try {
              await host.beforeAdmit?.(
                voiceLibraryRequestId(host.scope.namespace),
              );
            } catch (cause) {
              throw new MediaExecutionError("generation-authorization", {
                cause,
              });
            }
            const resolved = await callVoice(
              () => voices.voicesResolve(voiceRef),
              (wire) => voiceResolveReplySchema.parse(wire),
            );
            if (resolved.kind === "refused")
              throw new VoiceResolutionError(resolved);
            dispatchSettings = validateMediaGenerationSettings(
              {
                model: settings.model,
                prompt: settings.prompt,
                voice: resolved.value,
              },
              catalogue,
            );
          }
          const references = await resolveMediaReferences(
            settings,
            {
              read: (reference, model) => {
                if (host.destination.readReference === undefined)
                  throw new MediaSettingsError(
                    "unavailable",
                    "reference images are unavailable",
                  );
                return host.destination.readReference(reference, model);
              },
            },
            catalogue,
          );
          const audioReferences = await resolveMediaAudioReferences(
            settings,
            {
              read: (reference) => {
                if (host.destination.readAudioReference === undefined)
                  throw new MediaSettingsError(
                    "unavailable",
                    "audio references are unavailable",
                  );
                return host.destination.readAudioReference(reference);
              },
            },
            catalogue,
          );
          const costMilliunits = estimator(settings, references);
          // Reference preparation may suspend. This final authority check is
          // the new-generation admission cutoff, before durable dispatch.
          try {
            await host.authorizeGeneration?.();
          } catch (cause) {
            throw new MediaExecutionError("generation-authorization", {
              cause,
            });
          }
          return {
            settings: dispatchSettings,
            costMilliunits,
            references,
            audioReferences,
            run: async (runSignal?: AbortSignal) => {
              const result = await host.provider(
                dispatchSettings,
                references,
                runSignal,
                request.outputFormat,
                audioReferences,
              );
              if (!("bytes" in result))
                throw new MediaExecutionError("normalization", {
                  outputCode: "VIDEO_RESULT_ENVELOPE",
                });
              return result;
            },
          };
        },
      },
    };
    if (signal !== undefined) execution.signal = signal;
    const outcome = yield* executeMediaOperation(execution);
    if (outcome.kind === "conflict") return { kind: "conflict" as const };
    if (
      outcome.kind === "accepted" ||
      (outcome.kind === "pending" &&
        getMediaModel(settings.model, catalogue)?.kind !== "image")
    )
      // A video generation runs in the background; retry this request id.
      return {
        kind: "pending" as const,
        background: true,
        retryAfterSeconds: 5,
        delivery: "delivery" in outcome ? outcome.delivery : undefined,
      };
    if (outcome.kind === "pending")
      return {
        kind: "pending" as const,
        background: false,
        retryAfterSeconds: 5,
      };
    if (outcome.kind === "interrupted") return { kind: "interrupted" as const };
    if (outcome.kind !== "succeeded") return { kind: "unavailable" as const };
    return {
      kind: "succeeded" as const,
      bytes: outcome.bytes,
      costMilliunits: outcome.costMilliunits,
      path,
      format: mediaResultSchema.shape.format.parse(outcome.format),
      model: settings.model,
      height: settings.height,
      width: settings.width,
    };
  });
}
