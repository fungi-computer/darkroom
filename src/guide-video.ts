import { z } from "zod";
import type { MediaReferenceBytes } from "./index.js";
import { MAX_REFERENCE_BYTES } from "./reference-limits.js";
import { MediaSettingsError } from "./settings-error.js";

/** The retained successful single-shot template uses a five-second MP4. */
const maxGuideSeconds = 5;
/** Decoded saved-reference facts used by the quote, never caller assertions. */
export type VideoFacts = Readonly<{
  format?: string;
  durationSeconds?: number;
}>;

function guideSeconds(facts: VideoFacts | undefined): number {
  const seconds = facts?.durationSeconds;
  if (
    facts?.format !== "mp4" ||
    seconds === undefined ||
    !Number.isFinite(seconds) ||
    seconds < 2 ||
    seconds > maxGuideSeconds
  )
    throw new MediaSettingsError(
      "invalid_settings",
      "Guide video must be a readable MP4, at least 2 and at most 5 seconds.",
    );
  return seconds;
}

/** One owner for the captured guide's duration, dimensions and byte bounds. */
export function assertGuideVideoReference(
  reference: MediaReferenceBytes,
): asserts reference is Extract<MediaReferenceBytes, { format: "mp4" }> {
  guideSeconds(reference);
  if (
    reference.bytes.byteLength === 0 ||
    reference.bytes.byteLength > MAX_REFERENCE_BYTES
  )
    throw new MediaSettingsError(
      "too_large",
      "Guide video exceeds the Media reference byte limit.",
    );
  if (
    ![reference.width, reference.height].every(
      (value) => Number.isSafeInteger(value) && value > 0 && value <= 4_096,
    )
  )
    throw new MediaSettingsError(
      "invalid_settings",
      "Guide video has invalid dimensions.",
    );
}

/** Read authorized saved-guide facts without guessing the supplier's rounding rule. */
function guideVideoInputSeconds(
  settings: Readonly<{ references?: readonly Readonly<{ role?: string }>[] }>,
  references: readonly VideoFacts[],
): number {
  const index =
    settings.references?.findIndex(
      (reference) => reference.role === "guide-video",
    ) ?? -1;
  return index < 0 ? 0 : guideSeconds(references[index]);
}

/** Native conditioning rates and conservative quantities, separate from output seconds. */
export type MediaVideoInputQuote = Readonly<{
  /** Input-video seconds, never output seconds. */
  seconds: number;
  /** Billable reference images after the two-image free allowance. */
  referenceImages: number;
  /** Supplier list milliunits per input-video second. */
  inputSecondMilliunits: number;
  /** Supplier list milliunits per billable reference image. */
  referenceImageMilliunits: number;
}>;

/**
 * MiniMax H3 Max's list, per input-video second at the output's resolution:
 * 480P $0.0553, 768P $0.143. Pictures after two free per task: $0.074 each.
 * https://platform.minimax.io/docs/pricing/overview.md (2027-01-02).
 * These are list prices, not an invoice or a verified Cloudflare account rate.
 */
const inputSecondMilliunits = { "480p": 5_530, "768p": 14_300 } as const;

/** The rate for one output resolution; a guide has no price at any other. */
function inputSecondRate(resolution: string | undefined): number {
  if (resolution === "480p" || resolution === "768p")
    return inputSecondMilliunits[resolution];
  throw new MediaSettingsError(
    "price_unknown",
    "A guide video is priced at 480p and 768p only.",
  );
}

export function guideVideoInputQuote(
  settings: Readonly<{
    resolution?: string | undefined;
    references?: readonly Readonly<{ role?: string }>[];
  }>,
  references: readonly VideoFacts[],
): MediaVideoInputQuote | undefined {
  if (guideVideoInputSeconds(settings, references) === 0) return undefined;
  return {
    // Input billing rounds to integer seconds but its rounding rule is undocumented.
    // Hold the entire supported five-second window, not a guessed fractional rule.
    seconds: maxGuideSeconds,
    referenceImages: Math.max(
      0,
      references.filter((reference) => reference.format !== "mp4").length - 2,
    ),
    inputSecondMilliunits: inputSecondRate(settings.resolution),
    referenceImageMilliunits: 7_400,
  };
}

/** Declaration-safe supplier usage; prices remain pinned in Billing's admission, not inferred from an invoice. */
export type MediaVideoBilling = Readonly<{
  /** Supplier-reported input-video seconds. */
  inputSeconds: number;
  /** Supplier-reported output-video seconds. */
  outputSeconds: number;
  /** All supplied images, including the per-task free allowance. */
  inputImageCount: number;
}>;

/** Private supplier quantities pinned before downloading a guided result. */
export const videoBillingSchema: z.ZodType<MediaVideoBilling> =
  /* @__PURE__ */ z.lazy(() =>
    z.strictObject({
      inputSeconds: z.number().int().nonnegative().max(5),
      outputSeconds: z.number().int().positive().max(5),
      inputImageCount: z.number().int().nonnegative().max(4),
    }),
  );

/** Billable conditioning quantities; the first two images are free per task. */
export function videoConditioningUsage(
  billing: MediaVideoBilling,
): Pick<MediaVideoInputQuote, "seconds" | "referenceImages"> {
  return {
    seconds: billing.inputSeconds,
    referenceImages: Math.max(0, billing.inputImageCount - 2),
  };
}
