import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMediaService } from "../src/server.js";
import { MediaOperationOwner } from "../src/media-operation-owner.js";
import { createWorkersAiMediaProvider } from "../src/cloudflare/provider.js";
import { readGuideVideoReference } from "../src/guide-video-file.js";
import { mediaBindingRequest } from "../src/media-binding.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";

const mp4 = new Uint8Array(
  readFileSync(new URL("./fixtures/guide-five-seconds.mp4", import.meta.url)),
);
const requestId = "media_request_ddddddddddddddddddddd";
const url = "https://results.example/invented-guide-result.mp4";
function setup(total?: number) {
  const run = vi.fn(() =>
    Promise.resolve({
      task: {
        status: "succeeded",
        content: { url },
        ...(total !== undefined && {
          usage: {
            total_seconds: total,
            input_seconds: total - 5,
            output_seconds: 5,
            input_image_count: 1,
          },
        }),
      },
    }),
  );
  const fixture = mediaOperationFixture(
    ":memory:",
    new Map(),
    { run },
    "media:" + requestId,
  );
  let owner = fixture.owner;
  const provider = () =>
    createWorkersAiMediaProvider({ run }, { gateway: { id: "invented" } }, {});
  const write = vi.fn(() => Promise.resolve());
  const admit = vi.fn(() => Promise.resolve({ priceMilliunits: 63_180 }));
  const settle = vi.fn(
    (input: {
      units: number;
      videoInput?: { seconds: number; referenceImages: number };
    }) =>
      Promise.resolve(
        input.videoInput === undefined
          ? ("none" as const)
          : {
              costMilliunits:
                input.units * 6_000 +
                input.videoInput.seconds * 6_636 +
                input.videoInput.referenceImages * 8_880,
            },
      ),
  );
  const readReference = vi.fn((reference: { role?: string }) =>
    reference.role === "guide-video"
      ? readGuideVideoReference(mp4)
      : Promise.resolve({
          bytes: new Uint8Array([1]),
          format: "png" as const,
          width: 854,
          height: 480,
        }),
  );
  const service = createMediaService({
    scope: {
      actorId: "invented-actor",
      namespace: "invented-team",
      owner: "invented-app",
      destinationId: "selected",
    },
    operations: { getByName: () => owner },
    provider: provider(),
    metering: { admit, settle },
    refusalMessages: {},
    destination: {
      authorize: () => Promise.resolve(),
      write,
      readReference,
      remove: () => Promise.resolve("absent" as const),
    },
  });
  const request = mediaBindingRequest(
    {
      kind: "video",
      requestId,
      libraryPath: "/prints",
      settings: {
        model: "minimax/h3-max",
        prompt: "Keep the camera and painted look.",
        durationSeconds: 5,
        resolution: "480p",
        aspectRatio: "16:9",
        references: [
          { path: "/guide.mp4", role: "guide-video" },
          { path: "/painted.png", role: "reference" },
        ],
      },
    },
    "selected",
  );
  return {
    ...fixture,
    run,
    write,
    admit,
    settle,
    readReference,
    current: () => owner,
    restart: () => {
      owner = new MediaOperationOwner(
        fixture.context,
        { APP_ARTIFACTS: fixture.bucket },
        provider,
      );
    },
    call: () =>
      service.request("/generate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": requestId,
        },
        body: JSON.stringify(request),
      }),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-02T00:00:00Z"));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    expect(new Request(input).url).toBe(url);
    return Promise.resolve(new Response(mp4));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([8, 10])(
  "pins the hold, survives a restart and settles %i reported units without a second dispatch",
  async (total) => {
    const f = setup(total);
    try {
      expect((await f.call()).status).toBe(202);
      expect(f.admit).toHaveBeenCalledWith(
        expect.objectContaining({ units: 5, providerCostMilliunits: 52_650 }),
      );
      f.restart();
      await f.current().alarm();
      const retained = await f.current().retained("invented-team", requestId);
      expect(retained?.output?.videoBilling).toEqual({
        inputSeconds: total - 5,
        outputSeconds: 5,
        inputImageCount: 1,
      });
      f.restart();
      const completed = await f.call();
      expect(completed.status).toBe(200);
      expect(await completed.json()).toMatchObject({
        costMilliunits: 30_000 + (total - 5) * 6_636,
        format: "mp4",
      });
      expect(f.settle).toHaveBeenCalledWith(
        expect.objectContaining({
          units: 5,
          videoInput: { seconds: total - 5, referenceImages: 0 },
        }),
      );
      expect(f.run).toHaveBeenCalledTimes(1);
      expect(f.admit).toHaveBeenCalledTimes(1);
      const replay = await f.call();
      expect(await replay.json()).toMatchObject({
        costMilliunits: 30_000 + (total - 5) * 6_636,
      });
      expect(f.run).toHaveBeenCalledTimes(1);
      expect(f.settle).toHaveBeenCalledTimes(1);
      expect(f.run).toHaveBeenCalledWith(
        "minimax/h3-max",
        expect.any(Object),
        expect.objectContaining({
          gateway: {
            id: "invented",
            metadata: {
              fungi_execution_id: (await f.current().claim()).operation
                .operationId,
            },
          },
        }),
      );
      expect(f.readReference).toHaveBeenCalledTimes(2);
      expect(f.write).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  },
);

it("fails a financially incomplete supplier response without delivery, redispatch or an invented charge", async () => {
  const f = setup();
  try {
    expect((await f.call()).status).toBe(202);
    await f.current().alarm();
    f.restart();
    expect((await f.call()).status).toBe(503);
    expect(f.settle).toHaveBeenCalledWith(
      expect.objectContaining({ units: 0, failedVideo: "unknown" }),
    );
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.write).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(
      (await f.current().retained("invented-team", requestId))?.output,
    ).toBeNull();
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    f.restart();
    expect((await f.call()).status).toBe(503);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.admit).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});
