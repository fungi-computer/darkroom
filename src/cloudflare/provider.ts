import { aiGatewayHeaders } from "@fungi.computer/veil/ai-gateway-privacy";
import { createProviderEgress } from "@fungi.computer/veil/provider-egress";
import { z } from "zod";
import { mediaVideoInputSummary } from "../video-input-summary.js";
import * as Redacted from "effect/Redacted";
import {
  buildProviderInput,
  getGatewayModel,
  getMediaModel,
  estimateImageMilliunits,
  normalizeMediaProviderOutput,
  mediaProviderWireSchema,
  validateMediaGenerationSettings,
  type MediaModel,
  type MediaAiResult,
  type MediaAudioReferenceBytes,
  type MediaGenerationSettings,
  type MediaProvider,
  type MediaReferenceBytes,
  MediaSettingsError,
  type MediaProviderResult,
  readResponseBytes,
} from "../index.js";
import {
  MediaExecutionError,
  MediaSafetyFilterRefusal,
} from "../execution-error.js";
import {
  decodeMediaProviderErrorCategory,
  type MediaProviderDiagnostic,
} from "@fungi.computer/agar/errors";
import {
  estimateGatewayMilliunits,
  gatewayInput,
  isGatewayModel,
} from "../gateway-models.js";
import { gatewayOutputSchema } from "../gateway-wire.js";
import { videoProviderAdapters } from "../video-providers/index.js";
import {
  decodeElevenLabsResultUrl,
  ELEVENLABS_MAX_BYTES,
} from "../audio-providers/elevenlabs.js";

type ImageEstimateParams = {
  width: number;
  height: number;
  steps?: number;
  references?: readonly { width: number; height: number }[];
};

/** Quote the catalog defaults through the exact estimator used before dispatch. */
export function estimateMediaModel(model: MediaModel) {
  const checked = validateMediaGenerationSettings(
    model.kind === "audio"
      ? { model: model.id, prompt: "x" }
      : model.transform !== null
        ? {
            // A source-image operation is priced by its default output size;
            // the placeholder reference is never read.
            model: model.id,
            prompt: "x",
            references: [{ computerId: "estimate", path: "/estimate" }],
          }
        : {
            model: model.id,
            prompt: "x",
            width: model.input.defaultWidth,
            height: model.input.defaultHeight,
          },
  );
  // The placeholder reference only satisfies validation; the quote names none.
  const { references: placeholder, ...settings } = checked;
  void placeholder;
  return {
    /** An indicative quote, not an admitted generation receipt. */
    kind: "estimate" as const,
    /** Provider cost before the host's billing policy. */
    basis: "provider-cost" as const,
    /** Catalog defaults and a one-character prompt; never references. */
    settings,
    /** Estimated provider milliunits of a cent for these exact settings. */
    costMilliunits: estimate(checked, []),
  };
}

/** Workers AI results vary by model; the provider decodes them at this boundary. */
export type MediaAiPort = {
  /** Dispatch to the native Workers AI binding. */
  run(
    model: string,
    input: Parameters<Ai["run"]>[1],
    options?: AiOptions,
  ): Promise<MediaAiResult>;
};

export function estimate(
  settings: MediaGenerationSettings,
  references: readonly MediaReferenceBytes[],
): number {
  try {
    if (isGatewayModel(settings.model))
      return estimateGatewayMilliunits(settings, references);
    if (settings.width === undefined || settings.height === undefined)
      throw new MediaSettingsError(
        "invalid_settings",
        "image cost needs a width and a height",
      );
    const params: ImageEstimateParams = {
      width: settings.width,
      height: settings.height,
      references: references.map(({ width, height }) => ({ width, height })),
    };
    if (settings.steps !== undefined) params.steps = settings.steps;
    return estimateImageMilliunits(settings.model, params);
  } catch (cause) {
    throw new MediaExecutionError("estimate", { cause });
  }
}

// Workers AI prefixes upstream error messages with its numeric internal code.
// Parse only that bounded identifier; printable prose is separately decoded.
const providerFailureCode = z.lazy(() =>
  z
    .string()
    .regex(/^\d{4,5}: /u)
    .transform((message) => Number(message.split(":", 1)[0]))
    .nullable()
    .catch(null),
);

// Observed in a real Flux replay: HTTP 400/code 3030. Match the complete
// bounded refusal, not 3030 itself; the code is not documented as transient.
const outputFlaggedMessage = z
  .string()
  .regex(
    /^(?:\d{4,5}: )?(?:AiError: ){0,3}Your output has been flagged\. Please choose another prompt \/ input image combination \([0-9a-f-]{36}\)$/u,
  );

// Recognize the refusal, not the generic Workers AI error number or prompt text.
const safetyFilterMessage = z.lazy(() =>
  z.union([
    outputFlaggedMessage,
    z
      .string()
      .regex(/(?:^|:\s)(?:AiError:\s)?Input prompt contains NSFW content\b/iu),
    // Veo's documented input-policy refusal; keep its details private as well.
    // https://docs.cloud.google.com/vertex-ai/generative-ai/docs/video/responsible-ai-and-usage-guidelines
    z.string().regex(/\bit might violate our policies\b/iu),
  ]),
);

// Only a REST refusal carries its HTTP status; the binding's errors do not.
const restStatus = z.object({ status: z.number() });

/** Retain the original provider failure alongside its bounded code and category. */
async function providerFailure(
  model: string,
  cause: unknown,
  hasImageReferences: boolean,
  inputs?: ReturnType<typeof mediaVideoInputSummary>,
): Promise<MediaExecutionError> {
  // Decode vendor errors on failure, without loading their parser at host startup.
  const { providerDetail, providerReason, refusedInput } =
    await import("./provider-reason.js");
  const category = decodeMediaProviderErrorCategory(
    cause instanceof Error ? cause.name : undefined,
  );
  const code = providerFailureCode.parse(
    cause instanceof Error ? cause.message : undefined,
  );
  // Observed 2026-10-27 in a real GPT Image 2 call from the Prints UI:
  // "AiGatewayError: 2021: Insufficient AI Gateway credits" (no charge).
  // The error had only name and message; no HTTP status was recorded. This is
  // observed wording, not a general Cloudflare code guarantee. Keep numeric
  // classification at this owner.
  const message = cause instanceof Error ? cause.message : undefined;
  const safetyRefused =
    cause instanceof Error && safetyFilterMessage.safeParse(message).success;
  const classifiedReason = providerReason(
    cause instanceof Error ? cause.name : undefined,
    message,
    {
      seedanceWithImage:
        getGatewayModel(model)?.video?.provider === "seedance" &&
        hasImageReferences,
      status: restStatus.safeParse(cause).data?.status,
    },
  );
  const reason =
    classifiedReason === "reference_has_real_person"
      ? classifiedReason
      : safetyRefused
        ? "content_refused"
        : classifiedReason;
  // Plain provider sentences help only where the class alone does not explain.
  const detail = reason === undefined ? providerDetail(message) : undefined;
  const provider: MediaProviderDiagnostic = {
    category,
    code,
    ...(reason !== undefined && { reason }),
    ...(detail !== undefined && { detail }),
  };
  if (
    (reason === "invalid_input" || reason === "reference_has_real_person") &&
    inputs !== undefined
  )
    console.error(
      "media_video_input_refused",
      JSON.stringify({
        ...inputs,
        providerCode: provider.code,
        inputIssue: reason === "reference_has_real_person" ? reason : "unknown",
      }),
    );
  // Keep supplier prose out of diagnostics; only closed facts belong here.
  console.error(
    "Media provider request failed",
    {
      model,
      providerCode: provider.code,
      category: provider.category,
      ...(reason !== undefined && { reason }),
    },
    Redacted.make(cause),
  );
  return reason === "content_refused"
    ? new MediaSafetyFilterRefusal({ cause, provider })
    : new MediaExecutionError("provider", {
        cause,
        provider,
        inputRefused: refusedInput(cause) ? true : undefined,
      });
}

/** Normalize native binding headers inside the provider failure boundary. */
function mediaAiOptions(
  options: AiOptions | undefined,
  signal: AbortSignal | undefined,
): AiOptions {
  // Workerd spreads the deprecated session dictionary before extraHeaders.
  // Fold both into native Headers once so mixed-case caller values cannot
  // survive as duplicate payload-log headers on the real binding request.
  const nativeOptions: AiOptions & {
    sessionOptions?: { extraHeaders?: object };
  } = options ?? {};
  const { sessionOptions, ...bindingOptions } = nativeOptions;
  return {
    ...bindingOptions,
    ...(signal !== undefined && { signal }),
    extraHeaders: aiGatewayHeaders({
      ...sessionOptions?.extraHeaders,
      ...bindingOptions.extraHeaders,
    }),
  };
}

function gatewayNotConfigured(settings: string): MediaExecutionError {
  return new MediaExecutionError("provider", {
    cause: new Error(`${settings} not configured; no generation was sent`),
    provider: {
      category: "Error",
      code: null,
      reason: "gateway_not_configured",
    },
  });
}

/** Run a gateway model and fetch its result URL within the byte bound. */
async function generateThroughGateway(
  ai: MediaAiPort,
  settings: MediaGenerationSettings,
  references: readonly MediaReferenceBytes[],
  signal: AbortSignal | undefined,
  options: AiOptions | undefined,
  fetchResult: typeof fetch,
  outputFormat: "png" | "jpeg" | "webp" | undefined,
  audioReferences: readonly MediaAudioReferenceBytes[],
): Promise<MediaProviderResult> {
  let providerValue: MediaAiResult;
  try {
    const input = gatewayInput(
      settings,
      references,
      outputFormat,
      audioReferences,
    );
    providerValue = await ai.run(
      settings.model,
      input,
      mediaAiOptions(options, signal),
    );
  } catch (cause) {
    throw await providerFailure(
      settings.model,
      cause,
      references.length > 0,
      mediaVideoInputSummary(settings, references, audioReferences),
    );
  }
  const model = getGatewayModel(settings.model);
  const video = model?.kind === "video";
  try {
    if (model?.kind === "audio") {
      const response = await fetchResult(
        decodeElevenLabsResultUrl(providerValue),
        { signal: signal ?? null },
      );
      if (!response.ok)
        throw new MediaExecutionError("normalization", {
          provider: { category: "result_download", status: response.status },
        });
      // The result URL is the gateway's own output object; the bytes are
      // retained as fetched, within the size bound.
      return {
        bytes: await readResponseBytes(response, ELEVENLABS_MAX_BYTES),
        format: "mp3",
      };
    }
    if (video) {
      if (model.video === null)
        throw new Error("video model is missing its catalog video metadata");
      let url: string;
      try {
        url =
          videoProviderAdapters[model.video.provider].decodeResultUrl(
            providerValue,
          );
      } catch (cause) {
        throw new MediaExecutionError("normalization", {
          cause,
          outputCode: "VIDEO_RESULT_ENVELOPE",
        });
      }
      const videoBilling = videoProviderAdapters[
        model.video.provider
      ].decodeBilling?.(providerValue, settings, references);
      return {
        url,
        format: "mp4",
        ...(videoBilling !== undefined && { videoBilling }),
      };
    }
    const parsed = gatewayOutputSchema.parse(providerValue);
    return await normalizeMediaProviderOutput(
      mediaProviderWireSchema.parse({
        images: [{ url: parsed.result.image ?? parsed.result.images?.[0] }],
      }),
      { fetchUrl: (url) => fetchResult(url, { signal: signal ?? null }) },
    );
  } catch (cause) {
    if (cause instanceof MediaExecutionError) throw cause;
    throw new MediaExecutionError("normalization", { cause });
  }
}

export async function generate(
  ai: MediaAiPort,
  settings: MediaGenerationSettings,
  references: readonly MediaReferenceBytes[],
  signal?: AbortSignal,
  options?: AiOptions,
  fetchResult: typeof fetch = (input, init) => fetch(input, init),
  outputFormat?: "png" | "jpeg" | "webp",
  audioReferences: readonly MediaAudioReferenceBytes[] = [],
): Promise<MediaProviderResult> {
  const gatewayId = options?.gateway?.id.trim();
  if (gatewayId === undefined || gatewayId === "")
    throw gatewayNotConfigured("AI_GATEWAY_ID");
  if (isGatewayModel(settings.model))
    return generateThroughGateway(
      ai,
      settings,
      references,
      signal,
      options,
      fetchResult,
      outputFormat,
      audioReferences,
    );
  let body: Extract<
    ReturnType<typeof buildProviderInput>,
    { transport: "json" }
  >["body"];
  try {
    const input = buildProviderInput(settings, references);
    if (input.transport !== "json")
      throw new MediaSettingsError(
        "invalid_settings",
        `${settings.model} takes a multipart form, which the binding cannot send through AI Gateway`,
      );
    body = input.body;
  } catch (cause) {
    throw new MediaExecutionError("normalization", { cause });
  }
  return runImageModel(
    () => ai.run(settings.model, { ...body }, mediaAiOptions(options, signal)),
    settings.model,
    references.length > 0,
    signal,
  );
}

/** One image call: its capacity retry, its failure and the decoding of its result. */
async function runImageModel(
  invoke: () => Promise<MediaAiResult>,
  model: string,
  hasImageReferences: boolean,
  signal: AbortSignal | undefined,
): Promise<{ bytes: Uint8Array; format: string }> {
  let providerValue: MediaAiResult;
  try {
    providerValue = await invoke();
  } catch (cause) {
    // Only 3040 is documented as capacity temporarily exceeded:
    // https://developers.cloudflare.com/workers-ai/platform/errors/
    // One product-call retry, never a test retry.
    if (
      providerFailureCode.parse(
        cause instanceof Error ? cause.message : undefined,
      ) !== 3040 ||
      signal?.aborted
    )
      throw await providerFailure(model, cause, hasImageReferences);
    try {
      providerValue = await invoke();
    } catch (cause) {
      // One terminal diagnostic for the product call, not one per attempt.
      throw await providerFailure(model, cause, hasImageReferences);
    }
  }
  try {
    return await normalizeMediaProviderOutput(
      mediaProviderWireSchema.parse(providerValue),
    );
  } catch (cause) {
    throw new MediaExecutionError("normalization", { cause });
  }
}

/** What a multipart image model needs to be called through the AI Gateway. */
export type MediaGatewayKeys = Readonly<{
  /** Cloudflare account that owns the gateway. */
  AI_GATEWAY_ACCOUNT_ID?: string;
  /** The gateway every call is made through. */
  AI_GATEWAY_ID?: string;
  /** Cloudflare API token that may run models through that gateway. */
  AI_GATEWAY_AUTH_TOKEN?: string;
}>;

/** Flux 2's documented answer inside Cloudflare's REST envelope. */
const restSuccess = z.object({ result: z.object({ image: z.string() }) });

const restFailure = z.object({
  errors: z.tuple(
    [z.object({ code: z.number(), message: z.string() })],
    z.unknown(),
  ),
});

/** The REST refusal in the words and error name the binding gives the same one. */
async function restError(response: Response): Promise<Error> {
  const body = await response.text();
  const error = Object.assign(
    new Error(`AI Gateway answered HTTP ${String(response.status)}`),
    { status: response.status },
  );
  error.name = "InferenceUpstreamError";
  try {
    const [refusal] = restFailure.parse(JSON.parse(body)).errors;
    error.message = `${String(refusal.code)}: ${refusal.message}`;
    return error;
  } catch (cause) {
    // Not Cloudflare's envelope: the status is all that is safe to say.
    error.cause = cause;
    return error;
  }
}

/**
 * Multipart image models (Flux 2) go to the AI Gateway over Cloudflare's REST
 * API. With a gateway the Workers AI binding sends its input as JSON, so a
 * buffered form arrives empty, and it refuses a streamed one.
 * https://developers.cloudflare.com/ai-gateway/usage/rest-api/
 */
async function generateForm(
  keys: MediaGatewayKeys,
  settings: MediaGenerationSettings,
  references: readonly MediaReferenceBytes[],
  signal: AbortSignal | undefined,
  send: typeof fetch,
): Promise<{ bytes: Uint8Array; format: string }> {
  const egress = createProviderEgress(keys, { fetch: send });
  const root = egress.baseUrl("ai-gateway-run");
  if (root === null)
    throw gatewayNotConfigured(
      "AI_GATEWAY_ACCOUNT_ID, AI_GATEWAY_ID and AI_GATEWAY_AUTH_TOKEN",
    );
  let form: FormData;
  try {
    const input = buildProviderInput(settings, references);
    if (input.transport !== "multipart")
      throw new MediaSettingsError(
        "invalid_settings",
        `${settings.model} takes no multipart form`,
      );
    form = input.body;
  } catch (cause) {
    throw new MediaExecutionError("normalization", { cause });
  }
  return runImageModel(
    async () => {
      const response = await egress.fetch(
        "ai-gateway-run",
        `${root}/${settings.model}`,
        { method: "POST", body: form, signal: signal ?? null },
      );
      if (!response.ok) throw await restError(response);
      return restSuccess.parse(await response.json()).result;
    },
    settings.model,
    references.length > 0,
    signal,
  );
}

/**
 * Send multipart image models through the gateway's REST API and every other
 * model to `others`.
 */
export function withGatewayForms(
  others: MediaProvider,
  keys: MediaGatewayKeys,
  send: typeof fetch = (input, init) => fetch(input, init),
): MediaProvider {
  return (
    settings,
    references,
    signal,
    outputFormat,
    audioReferences,
    execution,
  ) =>
    getMediaModel(settings.model)?.input.transport === "multipart"
      ? generateForm(keys, settings, references, signal, send)
      : others(
          settings,
          references,
          signal,
          outputFormat,
          audioReferences,
          execution,
        );
}

/**
 * Media's provider port on the Workers AI binding, with fixed options such as
 * the AI Gateway route. Multipart models need `keys` instead of the binding.
 */
export function createWorkersAiMediaProvider(
  ai: MediaAiPort,
  options: AiOptions | undefined,
  keys: MediaGatewayKeys,
): MediaProvider {
  return withGatewayForms(
    (settings, references, signal, outputFormat, audioReferences, execution) =>
      generate(
        ai,
        settings,
        references,
        signal,
        execution === undefined || options?.gateway === undefined
          ? options
          : {
              ...options,
              gateway: {
                ...options.gateway,
                metadata: {
                  ...options.gateway.metadata,
                  fungi_execution_id: execution.executionId,
                },
              },
            },
        undefined,
        outputFormat,
        audioReferences,
      ),
    keys,
  );
}
