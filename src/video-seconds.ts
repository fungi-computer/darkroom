import { reportCatchFailure } from "./failure.js";

/**
 * Seconds measured in a supplier's finished video, or null when it is no
 * readable MP4. The media parser loads only when a host asks.
 */
export async function measureVideoSeconds(
  bytes: Uint8Array,
): Promise<number | null> {
  const { readVideoSeconds } = await import("./audio-assembly.js");
  try {
    return await readVideoSeconds(bytes);
  } catch (cause) {
    // Exact bytes that cannot be parsed never become readable on a retry.
    reportCatchFailure("media-video-seconds", cause);
    return null;
  }
}
