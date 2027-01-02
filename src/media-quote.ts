import { estimate } from "./cloudflare/provider.js";
import {
  mediaUnits,
  quoteNeedsReferences,
  type MediaUnits,
} from "./gateway-models.js";
import {
  resolveMediaReferences,
  validateMediaGenerationSettings,
  type MediaGenerationSettingsInput,
  type MediaReferenceReader,
} from "./index.js";

/** The provider cost of one exact generation request, before any billing policy. */
export type MediaQuote = Readonly<
  MediaUnits & {
    /** Provider milliunits of a cent, as admission would estimate them. */
    providerCostMilliunits: number;
  }
>;

/**
 * Quote one exact request: the same settings validation, estimator and billing
 * units a generation uses at admission, run without dispatching anything. The
 * reference pictures are read only when the quote depends on them; making the
 * media reads and checks them all. A host applies its billing policy to this
 * per output unit plus separately priced conditioning, the way its metering
 * does, so the quote and admission hold match for the same authorized files.
 */
export async function quoteMediaGeneration(
  raw: MediaGenerationSettingsInput,
  references: MediaReferenceReader,
): Promise<MediaQuote> {
  const settings = validateMediaGenerationSettings(raw);
  const resolved =
    quoteNeedsReferences(settings.model) ||
    settings.references?.some((reference) => reference.role === "guide-video")
      ? await resolveMediaReferences(settings, references)
      : [];
  return {
    ...mediaUnits(settings, undefined, resolved),
    providerCostMilliunits: estimate(settings, resolved),
  };
}
