import { describe, expect, it, vi } from "vitest";
import {
  MediaSettingsError,
  validateMediaGenerationSettings,
} from "../src/index.js";
import { estimate } from "../src/cloudflare/provider.js";
import { mediaUnits } from "../src/gateway-models.js";
import { quoteMediaGeneration } from "../src/media-quote.js";

const noReferences = {
  read: () => Promise.reject(new Error("no reference expected")),
};
const png = (width: number, height: number) => ({
  bytes: new Uint8Array([1]),
  format: "png" as const,
  width,
  height,
});

describe("quoteMediaGeneration", () => {
  it("quotes a video as its admission estimate and billed seconds", async () => {
    const raw = {
      model: "bytedance/seedance-2.0",
      prompt: "fern fronds unfurling",
      width: 1280,
      height: 720,
      durationSeconds: 5,
      generateAudio: true,
    };
    const quote = await quoteMediaGeneration(raw, noReferences);
    const settings = validateMediaGenerationSettings(raw);
    expect(quote).toEqual({
      unit: "video_second",
      units: 5,
      providerCostMilliunits: estimate(settings, []),
    });
    expect(quote.providerCostMilliunits).toBeGreaterThan(0);
    const longer = await quoteMediaGeneration(
      { ...raw, durationSeconds: 10 },
      noReferences,
    );
    expect(longer.units).toBe(10);
    expect(longer.providerCostMilliunits).toBeGreaterThan(
      quote.providerCostMilliunits,
    );
  });

  it("reads references so their size counts, as admission does", async () => {
    const raw = {
      model: "openai/gpt-image-2",
      prompt: "a seed catalogue cover",
      width: 1024,
      height: 1024,
      references: [{ path: "/refs/a.png", computerId: "c" }],
    };
    const quote = await quoteMediaGeneration(raw, {
      read: () => Promise.resolve(png(1024, 1024)),
    });
    const settings = validateMediaGenerationSettings(raw);
    expect(quote).toEqual({
      ...mediaUnits(settings),
      providerCostMilliunits: estimate(settings, [{ ...png(1024, 1024) }]),
    });
    const bare = await quoteMediaGeneration(
      { ...raw, references: undefined },
      noReferences,
    );
    expect(quote.providerCostMilliunits).toBeGreaterThan(
      bare.providerCostMilliunits,
    );
  });

  it("leaves the pictures alone when the price is the same with any of them", async () => {
    const read = vi.fn(() => Promise.resolve(png(1280, 720)));
    const raw = {
      model: "bytedance/seedance-2.0",
      prompt: "fern fronds unfurling",
      width: 1280,
      height: 720,
      durationSeconds: 5,
      references: ["a", "b", "c", "d"].map((name) => ({
        path: `/refs/${name}.png`,
        computerId: "c",
        role: "reference" as const,
      })),
    };
    const quote = await quoteMediaGeneration(raw, { read });
    const settings = validateMediaGenerationSettings(raw);
    expect(quote.providerCostMilliunits).toBe(
      estimate(
        settings,
        raw.references.map(() => png(1280, 720)),
      ),
    );
    expect(read).not.toHaveBeenCalled();
  });

  it("still looks at the source of an upscale, which it may refuse", async () => {
    await expect(
      quoteMediaGeneration(
        {
          model: "pruna/p-image-upscale",
          prompt: "Upscale",
          targetMegapixels: 4,
          references: [{ path: "/refs/large.png", computerId: "c" }],
        },
        { read: () => Promise.resolve(png(2001, 2000)) },
      ),
    ).rejects.toThrow("already 4.0 megapixels");
  });

  it("reads two pictures at a time and prices them in their own order", async () => {
    let now = 0;
    let most = 0;
    const raw = {
      model: "openai/gpt-image-2",
      prompt: "a seed catalogue cover",
      width: 1024,
      height: 1024,
      references: ["a", "b", "c", "d"].map((name) => ({
        path: `/refs/${name}.png`,
        computerId: "c",
      })),
    };
    const quote = await quoteMediaGeneration(raw, {
      read: async () => {
        now += 1;
        most = Math.max(most, now);
        await new Promise((resolve) => setTimeout(resolve, 1));
        now -= 1;
        return png(1024, 1024);
      },
    });
    expect(most).toBe(2);
    expect(quote.providerCostMilliunits).toBe(
      estimate(
        validateMediaGenerationSettings(raw),
        raw.references.map(() => png(1024, 1024)),
      ),
    );
  });

  it("refuses settings admission would refuse", async () => {
    await expect(
      quoteMediaGeneration(
        { model: "openai/gpt-image-2", prompt: "x", width: 7, height: 7 },
        noReferences,
      ),
    ).rejects.toBeInstanceOf(MediaSettingsError);
  });
});
