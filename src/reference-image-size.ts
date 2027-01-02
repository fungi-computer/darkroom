import {
  getMediaModel,
  mediaModels,
  type MediaCatalogue,
} from "./model-catalog.js";
import { MediaSettingsError } from "./settings-error.js";
import type { ImageFormat } from "./index.js";

const MIN_VIDEO_REFERENCE_DIMENSION = 320;

/** One owner for both native fitting and the resolved-reference boundary. */
function sizing(modelId: string, catalogue: MediaCatalogue) {
  const model = getMediaModel(modelId, catalogue);
  if (model === undefined)
    throw new MediaSettingsError("unknown_model", "unknown Media model");
  return model.video === null && model.input.referenceDimension !== null
    ? { edge: "long" as const, dimension: model.input.referenceDimension }
    : { edge: "short" as const, dimension: MIN_VIDEO_REFERENCE_DIMENSION };
}

/** Aspect-preserving native resize; only video references may be enlarged. */
export function referenceImageTransform(
  modelId: string,
  width: number,
  height: number,
  catalogue: MediaCatalogue = mediaModels,
) {
  const rule = sizing(modelId, catalogue);
  const edge =
    rule.edge === "short" ? Math.min(width, height) : Math.max(width, height);
  const ratio =
    rule.edge === "short"
      ? rule.dimension / edge
      : Math.min(1, rule.dimension / edge);
  // A video's bounding box must not round its long edge down and squeeze
  // the actual decoded short edge below the provider minimum.
  const round = rule.edge === "short" ? Math.ceil : Math.round;
  return {
    width: Math.max(1, round(width * ratio)),
    height: Math.max(1, round(height * ratio)),
    // Small video frames must grow; image references must never grow.
    fit: rule.edge === "short" ? ("contain" as const) : ("scale-down" as const),
  };
}

/** Validate actual decoded output, rather than trusting requested resize dimensions. */
export function referenceImageSizeIsValid(
  modelId: string,
  width: number,
  height: number,
  catalogue: MediaCatalogue = mediaModels,
): boolean {
  const rule = sizing(modelId, catalogue);
  return rule.edge === "short"
    ? Math.min(width, height) >= rule.dimension
    : Math.max(width, height) <= rule.dimension;
}

/**
 * Accepted input, not preferred encoding. Transform facts come from the catalog;
 * GPT Image's GIF refusal comes from gateway-models.ts. The other provider paths
 * forward all four decoded formats as MIME-tagged bytes or base64; their role
 * admission does not impose another format restriction.
 */
export function referenceImageFormatIsAccepted(
  modelId: string,
  format: ImageFormat,
  catalogue: MediaCatalogue = mediaModels,
): boolean {
  const model = getMediaModel(modelId, catalogue);
  if (model === undefined)
    throw new MediaSettingsError("unknown_model", "unknown Media model");
  if (model.transform !== null)
    return model.transform.source.formats.some(
      (accepted) => accepted === format,
    );
  return model.id !== "openai/gpt-image-2" || format !== "gif";
}

/** The encoding the selected model's fitted references are sent in. */
export function referenceImageFormat(
  modelId: string,
  catalogue: MediaCatalogue = mediaModels,
) {
  const model = getMediaModel(modelId, catalogue);
  if (model === undefined)
    throw new MediaSettingsError("unknown_model", "unknown Media model");
  return model.input.referenceFormat === "webp"
    ? ("image/webp" as const)
    : ("image/png" as const);
}
