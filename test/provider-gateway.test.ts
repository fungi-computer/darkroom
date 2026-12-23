import { createMediaService } from "../src/server.js";
import type { MediaProvider } from "../src/index.js";
import { MediaOperationOwner } from "../src/media-operation-owner.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";
import { mediaRequestIds } from "@fungi.computer/agar/media-request-id";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { generate, type MediaAiPort } from "../src/cloudflare/provider.js";
import {
  getMediaModel,
  listMediaModels,
  validateMediaGenerationSettings,
} from "../src/index.js";
import { isGatewayModel } from "../src/gateway-models.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
).toString("base64");

it("refuses a missing gateway before a Workers AI generation is sent", async () => {
  const run = vi.fn<MediaAiPort["run"]>().mockResolvedValue({ image: png });
  const settings = validateMediaGenerationSettings({
    model: "@cf/black-forest-labs/flux-2-klein-4b",
    prompt: "fixture",
    width: 1024,
    height: 768,
  });
  await expect(generate({ run }, settings, [])).rejects.toMatchObject({
    name: "MediaExecutionError",
    stage: "provider",
    provider: {
      category: "Error",
      code: null,
      reason: "gateway_not_configured",
    },
  });
  expect(run).not.toHaveBeenCalled();
});

const workersAiModels = listMediaModels()
  .map((model) => model.id)
  .filter((id) => !isGatewayModel(id));

it.each(workersAiModels)(
  "routes %s through the AI Gateway for every input transport",
  async (model) => {
    const run = vi.fn<MediaAiPort["run"]>().mockResolvedValue({ image: png });
    const signal = new AbortController().signal;
    const settings = validateMediaGenerationSettings({
      model,
      prompt: "fixture",
      width: 512,
      height: 512,
    });
    await generate({ run }, settings, [], signal, {
      gateway: { id: "default" },
    });
    expect(run).toHaveBeenCalledOnce();
    const [, input, options] = run.mock.calls[0] ?? [];
    expect(options?.signal).toBe(signal);
    const multipart = getMediaModel(model)?.input.transport === "multipart";
    expect(input !== undefined && "multipart" in input).toBe(multipart);
    expect(options?.gateway).toEqual({ id: "default" });
    expect(options?.extraHeaders).toMatchObject({
      "cf-aig-collect-log-payload": "false",
    });
  },
);

it("buffers flux-2 multipart with its content type and keeps the gateway", async () => {
  const run = vi.fn<MediaAiPort["run"]>().mockResolvedValue({ image: png });
  await generate(
    { run },
    validateMediaGenerationSettings({
      model: "@cf/black-forest-labs/flux-2-klein-4b",
      prompt: "fixture",
      width: 1024,
      height: 768,
    }),
    [],
    undefined,
    { gateway: { id: "default" } },
  );
  const [, input, options] = run.mock.calls[0] ?? [];
  expect(() =>
    z
      .object({
        multipart: z.object({
          body: z.instanceof(ArrayBuffer),
          contentType: z.string().startsWith("multipart/form-data; boundary="),
        }),
      })
      .parse(input),
  ).not.toThrow();
  expect(options).toEqual({
    gateway: { id: "default" },
    extraHeaders: { "cf-aig-collect-log-payload": "false" },
  });
});

const video = validateMediaGenerationSettings({
  model: "bytedance/seedance-2.0-mini",
  prompt: "fern fronds unfurling",
  width: 854,
  height: 480,
  durationSeconds: 4,
});
const frame = Buffer.from(png, "base64");
const mp4 = Uint8Array.from([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);

it.each([
  ["a text-only video", video, []],
  [
    "a first-frame video",
    {
      ...video,
      references: [
        {
          computerId: "pictures",
          path: "panel.png",
          role: "first-frame" as const,
        },
      ],
    },
    [{ bytes: frame, format: "png" as const, width: 1, height: 1 }],
  ],
])("%s retains the host gateway option", async (_, settings, references) => {
  const run = vi.fn<MediaAiPort["run"]>().mockResolvedValue({
    state: "Completed",
    result: { video: "https://results.example/clip.mp4" },
  });
  await expect(
    generate(
      { run },
      settings,
      references,
      undefined,
      { gateway: { id: "default" } },
      () => Promise.resolve(new Response(mp4)),
    ),
  ).resolves.toEqual({ bytes: mp4, format: "mp4" });
  const [, input, options] = run.mock.calls[0] ?? [];
  expect(input !== undefined && "image" in input).toBe(references.length > 0);
  expect(options?.gateway).toEqual({ id: "default" });
  expect(options?.extraHeaders).toMatchObject({
    "cf-aig-collect-log-payload": "false",
  });
});

it.each([
  ["absent options", undefined],
  ["absent gateway", {}],
  ["empty name", { gateway: { id: "" } }],
  ["blank name", { gateway: { id: " \t " } }],
] as const)(
  "refuses %s before gateway video or audio can run",
  async (_, options) => {
    for (const settings of [
      video,
      validateMediaGenerationSettings({
        model: "elevenlabs/eleven-v3",
        prompt: "Hello fern.",
      }),
    ]) {
      const run = vi.fn<MediaAiPort["run"]>().mockResolvedValue({ image: png });
      await expect(
        generate({ run }, settings, [], undefined, options),
      ).rejects.toMatchObject({
        name: "MediaExecutionError",
        stage: "provider",
        provider: {
          reason: "gateway_not_configured",
        },
      });
      expect(run).not.toHaveBeenCalled();
    }
  },
);

type GatewayFailureCopy = { gatewayUnavailableHelp?: string };

it.each([
  [
    "@cf/black-forest-labs/flux-2-klein-4b",
    "Images are",
    { width: 1024, height: 768 },
  ],
  [
    "bytedance/seedance-2.0-mini",
    "Video is",
    { width: 854, height: 480, durationSeconds: 4 },
  ],
  ["elevenlabs/eleven-v3", "Speech is", {}],
  ["elevenlabs/music-v2", "Music is", {}],
])(
  "names the requested media when %s has no gateway",
  async (model, subject, dimensions) => {
    for (const help of [
      undefined,
      "Set AI_GATEWAY_ID in your Oyster's configuration.",
    ]) {
      const test = mediaOperationFixture();
      const run = vi.fn<MediaAiPort["run"]>();
      const provider: MediaProvider = (settings, references, signal, format) =>
        generate(
          { run },
          settings,
          references,
          signal,
          undefined,
          undefined,
          format,
        );
      const owner = new MediaOperationOwner(
        test.context,
        { APP_ARTIFACTS: test.bucket },
        () => provider,
      );
      try {
        const configuration: GatewayFailureCopy = {};
        if (help !== undefined) configuration.gatewayUnavailableHelp = help;
        const service = createMediaService({
          scope: {
            actorId: "actor-a",
            namespace: "gateway-copy",
            owner: "app-a",
            destinationId: "computer-a",
          },
          operations: { getByName: () => owner },
          provider,
          metering: "unmetered",
          ...configuration,
          destination: {
            authorize: () => Promise.resolve(),
            write: () => Promise.resolve(),
            remove: () => Promise.resolve("absent" as const),
          },
        });
        const request = {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": mediaRequestIds.request.generate(),
          },
          body: JSON.stringify({
            path: "generated/result",
            settings: { model, prompt: "fern", ...dimensions },
          }),
        };
        let response = await service.request("/generate", request);
        if (response.status === 202) {
          await owner.alarm();
          response = await service.request("/generate", request);
        }
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
          error: `${subject} not available right now. ${help ?? "This is on our side."}`,
          provider: { reason: "gateway_not_configured" },
          retryable: false,
        });
        expect(run).not.toHaveBeenCalled();
      } finally {
        test.close();
      }
    }
  },
);
