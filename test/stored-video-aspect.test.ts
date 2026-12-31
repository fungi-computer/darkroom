import { afterEach, expect, it, vi } from "vitest";
import { validateMediaGenerationSettings } from "../src/index.js";
import { MediaExecutionError } from "../src/execution-error.js";
import { MediaOperationOwner } from "../src/media-operation-owner.js";
import { createMediaService } from "../src/server.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";

const requestId = "media_request_aaaaaaaaaaaaaaaaaaaaa";
const coordinates = { namespace: "t", owner: "prints" };
const mp4 = Uint8Array.from([
  0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 105, 115,
  111, 109, 109, 112, 52, 49,
]);
afterEach(() => vi.restoreAllMocks());

it.each([
  "bytedance/seedance-2.0",
  "bytedance/seedance-2.0-mini",
  "bytedance/seedance-2.0-fast",
])(
  "refuses a new 9:21 %s before recording, holding or dispatching",
  async (model) => {
    const test = mediaOperationFixture(
      ":memory:",
      new Map(),
      undefined,
      `media:${requestId}`,
    );
    const provider = vi.fn();
    const admit = vi.fn();
    try {
      const service = createMediaService({
        scope: { actorId: "a", ...coordinates, destinationId: "c" },
        operations: { getByName: () => test.owner },
        provider,
        metering: { admit, settle: vi.fn() },
        refusalMessages: {},
        destination: { authorize: vi.fn(), write: vi.fn(), remove: vi.fn() },
      });
      const response = await service.request("/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": requestId,
        },
        body: JSON.stringify({
          path: "/made.mp4",
          settings: {
            model,
            prompt: "synthetic",
            width: 720,
            height: 1680,
            durationSeconds: 6,
          },
        }),
      });
      expect(response.status).toBe(400);
      const body: unknown = await response.json();
      expect(body).toMatchObject({
        code: "INVALID_ARGUMENT",
        retryable: false,
      });
      expect(body).toHaveProperty(
        "error",
        expect.stringContaining("Choose 9:16"),
      );
      expect(test.owner.read()).toBeNull();
      expect(admit).not.toHaveBeenCalled();
      expect(provider).not.toHaveBeenCalled();
    } finally {
      test.close();
    }
  },
);

it.each(["refused", "waiting", "finished"] as const)(
  "opens a stored 9:21 %s operation without changing its lifecycle",
  async (state) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const test = mediaOperationFixture(
      ":memory:",
      new Map(),
      undefined,
      `media:${requestId}`,
    );
    const provider = vi.fn(() => {
      if (state === "refused")
        throw new MediaExecutionError("provider", {
          provider: { category: "Error", code: 7003, reason: "invalid_input" },
          inputRefused: true,
        });
      return Promise.resolve({ bytes: mp4, format: "mp4" });
    });
    const settings = validateMediaGenerationSettings({
      model: "bytedance/seedance-2.0-mini",
      prompt: "a synthetic mushroom turns",
      width: 1280,
      height: 720,
      durationSeconds: 6,
    });
    const input = { ...settings, computerId: "c", path: "/made.mp4" };
    let owner = new MediaOperationOwner(
      test.context,
      { APP_ARTIFACTS: test.bucket },
      () => provider,
    );
    try {
      owner.admit("a", coordinates, requestId, input);
      const lease = await owner.claim();
      if (lease.kind !== "claimed" || lease.leaseId === undefined)
        throw new Error("Missing fixture lease");
      owner.recordEstimate(lease.leaseId, 100);
      await owner.dispatchInBackground(lease.leaseId, [], [], settings);
      if (state !== "waiting") await owner.alarm();
      if (state === "finished") {
        const save = await owner.claim();
        if (save.leaseId === undefined)
          throw new Error("Missing fixture save lease");
        owner.recordWritten(save.leaseId, "receipt", {
          bytes: mp4.length,
          format: "mp4",
        });
        owner.recordSucceeded(save.leaseId, {
          generationId: test.context.id.name,
          bytes: mp4.length,
          format: "mp4",
          costMilliunits: 100,
        });
      }
      // These are the JSON settings the previously offered 720x1680 selector
      // wrote. Seed the prior representation, not a bypass in today's API.
      const stored = {
        ...input,
        width: 720,
        height: 1680,
        aspectRatio: "9:21",
      };
      test.storage.sql.exec(
        "UPDATE hub_media_operation SET input=?, fingerprint=?",
        JSON.stringify(stored),
        JSON.stringify(stored),
      );
      test.storage.sql.exec(
        "UPDATE hub_media_prepared SET settings=json_set(settings,'$.width',720,'$.height',1680,'$.aspectRatio','9:21')",
      );
      owner = new MediaOperationOwner(
        test.context,
        { APP_ARTIFACTS: test.bucket },
        () => provider,
      );
      expect(owner.read()).not.toBeNull();
      expect(await owner.retained("t", requestId)).toMatchObject({
        generation: { width: 720, height: 1680 },
      });
      await owner.alarm();
      const settle = vi.fn(() => Promise.resolve("none" as const));
      const write = vi.fn(() => Promise.resolve());
      const service = createMediaService({
        scope: { actorId: "a", ...coordinates, destinationId: "c" },
        operations: { getByName: () => owner },
        provider,
        metering: {
          admit: vi.fn(() => Promise.resolve({ priceMilliunits: 100 })),
          settle,
        },
        refusalMessages: {},
        destination: {
          authorize: () => Promise.resolve(),
          write,
          remove: () => Promise.resolve("absent" as const),
        },
      });
      const response = await service.request("/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": requestId,
        },
        body: JSON.stringify({
          path: input.path,
          settings: {
            ...settings,
            width: 720,
            height: 1680,
            aspectRatio: "9:21",
          },
        }),
      });
      expect(response.status).toBe(state === "refused" ? 400 : 200);
      if (state === "refused")
        expect(settle).toHaveBeenCalledWith(
          expect.objectContaining({ units: 0 }),
        );
      if (state === "waiting") expect(write).toHaveBeenCalledOnce();
      expect(provider).toHaveBeenCalledOnce();
      expect(await owner.readShare("t")).toBeNull();
      await expect(
        owner.stop({
          namespace: "t",
          requestId,
          actorId: "a",
          owner: "prints",
          computerId: "c",
          mayManage: false,
        }),
      ).resolves.toMatchObject({ kind: "retained" });
      expect(owner.preflightErasure("t", requestId)).toMatchObject({
        erased: false,
      });
      await owner.erase("t", requestId);
      expect(owner.read()).toBeNull();
    } finally {
      test.close();
    }
  },
);
