import { MediaSettingsError } from "../settings-error.js";
import { gatewayOutputSchema } from "../gateway-wire.js";
import {
  audioDataUri,
  imageBase64,
  imageDataUri,
} from "./reference-encoding.js";
import type { VideoProviderAdapter } from "./types.js";

export type UnifiedGatewayInput = {
  prompt: string;
  duration: string | number;
  resolution: string;
  aspect_ratio: string;
  generate_audio?: boolean;
  image?: string;
  last_frame_image?: string;
  reference_images?: string[];
  reference_audios?: string[];
  image_input?: string;
  fps?: 24;
  camera_fixed?: boolean;
  watermark?: boolean;
  use_virtual_avatar?: boolean;
  output_format?: "mp4";
};

/**
 * Seedance and Veo share the Unified AI gateway's `{state, result}` answer
 * and a flat prompt/image request body; only a few fields differ by
 * provider, handled inline below.
 */
export const unifiedVideoAdapter: VideoProviderAdapter = {
  buildInput(checked, references, model, audioReferences) {
    const veo = model.video?.provider === "veo";
    const input: UnifiedGatewayInput = {
      prompt: checked.prompt,
      duration: veo
        ? `${String(checked.durationSeconds)}s`
        : checked.durationSeconds,
      resolution: checked.resolution,
      aspect_ratio: checked.aspectRatio,
    };
    if (!veo) {
      // Every Seedance input schema lists these in `required`, with
      // `additionalProperties: false`; the gateway refuses a body without
      // them. Send the documented defaults (24 fps, fixed camera off, no
      // watermark). AI-character references opt in explicitly; Seedance 2.5
      // also requires the container. https://developers.cloudflare.com/ai/models/bytedance/seedance-2.5/schema-input.json
      input.fps = 24;
      input.camera_fixed = false;
      input.watermark = false;
      input.use_virtual_avatar = checked.useVirtualAvatar ?? false;
      if (model.id === "bytedance/seedance-2.5") input.output_format = "mp4";
    }
    if (checked.generateAudio !== undefined)
      input.generate_audio = checked.generateAudio;
    const referenceImages: string[] = [];
    references.forEach((image, index) => {
      const role = checked.references?.[index]?.role;
      if (veo) {
        input.image_input = imageBase64(image);
      } else if (role === "first-frame") {
        input.image = imageDataUri(image);
      } else if (role === "last-frame") {
        input.last_frame_image = imageDataUri(image);
      } else if (role === "reference") {
        referenceImages.push(imageDataUri(image));
      } else
        throw new MediaSettingsError(
          "invalid_settings",
          "video reference role was not admitted",
        );
    });
    if (referenceImages.length > 0) input.reference_images = referenceImages;
    if (audioReferences.length > 0)
      input.reference_audios = audioReferences.map(audioDataUri);
    return input;
  },
  decodeResultUrl(providerValue) {
    const parsed = gatewayOutputSchema.parse(providerValue);
    if (parsed.state !== "Completed")
      throw new Error("gateway video result is not completed");
    if (parsed.result.video === undefined)
      throw new Error("gateway video result has no URL");
    return parsed.result.video;
  },
};
