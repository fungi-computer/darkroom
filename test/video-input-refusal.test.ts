import { afterEach, expect, it, vi } from "vitest";
import { videoInputRefusalMessage } from "../src/media-binding.js";
import { generate } from "../src/cloudflare/provider.js";
import { createMediaService } from "../src/server.js";
import {
  readMediaBindingReply,
  mediaBindingCallSchema,
} from "../src/media-binding.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";

afterEach(() => vi.restoreAllMocks());

it.each(
  [
    "bytedance/seedance-2.5",
    "bytedance/seedance-2.0",
    "bytedance/seedance-2.0-mini",
    "bytedance/seedance-2.0-fast",
  ].flatMap((model) =>
    [false, true].map((useVirtualAvatar) => ({ model, useVirtualAvatar })),
  ),
)(
  "logs one closed refusal for $model (avatar=$useVirtualAvatar) and never redispatches a failed replay",
  async ({ model, useVirtualAvatar }) => {
    const logged = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const run = vi.fn(() =>
      Promise.reject(new Error("7003: User Input Error")),
    );
    const fixture = mediaOperationFixture(":memory:", new Map(), { run });
    const requestId = "media_request_fffffffffffffffffffff";
    const settings = {
      model,
      prompt: "synthetic-private-prompt",
      width: 1280,
      height: 720,
      useVirtualAvatar,
      references: [
        {
          computerId: "c",
          path: "/synthetic-private-image.png",
          role: "first-frame",
        },
      ],
    };
    const service = createMediaService({
      scope: {
        actorId: "a",
        namespace: "t",
        owner: "prints",
        destinationId: "c",
      },
      operations: { getByName: () => fixture.owner },
      provider: (selection, references, signal, format, audio) =>
        generate(
          { run },
          selection,
          references,
          signal,
          { gateway: { id: "offline" } },
          undefined,
          format,
          audio,
        ),
      metering: "unmetered",
      destination: {
        authorize: () => Promise.resolve(),
        write: () => Promise.resolve(),
        remove: () => Promise.resolve("absent" as const),
        readReference: () =>
          Promise.resolve({
            bytes: new Uint8Array([1]),
            format: "png" as const,
            width: 640,
            height: 320,
            filename: "synthetic-private-name",
          }),
      },
    });
    const request = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": requestId,
      },
      body: JSON.stringify({ settings, path: "/made.mp4" }),
    };
    try {
      expect((await service.request("/generate", request)).status).toBe(202);
      await fixture.owner.alarm();
      const response = await service.request("/generate", request);
      expect(response.status).toBe(400);
      expect(await response.clone().json()).toMatchObject({
        error: videoInputRefusalMessage,
        retryable: false,
        provider: { code: 7003, reason: "invalid_input" },
      });
      const agent = await readMediaBindingReply(
        mediaBindingCallSchema.parse({
          operation: "generate",
          input: {
            kind: "video",
            requestId,
            libraryPath: "/prints",
            settings: { model, prompt: settings.prompt },
          },
        }),
        "c",
        response,
      );
      expect(agent).toMatchObject({
        message: videoInputRefusalMessage,
        retryable: false,
      });
      // Even an explicit replay remains the same terminal failure, not new work.
      for (let replay = 0; replay < 5; replay++) {
        expect((await service.request("/generate", request)).status).toBe(400);
        await fixture.owner.alarm();
      }
      expect(run).toHaveBeenCalledOnce();
      const facts = logged.mock.calls.filter(
        ([event]) => event === "media_video_input_refused",
      );
      expect(facts).toHaveLength(1);
      const closed: unknown = JSON.parse(String(facts[0]?.[1]));
      expect(closed).toMatchObject({
        model,
        imageCount: 1,
        roles: ["first-frame"],
        images: [
          {
            width: "320-5999",
            height: "320-5999",
            aspect: "0.4-2.5",
            format: "png",
            bytes: "up-to-1MB",
          },
        ],
        duration: 5,
        resolution: "720p",
        aspect: "16:9",
        virtualAvatar: useVirtualAvatar,
        promptLength: "1-2000",
        audioCount: 0,
        audio: [],
        providerCode: 7003,
        inputIssue: "unknown",
      });
      expect(JSON.stringify(closed)).not.toMatch(
        /synthetic|private|filename|path|https|requestId|teamId/,
      );
      expect(JSON.stringify(closed)).not.toContain(settings.prompt);
    } finally {
      fixture.close();
    }
  },
);
