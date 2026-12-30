import { mediaRequestIds } from "@fungi.computer/agar/media-request-id";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MediaProvider } from "../src/index.js";
import { MediaExecutionError } from "../src/execution-error.js";
import { MediaOperationOwner } from "../src/media-operation-owner.js";
import { createMediaService } from "../src/server.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";

const image = {
  model: "@cf/black-forest-labs/flux-2-klein-4b",
  prompt: "a quiet greenhouse",
  width: 1024,
  height: 768,
};
const speech = {
  model: "elevenlabs/eleven-multilingual-v2",
  prompt: "Our next adventure.",
  voice: "JBFqnCBsd6RMkjVDRZzb",
};
const music = {
  model: "elevenlabs/music-v2",
  prompt: "rain on fern leaves",
  durationSeconds: 10,
};
const bytes = new Uint8Array([1, 2, 3]);
const unreadable = () =>
  Promise.reject(new MediaExecutionError("normalization"));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a paid result nobody can use costs the customer nothing", () => {
  it.each([
    {
      name: "image in the wrong format",
      settings: { ...image, model: "openai/gpt-image-2", height: 1024 },
      outputFormat: "png",
      answer: () => Promise.resolve({ bytes, format: "jpeg" }),
    },
    { name: "unreadable image", settings: image, answer: unreadable },
    {
      name: "image that could not be kept",
      settings: image,
      answer: () => Promise.resolve({ bytes, format: "png" }),
      lost: true,
    },
    { name: "unreadable speech", settings: speech, answer: unreadable },
    {
      name: "speech that could not be kept",
      settings: speech,
      answer: () => Promise.resolve({ bytes, format: "mp3" }),
      lost: true,
    },
    { name: "unreadable music", settings: music, answer: unreadable },
    {
      name: "music that could not be kept",
      settings: music,
      answer: () => Promise.resolve({ bytes, format: "mp3" }),
      lost: true,
    },
  ])("$name", async ({ settings, answer, outputFormat, lost }) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["Date"] });
    const test = mediaOperationFixture();
    if (lost === true)
      vi.spyOn(test.bucket, "put").mockRejectedValue(new Error("store down"));
    const provider = vi.fn<MediaProvider>(answer);
    const settle = vi.fn<(input: { units: number }) => Promise<"none">>(() =>
      Promise.resolve("none"),
    );
    const write = vi.fn(() => Promise.resolve());
    const owner = new MediaOperationOwner(
      test.context,
      { APP_ARTIFACTS: test.bucket },
      () => provider,
    );
    try {
      const service = createMediaService({
        scope: {
          actorId: "actor-a",
          namespace: "team-a",
          owner: "installation-a",
          destinationId: "computer-a",
        },
        operations: { getByName: () => owner },
        provider,
        metering: {
          admit: () => Promise.resolve({ priceMilliunits: 125 }),
          settle,
        },
        refusalMessages: {},
        destination: {
          authorize: () => Promise.resolve(),
          write,
          remove: () => Promise.resolve("absent" as const),
        },
      });
      const requestId = mediaRequestIds.request.generate();
      const ask = () =>
        service.request("/generate", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": requestId,
          },
          body: JSON.stringify({
            settings,
            path: "made/fern.png",
            outputFormat,
          }),
        });
      await ask();
      await owner.alarm();
      // Past the lease, so an answer lost while saving is known to be over.
      vi.setSystemTime(Date.now() + 60 * 60_000);
      const replay = await ask();
      expect(replay.status).toBe(503);
      expect(await replay.json()).toMatchObject({ retryable: false });
      expect(provider).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
      expect(settle).toHaveBeenCalled();
      for (const [settled] of settle.mock.calls) expect(settled.units).toBe(0);
    } finally {
      test.close();
    }
  });
});
