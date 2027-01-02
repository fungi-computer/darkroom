export {
  videoConditioningUsage,
  type MediaVideoInputQuote,
} from "./guide-video.js";
export { readGuideVideoReference } from "./guide-video-file.js";
import { videoOutputFailureMessage } from "./delivered-video.js";
import {
  runMediaAssembly,
  mediaAssemblyRequestSchema,
  MediaAssemblyUnavailableError,
  type MediaAssemblyOutcome,
} from "./media-assembly.js";
import { mediaAssemblyResultSchema } from "./media-assembly-contract.js";
import { mediaRequestIdSchema } from "@fungi.computer/agar/media-request-id";
import { DailyMediaMeterError } from "./daily-media-meter.js";
export {
  VoiceOperations,
  VoiceError,
  voiceReply,
  voiceRefusalSchema,
  voiceSchema,
  voiceRefSchema,
  voiceStoreName,
  voiceLibraryRequestId,
  openVoiceLibrary,
  type Voice,
  type VoicePort,
  type VoiceReply,
  type VoiceStorage,
} from "./voice-operations.js";
import {
  mediaPendingSchema,
  videoInputRefusalMessage,
} from "./media-binding.js";
export { estimateMediaModel } from "./cloudflare/provider.js";
export { publicPictureCopy } from "./provenance.js";
export {
  mediaPendingSchema,
  mediaBindingCallSchema,
  mediaBindingGenerationSchema,
  mediaImageBindingInputSchema,
  mediaVideoBindingInputSchema,
  parseMediaBindingCall,
  mediaBindingRequest,
  mediaAssemblyBindingRequest,
  mediaBindingServiceResponse,
  mediaVoiceBindingRequest,
  readMediaBindingReply,
  type MediaBindingCall,
  type MediaBindingGeneration,
  type MediaBindingRequest,
  type MediaVoiceBindingCall,
} from "./media-binding.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  callVoice,
  VoiceResolutionError,
  voiceRefusalPolicy,
  voiceLibraryRequestId,
  voiceListReplySchema,
  voiceKeepReplySchema,
  voicePresetSelectionSchema,
  type VoicePort,
} from "./voice-operations.js";
import { withBillingUnit } from "./model-catalog.js";
import { z } from "zod";
import { AppError, describeAppError } from "@fungi.computer/agar/errors";
import type { AppFailureReason } from "@fungi.computer/agar/failure";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { mediaPathSchema } from "./media-path.js";
import type {
  MediaErasure,
  MediaRetained,
  MediaRetainedBytes,
} from "./media-operation-owner.js";
export type { MediaErasure, MediaRetained, MediaRetainedBytes };
export {
  mediaWrittenDigest,
  removeMediaIfWritten,
  type MediaRemoval,
} from "./media-written.js";
import type { MediaRemoval } from "./media-written.js";
import { runMediaGeneration } from "./media-generation.js";
import { quoteMediaGeneration } from "./media-quote.js";
import {
  validateMediaGenerationSettings,
  listMediaModels,
  getMediaModel,
  mediaGenerationSettingsSchema,
  mediaRequestedImageFormatSchema,
  MediaSettingsError,
  type MediaCatalogue,
  type MediaCatalogueModel,
  type MediaProvider,
  type MediaReference,
  type MediaReferenceBytes,
} from "./index.js";
import {
  failedVideoCharge,
  mediaResultSchema,
  type MediaExecution,
  type MediaMetering,
} from "./media-operation-contract.js";
import {
  MediaOutputFormatMismatch,
  MediaBillingRefusal,
  MediaExecutionError,
  MediaSafetyFilterRefusal,
  type MediaBillingRefusalCode,
} from "./execution-error.js";

export {
  createDailyMediaMetering,
  DailyMediaMeter,
  type DailyMediaMeterPort,
  type DailyMediaMeterStorage,
} from "./daily-media-meter.js";
export {
  MediaBillingRefusal,
  MediaExecutionError,
  type MediaBillingRefusalCode,
  type MediaFailureStage,
  type MediaExecutionErrorOptions,
} from "./execution-error.js";
export {
  readHostReference,
  referenceFilename,
  type HostReferenceSource,
} from "./reference-read.js";
export { mediaUnits, type MediaUnits } from "./gateway-models.js";
export { quoteMediaGeneration, type MediaQuote } from "./media-quote.js";
export type {
  MediaMetering,
  MediaOperation,
} from "./media-operation-contract.js";
export {
  MediaOperationOwner,
  mediaOperationDestinationSchema,
  mediaOperationCoordinatesSchema,
  mediaOperationStateSchema,
  mediaImageSchema,
  mediaOperationResultSchema,
} from "./media-operation-owner.js";
export type {
  MediaOperationCoordinates,
  MediaOperationRequest,
  MediaGenerationOperationRequest,
  MediaAssemblyOperationRequest,
  MediaOperationProjection,
  MediaOperationDecision,
  MediaOperationErased,
  MediaOperationState,
  MediaOperationResult,
  MediaOperationEnvironment,
  MediaOperationHooks,
  MediaImage,
  MediaErasurePreflight,
  MediaErasureReadback,
  MediaErasePolicy,
  MediaRetentionResult,
} from "./media-operation-owner.js";
export type {
  MediaOperationContext,
  MediaOperationStorage,
  MediaErasureMarker,
  MediaOperationBucket,
  MediaOperationObject,
} from "./media-operation-storage.js";

/** Decode relative service generation input. Identity comes from the host. */
export const mediaRequestSchema = z.strictObject({
  /** Fixed destination or reference file path. */
  path: mediaPathSchema,
  /** Requested model, dimensions, prompt and references. */
  settings: mediaGenerationSettingsSchema,
  /** Optional verified image encoding pin. */
  outputFormat: mediaRequestedImageFormatSchema.optional(),
});
/** A price request: the exact settings, no destination or request id. */
const mediaQuoteRequestSchema = z.strictObject({
  settings: mediaGenerationSettingsSchema,
});
export {
  failedVideoCharge,
  mediaResultSchema,
} from "./media-operation-contract.js";
export {
  runMediaAssembly,
  mediaAssemblyRequestSchema,
  type MediaAssemblyOutcome,
  type MediaAssemblyRequest,
} from "./media-assembly.js";
export {
  mediaAssemblyRecipeSchema,
  type MediaAssemblyRecipe,
  mediaAssemblyMetadataSchema,
  mediaAssemblyBindingInputSchema,
  mediaAssemblyResultSchema,
  appMediaAssemblyResultSchema,
  type MediaAssemblyMetadata,
} from "./media-assembly-contract.js";

async function readJsonBody(request: Request): Promise<
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "parsed";
      value: unknown;
    }>
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "invalid";
    }>
> {
  try {
    const value: unknown = await request.json();
    return {
      kind: "parsed",
      value,
    };
  } catch {
    return {
      kind: "invalid",
    };
  }
}

/** A background (video) generation in progress; retry the same request id. */

/** Identity supplied by the admitting host, never selected by a request body. */
export type MediaScope = Readonly<{
  /** Host-admitted actor identity. */
  actorId: string;
  /** Host-owned isolation namespace. */
  namespace: string;
  /** Host-owned application or actor within the namespace. */
  owner: string;
  /** Host-admitted destination identity. */
  destinationId: string;
}>;

/** Customer-visible refusal text owned by a metered host. */
export type MediaRefusalMessages = Readonly<
  Partial<Record<MediaBillingRefusalCode, string>>
>;

/** Host authority, durable operations, provider, metering and destination access. */
export type MediaServiceHost = Readonly<{
  /** The host-selected Team voice object; omitted by custom providers without saved voices. */
  voices?: VoicePort;
  /** Identity admitted by the host before service construction. */
  scope: MediaScope;
  /** Resolve durable operations by their service-selected name. */
  operations: {
    /** Resolve the service-selected operation name to its local or RPC owner. */
    getByName(name: string): MediaExecution["operation"];
  };
  /** The provider call for every generation (Workers AI, or the Hub's edge on celld). */
  provider: MediaProvider;
  /** Host-owned address roster, committed before the operation can create storage. */
  beforeAdmit?: ((requestId: string) => Promise<void>) | undefined;
  /** Recheck the host's generation authority only before a new dispatch.
   * Retained output still uses destination authorization when saving. */
  authorizeGeneration?: () => Promise<void>;
  /** Live host authority; omitted restricts stops to their original actor. */
  mayManageTeam?: (() => Promise<boolean>) | undefined;
  /** Authorize and save generated bytes, and optionally read references. */
  destination: Readonly<{
    /** Check host permission before writing or dispatching generation. */
    authorize: (path: string) => Promise<void>;
    /** Save exact generated bytes to the admitted destination. */
    write: (path: string, bytes: Uint8Array) => Promise<void>;
    /**
     * Delete the file written at `path`, only while it still holds the bytes
     * with this SHA-256, so a path reused for something else is never lost.
     * Use `removeMediaIfWritten` to do the compare. Report what happened;
     * "kept" means this destination cannot delete files.
     */
    remove: (
      path: string,
      written: Readonly<{
        /** SHA-256 of the bytes written. */ sha256: string;
      }>,
    ) => Promise<MediaRemoval>;
    /** Authorize and fit one selected reference image for the catalog model. */
    readReference?: (
      reference: MediaReference,
      model: string,
    ) => Promise<MediaReferenceBytes>;
    /** Recheck current read authority; false means the recorded source file is absent. */
    authorizeSourceRead?: (path: string) => Promise<boolean>;
    /** Authorize and read the raw bytes of one reference audio clip. */
    readAudioReference?: (reference: MediaReference) => Promise<Uint8Array>;
  }>;
  /**
   * Opt every `/generate` request into embedding its prompt in the saved
   * image's XMP metadata. Omitted keeps the prompt private.
   */
  embedPrompt?: boolean | undefined;
  /** Owner-facing configuration instructions; omitted uses public hosted-service copy. */
  gatewayUnavailableHelp?: string;
  /**
   * The owner's own account is billed for every model run, so nothing here may
   * say they weren't charged once a model has run.
   */
  ownerPaysModel?: boolean;
  /** Translate host authority failures; undefined uses the shared Media failure. */
  onFailure?: (error: MediaExecutionError) => Response | undefined;
}> &
  (
    | Readonly<{
        /** Omitted: the Fungi gateway provider's own catalogue and quote. */
        catalogue?: undefined;
        /** Omitted with the catalogue: the gateway's own quote. */
        estimate?: undefined;
      }>
    | Readonly<{
        /**
         * The injected `provider`'s own model list, decoded with
         * `parseMediaCatalogue`. Requests are validated against it, never
         * against the Fungi gateway's.
         */
        catalogue: MediaCatalogue;
        /** Provider cost of validated settings in milliunits; owned by the custom provider. */
        estimate: (
          settings: Parameters<MediaProvider>[0],
          references: readonly MediaReferenceBytes[],
        ) => number;
      }>
  ) &
  (
    | Readonly<{
        /** The host pays its own provider directly. */
        metering: "unmetered";
        /** Unmetered hosts do not have billing refusal policy. */
        refusalMessages?: never;
      }>
    | Readonly<{
        /** Idempotent admission and settlement owned by the host. */
        metering: MediaMetering;
        /** Customer copy for each definitive billing refusal. */
        refusalMessages: MediaRefusalMessages;
      }>
  );

const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

/** The host's own media failures, each stated by a closed reason. */
type StatedMediaReason = Extract<
  AppFailureReason,
  | "media_composition_unavailable"
  | "media_format_mismatch"
  | "media_permission_unchecked"
  | "media_save_failed"
  | "media_estimate_failed"
  | "media_spending_unchecked"
  | "media_spending_unrecorded"
  | "media_billing_unavailable"
  | "media_output_unusable"
  | "media_output_uncharged"
  | "media_output_unretained"
  | "media_operation_unresolved"
  | "media_in_progress"
  | "media_interrupted"
>;

/** A media failure the host states: its words come from the reason. */
function statedFailure(
  reason: StatedMediaReason,
  stage: string,
  retryable: boolean,
  status: number,
  provider?: MediaExecutionError["provider"],
): Response {
  const code =
    reason === "media_composition_unavailable"
      ? "HOST_UNSUPPORTED"
      : "HOST_FAILURE";
  return Response.json(
    {
      error: describeAppError(new AppError(reason, { code, retryable, reason }))
        .message,
      stage,
      code,
      retryable,
      reason,
      provider,
    },
    { status, headers },
  );
}

const billingRefusalWire = {
  insufficient_credits: { code: "INSUFFICIENT_CREDIT", status: 402 },
  credit_on_hold: { code: "HOST_FAILURE", status: 409 },
  denied: { code: "CAPABILITY_DENIED", status: 403 },
  daily_limit_reached: { code: "DAILY_LIMIT_REACHED", status: 429 },
} as const satisfies Record<
  MediaBillingRefusalCode,
  { code: string; status: number }
>;

function unavailableMediaSubject(
  model: MediaCatalogueModel | undefined,
): string {
  if (model?.kind === "image") return "Images are";
  if (model?.kind === "video") return "Video is";
  if (model?.kind === "audio")
    return model.audio?.mode === "speech" ? "Speech is" : "Music is";
  return "Media generation is";
}

function failure(
  error: MediaExecutionError | MediaSettingsError,
  refusalMessages?: MediaRefusalMessages,
  gatewayUnavailableHelp = "This is on our side.",
  model?: MediaCatalogueModel,
  ownerPaysModel = false,
): Response {
  if (error instanceof MediaExecutionError && error.outputCode !== undefined)
    return Response.json(
      {
        error: `${videoOutputFailureMessage[error.outputCode]}${
          !ownerPaysModel && error.customerCharge === "none"
            ? " You were not charged."
            : " Billing could not yet confirm whether you were charged."
        } You can make it again.`,
        stage: error.stage,
        code: "HOST_FAILURE",
        outputCode: error.outputCode,
        provider: error.provider,
        retryable: false,
      },
      { status: 503, headers },
    );
  /** A model ran and the customer is proven to owe nothing for it. */
  const uncharged =
    !ownerPaysModel &&
    error instanceof MediaExecutionError &&
    error.customerCharge === "none";
  if (
    error instanceof MediaExecutionError &&
    error.cause instanceof MediaAssemblyUnavailableError
  )
    return statedFailure(
      "media_composition_unavailable",
      error.stage,
      false,
      503,
    );
  if (
    error instanceof MediaExecutionError &&
    error.cause instanceof VoiceResolutionError
  ) {
    const refusal = error.cause.refusal;
    const policy = voiceRefusalPolicy(refusal);
    return Response.json(
      {
        error: refusal.message,
        stage: error.stage,
        code: policy.code,
        retryable: policy.retryable,
      },
      { status: policy.status, headers },
    );
  }
  if (error instanceof MediaSafetyFilterRefusal) {
    const reason = uncharged
      ? "media_refused_uncharged"
      : "media_refused_maybe_charged";
    return Response.json(
      {
        error: describeAppError(
          new AppError(reason, {
            code: "SAFETY_FILTER_REFUSED",
            retryable: false,
            reason,
          }),
        ).message,
        stage: "provider",
        code: "SAFETY_FILTER_REFUSED",
        retryable: false,
        provider: error.provider,
        reason,
      },
      { status: 400, headers },
    );
  }
  if (
    error instanceof MediaExecutionError &&
    error.cause instanceof MediaOutputFormatMismatch
  )
    return statedFailure(
      uncharged ? "media_format_mismatch" : "media_output_unusable",
      error.stage,
      false,
      503,
    );
  if (
    error instanceof MediaExecutionError &&
    error.stage === "billing" &&
    error.cause instanceof MediaBillingRefusal
  ) {
    return Response.json(
      {
        error:
          error.cause.says ??
          refusalMessages?.[error.cause.code] ??
          "Media generation was refused by the host.",
        stage: "billing",
        code: billingRefusalWire[error.cause.code].code,
        retryable: false,
      },
      {
        status: billingRefusalWire[error.cause.code].status,
        headers,
      },
    );
  }
  if (
    error instanceof MediaSettingsError ||
    (error.stage === "estimate" && error.cause instanceof MediaSettingsError)
  )
    return Response.json(
      {
        error:
          error instanceof MediaSettingsError
            ? error.message
            : error.cause instanceof MediaSettingsError
              ? error.cause.message
              : "Invalid generation settings.",
        stage: "settings",
        code: "INVALID_ARGUMENT",
        retryable: false,
      },
      {
        status: 400,
        headers,
      },
    );
  if (error.stage === "provider") {
    const invalidVideoInput =
      model?.kind === "video" &&
      error.provider !== undefined &&
      "reason" in error.provider &&
      error.provider.reason === "invalid_input";
    const code = uncharged
      ? "MEDIA_PROVIDER_FAILURE_UNCHARGED"
      : "MEDIA_PROVIDER_FAILURE";
    return Response.json(
      {
        error: invalidVideoInput
          ? `${videoInputRefusalMessage}${uncharged ? " You were not charged." : ""}`
          : error.provider !== undefined &&
              "reason" in error.provider &&
              error.provider.reason === "gateway_not_configured"
            ? `${unavailableMediaSubject(model)} not available right now. ${gatewayUnavailableHelp}`
            : describeAppError(
                new AppError(error.message, { code, retryable: false }),
              ).message,
        stage: error.stage,
        code,
        retryable: false,
        provider: error.provider,
      },
      { status: invalidVideoInput ? 400 : 503, headers },
    );
  }
  const reasons = {
    "generation-authorization": "media_permission_unchecked",
    "destination-authorization": "media_permission_unchecked",
    "destination-write": "media_save_failed",
    estimate: "media_estimate_failed",
    billing:
      error.cause instanceof DailyMediaMeterError
        ? error.cause.operation === "admit"
          ? "media_spending_unchecked"
          : "media_spending_unrecorded"
        : "media_billing_unavailable",
    normalization: "media_output_unusable",
    artifact: "media_output_unretained",
    operation: "media_operation_unresolved",
  } as const satisfies Record<typeof error.stage, StatedMediaReason>;
  return statedFailure(
    error.stage === "normalization" && uncharged
      ? "media_output_uncharged"
      : reasons[error.stage],
    error.stage,
    error.stage !== "normalization",
    503,
    error instanceof MediaExecutionError ? error.provider : undefined,
  );
}

/** One Media generation request, already carrying its idempotency key. */
export type MediaGenerationRequest = Readonly<{
  /** Stable request identity reused for retries. */
  requestId: string;
  /** Fixed destination path for this operation. */
  path: string;
  /** Model settings validated before admission. */
  settings: Parameters<typeof validateMediaGenerationSettings>[0];
  /** Optional verified image format pin. */
  outputFormat?: z.output<typeof mediaRequestSchema>["outputFormat"];
  /**
   * Publish the prompt in the saved image's XMP metadata (`fungi:prompt`).
   * Omitted or false keeps it out: a host must opt in for each generation.
   */
  embedPrompt?: boolean | undefined;
}>;

/** The typed result of one generation, shared by the Hono route and the Agent path. */
export type MediaGenerationOutcome =
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "succeeded";
      /** Fixed destination or reference file path. */
      path: string;
      /** Output byte length. */
      bytes: number;
      /** Admitted price in milliunits, where 1 cent is 1,000 milliunits. */
      costMilliunits: number;
      /** Actual output encoding. */
      format: "png" | "jpeg" | "gif" | "webp" | "mp4" | "mp3";
      /** Requested image height or nominal video selector; absent for audio. */
      height?: number | undefined;
      /** Provider catalog model identifier. */
      model: string;
      /** Requested image width or nominal video selector; absent for audio. */
      width?: number | undefined;
    }>
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "pending";
      /** Whether generation is running through the durable alarm. */
      background: boolean;
      /** Delay before retrying the same request, in seconds. */
      retryAfterSeconds: number;
      /** Supplier finished; only pickup remains, under the same request. */
      delivery?: "bringing-home" | undefined;
    }>
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "conflict";
    }>
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "interrupted";
    }>
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "unavailable";
    }>;

/** Generate through the Effect core with a Promise boundary preserving typed domain failures. */
export async function generateMedia(
  host: MediaServiceHost,
  request: MediaGenerationRequest,
  signal?: AbortSignal,
): Promise<MediaGenerationOutcome> {
  const result = await Effect.runPromise(
    Effect.result(runMediaGeneration(host, request, signal)),
  );
  return Result.getOrThrowWith(result, (error) => error);
}

/**
 * What one generation still retains, by its request id: where its file goes,
 * and the exact provider bytes held for recovery, including bytes a crash left
 * unrecorded. Null once erased. Refuses another namespace.
 */
export function retainedMedia(
  host: Pick<MediaServiceHost, "operations" | "scope">,
  requestId: string,
): Promise<MediaRetained | null> {
  return Promise.resolve(
    host.operations
      .getByName(`media:${requestId}`)
      .retained(host.scope.namespace, requestId),
  );
}

/**
 * Read back the exact provider bytes a generation retained, before any
 * provenance, so a host can re-save a result whose destination write was lost.
 * Null when erased or nothing was retained. Refuses another namespace.
 */
export function readRetainedMedia(
  host: Pick<MediaServiceHost, "operations" | "scope">,
  requestId: string,
): Promise<MediaRetainedBytes | null> {
  return Promise.resolve(
    host.operations
      .getByName(`media:${requestId}`)
      .readRetained(host.scope.namespace, requestId),
  );
}

/** Erasure of one generation, with what happened to its destination file. */
export type MediaOperationErasure = MediaErasure &
  Readonly<{
    /**
     * What the destination did with the file this operation wrote: null when
     * none was ever begun. "not-ours" means the path now holds other bytes and
     * was left alone.
     */
    destinationFile: MediaRemoval | null;
  }>;

/**
 * Erase everything a generation retained or could still write: its retained
 * output, reference copies, storage and the destination file (only while it
 * still holds what this operation wrote). Works mid generation: the operation
 * refuses later writes, deletes anything that lands, and reports abandoned
 * work as stopped to the host's metering owner. That owner resolves any
 * verified supplier usage. Call again until `clear` is true; the destination
 * facts are kept for that retry.
 */
export async function eraseMediaOperation(
  host: Pick<
    MediaServiceHost,
    "operations" | "scope" | "destination" | "metering"
  >,
  requestId: string,
): Promise<MediaOperationErasure> {
  const operationId = `media:${requestId}`;
  const erased = await host.operations
    .getByName(operationId)
    .erase(host.scope.namespace, requestId);
  if (erased.abandonedGeneration && host.metering !== "unmetered")
    await host.metering.settle({ operationId, units: 0, cancelled: true });
  const destinationFile =
    erased.destinationPath === null || erased.writtenSha256 === null
      ? null
      : await host.destination.remove(erased.destinationPath, {
          sha256: erased.writtenSha256,
        });
  return { ...erased, destinationFile };
}

function outcomeResponse(
  outcome: MediaGenerationOutcome | MediaAssemblyOutcome,
): Response {
  if (outcome.kind === "conflict")
    return Response.json(
      {
        error: "This request ID already belongs to a different Media request.",
        stage: "operation",
        code: "INVALID_ARGUMENT",
        retryable: false,
      },
      {
        status: 409,
        headers,
      },
    );
  if (
    outcome.kind === "pending" &&
    (!("background" in outcome) || outcome.background)
  )
    // A video generation runs in the background; retry this request id.
    return Response.json(
      mediaPendingSchema.parse({
        status: "pending",
        retryAfterSeconds: outcome.retryAfterSeconds,
        delivery: "delivery" in outcome ? outcome.delivery : undefined,
      }),
      {
        status: 202,
        headers: {
          ...headers,
          "Retry-After": String(outcome.retryAfterSeconds),
        },
      },
    );
  if (outcome.kind === "pending")
    return statedFailure("media_in_progress", "operation", true, 409);
  if (outcome.kind === "interrupted" || outcome.kind === "unavailable")
    return statedFailure("media_interrupted", "operation", false, 503);
  if ("assembly" in outcome)
    return Response.json(
      mediaAssemblyResultSchema.parse({
        bytes: outcome.bytes,
        format: outcome.format,
        costMilliunits: outcome.costMilliunits,
        path: outcome.path,
        assembly: outcome.assembly,
      }),
      { headers },
    );
  return Response.json(
    mediaResultSchema.parse({
      bytes: outcome.bytes,
      costMilliunits: outcome.costMilliunits,
      path: outcome.path,
      format: outcome.format,
      model: outcome.model,
      height: outcome.height,
      width: outcome.width,
    }),
    { headers },
  );
}

/** Relative HTTP routes; the caller admits identity and supplies destination access. */
export function createMediaService(host: MediaServiceHost) {
  const app = new Hono();
  const voices = host.voices;
  const voiceResponse = (
    reply:
      | ReturnType<typeof voiceListReplySchema.parse>
      | ReturnType<typeof voiceKeepReplySchema.parse>,
  ) =>
    Response.json(reply, {
      status:
        reply.kind === "accepted" ? 200 : voiceRefusalPolicy(reply).status,
      headers,
    });
  if (voices === undefined) {
    app.all("/voices/*", () =>
      voiceResponse({
        kind: "refused",
        code: "VOICE_UNAVAILABLE",
        message: "Saved voices are unavailable on this media host.",
      }),
    );
  } else {
    app.use(
      "/voices/*",
      bodyLimit({
        maxSize: 4096,
        onError: () =>
          voiceResponse({
            kind: "refused",
            code: "INVALID_ARGUMENT",
            message:
              "This voice request is too large. Choose one preset voice.",
          }),
      }),
    );
    app.use("/voices/*", async (_context, next) => {
      try {
        await host.authorizeGeneration?.();
        await host.beforeAdmit?.(voiceLibraryRequestId(host.scope.namespace));
      } catch (cause) {
        const error = new MediaExecutionError("generation-authorization", {
          cause,
        });
        return host.onFailure?.(error) ?? failure(error, host.refusalMessages);
      }
      await next();
      return;
    });
    app.get("/voices/list", async () =>
      voiceResponse(
        await callVoice(
          () => voices.voicesList(),
          (wire) => voiceListReplySchema.parse(wire),
        ),
      ),
    );
    app.post("/voices/keep", async (context) => {
      const body = await readJsonBody(context.req.raw);
      const input = voicePresetSelectionSchema.safeParse(
        body.kind === "parsed" ? body.value : null,
      );
      if (!input.success)
        return voiceResponse({
          kind: "refused",
          code: "INVALID_ARGUMENT",
          message: "Choose a preset voice from the list.",
        });
      return voiceResponse(
        await callVoice(
          () =>
            voices.voicesKeep({ ...input.data, createdBy: host.scope.actorId }),
          (wire) => voiceKeepReplySchema.parse(wire),
        ),
      );
    });
  }
  app.get("/models", () =>
    Response.json(
      (host.catalogue ?? listMediaModels())
        .map(withBillingUnit)
        .map((model) =>
          host.destination.readReference !== undefined ||
          model.input.maxReferences === 0
            ? model
            : {
                ...model,
                label: `${model.label} (reference images unavailable in this App host)`,
                input: {
                  ...model.input,
                  maxReferences: 0,
                  referenceField: null,
                },
              },
        )
        .map((model) =>
          host.destination.readAudioReference !== undefined ||
          model.video?.audioReferences == null
            ? model
            : { ...model, video: { ...model.video, audioReferences: null } },
        ),
      { headers },
    ),
  );
  const hostFailure = (
    error: MediaExecutionError | MediaSettingsError,
    modelId?: string,
  ) =>
    (error instanceof MediaExecutionError
      ? host.onFailure?.(error)
      : undefined) ??
    failure(
      error,
      host.refusalMessages,
      host.gatewayUnavailableHelp,
      modelId === undefined
        ? undefined
        : getMediaModel(modelId, host.catalogue),
      host.ownerPaysModel,
    );
  app.use(
    "/assemble",
    bodyLimit({
      maxSize: 4096,
      onError: () =>
        failure(
          new MediaSettingsError(
            "too_large",
            "The saved-media recipe exceeds the request limit.",
          ),
        ),
    }),
  );
  app.post("/assemble", async (context) => {
    const body = await readJsonBody(context.req.raw);
    const input =
      body.kind === "parsed"
        ? mediaAssemblyRequestSchema
            .omit({ requestId: true })
            .safeParse(body.value)
        : undefined;
    const requestId = mediaRequestIdSchema.safeParse(
      context.req.header("X-Request-Id"),
    );
    if (!input?.success || !requestId.success)
      return failure(
        new MediaSettingsError(
          "invalid_settings",
          "The saved-media recipe or request identity is invalid.",
        ),
      );
    return Effect.runPromise(
      runMediaAssembly(
        host,
        { ...input.data, requestId: requestId.data },
        context.req.raw.signal,
      ).pipe(
        Effect.match({ onSuccess: outcomeResponse, onFailure: hostFailure }),
      ),
    );
  });
  app.post("/stop", async (context) => {
    const requestId = mediaRequestIdSchema.safeParse(
      context.req.header("X-Request-Id"),
    );
    if (!requestId.success)
      return failure(
        new MediaSettingsError("invalid_settings", "invalid request"),
      );
    try {
      const operation = host.operations.getByName(`media:${requestId.data}`);
      const kept = await operation.retained(
        host.scope.namespace,
        requestId.data,
      );
      if (kept === null) await host.beforeAdmit?.(requestId.data);
      const stopInput = {
        namespace: host.scope.namespace,
        requestId: requestId.data,
        actorId: host.scope.actorId,
        owner: host.scope.owner,
        computerId: host.scope.destinationId,
        mayManage: false,
      };
      let stopped = await operation.stop(stopInput);
      if (
        stopped.kind === "denied" &&
        stopped.reason === "actor" &&
        (await host.mayManageTeam?.())
      )
        stopped = await operation.stop({ ...stopInput, mayManage: true });
      if (stopped.kind === "denied")
        return Response.json(
          {
            error:
              stopped.reason === "scope"
                ? "This video belongs to another App or Computer."
                : "Only the person who started this video or someone who can manage the Team may stop it.",
            code: "CAPABILITY_DENIED",
            stage: "operation",
            retryable: false,
          },
          { status: 403, headers },
        );
      const video =
        kept?.generation !== null &&
        kept?.generation !== undefined &&
        getMediaModel(kept.generation.model, host.catalogue)?.kind === "video";
      if (host.metering !== "unmetered") {
        if (stopped.kind === "unsent")
          await host.metering.settle({
            operationId: `media:${requestId.data}`,
            units: 0,
          });
        else if (video && stopped.operation.state === "generating")
          await host.metering.settle({
            operationId: `media:${requestId.data}`,
            units: 0,
            cancelled: true,
          });
        else if (video && stopped.operation.state === "interrupted")
          await host.metering.settle({
            operationId: `media:${requestId.data}`,
            units: 0,
            failedVideo: failedVideoCharge(stopped.operation),
          });
      }
      return context.json(null);
    } catch (cause) {
      return hostFailure(new MediaExecutionError("operation", { cause }));
    }
  });
  app.post("/generate", async (context) => {
    const body = await readJsonBody(context.req.raw);
    const input =
      body.kind === "parsed"
        ? mediaRequestSchema.safeParse(body.value)
        : undefined;
    const requestId = mediaRequestIdSchema.safeParse(
      context.req.header("X-Request-Id"),
    );
    if (input?.success !== true || !requestId.success)
      return failure(
        new MediaSettingsError("invalid_settings", "invalid request"),
      );
    return Effect.runPromise(
      runMediaGeneration(
        host,
        {
          requestId: requestId.data,
          path: input.data.path,
          settings: input.data.settings,
          outputFormat: input.data.outputFormat,
          embedPrompt: host.embedPrompt,
        },
        context.req.raw.signal,
      ).pipe(
        Effect.match({
          onSuccess: outcomeResponse,
          onFailure: (error) => hostFailure(error, input.data.settings.model),
        }),
      ),
    );
  });
  // The provider cost of one exact request, priced by the same estimator and
  // reference reads as /generate; the host applies any billing policy.
  app.post("/quote", async (context) => {
    const body = await readJsonBody(context.req.raw);
    const input =
      body.kind === "parsed"
        ? mediaQuoteRequestSchema.safeParse(body.value)
        : undefined;
    if (input?.success !== true)
      return failure(
        new MediaSettingsError("invalid_settings", "invalid request"),
      );
    try {
      const quote = await quoteMediaGeneration(input.data.settings, {
        read: (reference, model) => {
          if (host.destination.readReference === undefined)
            throw new MediaSettingsError(
              "unavailable",
              "reference images are unavailable",
            );
          return host.destination.readReference(reference, model);
        },
      });
      return Response.json(quote, { headers });
    } catch (cause) {
      if (cause instanceof MediaSettingsError) return failure(cause);
      const error =
        cause instanceof MediaExecutionError
          ? cause
          : new MediaExecutionError("estimate", { cause });
      return host.onFailure?.(error) ?? failure(error, host.refusalMessages);
    }
  });
  return app;
}
