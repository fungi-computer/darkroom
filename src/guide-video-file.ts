import type { MediaReferenceBytes } from "./index.js";
import { assertGuideVideoReference } from "./guide-video.js";
import { MAX_REFERENCE_BYTES } from "./reference-limits.js";
import { MediaSettingsError } from "./settings-error.js";

// Apart from guide-video.ts, which every App's backend carries for its schemas:
// only a host that reads the clip needs the MP4 parser.

/** Read container and track facts with the maintained MP4 parser; never decode an MP4 as an image. */
export async function readGuideVideoReference(
  bytes: Uint8Array,
): Promise<MediaReferenceBytes> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_REFERENCE_BYTES)
    throw new MediaSettingsError(
      "too_large",
      "Guide video exceeds the Media reference byte limit.",
    );
  const { Input, BufferSource, MP4 } = await import("./audio-assembly.js");
  const clip = new Input({ formats: [MP4], source: new BufferSource(bytes) });
  try {
    if (!(await clip.canRead()))
      throw new MediaSettingsError(
        "unsupported_type",
        "Guide video must be a readable MP4.",
      );
    const track = await clip.getPrimaryVideoTrack();
    if (track === null)
      throw new MediaSettingsError(
        "unsupported_type",
        "Guide video must contain a video track.",
      );
    const result = {
      bytes,
      format: "mp4" as const,
      width: await track.getDisplayWidth(),
      height: await track.getDisplayHeight(),
      durationSeconds: await track.computeDuration(),
    };
    assertGuideVideoReference(result);
    return Object.freeze(result);
  } catch (cause) {
    if (cause instanceof MediaSettingsError) throw cause;
    throw new MediaSettingsError(
      "unsupported_type",
      "Guide video must be a readable MP4.",
      { cause },
    );
  } finally {
    clip.dispose();
  }
}
