import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import {
  resolveMediaReferences,
  validateMediaGenerationSettings,
  type MediaReference,
  type FittedReferenceImage,
} from "../src/index.js";
import { MAX_IMAGE_PREVIEW_BYTES } from "../src/preview-response.js";
import { createMediaService } from "../src/server.js";
import { MediaBillingRefusal } from "../src/execution-error.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";
import {
  createImagesReferenceFitter,
  createImagesViewFitter,
  createImagesResizer,
  type MediaImagePort,
} from "../src/cloudflare/reference-images.js";

const source = new Uint8Array([1, 2, 3]);
const resized = new Uint8Array([4, 5]);
const imageModel = "@cf/black-forest-labs/flux-2-klein-4b";
const videoModel = "bytedance/seedance-2.0-mini";

/** Local Images adapter with real pixel decoding/resizing, never inference. */
const pixelImages: MediaImagePort = {
  info: async (input) => {
    const bytes = await new Response(input).arrayBuffer();
    const info = await sharp(bytes).metadata();
    return {
      format:
        info.format === "webp" || info.format === "jpeg"
          ? `image/${info.format}`
          : "image/png",
      width: info.width,
      height: info.height,
      fileSize: bytes.byteLength,
    };
  },
  input: (input) => ({
    transform: (options) => ({
      output: async (encoding) => {
        const resized = sharp(await new Response(input).arrayBuffer()).resize({
          width: options.width,
          height: options.height,
          fit: "inside",
          withoutEnlargement: options.fit === "scale-down",
        });
        const bytes = await (
          encoding.format === "image/webp"
            ? resized.webp({ quality: encoding.quality })
            : encoding.format === "image/jpeg"
              ? resized.jpeg({ quality: encoding.quality })
              : resized.png()
        ).toBuffer();
        return { response: () => new Response(new Uint8Array(bytes)) };
      },
    }),
  }),
};

describe("Images reference fitting", () => {
  it("passes the selected video model through the real generation service before billing", async () => {
    const fixture = mediaOperationFixture();
    try {
      const bytes = await sharp({
        create: { width: 1774, height: 887, channels: 3, background: "white" },
      })
        .png()
        .toBuffer();
      const fit = createImagesReferenceFitter(pixelImages);
      const prepared: FittedReferenceImage[] = [];
      const readReference = vi.fn(
        async (_reference: MediaReference, model: string) => {
          const fitted = await fit(new Uint8Array(bytes), model);
          prepared.push(fitted);
          return fitted;
        },
      );
      const provider = vi.fn(() =>
        Promise.reject(new Error("Unexpected provider call")),
      );
      const admit = vi.fn(() =>
        Promise.reject(new MediaBillingRefusal("insufficient_credits")),
      );
      const service = createMediaService({
        scope: {
          actorId: "artist",
          namespace: "studio",
          owner: "prints",
          destinationId: "c",
        },
        operations: { getByName: () => fixture.owner },
        provider,
        metering: { admit, settle: () => Promise.resolve("none") },
        refusalMessages: {
          insufficient_credits: "Refill",
          denied: "Denied",
          daily_limit_reached: "Daily limit",
        },
        destination: {
          authorize: () => Promise.resolve(),
          remove: () => Promise.resolve("absent" as const),
          write: () => Promise.resolve(),
          readReference,
        },
      });
      const response = await service.request("/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": "media_request_fffffffffffffffffffff",
        },
        body: JSON.stringify({
          path: "/video.mp4",
          settings: {
            model: videoModel,
            prompt: "Animate the first frame",
            width: 1280,
            height: 720,
            references: [
              { computerId: "c", path: "/first.png", role: "first-frame" },
            ],
          },
        }),
      });
      expect(response.status).toBe(402);
      expect(readReference).toHaveBeenCalledExactlyOnceWith(
        { computerId: "c", path: "/first.png", role: "first-frame" },
        videoModel,
      );
      const fitted = prepared[0];
      if (fitted === undefined) throw new Error("Missing prepared first frame");
      await expect(sharp(fitted.bytes).metadata()).resolves.toMatchObject({
        width: 640,
        height: 320,
      });
      expect(admit).toHaveBeenCalledOnce();
      expect(provider).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it.each([
    {
      name: "1774x887 video",
      model: videoModel,
      width: 1774,
      height: 887,
      expected: { width: 640, height: 320 },
    },
    {
      name: "887x1774 video",
      model: videoModel,
      width: 887,
      height: 1774,
      expected: { width: 320, height: 640 },
    },
    {
      name: "1774x887 image",
      model: imageModel,
      width: 1774,
      height: 887,
      expected: { width: 512, height: 256 },
    },
    {
      name: "887x1774 image",
      model: imageModel,
      width: 887,
      height: 1774,
      expected: { width: 256, height: 512 },
    },
    {
      name: "small video",
      model: videoModel,
      width: 200,
      height: 100,
      expected: { width: 640, height: 320 },
    },
    {
      name: "small image",
      model: imageModel,
      width: 200,
      height: 100,
      expected: { width: 200, height: 100 },
    },
    {
      name: "already fitted video",
      model: videoModel,
      width: 640,
      height: 320,
      expected: { width: 640, height: 320 },
    },
  ])(
    "fits $name references using actual decoded pixels",
    async ({ model, width, height, expected }) => {
      const bytes = await sharp({
        create: {
          width,
          height,
          channels: 3,
          background: "white",
        },
      })
        .png()
        .toBuffer();
      const settings = validateMediaGenerationSettings({
        model,
        prompt: "Animate this first frame",
        width: 1280,
        height: 720,
        references: [{ computerId: "c", path: "/first.png" }],
      });
      const fit = createImagesReferenceFitter(pixelImages);
      const [reference] = await resolveMediaReferences(settings, {
        read: async (_reference, model) => fit(new Uint8Array(bytes), model),
      });
      if (reference === undefined) throw new Error("Missing fitted reference");
      const decoded = await sharp(reference.bytes).metadata();
      expect(decoded).toMatchObject(expected);
      expect(reference).toMatchObject(expected);
    },
  );

  it("fits GPT Image 2 references to 1024 px as WebP and others to 512 px PNG", async () => {
    const bytes = await sharp({
      create: { width: 2048, height: 1536, channels: 3, background: "teal" },
    })
      .png()
      .toBuffer();
    const fit = createImagesReferenceFitter(pixelImages);
    const fitted = await fit(new Uint8Array(bytes), "openai/gpt-image-2");
    expect(fitted).toMatchObject({ width: 1024, height: 768, format: "webp" });
    expect((await sharp(fitted.bytes).metadata()).format).toBe("webp");
    const flux = await fit(new Uint8Array(bytes), imageModel);
    expect(flux).toMatchObject({ width: 512, height: 384, format: "png" });
  });

  it("re-encodes a small PNG as WebP for GPT Image 2 without resizing", async () => {
    const bytes = await sharp({
      create: { width: 300, height: 200, channels: 3, background: "white" },
    })
      .png()
      .toBuffer();
    const fitted = await createImagesReferenceFitter(pixelImages)(
      new Uint8Array(bytes),
      "openai/gpt-image-2",
    );
    expect(fitted).toMatchObject({ width: 300, height: 200, format: "webp" });
  });

  it("scales an oversized image and uses decoded output metadata", async () => {
    const info = vi
      .fn<ImagesBinding["info"]>()
      .mockResolvedValueOnce({
        format: "image/jpeg",
        width: 2048,
        height: 1024,
        fileSize: source.byteLength,
      })
      .mockResolvedValueOnce({
        format: "image/png",
        width: 512,
        height: 256,
        fileSize: resized.byteLength,
      });
    const transform = vi.fn(() => transformer);
    const output = vi.fn(() =>
      Promise.resolve({
        response: () => new Response(resized),
        image: () => new Blob([resized]).stream(),
        contentType: () => "image/png",
      }),
    );
    const transformer: ImageTransformer = {
      transform,
      output,
      draw: () => {
        throw new Error("Unexpected draw");
      },
    };
    const fit = createImagesReferenceFitter({
      info,
      input: vi.fn(() => transformer),
    });
    await expect(fit(source, imageModel)).resolves.toEqual({
      bytes: resized,
      format: "png",
      width: 512,
      height: 256,
    });
    expect(transform).toHaveBeenCalledWith({
      width: 512,
      height: 256,
      fit: "scale-down",
    });
    expect(output).toHaveBeenCalledWith({ format: "image/png" });
    expect(info).toHaveBeenCalledTimes(2);
    const first = info.mock.calls[0]?.[0];
    const second = info.mock.calls[1]?.[0];
    expect(new Uint8Array(await new Response(first).arrayBuffer())).toEqual(
      source,
    );
    expect(new Uint8Array(await new Response(second).arrayBuffer())).toEqual(
      resized,
    );
  });

  it("keeps an image within the bound unchanged", async () => {
    const fit = createImagesReferenceFitter({
      info: vi.fn(() =>
        Promise.resolve({
          format: "image/webp" as const,
          width: 64,
          height: 32,
          fileSize: source.byteLength,
        }),
      ),
      input: () => {
        throw new Error("Unexpected transform");
      },
    });
    await expect(fit(source, imageModel)).resolves.toEqual({
      bytes: source,
      format: "webp",
      width: 64,
      height: 32,
    });
  });

  it("rejects unsupported or missing metadata without inventing dimensions", async () => {
    const fit = createImagesReferenceFitter({
      info: vi.fn(() => Promise.resolve({ format: "image/svg+xml" as const })),
      input: () => {
        throw new Error("Unexpected transform");
      },
    });
    await expect(fit(source, imageModel)).rejects.toThrow();
  });
});

describe("Images view fitting", () => {
  it("always re-encodes as JPEG within the requested bound", async () => {
    const info = vi
      .fn<ImagesBinding["info"]>()
      .mockResolvedValueOnce({
        format: "image/png",
        width: 64,
        height: 32,
        fileSize: source.byteLength,
      })
      .mockResolvedValueOnce({
        format: "image/jpeg",
        width: 64,
        height: 32,
        fileSize: resized.byteLength,
      });
    const transform = vi.fn(() => transformer);
    const output = vi.fn(() =>
      Promise.resolve({
        response: () => new Response(resized),
        image: () => new Blob([resized]).stream(),
        contentType: () => "image/jpeg",
      }),
    );
    const transformer: ImageTransformer = {
      transform,
      output,
      draw: () => {
        throw new Error("Unexpected draw");
      },
    };
    const fit = createImagesViewFitter({
      info,
      input: vi.fn(() => transformer),
    });
    await expect(fit(source, 384)).resolves.toEqual({
      bytes: resized,
      format: "jpeg",
      width: 64,
      height: 32,
    });
    expect(transform).toHaveBeenCalledWith({
      width: 384,
      height: 384,
      fit: "scale-down",
    });
    expect(output).toHaveBeenCalledWith({ format: "image/jpeg", quality: 80 });
  });

  it("refuses a dimension outside Media's view bound", async () => {
    const fit = createImagesViewFitter({
      info: () => {
        throw new Error("Unexpected info");
      },
      input: () => {
        throw new Error("Unexpected transform");
      },
    });
    await expect(fit(source, 1_025)).rejects.toThrow("out of bounds");
    await expect(fit(source, 128)).rejects.toThrow("out of bounds");
  });
});

describe("private App image previews", () => {
  it("does not start a native transform after the caller cancelled during image inspection", async () => {
    const inspected =
      Promise.withResolvers<Awaited<ReturnType<MediaImagePort["info"]>>>();
    const input = vi.fn(() => {
      throw new Error("must not transform an abandoned preview");
    });
    const fit = createImagesResizer({ info: () => inspected.promise, input });
    const controller = new AbortController();
    const pending = fit(source, { width: 512 }, controller.signal);
    const failed = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    inspected.resolve({
      format: "image/png",
      width: 512,
      height: 256,
      fileSize: 3,
    });
    await failed;
    expect(input).not.toHaveBeenCalled();
  });

  it("refuses decompression-bomb dimensions before starting a transform", async () => {
    const input = vi.fn(() => {
      throw new Error("must not transform");
    });
    const fit = createImagesResizer({
      info: () =>
        Promise.resolve({
          format: "image/png",
          width: 10000,
          height: 10000,
          fileSize: 3,
        }),
      input,
    });
    await expect(fit(source, { width: 512 })).rejects.toThrow("pixel limit");
    expect(input).not.toHaveBeenCalled();
  });

  it("cancels oversized encoded output without buffering its body", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }), {
      headers: { "Content-Length": String(MAX_IMAGE_PREVIEW_BYTES + 1) },
    });
    const fit = createImagesResizer({
      info: () =>
        Promise.resolve({
          format: "image/jpeg",
          width: 4096,
          height: 4096,
          fileSize: 3,
        }),
      input: () => ({
        transform: () => ({
          output: () => Promise.resolve({ response: () => response }),
        }),
      }),
    });
    await expect(fit(source, { width: 4096, format: "png" })).rejects.toThrow(
      "byte bound",
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("decodes source bytes rather than trusting a file extension, and clamps size and quality", async () => {
    const input = new Uint8Array(
      await sharp({
        create: { width: 1400, height: 700, channels: 3, background: "red" },
      })
        .png()
        .toBuffer(),
    );
    const fit = createImagesResizer(pixelImages);
    const tile = await fit(input, { width: 512, format: "webp" });
    expect(tile).toMatchObject({ format: "webp", width: 512, height: 256 });
    expect(await sharp(tile.bytes).metadata()).toMatchObject({
      format: "webp",
      width: 512,
      height: 256,
    });
    const minimum = await fit(input, { width: -1, quality: 0, format: "webp" });
    expect(minimum.width).toBe(64);
    const maximum = await fit(input, {
      width: 99999,
      quality: 999,
      format: "webp",
    });
    expect(maximum.width).toBe(1400);
    await expect(
      fit(new TextEncoder().encode("not an image"), { width: 512 }),
    ).rejects.toThrow("not a supported image");
  });
});

/** The largest image a Files read returns to the model. */
const maximumImageBytes = 512 * 1_024;

/** A Retina screenshot as macOS writes it: 16:10 at 2x, Display P3, detailed. */
async function retinaScreenshot(): Promise<Uint8Array> {
  const width = 3456;
  const height = 2234;
  const pixels = Buffer.alloc(width * height * 3, 0xf2);
  // Blocks of "text" everywhere, so the file is screenshot-sized, not trivial.
  let seed = 1;
  for (let at = 0; at < pixels.length; at += 3) {
    seed = (seed * 48_271) % 2_147_483_647;
    if (seed % 9 === 0) pixels.fill(seed % 200, at, at + 3);
  }
  return new Uint8Array(
    await sharp(pixels, { raw: { width, height, channels: 3 } })
      .withIccProfile("p3")
      .png()
      .toBuffer(),
  );
}

describe("viewing a large Mac screenshot", () => {
  it("re-encodes a Retina PNG under the read limit to a picture that decodes", async () => {
    const screenshot = await retinaScreenshot();
    expect(screenshot.byteLength).toBeGreaterThan(maximumImageBytes);
    const fitted = await createImagesViewFitter(pixelImages)(screenshot, 1024);
    expect(fitted).toMatchObject({ format: "jpeg", width: 1024, height: 662 });
    expect(fitted.bytes.byteLength).toBeLessThan(maximumImageBytes);
    const { info } = await sharp(fitted.bytes)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 1024, height: 662 });
  });

  /** The binding's failure on some macOS PNGs: it reads them, not as JPEG. */
  const refusingJpeg = (also?: "everything"): MediaImagePort => ({
    info: (stream) => pixelImages.info(stream),
    input: (input) => ({
      transform: (options) => ({
        output: (encoding) =>
          also !== undefined || encoding.format === "image/jpeg"
            ? Promise.reject(
                new Error("unsupported JPEG feature: subsampling ratio (2013)"),
              )
            : pixelImages.input(input).transform(options).output(encoding),
      }),
    }),
  });

  it("keeps the PNG's own format when Images cannot write it as JPEG", async () => {
    const screenshot = await retinaScreenshot();
    const fitted = await createImagesViewFitter(refusingJpeg())(
      screenshot,
      512,
    );
    expect(fitted).toMatchObject({ format: "png", width: 512 });
  });

  it("names a re-encode that fails both ways", async () => {
    const screenshot = await retinaScreenshot();
    await expect(
      createImagesViewFitter(refusingJpeg("everything"))(screenshot, 512),
    ).rejects.toMatchObject({
      name: "MediaSettingsError",
      message: "Cloudflare Images could not re-encode this png picture",
    });
  });
});
