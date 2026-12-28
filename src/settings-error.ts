/**
 * Why Media settings or a private image could not be used, in closed names a
 * log line may carry. The message beside a reason is for the person.
 */
export const mediaSettingsReasons = [
  /** What was asked for is not offered or not complete. */
  "invalid_settings",
  "unknown_model",
  "price_unknown",
  "invalid_path",
  /** The file, reference or saved source is not there to read. */
  "unavailable",
  "too_large",
  /** The bytes are not a picture or clip this can read. */
  "unsupported_type",
  "encode_failed",
  "provider_billing",
  "unknown",
] as const;
/** One of {@link mediaSettingsReasons}. */
export type MediaSettingsReason = (typeof mediaSettingsReasons)[number];

/** Settings that cannot be used for a Media operation or private image preview. */
export class MediaSettingsError extends Error {
  constructor(
    /** The closed cause, safe for a log line. */
    readonly reason: MediaSettingsReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "MediaSettingsError";
  }
}

/** The sentences an image refusal carries across the Hub edge, by cause. */
const imageRefusals = new Map<string, MediaSettingsReason>([
  ["image is not a supported image", "unsupported_type"],
  ["image exceeds the byte limit", "too_large"],
  ["image exceeds the preview pixel limit", "too_large"],
  ["view dimension is out of bounds", "invalid_settings"],
]);

/** The cause behind an image refusal that arrives only as its sentence. */
export function imageRefusalReason(sentence: string): MediaSettingsReason {
  if (sentence.startsWith("Cloudflare Images could not re-encode"))
    return "encode_failed";
  if (sentence.startsWith("Cloudflare Images is not available"))
    return "provider_billing";
  return imageRefusals.get(sentence) ?? "unknown";
}
