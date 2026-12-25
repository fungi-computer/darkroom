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
 * per unit, the way its metering does, so the number matches the charge.
 */
export async function quoteMediaGeneration(
  raw: MediaGenerationSettingsInput,
  references: MediaReferenceReader,
): Promise<MediaQuote> {
  const settings = validateMediaGenerationSettings(raw);
  const resolved = quoteNeedsReferences(settings.model)
    ? await resolveMediaReferences(settings, references)
    : [];
  return {
    ...mediaUnits(settings),
    providerCostMilliunits: estimate(settings, resolved),
  };
}
