import { expect, it, vi } from "vitest";
import sharp from "sharp";
import { MAX_REFERENCE_BODY_BYTES, MAX_REFERENCE_BYTES } from "../src/index.js";
import { quoteMediaGeneration } from "../src/media-quote.js";
import {
  createImagesReferenceFitter,
  type MediaImagePort,
} from "../src/cloudflare/reference-images.js";

/** Real local codecs behind the Images port; no inference or remote Images call. */
function pixelImages() {
  const encode = vi.fn(
    async (
      input: ReadableStream<Uint8Array>,
      options: Parameters<ReturnType<MediaImagePort["input"]>["transform"]>[0],
      encoding: Parameters<
        ReturnType<ReturnType<MediaImagePort["input"]>["transform"]>["output"]
      >[0],
    ) => {
      const formats = {
        "image/png": "png",
        "image/jpeg": "jpeg",
        "image/webp": "webp",
      } as const;
      const bytes = await sharp(await new Response(input).arrayBuffer())
        .resize({
          width: options.width,
          height: options.height,
          fit: "inside",
          withoutEnlargement: options.fit === "scale-down",
        })
        .toFormat(
          formats[encoding.format],
          "quality" in encoding ? { quality: encoding.quality } : {},
        )
        .toBuffer();
      return { response: () => new Response(new Uint8Array(bytes)) };
    },
  );
  const images: MediaImagePort = {
    info: async (input) => {
      const bytes = await new Response(input).arrayBuffer();
      const info = await sharp(bytes).metadata();
      return {
        format: `image/${info.format}`,
        width: info.width,
        height: info.height,
        fileSize: bytes.byteLength,
      };
    },
    input: (input) => ({
      transform: (options) => ({
        output: (encoding) => encode(input, options, encoding),
      }),
    }),
  };
  return { images, encode };
}

function noisy(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 3);
  let state = 0x4023;
  for (let index = 0; index < raw.length; index++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    raw[index] = state >>> 24;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } });
}

it("keeps a real 6.4 MB Bria JPEG whose PNG exceeds 20 MiB", async () => {
  const original = new Uint8Array(
    await noisy(3000, 3000).jpeg({ quality: 85 }).toBuffer(),
  );
  expect(original.byteLength).toBeGreaterThan(6_000_000);
  expect(original.byteLength).toBeLessThan(7_000_000);
  expect((await sharp(original).png().toBuffer()).byteLength).toBeGreaterThan(
    MAX_REFERENCE_BYTES,
  );
  const { images, encode } = pixelImages();
  const fitted = await createImagesReferenceFitter(images)(
    original,
    "bria/remove-background",
  );
  expect(fitted.bytes).toBe(original);
  expect(fitted.format).toBe("jpeg");
  expect(encode).not.toHaveBeenCalled();
}, 30_000);

it.each(["bria/remove-background", "pruna/p-image-upscale"])(
  "converts a refused WebP once for %s without changing its saved original",
  async (model) => {
    const original = new Uint8Array(
      await sharp({
        create: { width: 640, height: 320, channels: 3, background: "red" },
      })
        .webp()
        .toBuffer(),
    );
    const saved = original.slice();
    const { images, encode } = pixelImages();
    const fit = createImagesReferenceFitter(images);
    const fitted = await fit(original, model);
    expect(fitted.format).toBe("png");
    expect(fitted).toMatchObject({ width: 640, height: 320 });
    expect(encode).toHaveBeenCalledOnce();
    expect(original).toEqual(saved);
    expect((await fit(fitted.bytes, model)).bytes).toBe(fitted.bytes);
    expect(encode).toHaveBeenCalledOnce();
  },
);

it("still fits sixteen right-size PNG references within GPT's request bound before quoting", async () => {
  const png = new Uint8Array(await noisy(1024, 1024).png().toBuffer());
  expect(png.byteLength).toBeLessThan(MAX_REFERENCE_BYTES);
  expect(png.byteLength * 16).toBeGreaterThan(MAX_REFERENCE_BODY_BYTES);
  const settings = {
    model: "openai/gpt-image-2",
    prompt: "Compare these synthetic reference pictures",
    width: 1024,
    height: 1024,
    references: Array.from({ length: 16 }, (_, index) => ({
      computerId: "c",
      path: `/pictures/reference-${String(index)}.png`,
    })),
  };
  const { images, encode } = pixelImages();
  const fit = createImagesReferenceFitter(images);
  let total = 0;
  const fittedFormats: string[] = [];
  const quote = await quoteMediaGeneration(settings, {
    read: async (_reference, model) => {
      const fitted = await fit(png, model);
      fittedFormats.push(fitted.format);
      total += fitted.bytes.byteLength;
      return fitted;
    },
  });
  expect(quote.providerCostMilliunits).toBeGreaterThan(0);
  expect(encode).toHaveBeenCalledTimes(16);
  expect(fittedFormats.every((format) => format === "webp")).toBe(true);
  expect(total).toBeLessThanOrEqual(MAX_REFERENCE_BODY_BYTES);
}, 60_000);

it.each(["webp", "jpeg"] as const)(
  "does not quote a four-MP upscale for a nine-MP %s source",
  async (format) => {
    const original = new Uint8Array(
      await noisy(3000, 3000).toFormat(format, { quality: 85 }).toBuffer(),
    );
    const saved = original.slice();
    expect(original.byteLength).toBeLessThan(MAX_REFERENCE_BYTES);
    const settings = {
      model: "pruna/p-image-upscale",
      prompt: "Upscale",
      targetMegapixels: 4,
      references: [{ computerId: "c", path: `/photo.${format}` }],
    };
    const { images, encode } = pixelImages();
    const fit = createImagesReferenceFitter(images);
    await expect(
      quoteMediaGeneration(settings, {
        read: () => fit(original, settings.model),
      }),
    ).rejects.toThrow(
      format === "webp"
        ? "reference image exceeds the byte limit"
        : "That image is already 9.0 megapixels",
    );
    expect(encode).toHaveBeenCalledTimes(format === "webp" ? 1 : 0);
    expect(original).toEqual(saved);
  },
  60_000,
);
