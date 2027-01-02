import { MediaExecutionError } from "../execution-error.js";
import { guideVideoInputQuote, videoBillingSchema } from "../guide-video.js";
import * as z from "zod";
import { MediaSettingsError } from "../settings-error.js";
import type {
  MediaGuidedReferenceRole,
  MediaVideoResolution,
} from "../model-catalog.js";
import { resultUrl } from "../gateway-wire.js";
import { videoDataUri, imageDataUri } from "./reference-encoding.js";
import type { VideoProviderAdapter } from "./types.js";

/** MiniMax's documented `content[]` image role, distinct from our neutral one. */
export type MinimaxReferenceRole = "first_frame" | "reference_image";
/** One MiniMax `content[]` entry, exactly as its schema documents it. */
export type MinimaxContentItem =
  | { type: "text"; text: string }
  | { type: "video_url"; video_url: { url: string }; role: "reference_video" }
  | {
      type: "image_url";
      image_url: { url: string };
      role: MinimaxReferenceRole;
    };
/** MiniMax's documented uppercase resolution literal. */
export type MinimaxResolution = "480P" | "720P" | "768P" | "1080P" | "4K";
/** MiniMax H3 Max's documented provider body: multimodal `content[]`, not a
 * flat prompt/image/duration object. */
export type MinimaxGatewayInput = {
  content: MinimaxContentItem[];
  duration: number;
  resolution: MinimaxResolution;
  ratio: string;
  extra?: { prompt_expansion_mode: "disabled" };
};
/** Our lowercase selector to MiniMax's documented uppercase wire literal. */
const minimaxResolutionWire = {
  "480p": "480P",
  "720p": "720P",
  "768p": "768P",
  "1080p": "1080P",
  "4k": "4K",
} satisfies Record<MediaVideoResolution, MinimaxResolution>;
/** Our neutral reference role to MiniMax's documented `content[]` role. */
const minimaxRoleWire = {
  "first-frame": "first_frame",
  reference: "reference_image",
} satisfies Partial<Record<MediaGuidedReferenceRole, MinimaxReferenceRole>>;

/** MiniMax's documented task wrapper: `{task: {status, content: {url}}}`,
 * distinct from the Unified gateway's `{state, result}` shape Seedance and
 * Veo normalize into. https://developers.cloudflare.com/ai/models/minimax/h3-max/ */
const minimaxTaskOutputSchema = z.lazy(() =>
  z.looseObject({
    task: z.looseObject({
      status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
      content: z.looseObject({ url: resultUrl.optional() }).optional(),
    }),
  }),
);

const minimaxUsageSchema = z.looseObject({
  task: z.looseObject({
    usage: z.looseObject({
      total_seconds: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      input_seconds: z.number().int().nonnegative(),
      output_seconds: z.number().int().positive(),
      input_image_count: z.number().int().nonnegative(),
    }),
  }),
});

export const minimaxVideoAdapter: VideoProviderAdapter = {
  buildInput(checked, references, model) {
    if (checked.generateAudio !== undefined)
      throw new MediaSettingsError(
        "invalid_settings",
        `${model.id} does not support an audio choice`,
      );
    const content: MinimaxContentItem[] = [
      { type: "text", text: checked.prompt },
    ];
    let guideContent: MinimaxContentItem | undefined;
    references.forEach((image, index) => {
      const role = checked.references?.[index]?.role;
      if (role === "guide-video") {
        if (image.format !== "mp4")
          throw new MediaSettingsError(
            "invalid_settings",
            "Guide video must be a saved MP4.",
          );
        guideContent = {
          type: "video_url",
          video_url: { url: videoDataUri(image) },
          role: "reference_video",
        };
        return;
      }
      if (image.format === "mp4")
        throw new MediaSettingsError(
          "invalid_settings",
          "An MP4 needs the guide-video role.",
        );
      const wireRole =
        role === undefined || role === "last-frame"
          ? undefined
          : minimaxRoleWire[role];
      if (wireRole === undefined)
        throw new MediaSettingsError(
          "invalid_settings",
          "video reference role was not admitted",
        );
      content.push({
        type: "image_url",
        image_url: { url: imageDataUri(image) },
        role: wireRole,
      });
    });
    if (guideContent !== undefined) content.push(guideContent);
    const input: MinimaxGatewayInput = {
      content,
      duration: checked.durationSeconds,
      resolution: minimaxResolutionWire[checked.resolution],
      ratio: checked.aspectRatio,
      ...(checked.references?.some(
        (reference) => reference.role === "guide-video",
      ) && { extra: { prompt_expansion_mode: "disabled" } as const }),
    };
    return input;
  },
  decodeBilling(providerValue, settings, references) {
    const input = guideVideoInputQuote(settings, references);
    if (input === undefined) return undefined;
    const parsed = minimaxUsageSchema.safeParse(providerValue);
    if (!parsed.success) {
      console.info("media_video_supplier_usage", {
        model: settings.model,
        usage: "unusable",
      });
      throw new MediaExecutionError("normalization", {
        outputCode: "VIDEO_BILLING_USAGE",
        cause: new Error(
          "Guided supplier billing usage is missing or inconsistent.",
        ),
      });
    }
    const usage = parsed.data.task.usage;
    // A guide in the request does not establish positive supplier-reported input usage.
    // These are supplier-reported quantities, not an invoice or inferred MP4 facts.
    // Log only decoded numbers: never a prompt, URL, body or private task data.
    console.info("media_video_supplier_usage", {
      model: settings.model,
      inputSeconds: usage.input_seconds,
      outputSeconds: usage.output_seconds,
      totalSeconds: usage.total_seconds,
      inputImageCount: usage.input_image_count,
    });
    const billing = videoBillingSchema.safeParse({
      inputSeconds: usage.input_seconds,
      outputSeconds: usage.output_seconds,
      inputImageCount: usage.input_image_count,
    });
    if (
      !billing.success ||
      usage.total_seconds !== usage.input_seconds + usage.output_seconds ||
      usage.input_seconds > input.seconds ||
      usage.output_seconds > (settings.durationSeconds ?? 0) ||
      usage.input_image_count !==
        references.filter((reference) => reference.format !== "mp4").length
    )
      throw new MediaExecutionError("normalization", {
        outputCode: "VIDEO_BILLING_USAGE",
        cause: new Error(
          "Guided supplier usage contradicts its references or exceeds its admission.",
        ),
      });
    return billing.data;
  },
  decodeResultUrl(providerValue) {
    const parsed = minimaxTaskOutputSchema.parse(providerValue);
    if (parsed.task.status !== "succeeded")
      throw new Error(`minimax video task ${parsed.task.status}`);
    const url = parsed.task.content?.url;
    if (url === undefined) throw new Error("minimax video task has no URL");
    return url;
  },
};
