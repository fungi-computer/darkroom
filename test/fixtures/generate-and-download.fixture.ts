import { generate } from "../../src/cloudflare/provider.js";
import { downloadDeliveredVideo } from "../../src/delivered-video.js";

/** Exercise both current provider boundaries in decoding laws; durable checkpoint laws use the real owner. */
export async function generateAndDownload(
  ...args: Parameters<typeof generate>
) {
  const result = await generate(...args);
  return "url" in result
    ? {
        bytes: await downloadDeliveredVideo(result, args[5]),
        format: result.format,
      }
    : result;
}
