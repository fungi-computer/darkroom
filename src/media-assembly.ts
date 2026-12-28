import * as Effect from "effect/Effect";
import * as z from "zod";
import { mediaRequestIdSchema } from "@fungi.computer/agar/media-request-id";
import {
  mediaAssemblyMetadataSchema,
  mediaAssemblyRecipeSchema,
  mediaAssemblyResultSchema,
  MAX_ASSEMBLED_MEDIA_BYTES,
  type MediaAssemblyMetadata,
} from "./media-assembly-contract.js";
import { voiceRefSchema } from "./voice-identity.js";
import { mediaPathSchema } from "./media-path.js";
import { executeMediaOperation } from "./media-operation.js";
import { MediaExecutionError } from "./execution-error.js";
import { MediaSettingsError, getMediaModel } from "./index.js";
import type { MediaExecution } from "./media-operation-contract.js";
import type { MediaRetained } from "./media-operation-owner.js";
import type { MediaServiceHost, MediaGenerationOutcome } from "./server.js";

/** A local composition over immutable retained operation identities. */
export const mediaAssemblyRequestSchema = z.strictObject({
  /** Canonical retry identity captured before composition. */
  requestId: mediaRequestIdSchema,
  /** Fixed output path admitted by the host. */
  path: mediaPathSchema,
  /** Recipe over completed operations in this owner and Computer. */
  assembly: mediaAssemblyRecipeSchema,
});
/** Validated local composition and its fixed destination. */
export type MediaAssemblyRequest = z.output<typeof mediaAssemblyRequestSchema>;
/** The same durable decisions as generation, with composition facts on success. */
export type MediaAssemblyOutcome =
  | Exclude<
      MediaGenerationOutcome,
      {
        /** Generation-only success and polling facts are replaced by composition facts. */
        kind: "succeeded" | "pending";
      }
    >
  | Readonly<{
      /** Local composition still owns its lease. */
      kind: "pending";
      /** Delay before retrying the same request. */
      retryAfterSeconds: number;
    }>
  | (z.output<typeof mediaAssemblyResultSchema> & {
      /** The output and composition facts are saved. */
      kind: "succeeded";
    });

/** A custom host must supply a current source-read authority check before it can compose files. */
export class MediaAssemblyUnavailableError extends Error {
  constructor() {
    super("Saved-media composition is unavailable on this media host.");
    this.name = "MediaAssemblyUnavailableError";
  }
}

function checkedMetadata(
  metadata: MediaAssemblyMetadata,
): MediaAssemblyMetadata {
  const parsed = mediaAssemblyMetadataSchema.safeParse(metadata);
  if (!parsed.success)
    throw new MediaSettingsError(
      "too_large",
      "Composition must fit the saved-media limits: 1200 seconds, 40 line timings and 40 voices, with valid recorded video facts.",
    );
  return parsed.data;
}

type Source = Readonly<{
  bytes: Uint8Array;
  retained: MediaRetained;
  format: string;
}>;
async function sourceRecord(
  host: MediaServiceHost,
  requestId: string,
): Promise<MediaRetained> {
  const operation = host.operations.getByName(`media:${requestId}`);
  const retained = await operation.retained(host.scope.namespace, requestId);
  if (
    retained?.owner !== host.scope.owner ||
    retained.computerId !== host.scope.destinationId ||
    !["succeeded", "written"].includes(retained.state) ||
    retained.output === null
  )
    throw new MediaSettingsError(
      "unavailable",
      "Choose a completed print from this App on the selected Computer.",
    );
  return retained;
}
async function readSource(
  host: MediaServiceHost,
  retained: MediaRetained,
): Promise<Source> {
  const authorize = host.destination.authorizeSourceRead;
  if (!authorize) throw new MediaAssemblyUnavailableError();
  if (!(await authorize(retained.destinationPath)))
    throw new MediaSettingsError(
      "unavailable",
      "The saved media source is missing. Choose another print.",
    );
  const operation = host.operations.getByName(`media:${retained.requestId}`);
  const output = await operation.readRetained(
    host.scope.namespace,
    retained.requestId,
  );
  if (!output)
    throw new MediaSettingsError(
      "unavailable",
      "This saved source was erased. Choose another print.",
    );
  return { bytes: output.bytes, format: output.format, retained };
}
function speechVoices(
  source: Source,
  host: MediaServiceHost,
): readonly MediaAssemblyMetadata["voices"][number][] {
  if (source.format !== "mp3")
    throw new MediaSettingsError(
      "unsupported_type",
      "Choose an MP3 speech or dialogue print.",
    );
  if (source.retained.assembly?.kind === "dialogue")
    return source.retained.assembly.voices;
  const generation = source.retained.generation;
  if (
    !generation ||
    getMediaModel(generation.model, host.catalogue)?.audio?.mode !== "speech"
  )
    throw new MediaSettingsError(
      "invalid_settings",
      "Choose speech or dialogue; music is not a character voice.",
    );
  return generation.voice === undefined
    ? []
    : [voiceRefSchema.parse(generation.voice)];
}

/** Reuse admission, exact replay, retained output, destination writes and erasure; local composition has no provider meter. */
export function runMediaAssembly(
  host: MediaServiceHost,
  request: MediaAssemblyRequest,
  signal?: AbortSignal,
): Effect.Effect<
  MediaAssemblyOutcome,
  MediaExecutionError | MediaSettingsError
> {
  return Effect.gen(function* () {
    const parsed = mediaAssemblyRequestSchema.safeParse(request);
    if (!parsed.success)
      return yield* Effect.fail(
        new MediaSettingsError(
          "invalid_settings",
          "The saved-media recipe or destination is invalid.",
        ),
      );
    const input = parsed.data;
    if (!host.destination.authorizeSourceRead)
      return yield* Effect.fail(
        new MediaExecutionError("generation-authorization", {
          cause: new MediaAssemblyUnavailableError(),
        }),
      );
    yield* Effect.tryPromise({
      try: async () => {
        await host.beforeAdmit?.(input.requestId);
      },
      catch: (cause) =>
        new MediaExecutionError("generation-authorization", { cause }),
    });
    const execution: Omit<MediaExecution, "signal"> & { signal?: AbortSignal } =
      {
        operation: host.operations.getByName(`media:${input.requestId}`),
        actorUserId: host.scope.actorId,
        coordinates: {
          namespace: host.scope.namespace,
          owner: host.scope.owner,
        },
        requestId: input.requestId,
        request: {
          computerId: host.scope.destinationId,
          path: input.path,
          assembly: input.assembly,
        },
        metering: "unmetered",
        destination: {
          authorize: () => host.destination.authorize(input.path),
          write: (bytes) => host.destination.write(input.path, bytes),
          remove: (sha256) => host.destination.remove(input.path, { sha256 }),
        },
        generation: {
          prepare: async () => {
            await host.authorizeGeneration?.();
            signal?.throwIfAborted();
            const recipe = input.assembly;
            const ids =
              recipe.kind === "dialogue"
                ? recipe.sources
                : [recipe.video, recipe.audio];
            const retainedSources: MediaRetained[] = [];
            let size = 0;
            for (const id of ids) {
              const retained = await sourceRecord(host, id);
              size += retained.output?.bytes ?? 0;
              if (size > MAX_ASSEMBLED_MEDIA_BYTES)
                throw new MediaSettingsError(
                  "too_large",
                  "The selected sources exceed the 32 MB composition limit.",
                );
              retainedSources.push(retained);
              signal?.throwIfAborted();
            }
            const sources: Source[] = [];
            for (const retained of retainedSources) {
              sources.push(await readSource(host, retained));
              signal?.throwIfAborted();
            }
            // Current source authority was checked through the host's ordinary file-read door.
            await host.authorizeGeneration?.();
            const voices: MediaAssemblyMetadata["voices"] = [];
            if (recipe.kind === "dialogue") {
              for (const source of sources)
                voices.push(...speechVoices(source, host));
            } else {
              const voice = sources[1];
              if (!voice)
                throw new MediaSettingsError(
                  "invalid_settings",
                  "Choose a speech print for this clip.",
                );
              voices.push(...speechVoices(voice, host));
            }
            return {
              costMilliunits: 0,
              references: [],
              audioReferences: [],
              run: async (runSignal?: AbortSignal) => {
                runSignal?.throwIfAborted();
                const {
                  joinDialogueAudio,
                  layVoiceUnderVideo,
                  MediaAssemblyError,
                } = await import("./audio-assembly.js");
                try {
                  if (recipe.kind === "dialogue") {
                    const { encodedSilence } =
                      await import("./encoded-silence.js");
                    const joined = await joinDialogueAudio(
                      sources.map((source) => source.bytes),
                      recipe.gapMs,
                      encodedSilence(),
                    );
                    const assembly: MediaAssemblyMetadata = {
                      kind: "dialogue",
                      durationSeconds: joined.durationSeconds,
                      timings: [...joined.timings],
                      voices: [...new Set(voices)],
                    };
                    return {
                      bytes: joined.bytes,
                      format: "mp3",
                      assembly: checkedMetadata(assembly),
                    };
                  }
                  const video = sources[0];
                  const audio = sources[1];
                  if (!video || !audio || video.format !== "mp4")
                    throw new MediaSettingsError(
                      "invalid_settings",
                      "Choose a generated MP4 clip and its speech track.",
                    );
                  const original = video.retained.generation;
                  const composed = video.retained.assembly;
                  const facts =
                    composed?.kind === "video-voice"
                      ? composed.video
                      : original;
                  if (
                    facts?.width === undefined ||
                    facts.height === undefined ||
                    getMediaModel(facts.model, host.catalogue)?.kind !== "video"
                  )
                    throw new MediaSettingsError(
                      "unavailable",
                      "This source has no recorded video generation.",
                    );
                  const joined = await layVoiceUnderVideo(
                    video.bytes,
                    audio.bytes,
                  );
                  const assembly: MediaAssemblyMetadata = {
                    kind: "video-voice",
                    durationSeconds: joined.durationSeconds,
                    timings: audio.retained.assembly?.timings ?? [],
                    voices: [...new Set(voices)],
                    video: {
                      model: facts.model,
                      prompt: facts.prompt,
                      width: facts.width,
                      height: facts.height,
                    },
                  };
                  return {
                    bytes: joined.bytes,
                    format: "mp4",
                    assembly: checkedMetadata(assembly),
                  };
                } catch (cause) {
                  if (cause instanceof MediaSettingsError)
                    throw new MediaExecutionError("estimate", { cause });
                  if (cause instanceof MediaAssemblyError)
                    throw new MediaExecutionError("estimate", {
                      cause: new MediaSettingsError(
                        "invalid_settings",
                        cause.message,
                      ),
                    });
                  throw new MediaExecutionError("operation", { cause });
                }
              },
            };
          },
        },
      };
    if (signal !== undefined) execution.signal = signal;
    const result = yield* executeMediaOperation(execution);
    if (result.kind !== "succeeded") {
      if (result.kind === "pending" || result.kind === "accepted")
        return { kind: "pending", retryAfterSeconds: 1 };
      if (result.kind === "unavailable") return { kind: "unavailable" };
      return { kind: result.kind };
    }
    const saved = mediaAssemblyResultSchema.safeParse({
      bytes: result.bytes,
      format: result.format,
      costMilliunits: 0,
      path: input.path,
      assembly: result.assembly,
    });
    if (!saved.success)
      return yield* Effect.fail(
        new MediaExecutionError("operation", { cause: saved.error }),
      );
    return { kind: "succeeded", ...saved.data };
  });
}
