import { imageSize } from "image-size";
import { reportCatchFailure } from "./failure.js";
import { MAX_IMAGE_PREVIEW_BYTES } from "./preview-response.js";

/**
 * The size a viewer shows a finished picture or video at, read from the file
 * itself: a supplier may answer with other proportions than were asked for.
 * Null when the file states none.
 */
export async function mediaSize(
  bytes: Uint8Array,
  kind: "image" | "video",
): Promise<Readonly<{ width: number; height: number }> | null> {
  try {
    if (kind === "image") {
      const {
        width,
        height,
        orientation = 1,
      } = imageSize(
        // A header comes first: a larger picture is not read any further.
        bytes.subarray(0, MAX_IMAGE_PREVIEW_BYTES),
      );
      // Exif orientations 5 to 8 lie on their side.
      return orientation > 4
        ? { width: height, height: width }
        : { width, height };
    }
    const { videoSize } = await import("./audio-assembly.js");
    return await videoSize(bytes);
  } catch (cause) {
    reportCatchFailure("media-size", cause);
    return null;
  }
}
