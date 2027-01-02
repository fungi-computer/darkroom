import { MAX_REFERENCE_BYTES } from "./reference-limits.js";
export type { MediaVideoBilling, MediaVideoInputQuote } from "./guide-video.js";
import {
  assertGuideVideoReference,
  guideVideoInputQuote,
} from "./guide-video.js";
export { backgroundProviderTimeoutMs } from "./media-run-lifetime.js";
export { GATEWAY_VIDEO_MAX_BYTES } from "./gateway-wire.js";
import { readResponseBytes } from "./preview-response.js";
import { voiceRefSchema } from "./voice-operations.js";
export { voiceSchema, voiceRefSchema, type Voice } from "./voice-operations.js";
import * as Effect from "effect/Effect";
import * as z from "zod";
import { MediaSettingsError } from "./settings-error.js";
import { reportCatchFailure } from "./failure.js";
import type { MediaAudioReferenceBytes } from "./audio-reference-types.js";
import { sniffImageFormat } from "./media-content-type.js";
import { referenceImageSizeIsValid } from "./reference-image-size.js";
import {
  getGatewayModel,
  getMediaModel,
  mediaAudioModelIdSchema,
  MAX_REFERENCE_COUNT,
  mediaModels,
  mediaVideoModelIdSchema,
  mediaVideoResolutionSchema,
  mediaVideoAspectRatioSchema,
  mediaVideoReferenceRoleSchema,
  mediaGuidedReferenceRoleSchema,
  MAX_MEDIA_PROMPT_LENGTH,
  transformMilliunits,
  type MediaAudioModel,
  type MediaCatalogueModel,
  type MediaModel,
  type MediaTransform,
  type MediaGuidedReferenceRole,
  type MediaCatalogue,
  type MediaVideoResolution,
  type MediaVideoAspectRatio,
} from "./model-catalog.js";

export {
  mediaOutputFailureCodeSchema,
  type MediaOutputFailureCode,
  mediaFailureStageSchema,
  MediaExecutionError,
  MediaSafetyFilterRefusal,
} from "./execution-error.js";

export {
  MAX_AUDIO_REFERENCE_BODY_BYTES,
  MAX_AUDIO_REFERENCE_BYTES,
} from "./audio-reference-types.js";
export type {
  AudioReferenceMimeType,
  MediaAudioReferenceBytes,
} from "./audio-reference-types.js";
export {
  MAX_MEDIA_PROMPT_LENGTH,
  getMediaModel,
  getGatewayModel,
  MAX_REFERENCE_COUNT,
  listMediaModels,
  mediaCatalogueSchema,
  mediaCatalogueModelSchema,
  parseMediaCatalogue,
  mediaModelInputSchema,
  mediaModelSchema,
  mediaRequestedImageFormatSchema,
  mediaModels,
  mediaModelTierSchema,
  mediaVideoModelIdSchema,
  mediaVideoResolutionSchema,
  mediaVideoAspectRatioSchema,
  mediaVideoReferenceRoleSchema,
  mediaGuidedReferenceRoleSchema,
  mediaVideoFormatSchema,
  mediaVideoSchema,
  mediaAudioModelIdSchema,
  mediaAudioSchema,
  mediaAudioVoiceSchema,
  mediaBillingUnitSchema,
  AUDIO_CHARACTER_BLOCK,
  mediaTransformSchema,
  mediaTransformOperationSchema,
} from "./model-catalog.js";
export {
  MediaSettingsError,
  imageRefusalReason,
  mediaSettingsReasons,
  type MediaSettingsReason,
} from "./settings-error.js";
export type {
  MediaTransform,
  MediaTransformOperation,
  MediaCatalogue,
  MediaBillingUnit,
  MediaCatalogueModel,
  MediaModel,
  MediaModelInput,
  MediaModelTier,
  MediaVideoModelId,
  MediaVideoResolution,
  MediaVideoAspectRatio,
  MediaVideoReferenceRole,
  MediaGuidedReferenceRole,
  MediaVideoModel,
  MediaVideoFormat,
  MediaAudioModelId,
  MediaAudioModel,
  MediaAudioVoice,
} from "./model-catalog.js";

/** A reference file selected by the host, with its destination identity and path. */
export type MediaReference = Readonly<{
  /** Host-admitted destination or reference identity. */
  computerId: string;
  /** Fixed destination or reference file path. */
  path: string;
  /** Video reference role; a single untagged host reference means first frame. */
  role?: MediaGuidedReferenceRole;
}>;
/** Supported still-image encodings. */
export type ImageFormat = "png" | "jpeg" | "gif" | "webp";
/** MIME type corresponding to a supported image encoding. */
export type ImageMimeType = `image/${ImageFormat}`;
/** A saved generation: an image, an MP4 from a video model, or an MP3 from an audio model. */
export type MediaOutputFormat = ImageFormat | "mp4" | "mp3";
/** Decoded reference bytes and the dimensions sent to the provider. */
export type MediaReferenceImageBytes = Readonly<{
  /** Decoded reference image bytes. */
  bytes: Uint8Array;
  /** Actual reference image encoding. */
  format: ImageFormat;
  /** Reference width in pixels. */
  width: number;
  /** Reference height in pixels. */
  height: number;
  /** Optional filename sent with multipart input. */
  filename?: string;
}>;
/** Authorized reference bytes; the actual encoding discriminates stills from guide videos. */
export type MediaReferenceBytes =
  | MediaReferenceImageBytes
  | Readonly<
      Omit<MediaReferenceImageBytes, "format"> & {
        /** Parsed saved MP4, never an image data URI. */
        format: "mp4";
        /** Duration measured from the saved video track. */
        durationSeconds: number;
      }
    >;
/** Normalized model settings, including bounded host-selected references. */
export type MediaGenerationSettings = Readonly<{
  /** Catalog model identifier. */
  model: string;
  /** Trimmed generation prompt. */
  prompt: string;
  /** Requested image width or nominal video resolution/aspect selector; absent for audio. */
  width?: number;
  /** Requested image height or nominal video resolution/aspect selector; absent for audio. */
  height?: number;
  /** Model-specific inference steps. */
  steps?: number;
  /** Prompt guidance for models that take it; the catalog default when omitted. */
  guidance?: number;
  /** Video and music models only: output length in whole seconds. */
  durationSeconds?: number;
  /** Upscale only: the output size in megapixels. */
  targetMegapixels?: number;
  /** Speech models only: the catalog voice that reads the prompt. */
  voice?: string;
  /** Video resolution selector, normalized from the catalog. */
  resolution?: MediaVideoResolution;
  /** Requested video aspect; a first image may override it upstream. */
  aspectRatio?: MediaVideoAspectRatio;
  /** Audio selection; omitted for Seedance when its default is undocumented. */
  generateAudio?: boolean;
  /** Seedance only: the references are AI-generated or virtual characters. */
  useVirtualAvatar?: boolean;
  /** Host-authorized reference files. */
  references?: readonly MediaReference[];
  /** Host-authorized reference audio clips; video models declaring `audioReferences` only. */
  audioReferences?: readonly MediaReference[];
}>;

export {
  deliveredVideoSchema,
  type DeliveredVideo,
  type MediaProviderResult,
} from "./delivered-video.js";
import type { MediaProviderResult } from "./delivered-video.js";

/**
 * One provider call: images/audio as bytes, or a finished video address for
 * the durable owner to checkpoint before download. Never generate on recovery.
 */
export type MediaProvider = (
  settings: MediaGenerationSettings,
  references: readonly MediaReferenceBytes[],
  signal?: AbortSignal,
  outputFormat?: "png" | "jpeg" | "webp",
  audioReferences?: readonly MediaAudioReferenceBytes[],
  /** Trusted owner execution identity for attributable supplier logs, never caller settings. */
  execution?: Readonly<{
    /** Existing Billing execution authorizing this dispatch. */ executionId: string;
  }>,
) => Promise<MediaProviderResult>;

/** A decoded reference image, fitted for the selected model. */
export type FittedReferenceImage = Omit<MediaReferenceImageBytes, "filename">;
/** Decode and fit a reference: image long edge within the model's catalog dimension, video short edge ≥320. */
export type ReferenceImageFitter = (
  bytes: Uint8Array,
  model: string,
) => Promise<FittedReferenceImage>;

/** The long-edge bounds a viewer may ask for when fitting an image to look at. */
export const MIN_VIEW_DIMENSION = 256;
/** Maximum long-edge size accepted by an image viewer, in pixels. */
export const MAX_VIEW_DIMENSION = 1024;
/** Decode a viewer long-edge size within the supported pixel bounds. */
export const viewDimensionSchema = /* @__PURE__ */ z.lazy(() =>
  z.number().int().min(MIN_VIEW_DIMENSION).max(MAX_VIEW_DIMENSION),
);
/**
 * Decode one image and re-encode it for a model to look at: scaled within
 * `maxDimension` on the long edge (bounded by {@link viewDimensionSchema}) as
 * a lossy JPEG, so a viewer can step the dimension down to meet a byte budget.
 */
export type ImageViewFitter = (
  bytes: Uint8Array,
  maxDimension: number,
) => Promise<FittedReferenceImage>;

/** Reference images in one video request: every verified video model's catalog value. */
const MAX_VIDEO_REFERENCE_COUNT = 4;
/** Maximum decoded bytes per reference image. */
export { MAX_REFERENCE_BYTES } from "./reference-limits.js";
/**
 * Maximum decoded bytes across every reference of one request. Base64 adds a
 * third, so 35 MiB becomes 49 MB on the wire, just under OpenAI's 50 MB cap
 * on one image-edit request.
 * https://platform.openai.com/docs/api-reference/images/createEdit
 */
export const MAX_REFERENCE_BODY_BYTES = 35 * 1024 * 1024;
/** Maximum retained still-image output bytes. */
export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

const requiredString = (value: string, name: string): string => {
  const trimmed = value.trim();
  if (trimmed.length === 0)
    throw new MediaSettingsError(
      "invalid_settings",
      `${name} must not be blank`,
    );
  return trimmed;
};
const boundedInteger = (
  value: number,
  name: string,
  minimum: number,
  maximum: number,
): number => {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new MediaSettingsError(
      "invalid_settings",
      `${name} must be an integer from ${String(minimum)} through ${String(maximum)}`,
    );
  return value;
};
const normalizeReference = (value: {
  computerId: string;
  path: string;
  role?: MediaGuidedReferenceRole | undefined;
}): MediaReference => {
  const reference = {
    computerId: requiredString(value.computerId, "reference computerId"),
    path: requiredString(value.path, "reference path"),
  };
  if (value.role === undefined) return reference;
  return { ...reference, role: value.role };
};

/** Schema ceiling for audio reference lists; each model's own `audioReferences.max` is enforced after parsing. */
export const MAX_AUDIO_REFERENCE_COUNT = 10;

/** Structural wire grammar for one Media generation request. */
export const mediaGenerationSettingsSchema = /* @__PURE__ */ z
  .object({
    /** Provider catalog model identifier. */
    model: /* @__PURE__ */ z.string().min(1).max(256),
    /** Generation prompt; each model's `maxPromptLength` is enforced on top of this ceiling. */
    prompt: /* @__PURE__ */ z.string().min(1).max(MAX_MEDIA_PROMPT_LENGTH),
    /** Requested image width or nominal video selector; absent for audio. */
    width: /* @__PURE__ */ z.number().int().min(1).max(5_040).optional(),
    /** Requested image height or nominal video selector; absent for audio. */
    height: /* @__PURE__ */ z.number().int().min(1).max(5_040).optional(),
    /** Model-specific inference step count. */
    steps: /* @__PURE__ */ z.number().int().optional(),
    /** Prompt guidance; models without a catalog guidance range refuse it. */
    guidance: /* @__PURE__ */ z.number().optional(),
    /** Requested video or music length in whole seconds. */
    durationSeconds: /* @__PURE__ */ z.number().int().optional(),
    /** Upscale only: the output size in megapixels, one of the model's offered sizes. */
    targetMegapixels: /* @__PURE__ */ z.number().int().optional(),
    /** Speech models only: a premade voice from the catalog; the default when omitted. */
    voice: /* @__PURE__ */ z.string().min(1).max(64).optional(),
    /** Video resolution; must match the nominal width/height selector. */
    resolution: /* @__PURE__ */ mediaVideoResolutionSchema.optional(),
    /** Video aspect; must match the nominal width/height selector. */
    aspectRatio: /* @__PURE__ */ mediaVideoAspectRatioSchema.optional(),
    /** Video audio selection. */
    generateAudio: /* @__PURE__ */ z.boolean().optional(),
    /** Omitted legacy commands retain the provider's false default. */
    useVirtualAvatar: /* @__PURE__ */ z.boolean().optional(),
    /** Host-authorized reference images. */
    references: /* @__PURE__ */ z
      .array(
        /* @__PURE__ */ z
          .object({
            /** Host-admitted destination or reference identity. */
            computerId: /* @__PURE__ */ z.string().min(1).max(256),
            /** Fixed destination or reference file path. */
            path: /* @__PURE__ */ z.string().min(1).max(4_096),
            /** Video-only reference role. */
            role: /* @__PURE__ */ mediaGuidedReferenceRoleSchema.optional(),
          })
          .strict(),
      )
      .max(MAX_REFERENCE_COUNT)
      .optional(),
    /** Host-authorized reference audio clips; only a model declaring `audioReferences` takes them. */
    audioReferences: /* @__PURE__ */ z
      .array(
        /* @__PURE__ */ z
          .object({
            /** Host-admitted destination or reference identity. */
            computerId: /* @__PURE__ */ z.string().min(1).max(256),
            /** Fixed reference file path. */
            path: /* @__PURE__ */ z.string().min(1).max(4_096),
          })
          .strict(),
      )
      .max(MAX_AUDIO_REFERENCE_COUNT)
      .optional(),
  })
  .strict();
/** Caller settings before model defaults and refinements are applied. */
export type MediaGenerationSettingsInput = z.input<
  typeof mediaGenerationSettingsSchema
>;
/** A reference may select another Computer; identity never grants access. */
export const mediaGenerationSelectionSchema =
  /* @__PURE__ */ mediaGenerationSettingsSchema.extend({
    /** Host-authorized reference images. */
    references: /* @__PURE__ */ z
      .array(
        /* @__PURE__ */ z
          .object({
            /** Omit for the selected Computer; the host authorizes every named Computer. */
            computerId: /* @__PURE__ */ z.string().min(1).max(256).optional(),
            /** Fixed destination or reference file path. */
            path: /* @__PURE__ */ z.string().min(1).max(4_096),
            /** Video-only reference role. */
            role: /* @__PURE__ */ mediaVideoReferenceRoleSchema.optional(),
          })
          .strict(),
      )
      .max(MAX_REFERENCE_COUNT)
      .optional(),
    /** Host-authorized reference audio clips. */
    audioReferences: /* @__PURE__ */ z
      .array(
        /* @__PURE__ */ z
          .object({
            /** Omit for the selected Computer; the host authorizes every named Computer. */
            computerId: /* @__PURE__ */ z.string().min(1).max(256).optional(),
            /** Fixed reference file path. */
            path: /* @__PURE__ */ z.string().min(1).max(4_096),
          })
          .strict(),
      )
      .max(MAX_AUDIO_REFERENCE_COUNT)
      .optional(),
  });
/** The selection a host validates: an App's own backend may add one guide video. */
const mediaHostSelectionSchema = /* @__PURE__ */ z.lazy(() =>
  mediaGenerationSelectionSchema.extend({
    references: z
      .array(
        z.strictObject({
          computerId: z.string().min(1).max(256).optional(),
          path: z.string().min(1).max(4_096),
          role: mediaGuidedReferenceRoleSchema.optional(),
        }),
      )
      .max(MAX_REFERENCE_COUNT)
      .optional(),
  }),
);
/** Generation settings with reference paths resolved by an admitting host. */
export type MediaGenerationSelection = z.output<
  typeof mediaGenerationSelectionSchema
>;
type MutableMediaGenerationSettings<Reference> = {
  model: string;
  prompt: string;
  width?: number;
  height?: number;
  steps?: number;
  guidance?: number;
  durationSeconds?: number;
  /** Upscale output size in megapixels. */
  targetMegapixels?: number;
  voice?: string;
  /** Video resolution selector, normalized from the catalog. */
  resolution?: MediaVideoResolution;
  /** Requested video aspect; a first image may override it upstream. */
  aspectRatio?: MediaVideoAspectRatio;
  /** Audio selection; omitted for Seedance when its default is undocumented. */
  generateAudio?: boolean;
  /** Seedance only: the references are AI-generated or virtual characters. */
  useVirtualAvatar?: boolean;
  references?: readonly Reference[];
  audioReferences?: readonly Reference[];
};

/** Mutable caller input for already-normalized settings, so they can be validated again. */
export const mediaSettingsInput = (
  settings: MediaGenerationSettings,
): MediaGenerationSettingsInput => ({
  ...settings,
  references: settings.references?.map((reference) => ({ ...reference })),
  audioReferences: settings.audioReferences?.map((reference) => ({
    ...reference,
  })),
});

/**
 * Validate caller settings against `catalogue`, the active provider's model
 * list (the Fungi gateway's by default), and apply that model's defaults.
 */
export const validateMediaGenerationSettings = (
  raw: MediaGenerationSettingsInput,
  catalogue: MediaCatalogue = mediaModels,
): MediaGenerationSettings => {
  const parsed = mediaGenerationSettingsSchema.safeParse(raw);
  if (!parsed.success)
    throw new MediaSettingsError(
      "invalid_settings",
      "generation settings are invalid",
    );
  return normalizeGenerationSettings(
    parsed.data,
    normalizeReference,
    catalogue,
  );
};

/** Validate selections without granting Computer authority. */
export const validateMediaGenerationSelection = (
  raw: z.input<typeof mediaHostSelectionSchema>,
  catalogue: MediaCatalogue = mediaModels,
): Readonly<
  Omit<MediaGenerationSettings, "references" | "audioReferences"> & {
    /** Host-authorized reference images. */
    references?: readonly Readonly<{
      /** Fixed destination or reference file path. */
      path: string;
      /** Optional reference Computer; authorization remains host-owned. */
      computerId?: string;
      /** Video-only reference role. */
      role?: MediaGuidedReferenceRole;
    }>[];
    /** Host-authorized reference audio clips. */
    audioReferences?: readonly Readonly<{
      /** Fixed reference file path. */
      path: string;
      /** Optional reference Computer; authorization remains host-owned. */
      computerId?: string;
    }>[];
  }
> => {
  const parsed = mediaHostSelectionSchema.safeParse(raw);
  if (!parsed.success)
    throw new MediaSettingsError(
      "invalid_settings",
      "generation settings are invalid",
    );
  return normalizeGenerationSettings(
    parsed.data,
    (reference: {
      path: string;
      computerId?: string | undefined;
      role?: MediaGuidedReferenceRole | undefined;
    }) => {
      const path = requiredString(reference.path, "reference path");
      const selection =
        reference.computerId === undefined
          ? { path }
          : { path, computerId: reference.computerId };
      if (reference.role === undefined) return selection;
      return { ...selection, role: reference.role };
    },
    catalogue,
  );
};

function normalizeGenerationSettings<
  InputReference extends {
    path: string;
    role?: MediaGuidedReferenceRole | undefined;
  },
  Reference extends { path: string; role?: MediaGuidedReferenceRole },
>(
  input: Omit<
    z.output<typeof mediaGenerationSettingsSchema>,
    "references" | "audioReferences"
  > & {
    /** Host-authorized reference images. */
    references?: readonly InputReference[] | undefined;
    /** Host-authorized reference audio clips; they carry no role. */
    audioReferences?: readonly InputReference[] | undefined;
  },
  normalize: (reference: InputReference) => Reference,
  catalogue: MediaCatalogue,
): Readonly<MutableMediaGenerationSettings<Reference>> {
  const modelId = requiredString(input.model, "model");
  const model = getMediaModel(modelId, catalogue);
  if (model === undefined)
    throw new MediaSettingsError(
      "unknown_model",
      `unknown Media model "${modelId}"`,
    );
  if (
    input.useVirtualAvatar !== undefined &&
    model.video?.provider !== "seedance"
  )
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.label} does not take an AI character setting`,
    );
  const prompt = requiredString(input.prompt, "prompt");
  if (prompt.length > model.maxPromptLength)
    throw new MediaSettingsError(
      "too_large",
      `${model.id} prompt is ${String(prompt.length)} characters; its limit is ${String(model.maxPromptLength)}`,
    );
  if (model.audio !== null) {
    if (
      input.width !== undefined ||
      input.height !== undefined ||
      input.steps !== undefined ||
      input.guidance !== undefined ||
      input.resolution !== undefined ||
      input.aspectRatio !== undefined ||
      input.generateAudio !== undefined ||
      input.references !== undefined ||
      input.audioReferences !== undefined
    )
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.id} takes only a prompt${model.audio.mode === "speech" ? " and a voice" : " and a length"}`,
      );
    return normalizeAudioSettings(model, model.audio, prompt, input);
  }
  if (input.voice !== undefined)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} does not take a voice`,
    );
  if (model.transform !== null)
    return normalizeTransformSettings(
      model,
      model.transform,
      prompt,
      input,
      normalize,
    );
  if (input.targetMegapixels !== undefined)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} does not take an output size`,
    );
  if (input.width === undefined || input.height === undefined)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} needs a width and a height`,
    );
  const maximumDimension = model.video === null ? 4_096 : 5_040;
  const width = boundedInteger(input.width, "width", 1, maximumDimension);
  const height = boundedInteger(input.height, "height", 1, maximumDimension);
  if (
    model.input.dimensions === "own" &&
    (width < 256 ||
      height < 256 ||
      width > (model.input.maxDimension ?? 4_096) ||
      height > (model.input.maxDimension ?? 4_096))
  )
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} accepts dimensions from 256 through ${String(model.input.maxDimension)}`,
    );

  if (
    model.sizes !== null &&
    !model.sizes.includes(`${String(width)}x${String(height)}`)
  )
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} accepts only these sizes: ${model.sizes.join(", ")}`,
    );
  let durationSeconds: number | undefined;
  if (model.video === null) {
    if (
      input.resolution !== undefined ||
      input.aspectRatio !== undefined ||
      input.generateAudio !== undefined ||
      input.references?.some((reference) => reference.role !== undefined)
    )
      throw new MediaSettingsError(
        "invalid_settings",
        'For a picture pass references:[{path:"..."}] without role; roles are only for video. Omit video settings.',
      );
    if (input.durationSeconds !== undefined)
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.id} does not take a duration`,
      );
  } else {
    durationSeconds = boundedInteger(
      input.durationSeconds ?? model.video.defaultSeconds,
      "durationSeconds",
      model.video.minSeconds,
      model.video.maxSeconds,
    );
    if (!model.video.durations.includes(durationSeconds))
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.id} accepts durationSeconds ${model.video.durations.join(", ")}`,
      );
  }

  let steps: number | undefined;
  if (input.steps !== undefined && model.input.steps === "fixed")
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} uses fixed steps and cannot be adjusted`,
    );
  if (input.steps !== undefined) {
    steps = boundedInteger(input.steps, "steps", 1, Number.MAX_SAFE_INTEGER);
    if (model.input.maxSteps !== null && steps > model.input.maxSteps)
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.id} accepts at most ${String(model.input.maxSteps)} steps`,
      );
  } else if (
    model.input.steps !== "fixed" &&
    model.input.defaultSteps !== null
  ) {
    steps = model.input.defaultSteps;
  }

  let guidance: number | undefined;
  const range = model.input.guidance;
  if (input.guidance !== undefined && range === null)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} does not take guidance`,
    );
  if (range !== null) {
    guidance = input.guidance ?? range.default;
    if (guidance < range.min || guidance > range.max)
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.id} accepts guidance from ${String(range.min)} through ${String(range.max)}`,
      );
  }

  let references: readonly Reference[] | undefined;
  if (input.references !== undefined) {
    const guides = input.references.filter(
      (reference) => reference.role === "guide-video",
    );
    if (guides.length > 0 && model.id !== "minimax/h3-max")
      throw new MediaSettingsError(
        "invalid_settings",
        model.label + " does not take guide-video references",
      );
    if (guides.length > 1)
      throw new MediaSettingsError(
        "invalid_settings",
        "MiniMax H3 Max takes one guide video.",
      );
    if (
      guides.length > 0 &&
      (input.durationSeconds !== 5 ||
        (input.resolution !== "480p" && input.resolution !== "768p") ||
        input.aspectRatio !== "16:9" ||
        input.references.some(
          (reference) =>
            reference.role !== "guide-video" && reference.role !== "reference",
        ))
    )
      throw new MediaSettingsError(
        "invalid_settings",
        "A guide video takes five seconds, 480p or 768p, 16:9, with reference pictures only.",
      );
    if (input.references.length - guides.length > model.input.maxReferences)
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.id} accepts at most ${String(model.input.maxReferences)} reference images`,
      );
    references = input.references.map(normalize);
  }
  const normalized: MutableMediaGenerationSettings<Reference> = {
    model: model.id,
    prompt,
    width,
    height,
  };
  if (steps !== undefined) normalized.steps = steps;
  if (guidance !== undefined) normalized.guidance = guidance;
  if (durationSeconds !== undefined)
    normalized.durationSeconds = durationSeconds;
  if (model.video !== null) {
    const video = model.video;
    const format = video.formats.find(
      (candidate) => candidate.width === width && candidate.height === height,
    );
    if (format === undefined)
      throw new MediaSettingsError(
        "invalid_settings",
        "unsupported video size",
      );
    if (
      (input.resolution !== undefined &&
        input.resolution !== format.resolution) ||
      (input.aspectRatio !== undefined &&
        input.aspectRatio !== format.aspectRatio)
    )
      throw new MediaSettingsError(
        "invalid_settings",
        "video selectors must match nominal width and height",
      );
    normalized.resolution = format.resolution;
    normalized.aspectRatio = format.aspectRatio;
    const generateAudio = input.generateAudio ?? video.defaultGenerateAudio;
    if (generateAudio !== null) normalized.generateAudio = generateAudio;
    // Do not materialize false: existing stored requests must replay unchanged.
    if (input.useVirtualAvatar !== undefined)
      normalized.useVirtualAvatar = input.useVirtualAvatar;
    if (references !== undefined) {
      references = references.map((reference) => ({
        ...reference,
        role: reference.role ?? mediaVideoReferenceRoleSchema.enum.first,
      }));
      const roles = references.map((reference) => reference.role);
      const refused = roles.find(
        // The guide was admitted for its own model above; it is never listed.
        (role) =>
          role === undefined ||
          (role !== "guide-video" && !video.referenceRoles.includes(role)),
      );
      if (refused !== undefined || roles.includes(undefined))
        throw new MediaSettingsError(
          "invalid_settings",
          refused === "last-frame"
            ? `${model.label} has no last frame`
            : `${model.label} does not take ${String(refused)} images`,
        );
      const first = roles.filter((role) => role === "first-frame").length;
      const last = roles.filter((role) => role === "last-frame").length;
      const referenceCount = roles.filter(
        (role) => role === "reference",
      ).length;
      if (first > 1 || last > 1)
        throw new MediaSettingsError(
          "invalid_settings",
          video.referenceRoles.includes("last-frame")
            ? `${model.label} takes one first frame and one last frame`
            : `${model.label} takes one first frame`,
        );
      if (last > 0 && first !== 1)
        throw new MediaSettingsError(
          "invalid_settings",
          "A last frame needs a first frame as well",
        );
      if (referenceCount > 0 && first + last > 0)
        throw new MediaSettingsError(
          "invalid_settings",
          "Frames and references cannot be mixed; use a first/last frame or references",
        );
      if (referenceCount > video.maxReferenceImages)
        throw new MediaSettingsError(
          "invalid_settings",
          `${model.label} takes up to ${String(video.maxReferenceImages)} reference images`,
        );
      if (
        referenceCount > 0 &&
        !video.referenceResolutions.includes(format.resolution)
      )
        throw new MediaSettingsError(
          "invalid_settings",
          `${model.label} takes reference images only at ${video.referenceResolutions.join(", ")}`,
        );
    }
  }
  if (references !== undefined)
    normalized.references = Object.freeze(references);
  if (input.audioReferences !== undefined && input.audioReferences.length > 0) {
    const limits = model.video?.audioReferences ?? null;
    if (limits === null)
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.label} does not take audio references`,
      );
    if (input.audioReferences.length > limits.max)
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.label} takes up to ${String(limits.max)} audio references`,
      );
    normalized.audioReferences = Object.freeze(
      input.audioReferences.map(normalize),
    );
  }
  return Object.freeze(normalized);
}

/** Speech takes a catalog voice; music takes a bounded length. Neither takes references. */
function normalizeAudioSettings<Reference>(
  model: Pick<MediaModel, "id">,
  audio: MediaAudioModel,
  prompt: string,
  input: Pick<MediaGenerationSettingsInput, "durationSeconds" | "voice">,
): Readonly<MutableMediaGenerationSettings<Reference>> {
  const normalized: MutableMediaGenerationSettings<Reference> = {
    model: model.id,
    prompt,
  };
  if (audio.mode === "speech") {
    if (input.durationSeconds !== undefined)
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.id} does not take a duration`,
      );
    const selectedVoice = input.voice ?? audio.defaultVoiceId;
    if (
      selectedVoice === null ||
      (!audio.voices.some((voice) => voice.id === selectedVoice) &&
        !voiceRefSchema.safeParse(selectedVoice).success)
    )
      throw new MediaSettingsError(
        "invalid_settings",
        "Choose a preset voice from the list or a saved character voice.",
      );
    normalized.voice = selectedVoice;
    return Object.freeze(normalized);
  }
  if (input.voice !== undefined)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} does not take a voice`,
    );
  if (audio.seconds === null)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} is missing its length bounds`,
    );
  normalized.durationSeconds = boundedInteger(
    input.durationSeconds ?? audio.seconds.default,
    "durationSeconds",
    audio.seconds.min,
    audio.seconds.max,
  );
  return Object.freeze(normalized);
}

/** Path-only video reference; the host supplies authority and reads its bytes. */
export const mediaVideoReferenceSchema = /* @__PURE__ */ z.lazy(() =>
  z.strictObject({
    /** Selected image path, trimmed and nonblank after validation. */
    path: z.string().min(1).max(4_096),
    /** Explicit first frame, last frame, or reference-image role. */
    role: mediaVideoReferenceRoleSchema,
  }),
);
/** A picture, or the guide video only an App's own backend selects. */
export const mediaGuidedVideoReferenceSchema = /* @__PURE__ */ z.lazy(() =>
  mediaVideoReferenceSchema.unwrap().extend({
    /** A picture's role, or the one of the guide video to follow. */
    role: mediaGuidedReferenceRoleSchema,
  }),
);
/** One path-only video reference. */
export type MediaVideoReference = z.output<
  typeof mediaGuidedVideoReferenceSchema
>;
/** Path-only audio reference; the host supplies authority and reads its bytes. */
export const mediaAudioReferenceSelectionSchema = /* @__PURE__ */ z.lazy(() =>
  z.strictObject({
    /** Selected audio file path, trimmed and nonblank after validation. */
    path: z.string().min(1).max(4_096),
  }),
);
/** One path-only audio reference. */
export type MediaAudioReferenceSelection = z.output<
  typeof mediaAudioReferenceSelectionSchema
>;
/** Neutral video selection; model-specific combinations are checked by validateMediaVideoSelection. */
export const mediaVideoSelectionSchema = /* @__PURE__ */ z.lazy(() =>
  z.strictObject({
    /** Verified catalog model identifier. */
    model: mediaVideoModelIdSchema,
    /** Trimmed prompt; the selected model's `maxPromptLength` is enforced on top of this ceiling. */
    prompt: z.string().min(1).max(MAX_MEDIA_PROMPT_LENGTH),
    /** Model-specific resolution, default 720p. */
    resolution: mediaVideoResolutionSchema.optional(),
    /** Model-specific aspect, default 16:9. */
    aspectRatio: mediaVideoAspectRatioSchema.optional(),
    /** Whole seconds; Seedance 2.0 4–12, Seedance 2.5 4–30, Veo exactly 4/6/8, MiniMax H3 Max 5–15. */
    durationSeconds: z.number().int().min(4).max(30).optional(),
    /** Veo defaults true; Seedance omits the provider option when unset;
     * MiniMax H3 Max has no audio field and refuses an explicit choice. */
    generateAudio: z.boolean().optional(),
    /** Seedance AI/virtual-character references; absent stays absent on replay. */
    useVirtualAvatar: z.boolean().optional(),
    /** Up to four references, with provider-specific roles and mode limits. */
    references: z
      .array(mediaVideoReferenceSchema)
      .max(MAX_VIDEO_REFERENCE_COUNT)
      .optional(),
    /** Reference audio clips, for a model declaring `audioReferences` (Seedance 2.5: 10 clips, 30 seconds). */
    audioReferences: z
      .array(mediaAudioReferenceSelectionSchema)
      .max(MAX_AUDIO_REFERENCE_COUNT)
      .optional(),
  }),
);
/**
 * The selection an App's own backend sends: the same choices, and beside up to
 * four pictures one saved guide video.
 */
export const mediaGuidedVideoSelectionSchema = /* @__PURE__ */ z.lazy(() =>
  mediaVideoSelectionSchema.unwrap().extend({
    /** Up to four pictures and one guide. */
    references: z
      .array(mediaGuidedVideoReferenceSchema)
      .max(MAX_VIDEO_REFERENCE_COUNT + 1)
      .optional(),
  }),
);
/**
 * The same selection for a host's own catalogue: the model is any id that
 * catalogue lists, checked by `validateMediaVideoSelection`. Keep this
 * derivative lazy too: unwrapping at import time builds the video graph.
 */
const catalogueVideoSelectionSchema = /* @__PURE__ */ z.lazy(() =>
  mediaGuidedVideoSelectionSchema
    .unwrap()
    .extend({ model: z.string().min(1).max(256) }),
);
/** Caller video selection before defaults and model-specific refinements. */
export type MediaVideoSelectionInput = z.input<
  typeof mediaGuidedVideoSelectionSchema
>;
/** Normalized path-only video settings, ready for host-authorized reference hydration. */
export type MediaVideoSelection = Readonly<{
  /** Catalogue video identifier. */
  model: string;
  /** Trimmed, bounded prompt. */
  prompt: string;
  /** Nominal width selecting resolution/aspect, not decoded MP4 dimensions. */
  width: number;
  /** Nominal height selecting resolution/aspect, not decoded MP4 dimensions. */
  height: number;
  /** Validated provider resolution. */
  resolution: MediaVideoResolution;
  /** Validated requested aspect. */
  aspectRatio: MediaVideoAspectRatio;
  /** Validated output duration in whole seconds. */
  durationSeconds: number;
  /** Explicit audio choice, omitted for Seedance when unset. */
  generateAudio?: boolean;
  /** Seedance only: the references are AI-generated or virtual characters. */
  useVirtualAvatar?: boolean;
  /** Normalized paths and required frame/reference roles. */
  references?: readonly Readonly<MediaVideoReference>[];
  /** Normalized reference audio paths. */
  audioReferences?: readonly Readonly<MediaAudioReferenceSelection>[];
}>;
type MutableMediaVideoSelection = {
  -readonly [Field in keyof MediaVideoSelection]: MediaVideoSelection[Field];
};

/** New-admission policy, separate from decoding immutable stored settings. */
export function videoAdmissionRefusal(
  settings: Pick<
    MediaGenerationSettings,
    "model" | "width" | "height" | "aspectRatio"
  >,
  catalogue: MediaCatalogue = mediaModels,
): string | null {
  const model = getMediaModel(settings.model, catalogue);
  return model?.video?.provider === "seedance" &&
    (settings.aspectRatio === "9:21" ||
      (settings.width !== undefined &&
        settings.height !== undefined &&
        settings.width * 21 === settings.height * 9))
    ? `${model.label} does not support a 9:21 video. Choose 9:16 for a tall video, or 21:9 for a wide video.`
    : null;
}

/** Validate supported model/size/duration/reference combinations before authority or billing admission. */
export function validateMediaVideoSelection(
  raw: z.input<typeof catalogueVideoSelectionSchema>,
  catalogue: MediaCatalogue = mediaModels,
): MediaVideoSelection {
  const parsed = catalogueVideoSelectionSchema.safeParse(raw);
  if (!parsed.success)
    throw new MediaSettingsError(
      "invalid_settings",
      "video selection is invalid",
    );
  const input = parsed.data;
  const model = getMediaModel(input.model, catalogue);
  if (model?.video == null)
    throw new MediaSettingsError("unknown_model", "unknown video model");
  const resolution = input.resolution ?? model.video.defaultResolution;
  const aspectRatio = input.aspectRatio ?? model.video.defaultAspectRatio;
  const format = model.video.formats.find(
    (candidate) =>
      candidate.resolution === resolution &&
      candidate.aspectRatio === aspectRatio,
  );
  if (format === undefined)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} does not accept this resolution/aspect`,
    );
  const normalized = validateMediaGenerationSelection(
    {
      ...input,
      width: format.width,
      height: format.height,
    },
    catalogue,
  );
  const selection: MutableMediaVideoSelection = {
    ...format,
    model: input.model,
    prompt: normalized.prompt,
    durationSeconds: normalized.durationSeconds ?? model.video.defaultSeconds,
  };
  if (normalized.generateAudio !== undefined)
    selection.generateAudio = normalized.generateAudio;
  if (normalized.useVirtualAvatar !== undefined)
    selection.useVirtualAvatar = normalized.useVirtualAvatar;
  if (normalized.references !== undefined)
    selection.references = Object.freeze(
      normalized.references.map((reference) =>
        Object.freeze(mediaGuidedVideoReferenceSchema.parse(reference)),
      ),
    );
  if (normalized.audioReferences !== undefined)
    selection.audioReferences = Object.freeze(
      normalized.audioReferences.map((reference) =>
        Object.freeze(mediaAudioReferenceSelectionSchema.parse(reference)),
      ),
    );
  return Object.freeze(selection);
}

/**
 * A source-image operation takes exactly one reference and, for an upscale, one
 * of the model's offered output sizes. Its output size is the provider's, so it
 * takes no width, height, steps or video settings.
 */
function normalizeTransformSettings<
  InputReference extends {
    path: string;
    role?: MediaGuidedReferenceRole | undefined;
  },
  Reference extends { path: string; role?: MediaGuidedReferenceRole },
>(
  model: MediaCatalogueModel,
  transform: MediaTransform,
  prompt: string,
  input: Omit<
    z.output<typeof mediaGenerationSettingsSchema>,
    "references" | "audioReferences"
  > & {
    references?: readonly InputReference[] | undefined;
    audioReferences?: readonly InputReference[] | undefined;
  },
  normalize: (reference: InputReference) => Reference,
): Readonly<MutableMediaGenerationSettings<Reference>> {
  if (
    input.width !== undefined ||
    input.height !== undefined ||
    input.steps !== undefined ||
    input.guidance !== undefined ||
    input.durationSeconds !== undefined ||
    input.resolution !== undefined ||
    input.aspectRatio !== undefined ||
    input.generateAudio !== undefined ||
    input.audioReferences !== undefined
  )
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} takes one source image${transform.defaultMegapixels === null ? "" : " and an output size"}`,
    );
  const references = input.references;
  if (references?.length !== 1 || references[0]?.role !== undefined)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} needs exactly one source image`,
    );
  const settings: MutableMediaGenerationSettings<Reference> = {
    model: model.id,
    prompt,
    references: Object.freeze(references.map(normalize)),
  };
  if (transform.defaultMegapixels === null) {
    if (input.targetMegapixels !== undefined)
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.id} does not take an output size`,
      );
    return Object.freeze(settings);
  }
  const target = input.targetMegapixels ?? transform.defaultMegapixels;
  if (transformMilliunits(transform, target) === undefined)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} accepts output sizes of ${transform.sizes.map((price) => String(price.megapixels)).join(", ")} megapixels`,
    );
  settings.targetMegapixels = target;
  return Object.freeze(settings);
}

/** Neutral audio selection: speech takes a voice, music a length; model-specific limits are checked by validateMediaGenerationSettings. */
export const mediaAudioSelectionSchema = /* @__PURE__ */ z.lazy(() =>
  z.strictObject({
    /** Verified catalog audio model identifier. */
    model: mediaAudioModelIdSchema,
    /** Text to speak, or a description of the music; the model's `maxPromptLength` is enforced on top of this ceiling. */
    prompt: z.string().min(1).max(MAX_MEDIA_PROMPT_LENGTH),
    /** Speech only: a premade catalog voice; the model default when omitted. */
    voice: z.string().min(1).max(64).optional(),
    /** Music only: whole seconds, 3 through 600; 30 when omitted. */
    durationSeconds: z.number().int().min(3).max(600).optional(),
  }),
);
/** Caller audio selection before defaults and model-specific refinements. */
export type MediaAudioSelectionInput = z.input<
  typeof mediaAudioSelectionSchema
>;

/** Host-authorized reader for decoded reference images. */
export type MediaReferenceReader = Readonly<{
  /** Authorize and fit one reference for the selected catalog model. */
  read: (
    reference: MediaReference,
    model: string,
  ) => Promise<MediaReferenceBytes>;
}>;
const imageFormats = /* @__PURE__ */ new Set<ImageFormat>([
  "png",
  "jpeg",
  "gif",
  "webp",
]);

/**
 * Refuse a source image the operation cannot take, with plain copy, before any
 * paid call: an unsupported encoding, a source over Botanical's size bounds,
 * or an upscale whose source is already as large as the chosen output.
 */
function checkTransformSource(
  model: MediaCatalogueModel,
  transform: MediaTransform,
  settings: MediaGenerationSettings,
  image: MediaReferenceBytes,
): void {
  const { source } = transform;
  const named = (format: string) => (format === "jpeg" ? "JPEG" : "PNG");
  if (!source.formats.some((format) => format === image.format))
    throw new MediaSettingsError(
      "unsupported_type",
      `${model.label} takes ${source.formats.map(named).join(" or ")} images, not ${image.format.toUpperCase()}.`,
    );
  if (image.bytes.byteLength > source.maxBytes)
    throw new MediaSettingsError(
      "too_large",
      `That image is over ${String(source.maxBytes / (1024 * 1024))} MB, the most ${model.label} takes.`,
    );
  const pixels = image.width * image.height;
  if (pixels > source.maxPixels)
    throw new MediaSettingsError(
      "too_large",
      `That image is over ${String(source.maxPixels / 1_000_000)} megapixels, the most ${model.label} takes.`,
    );
  const target = settings.targetMegapixels;
  if (target !== undefined && pixels >= target * 1_000_000)
    throw new MediaSettingsError(
      "invalid_settings",
      `That image is already ${(pixels / 1_000_000).toFixed(1)} megapixels. Choose a larger output than ${String(target)} megapixels.`,
    );
}

/** Each picture may be 20 MiB before it is fitted, so only two are held unfitted. */
const referenceReadsAtOnce = 2;

/** Resolve only provider-accepted references through the caller's reader. */
export const resolveMediaReferences = async (
  settings: MediaGenerationSettings,
  reader: MediaReferenceReader,
  catalogue: MediaCatalogue = mediaModels,
): Promise<readonly MediaReferenceBytes[]> => {
  const model = getMediaModel(settings.model, catalogue);
  if (model === undefined)
    throw new MediaSettingsError("unknown_model", "unknown Media model");
  const references = settings.references ?? [];
  if (
    references.filter((reference) => reference.role !== "guide-video").length >
    model.input.maxReferences
  )
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} accepts at most ${String(model.input.maxReferences)} reference images`,
    );
  let totalBytes = 0;
  const resolve = async (reference: (typeof references)[number]) => {
    const image = await reader.read(reference, settings.model);
    if (reference.role === "guide-video") {
      assertGuideVideoReference(image);
    } else if (image.format === "mp4") {
      throw new MediaSettingsError(
        "unsupported_type",
        "An MP4 needs the guide-video role.",
      );
    } else if (
      !imageFormats.has(image.format) ||
      !Number.isSafeInteger(image.width) ||
      !Number.isSafeInteger(image.height) ||
      image.width < 1 ||
      image.height < 1 ||
      !referenceImageSizeIsValid(
        settings.model,
        image.width,
        image.height,
        catalogue,
      ) ||
      !(image.bytes instanceof Uint8Array) ||
      image.bytes.byteLength === 0 ||
      image.bytes.byteLength > MAX_REFERENCE_BYTES
    )
      throw new MediaSettingsError(
        "too_large",
        `reference ${reference.computerId}:${reference.path} exceeds the bounded image contract`,
      );
    if (model.transform !== null)
      checkTransformSource(model, model.transform, settings, image);
    totalBytes += image.bytes.byteLength;
    if (totalBytes > MAX_REFERENCE_BODY_BYTES)
      throw new MediaSettingsError(
        "too_large",
        "reference images exceed the total request size limit",
      );
    return Object.freeze({ ...image });
  };
  return Object.freeze(
    await Effect.runPromise(
      Effect.forEach(
        references,
        (reference) =>
          Effect.tryPromise({
            try: () => resolve(reference),
            catch: (cause) => cause,
          }),
        { concurrency: referenceReadsAtOnce },
      ),
    ),
  );
};

/** Provider JSON image input for models without multipart references. */
export type MediaJsonBody = Readonly<{
  /** Generation prompt. */
  prompt: string;
  /** Optional model-native output width. */
  width?: number;
  /** Optional model-native output height. */
  height?: number;
  /** Steps for models using the steps field. */
  steps?: number;
  /** Steps for models using the num_steps field. */
  num_steps?: number;
  /** Prompt guidance for models that take it. */
  guidance?: number;
}>;
type MutableMediaJsonBody = {
  prompt: string;
  width?: number;
  height?: number;
  steps?: number;
  num_steps?: number;
  guidance?: number;
};
/** A model-specific JSON body or multipart form ready for transport. */
export type MediaProviderPayload =
  | Readonly<{
      /** Provider input transport. */
      transport: "json";
      /** Model-native JSON input. */
      body: MediaJsonBody;
    }>
  | Readonly<{
      /** Provider input transport. */
      transport: "multipart";
      /** Platform-encoded multipart image input. */
      body: FormData;
    }>;
const mimeForFormat = (format: ImageFormat): ImageMimeType => `image/${format}`;

/** Build the exact JSON or multipart payload required by a retained model. */
export const buildProviderInput = (
  settings: MediaGenerationSettings,
  references: readonly MediaReferenceBytes[] = [],
): MediaProviderPayload => {
  const model = getGatewayModel(settings.model);
  if (model === undefined)
    throw new MediaSettingsError("unknown_model", "unknown Media model");
  if (model.sizes !== null)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} runs through the AI Gateway`,
    );
  if (references.length > model.input.maxReferences)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} accepts at most ${String(model.input.maxReferences)} reference images`,
    );
  if (model.input.referenceField === null && references.length > 0)
    throw new MediaSettingsError(
      "invalid_settings",
      `${model.id} does not accept references`,
    );
  if (model.input.transport === "json") {
    const body: MutableMediaJsonBody = {
      prompt: settings.prompt,
    };
    if (model.input.dimensions === "own") {
      if (settings.width === undefined || settings.height === undefined)
        throw new MediaSettingsError(
          "invalid_settings",
          `${model.id} needs a width and a height`,
        );
      body.width = settings.width;
      body.height = settings.height;
    }
    if (settings.steps !== undefined && model.input.steps === "steps")
      body.steps = settings.steps;
    if (settings.steps !== undefined && model.input.steps === "num_steps")
      body.num_steps = settings.steps;
    if (settings.guidance !== undefined && model.input.guidance !== null)
      body.guidance = settings.guidance;
    return Object.freeze({
      transport: "json",
      body: Object.freeze(body),
    });
  }
  const body = new FormData();
  body.append("prompt", settings.prompt);
  if (model.input.dimensions === "own") {
    body.append("width", String(settings.width));
    body.append("height", String(settings.height));
  }
  if (settings.steps !== undefined && model.input.steps === "steps")
    body.append("steps", String(settings.steps));
  references.forEach((reference, index) => {
    if (reference.format === "mp4")
      throw new MediaSettingsError(
        "unsupported_type",
        "This image model does not take guide videos.",
      );
    body.append(
      `${model.input.referenceField ?? "input_image_"}${String(index)}`,
      new Blob([new Uint8Array(reference.bytes).buffer], {
        type: mimeForFormat(reference.format),
      }),
      reference.filename ?? `reference-${String(index)}`,
    );
  });
  return Object.freeze({
    transport: "multipart",
    body,
  });
};

/** One image in a provider envelope, encoded inline or available at a URL. */
export type MediaProviderImageEntry = Readonly<{
  /** Inline base64 image data. */
  base64?: string | undefined;
  /** Inline encoded image data. */
  data?: string | undefined;
  /** HTTP image URL fetched through the host. */
  url?: string | undefined;
}>;
/** Parsed provider representation before conversion to bounded image bytes. */
export type MediaProviderOutput =
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "bytes";
      /** Generated output bytes. */
      bytes: Uint8Array;
    }>
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "response";
      /** Provider response or encoded image response. */
      response: Response;
    }>
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "encoded";
      /** Inline provider image representation. */
      encoded: string;
    }>
  | Readonly<{
      /** Outcome or model-kind discriminant. */
      kind: "entries";
      /** Provider output image entries. */
      entries: readonly MediaProviderImageEntry[];
    }>;
const providerEntrySchema = /* @__PURE__ */ z.lazy(() =>
  z
    .object({
      /** Base64-encoded image data. */
      base64: z.string().optional(),
      /** Encoded inline image data. */
      data: z.string().optional(),
      /** HTTP provider output URL. */
      url: z
        .url()
        .refine(
          (value) => /^https?:\/\//iu.test(value),
          "provider image URLs must use HTTP(S)",
        )
        .optional(),
    })
    .strict(),
);
const providerEnvelopeSchema = /* @__PURE__ */ z.lazy(() =>
  z.union([
    z.object({
      /** Encoded provider image. */
      image: z.string().min(1),
    }),
    z.object({
      /** Provider image entries. */
      image: z.array(providerEntrySchema),
    }),
    z.object({
      /** Provider output image entries. */
      images: z.array(providerEntrySchema),
    }),
  ]),
);

/** Decode the Workers AI binding's raw output at the provider boundary. */
export const mediaProviderWireSchema = /* @__PURE__ */ z.lazy(() =>
  z.union([
    providerEnvelopeSchema,
    z.instanceof(Uint8Array),
    z.instanceof(Response),
    z.custom<ReadableStream<Uint8Array>>(
      (value) => value instanceof ReadableStream,
    ),
  ]),
);
/** Supported raw provider representations, decoded by mediaProviderWireSchema. */
export type MediaProviderWire = z.output<typeof mediaProviderWireSchema>;
/** Native Workers AI output or an already decoded provider representation. */
export type MediaAiResult = Awaited<ReturnType<Ai["run"]>> | MediaProviderWire;

/** Parse the provider wire envelope before normalization. */
export const parseMediaProviderOutput = (
  value: MediaProviderWire,
): MediaProviderOutput => {
  if (value instanceof Uint8Array)
    return {
      kind: "bytes",
      bytes: value,
    };
  if (value instanceof Response)
    return {
      kind: "response",
      response: value,
    };
  if (value instanceof ReadableStream)
    return {
      kind: "response",
      response: new Response(value),
    };
  const parsed = providerEnvelopeSchema.parse(value);
  if ("image" in parsed)
    return Array.isArray(parsed.image)
      ? {
          kind: "entries",
          entries: parsed.image,
        }
      : {
          kind: "encoded",
          encoded: parsed.image,
        };
  return {
    kind: "entries",
    entries: parsed.images,
  };
};

const decodeEncoded = (
  value: string,
  maximumBytes: number,
): Uint8Array | undefined => {
  const comma = value.startsWith("data:") ? value.indexOf(",") : -1;
  const payload = comma >= 0 ? value.slice(comma + 1) : value;
  if (payload.length > Math.ceil((maximumBytes * 4) / 3) + 4) return undefined;
  const encoded = z.base64().safeParse(payload);
  if (!encoded.success) return undefined;
  const binary = atob(encoded.data);
  if (binary.length === 0 || binary.length > maximumBytes) return undefined;
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};
const encodedExceedsBound = (value: string, maximumBytes: number): boolean => {
  const comma = value.startsWith("data:") ? value.indexOf(",") : -1;
  const payload = comma >= 0 ? value.slice(comma + 1) : value;
  return payload.length > Math.ceil((maximumBytes * 4) / 3) + 4;
};
const declaredDataUrlFormat = (value: string): ImageFormat | undefined => {
  if (!value.startsWith("data:")) return undefined;
  const comma = value.indexOf(",");
  if (comma < 0) return undefined;
  const mime = value.slice(5, comma).split(";", 1)[0]?.toLowerCase();
  if (mime === "image/jpeg") return "jpeg";
  if (mime === "image/png") return "png";
  if (mime === "image/gif") return "gif";
  if (mime === "image/webp") return "webp";
  return undefined;
};
/** Host-supplied URL fetching and maximum output bytes for normalization. */
export type MediaProviderOutputOptions = Readonly<{
  /** Fetch a provider image URL through host-owned transport. */
  fetchUrl?: (url: string) => Promise<Response>;
  /** Maximum output bytes, defaulting to MAX_OUTPUT_BYTES. */
  maxBytes?: number;
}>;
/** Normalized bytes and their supported still-image encoding. */
export type MediaImageOutput = Readonly<{
  /** Bounded decoded provider bytes. */
  bytes: Uint8Array;
  /** Detected or explicitly declared image encoding. */
  format: ImageFormat;
}>;
const tryNormalizeBytes = (
  bytes: Uint8Array,
  maximumBytes: number,
  declaredFormat?: ImageFormat,
): MediaImageOutput | undefined => {
  if (bytes.byteLength === 0 || bytes.byteLength > maximumBytes)
    return undefined;
  const format = sniffImageFormat(bytes);
  if (format === undefined) return undefined;
  return { bytes, format: declaredFormat ?? format };
};
const normalizeBytes = (
  bytes: Uint8Array,
  maximumBytes: number,
  declaredFormat?: ImageFormat,
): MediaImageOutput => {
  const output = tryNormalizeBytes(bytes, maximumBytes, declaredFormat);
  if (output === undefined)
    throw new Error("provider image has an unsupported format or size");
  return output;
};

/** Normalize all retained provider envelopes into bounded image bytes. */
export const normalizeMediaProviderOutput = async (
  value: MediaProviderWire,
  options: MediaProviderOutputOptions = {},
): Promise<MediaImageOutput> => {
  const maximumBytes = options.maxBytes ?? MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1)
    throw new Error("maxBytes must be a positive safe integer");
  const parsed = parseMediaProviderOutput(value);
  if (parsed.kind === "bytes")
    return normalizeBytes(parsed.bytes, maximumBytes);
  if (parsed.kind === "response")
    return normalizeBytes(
      await readResponseBytes(parsed.response, maximumBytes),
      maximumBytes,
    );
  if (parsed.kind === "encoded") {
    if (encodedExceedsBound(parsed.encoded, maximumBytes))
      throw new Error("provider image exceeds the byte bound");
    const bytes = decodeEncoded(parsed.encoded, maximumBytes);
    if (bytes === undefined)
      throw new Error("provider image encoding is invalid");
    return normalizeBytes(
      bytes,
      maximumBytes,
      declaredDataUrlFormat(parsed.encoded),
    );
  }
  for (const entry of parsed.entries) {
    for (const encoded of [entry.base64, entry.data]) {
      if (encoded === undefined) continue;
      const bytes = decodeEncoded(encoded, maximumBytes);
      if (bytes !== undefined) {
        const normalized = tryNormalizeBytes(
          bytes,
          maximumBytes,
          declaredDataUrlFormat(encoded),
        );
        if (normalized !== undefined) return normalized;
      }
    }
    if (entry.url !== undefined) {
      const fetchUrl = options.fetchUrl ?? ((url: string) => fetch(url));
      try {
        const response = await fetchUrl(entry.url);
        return normalizeBytes(
          await readResponseBytes(response, maximumBytes),
          maximumBytes,
        );
      } catch (cause) {
        reportCatchFailure("provider-entry-fetch", cause);
        /* Try the next provider entry. */
      }
    }
  }
  throw new Error("provider returned no valid image bytes");
};

export {
  estimateImageMilliunits,
  estimateImageNeurons,
} from "./cost-estimate.js";
export { neuronsToMilliunits, USD_PER_1K_NEURONS } from "./neurons.js";
export type { ImageParams, ImageReference } from "./cost-estimate.js";

/** Authority-free video quote settings; hydrated host settings are structurally compatible. */
export type MediaVideoQuoteSettings = ReturnType<
  typeof validateMediaGenerationSelection
>;

/** Provider hold from the catalog: output seconds plus authorized guide seconds in the conservative case. */
export function estimateVideoMilliunits(
  settings: MediaVideoQuoteSettings,
  catalogue: MediaCatalogue = mediaModels,
  references: readonly Readonly<{
    format?: string;
    durationSeconds?: number;
  }>[] = [],
): number {
  const checked = validateMediaGenerationSelection(
    {
      ...settings,
      references: settings.references?.map((reference) => ({
        path: reference.path,
        role: reference.role,
      })),
      audioReferences: settings.audioReferences?.map((reference) => ({
        path: reference.path,
      })),
    },
    catalogue,
  );
  const model = getMediaModel(checked.model, catalogue);
  if (model?.video == null || checked.durationSeconds === undefined)
    throw new MediaSettingsError(
      "invalid_settings",
      "video cost requires a verified video model",
    );
  const price = model.video.prices.find(
    (candidate) => candidate.resolution === checked.resolution,
  );
  if (price === undefined)
    throw new MediaSettingsError(
      "price_unknown",
      "video price unavailable for this resolution",
    );
  const rate =
    checked.generateAudio === true
      ? price.audioMilliunitsPerSecond
      : price.silentMilliunitsPerSecond;
  const input = guideVideoInputQuote(checked, references);
  return (
    rate * checked.durationSeconds +
    (input === undefined
      ? 0
      : input.seconds * input.inputSecondMilliunits +
        input.referenceImages * input.referenceImageMilliunits)
  );
}

export { readResponseBytes } from "./preview-response.js";
