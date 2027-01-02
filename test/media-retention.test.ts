import { createWorkersAiMediaProvider } from "../src/cloudflare/provider.js";
import { mediaRequestIds } from "@fungi.computer/agar/media-request-id";
import {
  mediaGenerationSettingsSchema,
  validateMediaGenerationSettings,
} from "../src/index.js";
import sharp from "sharp";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeMediaOperation } from "../src/media-operation.js";
import {
  MediaOperationOwner,
  type MediaOperationCoordinates,
  type MediaOperationRequest,
} from "../src/media-operation-owner.js";
import {
  eraseMediaOperation,
  createMediaService,
  readRetainedMedia,
  retainedMedia,
  removeMediaIfWritten,
  type MediaRemoval,
  type MediaServiceHost,
} from "../src/server.js";
import { mediaOperationFixture as fixture } from "./fixtures/media-operation.fixture.js";

const coordinates: MediaOperationCoordinates = {
  namespace: "team-a",
  owner: "installation-a",
};
const request: MediaOperationRequest = {
  model: "@cf/black-forest-labs/flux-2-klein-4b",
  prompt: "a private greenhouse",
  width: 1_024,
  height: 768,
  computerId: "computer-a",
  path: "generated/greenhouse.png",
};
const outputKey = "media-output/v1/media:request-a";
const generated = new Uint8Array([1, 2, 3]);

function make(outputs = new Map<string, Uint8Array>()) {
  return fixture(":memory:", outputs, undefined, "media:request-a");
}
function admit(owner: MediaOperationOwner) {
  return owner.admit("actor-a", coordinates, "request-a", request);
}
async function generating(owner: MediaOperationOwner) {
  admit(owner);
  const claimed = await owner.claim();
  if (claimed.leaseId === undefined) throw new Error("claim failed");
  owner.recordEstimate(claimed.leaseId, 125);
  return claimed.leaseId;
}
async function image(format: "png" | "jpeg" | "webp") {
  return new Uint8Array(
    await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 40, g: 90, b: 140 },
      },
    })
      .toFormat(format)
      .toBuffer(),
  );
}
function run(
  owner: MediaOperationOwner,
  bytes: Uint8Array,
  format: string,
  extra: {
    embedPrompt?: boolean | undefined;
    metering?: MediaServiceHost["metering"];
    write?: (bytes: Uint8Array) => Promise<void>;
    remove?: ((sha256: string) => Promise<MediaRemoval>) | undefined;
  },
) {
  return Effect.runPromise(
    executeMediaOperation({
      operation: owner,
      actorUserId: "actor-a",
      coordinates,
      requestId: "request-a",
      request,
      metering: extra.metering ?? "unmetered",
      embedPrompt: extra.embedPrompt,
      destination: {
        authorize: () => Promise.resolve(),
        write: extra.write ?? (() => Promise.resolve()),
        remove: extra.remove ?? (() => Promise.resolve("absent")),
      },
      generation: {
        prepare: () =>
          Promise.resolve({
            settings: validateMediaGenerationSettings(
              mediaGenerationSettingsSchema.strip().parse(request),
            ),
            costMilliunits: 125,
            references: [],
            audioReferences: [],
            run: () => Promise.resolve({ bytes, format }),
          }),
      },
    }),
  );
}

describe("private prompt metadata through a generation", () => {
  for (const format of ["png", "jpeg", "webp"] as const) {
    it(`${format}: saved file omits the prompt by default and carries it on opt-in`, async () => {
      for (const embedPrompt of [undefined, false, true]) {
        const test = make();
        try {
          const saved: Uint8Array[] = [];
          await run(test.owner, await image(format), format, {
            embedPrompt,
            write: (bytes) => {
              saved.push(bytes);
              return Promise.resolve();
            },
          });
          const xmp = new TextDecoder().decode(
            (await sharp(saved[0]).metadata()).xmp,
          );
          expect(xmp).toContain("fungi:printId");
          if (embedPrompt === true) {
            expect(xmp).toContain("fungi:prompt");
            expect(xmp).toContain("a private greenhouse");
          } else {
            expect(xmp).not.toContain("fungi:prompt");
            expect(xmp).not.toContain("private greenhouse");
          }
        } finally {
          test.close();
        }
      }
    });
  }
});

function host(
  test: ReturnType<typeof make>,
  files: Map<string, Uint8Array>,
  metering: MediaServiceHost["metering"] = "unmetered",
  namespace = "team-a",
) {
  return {
    scope: {
      actorId: "actor-a",
      namespace,
      owner: "installation-a",
      destinationId: "computer-a",
    },
    operations: { getByName: () => test.owner },
    metering,
    destination: {
      authorize: () => Promise.resolve(),
      write: (path: string, bytes: Uint8Array) => {
        files.set(path, bytes);
        return Promise.resolve();
      },
      remove: (path: string, written: { sha256: string }) =>
        removeMediaIfWritten(
          {
            read: () => Promise.resolve(files.get(path) ?? null),
            delete: () => {
              files.delete(path);
              return Promise.resolve();
            },
          },
          written.sha256,
        ),
    },
  } satisfies Pick<
    MediaServiceHost,
    "scope" | "operations" | "destination" | "metering"
  >;
}

describe("erasing retained results", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
  });
  afterEach(() => vi.useRealTimers());

  it("erases an operation that is still generating and refuses its later output", async () => {
    const outputs = new Map<string, Uint8Array>();
    const test = make(outputs);
    try {
      const lease = await generating(test.owner);
      expect(await test.owner.erase("team-a", "request-a")).toEqual({
        clear: true,
        destinationPath: "generated/greenhouse.png",
        writtenSha256: null,
        abandonedGeneration: true,
      });
      await expect(
        test.owner.recordGenerated(lease, generated, "png"),
      ).rejects.toThrow("not_found");
      expect(() => {
        test.owner.recordWriteIntent(lease, "a".repeat(64));
      }).toThrow("not_found");
      expect(outputs.size).toBe(0);
    } finally {
      test.close();
    }
  });

  it("keeps the write digest through recovery of an expired writing lease", async () => {
    const test = make();
    try {
      const lease = await generating(test.owner);
      await test.owner.recordGenerated(lease, generated, "png");
      const sha256 = "b".repeat(64);
      test.owner.recordWriteIntent(lease, sha256);
      // The write landed, then the worker died before recording it.
      vi.setSystemTime(Date.now() + 10 * 60 * 1_000);
      expect((await test.owner.claim()).kind).toBe("claimed");
      expect(
        (await test.owner.erase("team-a", "request-a")).writtenSha256,
      ).toBe(sha256);
    } finally {
      test.close();
    }
  });

  it("releases the hold a worker opened after erasure already settled", async () => {
    const test = make();
    const settle = vi.fn(() => Promise.resolve("none" as const));
    try {
      await expect(
        run(test.owner, await image("png"), "png", {
          metering: {
            // Erasure lands while the worker is admitting.
            admit: async () => {
              await test.owner.erase("team-a", "request-a");
              return { priceMilliunits: 125 };
            },
            settle,
          },
        }),
      ).rejects.toThrow();
      expect(settle).toHaveBeenCalledWith({
        operationId: "media:request-a",
        units: 0,
      });
    } finally {
      test.close();
    }
  });

  it("erases an operation whose lease expired mid-generation instead of holding it", async () => {
    const test = make();
    try {
      await generating(test.owner);
      vi.setSystemTime(Date.now() + 10 * 60 * 1_000);
      expect((await test.owner.erase("team-a", "request-a")).clear).toBe(true);
      await expect(test.owner.claim()).rejects.toThrow("not_found");
    } finally {
      test.close();
    }
  });

  it("refuses an active operation atomically when the host asks to wait for inactivity", async () => {
    const test = make();
    try {
      const lease = await generating(test.owner);
      await expect(
        test.owner.erase("team-a", "request-a", "refuse-active"),
      ).rejects.toThrow("still active");
      // Nothing was marked: the generation continues.
      await test.owner.recordGenerated(lease, generated, "png");
      expect(test.owner.read()?.state).toBe("writing");
    } finally {
      test.close();
    }
  });

  it("keeps the erasure marker and destination facts through a crash mid-cleanup", async () => {
    const test = make();
    try {
      await generating(test.owner);
      vi.spyOn(test.context.storage, "deleteKeys").mockRejectedValueOnce(
        new Error("process died"),
      );
      await expect(test.owner.erase("team-a", "request-a")).rejects.toThrow(
        "process died",
      );
      // A restart reads the durable marker: the operation stays erased, so the
      // same request id cannot generate and charge again.
      const restarted = new MediaOperationOwner(test.context, {
        APP_ARTIFACTS: test.bucket,
      });
      await Promise.resolve();
      expect(admit(restarted)).toEqual({ kind: "erased" });
      await expect(restarted.claim()).rejects.toThrow("not_found");
      expect(await restarted.erase("team-a", "request-a")).toEqual({
        clear: true,
        destinationPath: request.path,
        writtenSha256: null,
        abandonedGeneration: true,
      });
      // Nothing, not even a completed erase, removes the marker.
      const again = new MediaOperationOwner(test.context, {
        APP_ARTIFACTS: test.bucket,
      });
      await Promise.resolve();
      expect(admit(again)).toEqual({ kind: "erased" });
      expect((await again.erase("team-a", "request-a")).destinationPath).toBe(
        request.path,
      );
    } finally {
      test.close();
    }
  });

  it("reports not clear while a put is in flight, then deletes what landed on a repeat", async () => {
    const outputs = new Map<string, Uint8Array>();
    const test = make(outputs);
    let entered = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      ...test.bucket,
      put: async (...input: Parameters<typeof test.bucket.put>) => {
        entered = true;
        await gate;
        return test.bucket.put(...input);
      },
    };
    try {
      await Promise.resolve();
      const owner = new MediaOperationOwner(test.context, {
        APP_ARTIFACTS: slow,
      });
      const lease = await generating(owner);
      const late = owner.recordGenerated(lease, generated, "png");
      const settled = expect(late).rejects.toThrow("not_found");
      await vi.waitFor(
        () => {
          expect(entered).toBe(true);
        },
        { timeout: 10_000 },
      );
      expect((await owner.erase("team-a", "request-a")).clear).toBe(false);
      release();
      await settled;
      expect((await owner.erase("team-a", "request-a")).clear).toBe(true);
      expect(outputs.size).toBe(0);
    } finally {
      test.close();
    }
  });

  it("remembers a failed late delete and retries it on the next erase", async () => {
    const outputs = new Map<string, Uint8Array>();
    const test = make(outputs);
    let entered = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      ...test.bucket,
      put: async (...input: Parameters<typeof test.bucket.put>) => {
        entered = true;
        await gate;
        return test.bucket.put(...input);
      },
    };
    try {
      await Promise.resolve();
      const owner = new MediaOperationOwner(test.context, {
        APP_ARTIFACTS: slow,
      });
      const lease = await generating(owner);
      const late = owner.recordGenerated(lease, generated, "png");
      await vi.waitFor(
        () => {
          expect(entered).toBe(true);
        },
        { timeout: 10_000 },
      );
      await owner.erase("team-a", "request-a");
      // Keep the late bytes: the first delete after the put lands fails.
      vi.spyOn(slow, "delete").mockRejectedValueOnce(new Error("r2 down"));
      release();
      await expect(late).rejects.toThrow("r2 down");
      expect(outputs.has(outputKey)).toBe(true);
      expect((await owner.readErasure()).clear).toBe(false);
      expect((await owner.erase("team-a", "request-a")).clear).toBe(true);
      expect(outputs.size).toBe(0);
    } finally {
      test.close();
    }
  });

  it("deletes background reference copies a dispatch was writing during erasure", async () => {
    const outputs = new Map<string, Uint8Array>();
    const test = make(outputs);
    try {
      test.owner.admit("actor-a", coordinates, "request-a", {
        ...request,
        references: [{ computerId: "computer-a", path: "/Pictures/panel.png" }],
      });
      const claimed = await test.owner.claim();
      const lease = claimed.leaseId ?? "";
      test.owner.recordEstimate(lease, 125);
      await test.owner.dispatchInBackground(
        lease,
        [
          {
            bytes: generated,
            format: "png",
            width: 1,
            height: 1,
            filename: "panel.png",
          },
        ],
        [],
        validateMediaGenerationSettings(
          mediaGenerationSettingsSchema.strip().parse(request),
        ),
      );
      expect(outputs.size).toBe(1);
      expect((await test.owner.erase("team-a", "request-a")).clear).toBe(true);
      expect(outputs.size).toBe(0);
    } finally {
      test.close();
    }
  });

  it("cannot schedule an interrupted background lease after a reference write resumes", async () => {
    const test = make();
    const entered = Promise.withResolvers<undefined>();
    const paused = Promise.withResolvers<undefined>();
    const slow = {
      ...test.bucket,
      put: async (...input: Parameters<typeof test.bucket.put>) => {
        entered.resolve(undefined);
        await paused.promise;
        return test.bucket.put(...input);
      },
    };
    const owner = new MediaOperationOwner(test.context, {
      APP_ARTIFACTS: slow,
    });
    try {
      owner.admit("actor-a", coordinates, "request-a", {
        ...request,
        references: [{ computerId: "computer-a", path: "/Pictures/panel.png" }],
      });
      const claimed = await owner.claim();
      if (claimed.leaseId === undefined) throw new Error("Expected lease");
      owner.recordEstimate(claimed.leaseId, 125);
      const dispatch = owner.dispatchInBackground(
        claimed.leaseId,
        [
          {
            bytes: generated,
            format: "png",
            width: 1,
            height: 1,
            filename: "panel.png",
          },
        ],
        [],
        validateMediaGenerationSettings(
          mediaGenerationSettingsSchema.strip().parse(request),
        ),
      );
      await entered.promise;
      owner.interruptGeneration(claimed.leaseId);
      paused.resolve(undefined);
      await expect(dispatch).rejects.toThrow("lease_lost");
      expect(await test.context.storage.getAlarm()).toBeNull();
      expect(owner.read()?.state).toBe("interrupted");
    } finally {
      paused.resolve(undefined);
      test.close();
    }
  });

  it("deletes the destination file when erasure wins the race with its write", async () => {
    const test = make();
    const files = new Map<string, Uint8Array>();
    const removed: string[] = [];
    try {
      await expect(
        run(test.owner, await image("png"), "png", {
          write: async (bytes) => {
            files.set(request.path, bytes);
            await test.owner.erase("team-a", "request-a");
          },
          remove: (sha256) => {
            removed.push(sha256);
            files.delete(request.path);
            return Promise.resolve("removed");
          },
        }),
      ).rejects.toThrow();
      expect(files.size).toBe(0);
      expect(removed).toHaveLength(1);
      // The digest recorded before the write is the one kept for the host.
      expect(
        (await test.owner.erase("team-a", "request-a")).writtenSha256,
      ).toBe(removed[0]);
    } finally {
      test.close();
    }
  });
});

describe("recovering and erasing by operation id", () => {
  it("lists and reads output a crash left unrecorded, then erases it", async () => {
    const outputs = new Map<string, Uint8Array>();
    const test = make(outputs);
    const files = new Map<string, Uint8Array>();
    try {
      await generating(test.owner);
      // The R2 write committed, then the process died before SQL recorded it.
      outputs.set(outputKey, generated);
      const h = host(test, files);
      expect(await retainedMedia(h, "request-a")).toEqual({
        requestId: "request-a",
        state: "generating",
        costMilliunits: 125,
        destinationPath: request.path,
        computerId: "computer-a",
        owner: "installation-a",
        generation: {
          model: request.model,
          prompt: request.prompt,
          width: request.width,
          height: request.height,
          durationSeconds: undefined,
          voice: undefined,
        },
        assembly: null,
        output: { bytes: 3, format: "png", contentType: "image/png" },
      });
      expect(await readRetainedMedia(h, "request-a")).toEqual({
        bytes: generated,
        format: "png",
      });
      expect(await eraseMediaOperation(h, "request-a")).toMatchObject({
        clear: true,
        destinationPath: request.path,
        destinationFile: null,
      });
      expect(outputs.size).toBe(0);
      expect(await retainedMedia(h, "request-a")).toBeNull();
      expect(await readRetainedMedia(h, "request-a")).toBeNull();
    } finally {
      test.close();
    }
  });

  it("refuses to list or read another namespace's operation", async () => {
    const test = make();
    try {
      admit(test.owner);
      const other = host(test, new Map(), "unmetered", "team-b");
      await expect(retainedMedia(other, "request-a")).resolves.toBeNull();
      await expect(readRetainedMedia(other, "request-a")).resolves.toBeNull();
    } finally {
      test.close();
    }
  });

  it("deletes the saved file only while it still holds what the operation wrote", async () => {
    for (const reused of [false, true]) {
      const test = make();
      const files = new Map<string, Uint8Array>();
      try {
        const h = host(test, files);
        await run(test.owner, await image("png"), "png", {
          write: (bytes) => h.destination.write(request.path, bytes),
        });
        const other = new Uint8Array([9, 9, 9]);
        if (reused) files.set(request.path, other);
        const erased = await eraseMediaOperation(h, "request-a");
        expect(erased.destinationFile).toBe(reused ? "not-ours" : "removed");
        expect(files.get(request.path)).toEqual(reused ? other : undefined);
        // A retry reports the same, from the marker kept through erasure.
        expect(
          (await eraseMediaOperation(h, "request-a")).destinationFile,
        ).toBe(reused ? "not-ours" : "absent");
      } finally {
        test.close();
      }
    }
  });

  it("keeps the destination facts so a failed file delete can be retried", async () => {
    const test = make();
    const files = new Map<string, Uint8Array>();
    try {
      const h = host(test, files);
      await run(test.owner, await image("png"), "png", {
        write: (bytes) => h.destination.write(request.path, bytes),
      });
      const remove = vi
        .spyOn(h.destination, "remove")
        .mockRejectedValueOnce(new Error("bucket unavailable"));
      await expect(eraseMediaOperation(h, "request-a")).rejects.toThrow(
        "bucket unavailable",
      );
      expect(files.size).toBe(1);
      expect(await eraseMediaOperation(h, "request-a")).toMatchObject({
        clear: true,
        destinationFile: "removed",
      });
      expect(remove).toHaveBeenCalledTimes(2);
      expect(files.size).toBe(0);
    } finally {
      test.close();
    }
  });

  it("marks an abandoned generation as cancelled, and never a finished one", async () => {
    for (const finished of [false, true]) {
      const test = make();
      const settle = vi.fn(() => Promise.resolve("none" as const));
      const metering = {
        admit: () => Promise.resolve({ priceMilliunits: 125 }),
        settle,
      };
      try {
        const h = host(test, new Map(), metering);
        if (finished)
          await run(test.owner, await image("png"), "png", {
            write: () => Promise.resolve(),
          });
        else await generating(test.owner);
        const erased = await eraseMediaOperation(h, "request-a");
        expect(erased.abandonedGeneration).toBe(!finished);
        if (finished) expect(settle).not.toHaveBeenCalled();
        else
          expect(settle).toHaveBeenCalledWith({
            operationId: "media:request-a",
            units: 0,
            cancelled: true,
          });
      } finally {
        test.close();
      }
    }
  });

  it("resumes an erasure that stopped after the marker, with the operation still refusing work", async () => {
    const outputs = new Map<string, Uint8Array>();
    const test = make(outputs);
    try {
      const lease = await generating(test.owner);
      await test.owner.recordGenerated(lease, generated, "png");
      const del = vi
        .spyOn(test.bucket, "delete")
        .mockRejectedValueOnce(new Error("r2 down"));
      await expect(test.owner.erase("team-a", "request-a")).rejects.toThrow(
        "r2 down",
      );
      await expect(test.owner.claim()).rejects.toThrow("not_found");
      expect((await test.owner.erase("team-a", "request-a")).clear).toBe(true);
      expect(del).toHaveBeenCalled();
      expect(outputs.size).toBe(0);
    } finally {
      test.close();
    }
  });
});

it("fences a stop before admission so a late request starts no provider or billing work", async () => {
  const requestId = mediaRequestIds.request.generate();
  const test = fixture(":memory:", new Map(), undefined, `media:${requestId}`);
  const aiRun = vi.fn(() => Promise.resolve(generated));
  const provider = createWorkersAiMediaProvider({ run: aiRun }, undefined, {});
  const admit = vi.fn(() => Promise.resolve({ priceMilliunits: 125 }));
  try {
    const service = createMediaService({
      ...host(test, new Map()),
      metering: { admit, settle: () => Promise.resolve("none") },
      refusalMessages: {},
      provider,
    });
    expect(
      (
        await service.request("/stop", {
          method: "POST",
          headers: { "X-Request-Id": requestId },
        })
      ).status,
    ).toBe(200);
    const response = await service.request("/generate", {
      method: "POST",
      headers: {
        "X-Request-Id": requestId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        path: request.path,
        settings: {
          model: request.model,
          prompt: request.prompt,
          width: request.width,
          height: request.height,
        },
      }),
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      reason: "media_interrupted",
      retryable: false,
    });
    expect(aiRun).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  } finally {
    test.close();
  }
});

it.each(["owner", "computer"])(
  "does not stop another %s's video in the same Team",
  async (other) => {
    const requestId = mediaRequestIds.request.generate();
    const test = fixture(
      ":memory:",
      new Map(),
      undefined,
      `media:${requestId}`,
    );
    const settle = vi.fn(() => Promise.resolve("none" as const));
    try {
      test.owner.admit("actor-a", coordinates, requestId, {
        ...request,
        model: "bytedance/seedance-2.0",
        width: 1280,
        height: 720,
        durationSeconds: 5,
        path: "generated/fern.mp4",
      });
      const claimed = await test.owner.claim();
      if (claimed.leaseId === undefined)
        throw new Error("Missing fixture lease");
      test.owner.recordEstimate(claimed.leaseId, 125);
      const metering = {
        admit: () => Promise.resolve({ priceMilliunits: 125 }),
        settle,
      };
      const scoped = host(test, new Map());
      const scope = {
        ...scoped.scope,
        ...(other === "owner"
          ? { owner: "another-app" }
          : { destinationId: "another-computer" }),
      };
      const mayManageTeam = vi.fn(() => Promise.resolve(true));
      const service = createMediaService({
        ...scoped,
        scope,
        mayManageTeam,
        metering,
        refusalMessages: {},
        provider: createWorkersAiMediaProvider(
          { run: () => Promise.resolve(generated) },
          undefined,
          {},
        ),
      });
      const response = await service.request("/stop", {
        method: "POST",
        headers: { "X-Request-Id": requestId },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: "This video belongs to another App or Computer.",
      });
      expect(mayManageTeam).not.toHaveBeenCalled();
      expect(settle).not.toHaveBeenCalled();
      expect(test.owner.read()?.state).toBe("generating");
    } finally {
      test.close();
    }
  },
);

it.each(["admitted", "estimating"])(
  "stops a video during %s before it can dispatch",
  async (state) => {
    const requestId = mediaRequestIds.request.generate();
    const test = fixture(
      ":memory:",
      new Map(),
      undefined,
      `media:${requestId}`,
    );
    const provider = vi.fn(() =>
      Promise.reject(new Error("must not dispatch")),
    );
    const admit = vi.fn(() => Promise.resolve({ priceMilliunits: 125 }));
    try {
      test.owner.admit("actor-a", coordinates, requestId, {
        ...request,
        model: "bytedance/seedance-2.0",
        width: 1280,
        height: 720,
        durationSeconds: 5,
        path: "generated/stopped.mp4",
      });
      if (state === "estimating") await test.owner.claim();
      const service = createMediaService({
        ...host(test, new Map()),
        provider,
        metering: { admit, settle: () => Promise.resolve("none") },
        refusalMessages: {},
      });
      expect(
        (
          await service.request("/stop", {
            method: "POST",
            headers: { "X-Request-Id": requestId },
          })
        ).status,
      ).toBe(200);
      expect(
        await test.owner.retained(coordinates.namespace, requestId),
      ).toBeNull();
      const late = await service.request("/generate", {
        method: "POST",
        headers: {
          "X-Request-Id": requestId,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          path: "generated/stopped.mp4",
          settings: {
            model: "bytedance/seedance-2.0",
            prompt: request.prompt,
            width: 1280,
            height: 720,
            durationSeconds: 5,
          },
        }),
      });
      expect(late.status).toBe(503);
      await expect(late.json()).resolves.toMatchObject({
        reason: "media_interrupted",
        retryable: false,
      });
      expect(provider).not.toHaveBeenCalled();
      expect(admit).not.toHaveBeenCalled();
    } finally {
      test.close();
    }
  },
);

it("refuses another member's stop in the same App and Computer", async () => {
  const requestId = mediaRequestIds.request.generate();
  const test = fixture(":memory:", new Map(), undefined, `media:${requestId}`);
  const settle = vi.fn(() => Promise.resolve("none" as const));
  try {
    test.owner.admit("actor-a", coordinates, requestId, {
      ...request,
      model: "bytedance/seedance-2.0",
      width: 1280,
      height: 720,
      durationSeconds: 5,
      path: "generated/stopped.mp4",
    });
    const original = host(test, new Map());
    const service = createMediaService({
      ...original,
      scope: { ...original.scope, actorId: "another-member" },
      provider: vi.fn(() => Promise.reject(new Error("unused"))),
      metering: {
        admit: () => Promise.resolve({ priceMilliunits: 125 }),
        settle,
      },
      refusalMessages: {},
    });
    expect(
      (
        await service.request("/stop", {
          method: "POST",
          headers: { "X-Request-Id": requestId },
        })
      ).status,
    ).toBe(403);
    expect(settle).not.toHaveBeenCalled();
  } finally {
    test.close();
  }
});

it("lets a current Team manager stop another member's video", async () => {
  const requestId = mediaRequestIds.request.generate();
  const test = fixture(":memory:", new Map(), undefined, `media:${requestId}`);
  const mayManageTeam = vi.fn(() => Promise.resolve(true));
  try {
    test.owner.admit("actor-a", coordinates, requestId, {
      ...request,
      model: "bytedance/seedance-2.0",
      width: 1280,
      height: 720,
      durationSeconds: 5,
      path: "generated/stopped.mp4",
    });
    const original = host(test, new Map());
    const service = createMediaService({
      ...original,
      scope: { ...original.scope, actorId: "team-manager" },
      mayManageTeam,
      metering: "unmetered",
      provider: vi.fn(() => Promise.reject(new Error("unused"))),
    });
    expect(
      (
        await service.request("/stop", {
          method: "POST",
          headers: { "X-Request-Id": requestId },
        })
      ).status,
    ).toBe(200);
    expect(mayManageTeam).toHaveBeenCalledOnce();
    expect(
      await test.owner.retained(coordinates.namespace, requestId),
    ).toBeNull();
  } finally {
    test.close();
  }
});

it("two tabs stop an estimating video while admission is still in flight, without dispatch or an unknown charge", async () => {
  const requestId = mediaRequestIds.request.generate();
  const test = fixture(":memory:", new Map(), undefined, `media:${requestId}`);
  const entered = Promise.withResolvers<undefined>();
  const finishAdmission = Promise.withResolvers<undefined>();
  const admit = vi.fn(async () => {
    entered.resolve(undefined);
    await finishAdmission.promise;
    return { priceMilliunits: 125 };
  });
  const settle = vi.fn<
    (input: {
      operationId: string;
      units: number;
      failedVideo?: "unknown" | "uncharged";
      cancelled?: true;
    }) => Promise<"none">
  >(() => Promise.resolve("none"));
  const provider = vi.fn(() => Promise.reject(new Error("must not dispatch")));
  try {
    const service = createMediaService({
      ...host(test, new Map()),
      provider,
      metering: { admit, settle },
      refusalMessages: {},
    });
    const generating = service.request("/generate", {
      method: "POST",
      headers: {
        "X-Request-Id": requestId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        path: "generated/stopped.mp4",
        settings: {
          model: "bytedance/seedance-2.0",
          prompt: request.prompt,
          width: 1280,
          height: 720,
          durationSeconds: 5,
        },
      }),
    });
    await entered.promise;
    const stops = await Promise.all(
      [0, 1].map(() =>
        Promise.resolve(
          service.request("/stop", {
            method: "POST",
            headers: { "X-Request-Id": requestId },
          }),
        ),
      ),
    );
    for (const stop of stops) expect(stop.status).toBe(200);
    finishAdmission.resolve(undefined);
    expect((await generating).ok).toBe(false);
    expect(admit).toHaveBeenCalledOnce();
    expect(provider).not.toHaveBeenCalled();
    expect(
      settle.mock.calls.every(
        ([input]) => !("failedVideo" in input) && !("cancelled" in input),
      ),
    ).toBe(true);
  } finally {
    finishAdmission.resolve(undefined);
    test.close();
  }
});
