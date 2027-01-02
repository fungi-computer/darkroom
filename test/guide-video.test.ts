import { readFileSync } from "node:fs";
import { readGuideVideoReference } from "../src/guide-video-file.js";
import { createWorkersAiMediaProvider } from "../src/cloudflare/provider.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getMediaModel,
  mediaSettingsInput,
  mediaVideoSelectionSchema,
  validateMediaGenerationSettings,
} from "../src/index.js";
import {
  mediaBindingRequest,
  type MediaBindingGeneration,
} from "../src/media-binding.js";
import { gatewayInput } from "../src/gateway-models.js";
import { quoteMediaGeneration } from "../src/media-quote.js";

const guide = {
  bytes: new Uint8Array([0, 1, 2]),
  format: "mp4" as const,
  width: 854,
  height: 480,
  durationSeconds: 5,
};
const painted = {
  bytes: new Uint8Array([3, 4, 5]),
  format: "png" as const,
  width: 854,
  height: 480,
};
const guideReference = { path: "/guide.mp4", role: "guide-video" as const };
const raw = {
  model: "minimax/h3-max" as const,
  prompt: "Keep the camera motion and the painted character.",
  durationSeconds: 5,
  resolution: "480p" as const,
  aspectRatio: "16:9" as const,
  references: [
    guideReference,
    { path: "/painted.png", role: "reference" as const },
  ],
};

const settingsFor = (
  settings: Extract<MediaBindingGeneration, { kind: "video" }>["settings"],
) =>
  mediaSettingsInput(
    mediaBindingRequest(
      {
        kind: "video",
        requestId: "guide-shot",
        libraryPath: "/prints",
        settings,
      },
      "selected",
    ).settings,
  );

afterEach(() => vi.restoreAllMocks());

describe("H3 Max guide video", () => {
  it("quotes a conservative input-plus-output hold from authorized guide facts", async () => {
    const read = vi.fn((reference: { path: string }) =>
      Promise.resolve(reference.path.endsWith(".mp4") ? guide : painted),
    );
    expect(await quoteMediaGeneration(settingsFor(raw), { read })).toEqual({
      unit: "video_second",
      units: 5,
      providerCostMilliunits: 52_650,
      videoInput: {
        seconds: 5,
        referenceImages: 0,
        inputSecondMilliunits: 5_530,
        referenceImageMilliunits: 7_400,
      },
    });
    expect(read).toHaveBeenCalledWith(
      { ...guideReference, computerId: "selected" },
      raw.model,
    );
  });

  it("prices a final's guide at the 768p rate, and pictures after the free two", async () => {
    const read = (reference: { path: string }) =>
      Promise.resolve(reference.path.endsWith(".mp4") ? guide : painted);
    const quote = await quoteMediaGeneration(
      settingsFor({
        ...raw,
        resolution: "768p",
        references: [
          guideReference,
          ...[1, 2, 3].map((number) => ({
            path: `/painted-${String(number)}.png`,
            role: "reference" as const,
          })),
        ],
      }),
      { read },
    );
    // Five output seconds at $0.08, five guide seconds at $0.143, one picture at $0.074.
    expect(quote.providerCostMilliunits).toBe(5 * 8_000 + 5 * 14_300 + 7_400);
    expect(quote.videoInput).toMatchObject({
      seconds: 5,
      referenceImages: 1,
      inputSecondMilliunits: 14_300,
    });
  });

  it("offers no caller a guide: the public roles and inputs stay pictures", () => {
    expect(getMediaModel("minimax/h3-max")?.video?.referenceRoles).toEqual([
      "first-frame",
      "reference",
    ]);
    expect(
      mediaVideoSelectionSchema.safeParse({
        model: raw.model,
        prompt: raw.prompt,
        references: [guideReference],
      }).success,
    ).toBe(false);
  });

  it("serializes painted images before the inline MP4 in the retained sender order", () => {
    const settings = validateMediaGenerationSettings(settingsFor(raw));
    expect(gatewayInput(settings, [guide, painted])).toEqual({
      content: [
        { type: "text", text: raw.prompt },
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64,AwQF" },
          role: "reference_image",
        },
        {
          type: "video_url",
          video_url: { url: "data:video/mp4;base64,AAEC" },
          role: "reference_video",
        },
      ],
      duration: 5,
      resolution: "480P",
      ratio: "16:9",
      extra: { prompt_expansion_mode: "disabled" },
    });
  });

  it.each([
    { ...raw, durationSeconds: 10 },
    { ...raw, aspectRatio: "9:16" as const },
    {
      ...raw,
      references: [
        guideReference,
        { path: "/first.png", role: "first-frame" as const },
      ],
    },
  ])(
    "refuses non-template guided settings before reading files",
    (settings) => {
      expect(() =>
        validateMediaGenerationSettings(settingsFor(settings)),
      ).toThrow(/guide/u);
    },
  );

  it("refuses a guide at a size the model never makes", () => {
    expect(() =>
      validateMediaGenerationSettings(
        settingsFor({ ...raw, resolution: "1080p" }),
      ),
    ).toThrow(/does not accept this resolution/u);
  });

  it("keeps all four painted image slots when a guide is selected", () => {
    expect(() =>
      validateMediaGenerationSettings(
        settingsFor({
          ...raw,
          references: [
            guideReference,
            ...Array.from({ length: 4 }, (_, index) => ({
              path: "/painted-" + String(index) + ".png",
              role: "reference" as const,
            })),
          ],
        }),
      ),
    ).not.toThrow();
  });

  it("refuses a second guide before any file read or supplier dispatch", () => {
    expect(() =>
      validateMediaGenerationSettings(
        settingsFor({
          ...raw,
          references: [
            guideReference,
            { ...guideReference, path: "/other.mp4" },
          ],
        }),
      ),
    ).toThrow(/one guide video/u);
  });

  it("does not enable video guides for another model", () => {
    expect(() =>
      validateMediaGenerationSettings(
        settingsFor({
          ...raw,
          model: "bytedance/seedance-2.0-mini",
        }),
      ),
    ).toThrow(/guide.video/u);
  });
});

describe("guided supplier billing evidence", () => {
  it.each([5, 8, 10])(
    "carries %i reported seconds with its conservative admission",
    async (total) => {
      const diagnostic = vi
        .spyOn(console, "info")
        .mockImplementation(() => undefined);
      const provider = createWorkersAiMediaProvider(
        {
          run: () =>
            Promise.resolve({
              task: {
                status: "succeeded",
                content: { url: "https://results.example/shot.mp4" },
                usage: {
                  total_seconds: total,
                  input_seconds: total - 5,
                  output_seconds: 5,
                  input_image_count: 1,
                },
              },
            }),
        },
        { gateway: { id: "invented" } },
        {},
      );
      expect(
        await provider(validateMediaGenerationSettings(settingsFor(raw)), [
          guide,
          painted,
        ]),
      ).toEqual({
        url: "https://results.example/shot.mp4",
        format: "mp4",
        videoBilling: {
          inputSeconds: total - 5,
          outputSeconds: 5,
          inputImageCount: 1,
        },
      });
      expect(diagnostic).toHaveBeenCalledWith("media_video_supplier_usage", {
        model: "minimax/h3-max",
        inputSeconds: total - 5,
        outputSeconds: 5,
        totalSeconds: total,
        inputImageCount: 1,
      });
    },
  );

  it.each([
    {
      total_seconds: 10,
      input_seconds: 5,
      output_seconds: 5,
      input_image_count: 0,
    },
    {
      total_seconds: 10,
      input_seconds: 5,
      output_seconds: 5,
      input_image_count: 2,
    },
    {
      total_seconds: 11,
      input_seconds: 6,
      output_seconds: 5,
      input_image_count: 1,
    },
    {
      total_seconds: 11,
      input_seconds: 5,
      output_seconds: 6,
      input_image_count: 1,
    },
    {
      total_seconds: 9,
      input_seconds: 5,
      output_seconds: 5,
      input_image_count: 1,
    },
  ])(
    "refuses contradictory or over-admitted guided usage: %j",
    async (usage) => {
      const provider = createWorkersAiMediaProvider(
        {
          run: () =>
            Promise.resolve({
              task: {
                status: "succeeded",
                content: { url: "https://results.example/shot.mp4" },
                usage,
              },
            }),
        },
        { gateway: { id: "invented" } },
        {},
      );
      await expect(
        provider(validateMediaGenerationSettings(settingsFor(raw)), [
          guide,
          painted,
        ]),
      ).rejects.toMatchObject({
        stage: "normalization",
        outputCode: "VIDEO_BILLING_USAGE",
      });
    },
  );

  it("refuses financially incomplete supplier responses before declaring delivery", async () => {
    const provider = createWorkersAiMediaProvider(
      {
        run: () =>
          Promise.resolve({
            task: {
              status: "succeeded",
              content: { url: "https://results.example/shot.mp4" },
            },
          }),
      },
      { gateway: { id: "invented" } },
      {},
    );
    await expect(
      provider(validateMediaGenerationSettings(settingsFor(raw)), [
        guide,
        painted,
      ]),
    ).rejects.toMatchObject({ stage: "normalization" });
  });
});

describe("saved MP4 admission", () => {
  it("reads duration and dimensions from the maintained parser, not caller fields", async () => {
    const bytes = new Uint8Array(
      readFileSync(
        new URL("./fixtures/guide-five-seconds.mp4", import.meta.url),
      ),
    );
    expect(await readGuideVideoReference(bytes)).toMatchObject({
      format: "mp4",
      durationSeconds: 5,
      width: 640,
      height: 360,
    });
  });
  it("refuses malformed MP4 bytes and a guide beyond the single-shot template", async () => {
    await expect(
      readGuideVideoReference(new Uint8Array([0, 1, 2])),
    ).rejects.toThrow(/readable MP4/u);
    const bytes = new Uint8Array(
      readFileSync(
        new URL("./fixtures/assembly/over-duration.mp4", import.meta.url),
      ),
    );
    await expect(readGuideVideoReference(bytes)).rejects.toThrow(
      /at most 5 seconds/u,
    );
  });
});
