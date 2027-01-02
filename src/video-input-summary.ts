import { getGatewayModel } from "./model-catalog.js";
import type { MediaGenerationSettings, MediaReferenceBytes } from "./index.js";
import type { MediaAudioReferenceBytes } from "./audio-reference-types.js";

function bytesClass(bytes: number) {
  if (bytes === 0) return "empty";
  if (bytes <= 1_000_000) return "up-to-1MB";
  if (bytes <= 5_000_000) return "1-5MB";
  if (bytes <= 15_000_000) return "5-15MB";
  if (bytes <= 20 * 1024 * 1024) return "15MB-20MiB";
  if (bytes <= 48_000_000) return "20MiB-48MB";
  if (bytes <= 64_000_000) return "48-64MB";
  return "over-64MB";
}

function pixelClass(edge: number) {
  if (edge < 300) return "below-300";
  if (edge === 300) return "300";
  if (edge < 320) return "301-319";
  if (edge < 6000) return "320-5999";
  if (edge === 6000) return "6000";
  return "over-6000";
}

function aspectClass(width: number, height: number) {
  const aspect = width / height;
  if (aspect < 0.4) return "below-0.4";
  if (aspect === 0.4) return "0.4";
  if (aspect < 2.5) return "0.4-2.5";
  if (aspect === 2.5) return "2.5";
  return "over-2.5";
}

function audioSecondsClass(seconds: number) {
  if (seconds === 0) return "empty";
  if (seconds < 2) return "below-2";
  if (seconds <= 15) return "2-15";
  if (seconds <= 30) return "15-30";
  return "over-30";
}

/** Project actual dispatched assets onto closed, content-free facts. */
export function mediaVideoInputSummary(
  settings: MediaGenerationSettings,
  images: readonly MediaReferenceBytes[],
  audio: readonly MediaAudioReferenceBytes[],
) {
  const model = getGatewayModel(settings.model);
  if (model?.kind !== "video") return undefined;
  const roles = (settings.references ?? [])
    .filter((reference) => reference.role !== "guide-video")
    .map((reference) => reference.role ?? "first-frame");
  const encodedBytes = [...images, ...audio].reduce(
    (sum, asset) => sum + 4 * Math.ceil(asset.bytes.byteLength / 3) + 128,
    4096 + new TextEncoder().encode(JSON.stringify(settings.prompt)).byteLength,
  );
  return {
    model: model.id,
    imageCount: images.filter((image) => image.format !== "mp4").length,
    roles,
    images: images
      .filter((image) => image.format !== "mp4")
      .map((image) => ({
        width: pixelClass(image.width),
        height: pixelClass(image.height),
        aspect: aspectClass(image.width, image.height),
        format: image.format,
        bytes: bytesClass(image.bytes.byteLength),
      })),
    duration: settings.durationSeconds,
    resolution: settings.resolution,
    aspect: settings.aspectRatio,
    generateAudio: settings.generateAudio,
    virtualAvatar: settings.useVirtualAvatar ?? false,
    promptLength:
      settings.prompt.length === 0
        ? "empty"
        : settings.prompt.length <= 2000
          ? "1-2000"
          : settings.prompt.length <= 10_000
            ? "2001-10000"
            : settings.prompt.length <= 25_000
              ? "10001-25000"
              : "over-25000",
    audioCount: audio.length,
    audio: audio.map((clip) => ({
      format: clip.mimeType,
      duration: audioSecondsClass(clip.durationSeconds),
      bytes: bytesClass(clip.bytes.byteLength),
    })),
    audioTotalDuration: audioSecondsClass(
      audio.reduce((sum, clip) => sum + clip.durationSeconds, 0),
    ),
    encodedBodyBytes: bytesClass(encodedBytes),
  } as const;
}
