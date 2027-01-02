export { mediaAssemblyBindingInputSchema } from "./media-assembly-contract.js";
import {
  mediaAssemblyBindingInputSchema,
  mediaAssemblyResultSchema,
  appMediaAssemblyResultSchema,
} from "./media-assembly-contract.js";
import * as z from "zod";
import * as Schema from "effect/Schema";
import { pending } from "@fungi.computer/agar/backend-definition";
import { mediaRequestIdSchema } from "@fungi.computer/agar/media-request-id";
import { mediaLibraryPathSchema } from "@fungi.computer/agar/media-library";
import {
  getGatewayModel,
  mediaAudioSelectionSchema,
  mediaGenerationSelectionSchema,
  mediaRequestedImageFormatSchema,
  mediaGuidedVideoSelectionSchema,
  validateMediaGenerationSelection,
  validateMediaGenerationSettings,
  validateMediaVideoSelection,
  MediaSettingsError,
  readResponseBytes,
  type MediaGenerationSettings,
} from "./index.js";
import { mediaResultSchema } from "./media-operation-contract.js";
export { mediaResultSchema } from "./media-operation-contract.js";
import { mediaFailureSchema } from "./browser-failure.js";
import {
  voicePresetSelectionSchema,
  voiceListReplySchema,
  voiceKeepReplySchema,
} from "./voice-operations.js";
export {
  voiceListReplySchema,
  voiceKeepReplySchema,
  voiceRefSchema,
} from "./voice-operations.js";
import {
  appMediaBrokerFailureSchema,
  appMediaGenerationResultSchema,
  mediaModelsSchema,
} from "./app-media-contracts.js";

/** An input refusal with no supplier-identified cause must not invent one. */
export const videoInputRefusalMessage =
  "The video service did not accept this combination. Change the pictures, length or size, then try again.";

/** The App owns its folder; the host owns Computer identity and the output filename. */
const mediaBindingLibraryPathSchema = /* @__PURE__ */ z.lazy(() =>
  z
    .string()
    .refine(
      Schema.is(mediaLibraryPathSchema),
      "Select an absolute library folder",
    ),
);
/** Image settings and path references crossing a scoped MEDIA binding. */
export const mediaImageBindingInputSchema = /* @__PURE__ */ z.strictObject({
  /** Select image generation rather than video. */
  kind: /* @__PURE__ */ z.literal("image"),
  /** Attempt identity retained through polling and replay. */
  requestId: mediaRequestIdSchema,
  /** App-owned absolute folder; the host supplies Computer authority. */
  libraryPath: mediaBindingLibraryPathSchema,
  /** Image model selection, references and inference settings. */
  settings: /* @__PURE__ */ z.lazy(() =>
    mediaGenerationSelectionSchema
      .omit({ durationSeconds: true, voice: true, audioReferences: true })
      .extend({
        /** Output width in pixels; an image always names its size. */
        width: z.number().int().min(1).max(5_040),
        /** Output height in pixels; an image always names its size. */
        height: z.number().int().min(1).max(5_040),
        /** Optional inference-step count for models that support it. */
        steps: z
          .number()
          .int()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER)
          .optional(),
      })
      .refine(
        (settings) => getGatewayModel(settings.model)?.kind === "image",
        "Select an image model from listModels",
      ),
  ),
  /** Requested image encoding, validated against the selected model. */
  outputFormat: /* @__PURE__ */ mediaRequestedImageFormatSchema.optional(),
});
/** Video settings and path references crossing the same scoped binding. */
export const mediaVideoBindingInputSchema = /* @__PURE__ */ z.strictObject({
  /** Select video generation rather than an image. */
  kind: /* @__PURE__ */ z.literal("video"),
  /** Attempt identity retained through polling and replay. */
  requestId: mediaRequestIdSchema,
  /** App-owned absolute folder; the host supplies Computer authority. */
  libraryPath: mediaBindingLibraryPathSchema,
  /** Catalog-backed video model, size, duration and references. */
  settings: mediaGuidedVideoSelectionSchema,
});
/** Speech or music settings crossing the same scoped binding; audio takes no references. */
export const mediaAudioBindingInputSchema = /* @__PURE__ */ z.strictObject({
  /** Select speech or music generation. */
  kind: /* @__PURE__ */ z.literal("audio"),
  /** Attempt identity retained through polling and replay. */
  requestId: mediaRequestIdSchema,
  /** App-owned absolute folder; the host supplies Computer authority. */
  libraryPath: mediaBindingLibraryPathSchema,
  /** Catalog-backed audio model, prompt, voice and length. */
  settings: mediaAudioSelectionSchema,
});
/** One generation identity, including the App-owned folder captured for replay. */
export const mediaBindingGenerationSchema = /* @__PURE__ */ (() =>
  z.discriminatedUnion("kind", [
    mediaImageBindingInputSchema,
    mediaVideoBindingInputSchema,
    mediaAudioBindingInputSchema,
  ]))();
/**
 * The price a person accepted for one generation, in milliunits. The host
 * compares it with its own price before it holds anything: dearer is refused.
 */
const acceptedPrice = /* @__PURE__ */ (() =>
  z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional())();
/**
 * Every generation of the press this one belongs to, itself included. A host
 * that holds the whole call to one ceiling reads what the others already cost
 * before it admits any, so the order in which they arrive does not matter.
 */
const batchIds = /* @__PURE__ */ (() =>
  z.array(mediaRequestIdSchema).max(8).optional())();
/** A generation as an App's backend sends it, with the price it may not pass. */
export const mediaBindingSendSchema = /* @__PURE__ */ (() =>
  z.discriminatedUnion("kind", [
    mediaImageBindingInputSchema.extend({
      /** The most this generation may cost; a dearer one is never sent. */
      spendLimitMilliunits: acceptedPrice,
      /** Every generation of the same press, for the ceiling of the whole call. */
      batchRequestIds: batchIds,
    }),
    mediaVideoBindingInputSchema.extend({
      /** The most this generation may cost; a dearer one is never sent. */
      spendLimitMilliunits: acceptedPrice,
      /** Every generation of the same press, for the ceiling of the whole call. */
      batchRequestIds: batchIds,
    }),
    mediaAudioBindingInputSchema,
  ]))();
/** Parsed generation command consumed by either host. */
export type MediaBindingGeneration = z.output<
  typeof mediaBindingGenerationSchema
>;
/** What one generation would cost the Team, in milliunits of a cent. */
export const mediaBindingQuoteSchema = /* @__PURE__ */ (() =>
  z.strictObject({
    /** The admission price under the host's billing policy. */
    costMilliunits: /* @__PURE__ */ z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER),
  }))();
/** Maintained MEDIA grammar; reference selectors carry no Computer authority. */
export const mediaBindingCallSchema = /* @__PURE__ */ (() =>
  z.discriminatedUnion("operation", [
    /* @__PURE__ */ z.strictObject({
      /** Read the model catalog, or one price, without dispatching generation. */
      operation: /* @__PURE__ */ z.literal("models"),
      /** Catalog reads carry no guest authority. */
      input: /* @__PURE__ */ z.strictObject({
        /**
         * Ask what this generation would cost instead of reading the catalog.
         * A host that cannot price it refuses; nothing is held or spent.
         */
        quote: mediaBindingGenerationSchema.optional(),
      }),
    }),
    /* @__PURE__ */ z.strictObject({
      /** Execute or poll one admitted generation identity. */
      operation: /* @__PURE__ */ z.literal("generate"),
      /** The App's captured generation selection, library folder and ceiling. */
      input: mediaBindingSendSchema,
    }),
    z.strictObject({
      /** Compose retained speech or video on the admitted Computer. */
      operation: z.literal("assemble"),
      /** Fixed library folder and retained operation recipe. */
      input: mediaAssemblyBindingInputSchema,
    }),
    /* @__PURE__ */ z.strictObject({
      /** Read the host-admitted Team voice library. */
      operation: z.literal("voices.list"),
      /** No guest identity or settings are accepted. */
      input: z.strictObject({}),
    }),
    /* @__PURE__ */ z.strictObject({
      /** Keep one verified preset in that Team library. */
      operation: z.literal("voices.keep"),
      /** Supported preset selected by the App. */
      input: voicePresetSelectionSchema,
    }),
  ]))();
/** Parsed call consumed by host admission and transport. */
export type MediaBindingCall = z.output<typeof mediaBindingCallSchema>;
/** A voice request carries no Computer, actor or Team authority. */
export type MediaVoiceBindingCall = Extract<
  MediaBindingCall,
  {
    /** Operations admitted by the voice transport. */
    operation: "voices.list" | "voices.keep";
  }
>;
/** Shared transport mapping for host-admitted voice calls. */
export function mediaVoiceBindingRequest(
  call: MediaVoiceBindingCall,
  signal?: AbortSignal,
): Request {
  return new Request(
    call.operation === "voices.list"
      ? "https://media.internal/voices/list"
      : "https://media.internal/voices/keep",
    call.operation === "voices.list"
      ? { signal: signal ?? null }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(call.input),
          signal: signal ?? null,
        },
  );
}
/** Background-generation reply emitted by the durable service. */
export const mediaPendingSchema = /* @__PURE__ */ z.lazy(() =>
  z.strictObject({
    /** Background work has been accepted but is not yet delivered. */
    status: z.literal("pending"),
    /** Host-supplied delay before polling the same attempt again. */
    retryAfterSeconds: z.number().int().positive(),
    /** A checkpointed supplier result is being fetched, not generated again. */
    delivery: z.literal("bringing-home").optional(),
  }),
);
/** Parsing and model refusal stay shared; authorization remains host-owned. */
export function parseMediaBindingCall(raw: z.core.util.JSONType):
  | Readonly<{
      /** The binding input passed its shared grammar. */
      kind: "parsed";
      /** Validated command for host admission. */
      call: MediaBindingCall;
    }>
  | Readonly<{
      /** Input size, grammar or model selection was refused. */
      kind: "refused";
      /** Safe refusal returned without provider dispatch. */
      result: z.core.util.JSONType;
    }> {
  if (new TextEncoder().encode(JSON.stringify(raw)).byteLength > 64 * 1024)
    return { kind: "refused", result: { error: "too_large" } };
  const parsed = mediaBindingCallSchema.safeParse(raw);
  if (!parsed.success) return { kind: "refused", result: { error: "invalid" } };
  if (parsed.data.operation === "generate") {
    try {
      if (parsed.data.input.kind === "image")
        validateMediaGenerationSelection(parsed.data.input.settings);
      else if (parsed.data.input.kind === "audio")
        validateMediaGenerationSettings(parsed.data.input.settings);
      else validateMediaVideoSelection(parsed.data.input.settings);
    } catch (cause) {
      if (!(cause instanceof MediaSettingsError)) throw cause;
      return {
        kind: "refused",
        result: {
          error: "INVALID_ARGUMENT",
          message: cause.message,
          stage: "settings",
          retryable: false,
        },
      };
    }
  }
  return { kind: "parsed", call: parsed.data };
}
/** Relative service input after the host attaches its trusted Computer to references. */
export type MediaBindingRequest = Readonly<{
  /** Host-selected output filename within the App's library folder. */
  path: string;
  /** Validated references with explicit Computer identities, authorized by the host. */
  settings: MediaGenerationSettings;
  /** Optional image encoding; video output remains MP4 and audio MP3. */
  outputFormat?: z.output<typeof mediaRequestedImageFormatSchema>;
}>;
/** Choose the same fixed filename on both hosts without a recursive App lookup. */
export function mediaBindingRequest(
  input: MediaBindingGeneration,
  computerId: string,
): MediaBindingRequest {
  const selected =
    input.kind === "image"
      ? validateMediaGenerationSelection(input.settings)
      : input.kind === "audio"
        ? validateMediaGenerationSettings(input.settings)
        : validateMediaVideoSelection(input.settings);
  const { references, audioReferences, ...settings } = selected;
  const model = getGatewayModel(input.settings.model);
  const format =
    input.kind === "video"
      ? "mp4"
      : input.kind === "audio"
        ? "mp3"
        : (input.outputFormat ??
          (model?.outputFormats.includes("png")
            ? "png"
            : (model?.outputFormats[0] ?? "png")));
  const attach = <
    Reference extends { path: string; computerId?: string | undefined },
  >(
    selection: readonly Reference[],
  ) =>
    selection.map((reference) => ({
      ...reference,
      computerId: reference.computerId ?? computerId,
    }));
  let attached: MediaGenerationSettings = settings;
  if (references !== undefined)
    attached = { ...attached, references: attach(references) };
  if (audioReferences !== undefined)
    attached = { ...attached, audioReferences: attach(audioReferences) };
  const request: MediaBindingRequest = {
    path: outputPath(input.libraryPath, input.requestId, format),
    settings: attached,
  };
  if (input.kind === "image" && input.outputFormat !== undefined)
    return { ...request, outputFormat: input.outputFormat };
  return request;
}
/** Decode bounded service replies once for both MEDIA host bindings. */
export async function readMediaBindingReply(
  input: MediaBindingCall,
  computerId: string,
  response: Response,
): Promise<z.core.util.JSONType> {
  const bytes = await readResponseBytes(
    new Response(response.body, { headers: response.headers }),
    240 * 1024,
  );
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (input.operation === "voices.list" || input.operation === "voices.keep") {
    const voice = (
      input.operation === "voices.list"
        ? voiceListReplySchema
        : voiceKeepReplySchema
    ).safeParse(value);
    if (voice.success) return z.json().parse(voice.data);
  }
  if (!response.ok) {
    const failure = mediaFailureSchema.safeParse(value);
    if (!failure.success) return { error: "unavailable" };
    const projected: z.input<typeof appMediaBrokerFailureSchema> = {
      error: failure.data.code,
      message: failure.data.error,
      stage: failure.data.stage,
      retryable: failure.data.retryable,
    };
    if (failure.data.provider !== undefined)
      projected.provider = failure.data.provider;
    if (failure.data.reason !== undefined)
      projected.reason = failure.data.reason;
    if (failure.data.ref !== undefined) projected.ref = failure.data.ref;
    return z.json().parse(appMediaBrokerFailureSchema.parse(projected));
  }
  if (input.operation === "voices.list" || input.operation === "voices.keep")
    return { error: "unavailable" };
  if (input.operation === "models")
    return z
      .json()
      .parse(
        input.input.quote === undefined
          ? mediaModelsSchema.parse(value)
          : mediaBindingQuoteSchema.parse(value),
      );
  if (response.status === 202) {
    if (input.operation === "generate" && input.input.kind === "image")
      return { error: "unavailable" };
    return z
      .json()
      .parse(pending(mediaPendingSchema.parse(value).retryAfterSeconds * 1000));
  }
  if (input.operation === "assemble") {
    const result = appMediaAssemblyResultSchema.parse(value);
    if (
      result.destination.computerId !== computerId ||
      result.assembly.kind !== input.input.assembly.kind ||
      result.format !==
        (input.input.assembly.kind === "dialogue" ? "mp3" : "mp4")
    )
      return { error: "unavailable" };
    return z.json().parse(result);
  }
  const result = appMediaGenerationResultSchema.parse(value);
  if (
    result.destination.computerId !== computerId ||
    (input.input.kind === "video"
      ? result.format !== "mp4"
      : input.input.kind === "audio"
        ? result.format !== "mp3"
        : input.input.outputFormat !== undefined &&
          result.format !== input.input.outputFormat)
  )
    return { error: "unavailable" };
  return z.json().parse(result);
}

function outputPath(
  libraryPath: string,
  requestId: string,
  format: string,
): string {
  return `${libraryPath}/prints-${requestId}.${format}`;
}
/** Fixed output location for the same retained assembly identity on either host. */
export function mediaAssemblyBindingRequest(
  input: z.output<typeof mediaAssemblyBindingInputSchema>,
) {
  return {
    /** Host-selected filename inside the captured library folder. */
    path: outputPath(
      input.libraryPath,
      input.requestId,
      input.assembly.kind === "dialogue" ? "mp3" : "mp4",
    ),
    /** The immutable recipe admitted for this output identity. */
    assembly: input.assembly,
  };
}

/** Decode a bounded service result and attach only the host-admitted Computer for either App media host. */
export async function mediaBindingServiceResponse(
  response: Response,
  computerId: string,
  operation: "generate" | "assemble",
): Promise<Response> {
  if (!response.ok || response.status === 202) return response;
  const bytes = await readResponseBytes(
    new Response(response.body, { headers: response.headers }),
    240 * 1024,
  );
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
  const result =
    operation === "assemble"
      ? mediaAssemblyResultSchema.parse(value)
      : mediaResultSchema.parse(value);
  const { path, ...saved } = result;
  const projected = { ...saved, destination: { computerId, path } };
  const output =
    operation === "assemble"
      ? appMediaAssemblyResultSchema.parse(projected)
      : appMediaGenerationResultSchema.parse(projected);
  return Response.json(output, { headers: response.headers });
}
