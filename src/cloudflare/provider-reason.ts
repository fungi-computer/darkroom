import { z } from "zod";
import JSON5 from "json5";
import {
  type MediaProviderReason,
  mediaProviderDetailMax,
} from "@fungi.computer/agar/errors";

/**
 * Documented numeric codes, by failure class.
 * Workers AI: https://developers.cloudflare.com/workers-ai/platform/errors/
 * AI Gateway: https://developers.cloudflare.com/ai-gateway/reference/troubleshooting/
 * 2021 is also observed (receipts/prints-e2e: "AiGatewayError: 2021: Insufficient
 * AI Gateway credits"). Codes the docs do not state stay unclassified.
 */
const reasonByCode: ReadonlyMap<number, MediaProviderReason> = new Map([
  // Gateway or provider rejected the request as invalid ("7003: Model execution
  // failed (User Input Error): <REASON>"), or the body/size/base64 was unusable.
  [7003, "invalid_input"],
  [3003, "invalid_input"],
  [3006, "invalid_input"],
  [5004, "invalid_input"],
  // Request rate or Workers AI capacity.
  // The gateway's own rate limit; its troubleshooting page does not list it.
  [2003, "rate_limited"],
  [2018, "rate_limited"],
  [3040, "rate_limited"],
  // Prepaid gateway balance.
  [2021, "credits_exhausted"],
  [2052, "credits_exhausted"],
  // Daily allocation used up.
  [3036, "spending_limit"],
  // Timeout.
  [3007, "timeout"],
  // Provider or gateway could not answer.
  [7005, "provider_unavailable"],
  [2002, "provider_unavailable"],
  [2005, "provider_unavailable"],
]);

/** What an HTTP status alone says, for a refusal with no code we know. */
const reasonByStatus: ReadonlyMap<number, MediaProviderReason> = new Map([
  [429, "rate_limited"],
  [502, "provider_unavailable"],
  [503, "provider_unavailable"],
  [504, "timeout"],
]);

// "<code>: <rest>", optionally led by the gateway's own "AiGatewayError: ".
const providerMessage = z
  .string()
  .regex(/^(?:Ai(?:Gateway)?Error: )*\d{4,5}: /u)
  .transform((message) => {
    // The regex above guarantees "<code>: " follows the optional prefixes.
    const body = message.replace(/^(?:Ai(?:Gateway)?Error: )*/u, "");
    const cut = body.indexOf(": ");
    return { code: Number(body.slice(0, cut)), rest: body.slice(cut + 2) };
  });

// Cloudflare includes ByteDance's structured error in this message. The
// recorded envelope uses object-literal syntax too; JSON5 owns that decoding.
const realPersonRefusal = z
  .string()
  .regex(/^Model execution failed \(User Input Error\): /u)
  .transform((message) =>
    message.replace(/^Model execution failed \(User Input Error\): /u, ""),
  )
  .transform((body, context) => {
    try {
      const decoded: unknown = JSON5.parse(body);
      return decoded;
    } catch {
      context.addIssue({
        code: "custom",
        message: "Unrecognized provider error body",
      });
      return z.NEVER;
    }
  })
  .pipe(
    z.object({
      error: z.object({
        code: z.literal(
          "InputImageSensitiveContentDetected.PrivacyInformation",
        ),
      }),
    }),
  );

// Native Miniflare's local AI stub has no code field. Decode its complete
// vendor grammar here, alongside Workers AI's numeric message grammar.
const disabledRemoteBinding = z.literal("Binding AI needs to be run remotely");

// Never print keys, URLs, ids or structured bodies: plain words only.
const safeSentence = z
  .string()
  .trim()
  .min(1)
  .max(mediaProviderDetailMax)
  // Quotes, slashes and underscores carry validation sentences such as
  // "must have required property 'fps'"; query, fragment and URL syntax stay out.
  .regex(/^[\p{L}\p{N} .,'’":;()/_-]+$/u)
  .refine((text) => !text.includes("//"))
  .refine((text) => !/[A-Za-z0-9_./-]{20,}/u.test(text))
  .refine(
    (text) => !/key|token|secret|bearer|password|authorization/iu.test(text),
  );

// This is narrower than the display reason. A supplier payload or arbitrary
// explanation can describe moderation after generation, even under 7003.
const inputRefusal = z.object({
  name: z.enum(["Error", "InferenceUpstreamError"]),
  status: z.literal(400).optional(),
  message: z.enum([
    "7003: User Input Error",
    "7003: Model execution failed (User Input Error): User Input Error",
  ]),
});

/** Only the original binding error can prove an input refusal. */
export function refusedInput(cause: unknown): boolean {
  return cause instanceof Error && inputRefusal.safeParse(cause).success;
}

/** The reason a provider failure is classified under, from its documented code or wording. */
export function providerReason(
  name: string | undefined,
  message: string | undefined,
  context: { seedanceWithImage: boolean; status?: number | undefined },
): MediaProviderReason | undefined {
  // Native Miniflare AI binding error, reproduced with Wrangler 4.159.0 and
  // dev.remote: false. This is local configuration, not a provider outage.
  if (disabledRemoteBinding.safeParse(message).success)
    return "remote_binding_disabled";
  if (name === "TimeoutError") return "timeout";
  const byStatus =
    context.status === undefined
      ? undefined
      : reasonByStatus.get(context.status);
  const parsed = providerMessage.safeParse(message);
  if (!parsed.success) return byStatus;
  // The binding normally omits HTTP status. A conflicting response must
  // never turn a server failure into evidence of an input refusal.
  if (
    parsed.data.code === 7003 &&
    context.status !== undefined &&
    context.status !== 400
  )
    return byStatus;
  if (
    context.seedanceWithImage &&
    parsed.data.code === 7003 &&
    realPersonRefusal.safeParse(parsed.data.rest).success
  )
    return "reference_has_real_person";
  return reasonByCode.get(parsed.data.code) ?? byStatus;
}

/**
 * The provider's own short sentence, when it is plain words. For 7003 it is the
 * <REASON> after "Model execution failed (User Input Error): ".
 */
export function providerDetail(
  message: string | undefined,
): string | undefined {
  const parsed = providerMessage.safeParse(message);
  if (!parsed.success) return undefined;
  const reason =
    /^Model execution failed \(User Input Error\): ([\s\S]*)$/u.exec(
      parsed.data.rest,
    );
  const sentence = safeSentence.safeParse(
    (reason?.[1] ?? parsed.data.rest).replace(/^(?:AiError: )+/u, ""),
  );
  if (!sentence.success) return undefined;
  // The generic input-error label is not an explanation, even when wrapped
  // in the model-execution envelope. Keep its numeric invalid-input cause.
  return parsed.data.code === 7003 && sentence.data === "User Input Error"
    ? undefined
    : sentence.data;
}
