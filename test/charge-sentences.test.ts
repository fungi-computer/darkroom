import { mediaRequestIds } from "@fungi.computer/agar/media-request-id";
import { describe, expect, it, vi } from "vitest";
import type { MediaProvider } from "../src/index.js";
import {
  MediaExecutionError,
  MediaSafetyFilterRefusal,
} from "../src/execution-error.js";
import { MediaOperationOwner } from "../src/media-operation-owner.js";
import { createMediaService } from "../src/server.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";
import { videoInputRefusalMessage } from "../src/media-binding.js";

const image = {
  model: "openai/gpt-image-2",
  prompt: "a quiet greenhouse",
  width: 1024,
  height: 1024,
};

const answers = {
  "wrong format": () =>
    Promise.resolve({ bytes: new Uint8Array([1]), format: "jpeg" }),
  unreadable: () => Promise.reject(new MediaExecutionError("normalization")),
  refused: () => Promise.reject(new MediaSafetyFilterRefusal()),
  failed: () => Promise.reject(new MediaExecutionError("provider")),
  "input refused": () =>
    Promise.reject(
      new MediaExecutionError("provider", {
        provider: { category: "Error", code: 7003, reason: "invalid_input" },
      }),
    ),
} satisfies Record<string, MediaProvider>;

const video = {
  model: "bytedance/seedance-2.0",
  prompt: "fern fronds unfurling",
  width: 1280,
  height: 720,
  durationSeconds: 5,
};

/** What one video request is told after its alarm ran the provider. */
async function toldVideo(
  answer: "refused" | "failed" | "input refused",
  ownerPaysModel: boolean,
) {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const test = mediaOperationFixture();
  const provider: MediaProvider = answers[answer];
  const owner = new MediaOperationOwner(
    test.context,
    { APP_ARTIFACTS: test.bucket },
    () => provider,
  );
  try {
    const service = createMediaService(host(owner, provider, ownerPaysModel));
    const request = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": mediaRequestIds.request.generate(),
      },
      body: JSON.stringify({ settings: video, path: "made/fern.mp4" }),
    };
    expect((await service.request("/generate", request)).status).toBe(202);
    await owner.alarm();
    return await (await service.request("/generate", request)).json();
  } finally {
    test.close();
  }
}

function host(
  owner: MediaOperationOwner,
  provider: MediaProvider,
  ownerPaysModel: boolean,
) {
  return {
    scope: {
      actorId: "actor-a",
      namespace: "team-a",
      owner: "installation-a",
      destinationId: "computer-a",
    },
    operations: { getByName: () => owner },
    provider,
    ownerPaysModel,
    metering: {
      admit: () => Promise.resolve({ priceMilliunits: 125 }),
      settle: () => Promise.resolve("none" as const),
    },
    refusalMessages: {},
    destination: {
      authorize: () => Promise.resolve(),
      write: () => Promise.resolve(),
      remove: () => Promise.resolve("absent" as const),
    },
  };
}

/** What one image request is told, on a Hub or on an owner's own Oyster. */
async function told(answer: keyof typeof answers, ownerPaysModel: boolean) {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const test = mediaOperationFixture();
  const provider: MediaProvider = answers[answer];
  const owner = new MediaOperationOwner(
    test.context,
    { APP_ARTIFACTS: test.bucket },
    () => provider,
  );
  try {
    const service = createMediaService(host(owner, provider, ownerPaysModel));
    const response = await service.request("/generate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": mediaRequestIds.request.generate(),
      },
      body: JSON.stringify({
        settings: image,
        path: "made/fern.png",
        outputFormat: "png",
      }),
    });
    return await response.json();
  } finally {
    test.close();
  }
}

describe("a media failure says only what the charging code proves", () => {
  it.each([false, true])(
    "video input refusal preserves settlement evidence (owner pays %s)",
    async (ownerPaysModel) => {
      expect(await toldVideo("input refused", ownerPaysModel)).toMatchObject({
        error:
          videoInputRefusalMessage +
          (ownerPaysModel ? "" : " You were not charged."),
        retryable: false,
        provider: { reason: "invalid_input" },
      });
    },
  );
  it.each([
    ["wrong format", false, { reason: "media_format_mismatch" }],
    ["wrong format", true, { reason: "media_output_unusable" }],
    ["unreadable", false, { reason: "media_output_uncharged" }],
    ["unreadable", true, { reason: "media_output_unusable" }],
    ["refused", false, { reason: "media_refused_uncharged" }],
    ["refused", true, { reason: "media_refused_maybe_charged" }],
    ["failed", false, { code: "MEDIA_PROVIDER_FAILURE_UNCHARGED" }],
    ["failed", true, { code: "MEDIA_PROVIDER_FAILURE" }],
  ] as const)("%s, owner pays %s", async (answer, ownerPaysModel, expected) => {
    const body = await told(answer, ownerPaysModel);
    expect(body).toMatchObject(expected);
    if (ownerPaysModel)
      expect(JSON.stringify(body)).not.toContain("weren't charged");
  });

  it.each([
    ["refused", false, { reason: "media_refused_uncharged" }],
    ["refused", true, { reason: "media_refused_maybe_charged" }],
    ["failed", false, { code: "MEDIA_PROVIDER_FAILURE_UNCHARGED" }],
    ["failed", true, { code: "MEDIA_PROVIDER_FAILURE" }],
  ] as const)(
    "video %s, owner pays %s",
    async (answer, ownerPaysModel, expected) => {
      const body = await toldVideo(answer, ownerPaysModel);
      expect(body).toMatchObject(expected);
      if (ownerPaysModel)
        expect(JSON.stringify(body)).not.toContain("weren't charged");
    },
  );
});
