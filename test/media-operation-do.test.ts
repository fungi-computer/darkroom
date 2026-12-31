import {
  mediaGenerationSettingsSchema,
  validateMediaGenerationSettings,
} from "../src/index.js";
import sharp from "sharp";
import { inspect } from "node:util";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import { executeMediaOperation } from "../src/media-operation.js";
import type { MediaMetering } from "../src/media-operation-contract.js";
import { MediaBillingRefusal } from "../src/execution-error.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaOperationFixture as fixture } from "./fixtures/media-operation.fixture.js";
import {
  MediaOperationOwner,
  type MediaOperationCoordinates,
  type MediaOperationRequest,
} from "../src/media-operation-owner.js";
import type { MediaReferenceBytes } from "../src/index.js";
import { createMediaService } from "../src/server.js";
import { createWorkersAiMediaProvider } from "../src/cloudflare/provider.js";
import { readMediaFailure } from "../src/browser-failure.js";

const coordinates: MediaOperationCoordinates = {
  namespace: "team-a",
  owner: "installation-a",
};
const request: MediaOperationRequest = {
  model: "@cf/black-forest-labs/flux-2-klein-4b",
  prompt: "a quiet greenhouse",
  width: 1_024,
  height: 768,
  computerId: "computer-a",
  path: "generated/greenhouse.png",
};
const generatedBytes = new Uint8Array([1, 2, 3]);
const refusalMessages = {
  insufficient_credits: "Your studio balance needs a refill.",
  denied: "Your studio does not allow this purchase.",
  daily_limit_reached: "Your studio is at its daily limit.",
};

function admit(
  owner: MediaOperationOwner,
  requestId = "media_request_aaaaaaaaaaaaaaaaaaaaa",
) {
  return owner.admit("actor-a", coordinates, requestId, request);
}

type ClaimedLease = Readonly<{ leaseId: string }>;

async function claim(owner: MediaOperationOwner): Promise<ClaimedLease> {
  const result = await owner.claim();
  expect(result.kind).toBe("claimed");
  if (result.kind !== "claimed" || result.leaseId === undefined)
    throw new Error("claim failed");
  return { leaseId: result.leaseId };
}

async function reachCharging(
  owner: MediaOperationOwner,
  receipt = "computer-receipt",
  file = generatedBytes,
) {
  const claimed = await claim(owner);
  owner.recordEstimate(claimed.leaseId, 125);
  await owner.recordGenerated(claimed.leaseId, file, "png");
  owner.recordWritten(claimed.leaseId, receipt, {
    bytes: file.length,
    format: "png",
  });
  return claimed.leaseId;
}

function execute(
  owner: MediaOperationOwner,
  requestId: string,
  run: (signal?: AbortSignal) => Promise<{ bytes: Uint8Array; format: string }>,
  write: (bytes: Uint8Array) => Promise<void>,
  signal?: AbortSignal,
  metering: MediaMetering | "unmetered" = "unmetered",
  authorize: () => Promise<void> = () => Promise.resolve(),
) {
  const execution = {
    operation: owner,
    actorUserId: "actor-a",
    coordinates,
    requestId,
    request,
    metering,
    destination: {
      authorize,
      write,
      remove: () => Promise.resolve("absent" as const),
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
          run,
        }),
    },
  };
  return Effect.runPromise(
    signal === undefined
      ? executeMediaOperation(execution)
      : executeMediaOperation({ ...execution, signal }),
  );
}

describe("MediaOperationOwner internal durable owner", () => {
  it("refuses an old disposable schema instead of adding the new refusal fact", async () => {
    const test = fixture();
    test.owner.admit(
      "actor-a",
      coordinates,
      "media_request_111111111111111111111",
      request,
    );
    await Promise.resolve();
    test.storage.sql.exec("DROP TABLE hub_media_provider_failure");
    let initialization: Promise<void> = Promise.resolve();
    const owner = new MediaOperationOwner(
      {
        ...test.context,
        blockConcurrencyWhile: <T>(body: () => T | Promise<T>) => {
          const task = Promise.resolve().then(body);
          initialization = task.then(() => undefined);
          return task;
        },
      },
      { APP_ARTIFACTS: test.bucket },
    );
    try {
      await expect(initialization).rejects.toThrow(
        "no such table: hub_media_provider_failure",
      );
      expect(() => owner.read()).toThrow(
        "no such table: hub_media_provider_failure",
      );
    } finally {
      test.close();
    }
  });

  it("exposes host namespace and owner while preserving the stored columns", async () => {
    const test = fixture();
    await Promise.resolve();
    try {
      const decision = test.owner.admit(
        "actor-a",
        { namespace: "studio", owner: "illustrator" },
        "media_request_aaaaaaaaaaaaaaaaaaaaa",
        request,
      );
      if (decision.kind === "erased") throw new Error("nothing was erased");
      expect(decision.operation).toMatchObject({
        namespace: "studio",
        owner: "illustrator",
      });
      expect(decision.operation).not.toHaveProperty("teamId");
      expect(decision.operation).not.toHaveProperty("installationId");
      expect(
        test.storage.sql
          .exec("SELECT team_id,installation_id FROM hub_media_operation")
          .toArray(),
      ).toEqual([{ team_id: "studio", installation_id: "illustrator" }]);
    } finally {
      test.close();
    }
  });

  it("renders the host's billing refusal without dispatching a provider", async () => {
    const test = fixture();
    const provider = vi.fn(() =>
      Promise.resolve({ bytes: generatedBytes, format: "png" }),
    );
    const write = vi.fn(() => Promise.resolve());
    try {
      const service = createMediaService({
        scope: {
          actorId: "actor-a",
          namespace: "studio",
          owner: "illustrator",
          destinationId: "computer-a",
        },
        operations: { getByName: () => test.owner },
        provider,
        metering: {
          admit: () =>
            Promise.reject(new MediaBillingRefusal("insufficient_credits")),
          settle: () => Promise.resolve("none"),
        },
        refusalMessages,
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
          "X-Request-Id": "media_request_aaaaaaaaaaaaaaaaaaaaa",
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
      expect(response.status).toBe(402);
      expect(await response.json()).toMatchObject({
        error: "Your studio balance needs a refill.",
        code: "INSUFFICIENT_CREDIT",
        retryable: false,
      });
      expect(provider).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      test.close();
    }
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
  });
  afterEach(() => vi.useRealTimers());

  it("erases only the namespace's named operation through its owner and reads back", async () => {
    const test = fixture(
      ":memory:",
      new Map(),
      undefined,
      "media:media_request_aaaaaaaaaaaaaaaaaaaaa",
    );
    try {
      admit(test.owner);
      expect(() =>
        test.owner.preflightErasure(
          "another-team",
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
        ),
      ).toThrow("scope mismatch");
      expect(
        test.owner.preflightErasure(
          "team-a",
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
        ),
      ).toMatchObject({
        erased: false,
      });
      const erased = {
        clear: true,
        destinationPath: "generated/greenhouse.png",
        writtenSha256: null,
        abandonedGeneration: false,
      };
      expect(
        await test.owner.erase("team-a", "media_request_aaaaaaaaaaaaaaaaaaaaa"),
      ).toEqual(erased);
      expect(
        await test.owner.erase("team-a", "media_request_aaaaaaaaaaaaaaaaaaaaa"),
      ).toEqual(erased);
      expect(await test.owner.readErasure()).toEqual({ clear: true });
      expect(test.owner.read()).toBeNull();
      expect(admit(test.owner)).toEqual({ kind: "erased" });
    } finally {
      test.close();
    }
  });

  it("holds an active generation and removes its retained R2 output after completion", async () => {
    const outputs = new Map<string, Uint8Array>();
    const test = fixture(
      ":memory:",
      outputs,
      undefined,
      "media:media_request_aaaaaaaaaaaaaaaaaaaaa",
    );
    try {
      admit(test.owner);
      const lease = await claim(test.owner);
      test.owner.recordEstimate(lease.leaseId, 125);
      await test.owner.recordGenerated(lease.leaseId, generatedBytes, "png");
      expect(() =>
        test.owner.preflightErasure(
          "team-a",
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
        ),
      ).toThrow("still active");
      test.owner.recordWritten(lease.leaseId, "computer-receipt", {
        bytes: 3,
        format: "png",
      });
      test.owner.recordSucceeded(lease.leaseId, {
        generationId: "media:media_request_aaaaaaaaaaaaaaaaaaaaa",
        bytes: 3,
        format: "png",
        costMilliunits: 125,
      });
      expect(
        outputs.has(
          "media-output/v1/media:media_request_aaaaaaaaaaaaaaaaaaaaa",
        ),
      ).toBe(true);
      expect(
        (
          await test.owner.erase(
            "team-a",
            "media_request_aaaaaaaaaaaaaaaaaaaaa",
          )
        ).clear,
      ).toBe(true);
      expect(outputs.size).toBe(0);
    } finally {
      test.close();
    }
  });

  it("looks up missing retained sources without creating unregistered durable state", async () => {
    const id = "media_request_111111111111111111111";
    const test = fixture(":memory:", new Map(), undefined, `media:${id}`);
    const tables = () =>
      test.context.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .toArray();
    try {
      const before = tables();
      expect(test.owner.read()).toBeNull();
      expect(await test.owner.retained(coordinates.namespace, id)).toBeNull();
      expect(test.owner.preflightErasure(coordinates.namespace, id)).toEqual({
        namespace: coordinates.namespace,
        requestId: id,
        erased: false,
      });
      expect(tables()).toEqual(before);
      test.owner.admit("actor-a", coordinates, id, request);
      expect(test.owner.read()).toMatchObject({
        requestId: id,
        state: "admitted",
      });
      expect(tables()).not.toEqual(before);
    } finally {
      test.close();
    }
  });

  it("persists immutable coordinates, replays exact requests, and sanitizes projection", () => {
    const test = fixture();
    const admitted = admit(test.owner);
    if (admitted.kind === "erased") throw new Error("nothing was erased");
    expect(admitted.kind).toBe("admitted");
    expect(admitted.operation).toMatchObject({
      operationId: "media-operation-a",
      requestId: "media_request_aaaaaaaaaaaaaaaaaaaaa",
      namespace: "team-a",
      owner: "installation-a",
      state: "admitted",
    });
    expect(admitted.operation).not.toHaveProperty("actorUserId");
    expect(admitted.operation).not.toHaveProperty("input");
    expect(admitted.operation).not.toHaveProperty("leaseId");
    expect(admitted.operation).not.toHaveProperty("writeReceipt");
    expect(
      test.owner.admit(
        "actor-a",
        coordinates,
        "media_request_aaaaaaaaaaaaaaaaaaaaa",
        {
          ...request,
          prompt: "a quiet greenhouse",
        },
      ).kind,
    ).toBe("replayed");
    expect(
      test.owner.admit(
        "actor-a",
        coordinates,
        "media_request_aaaaaaaaaaaaaaaaaaaaa",
        {
          ...request,
          steps: 3,
        },
      ).kind,
    ).toBe("conflict");
    expect(
      test.owner.admit(
        "other-actor",
        coordinates,
        "media_request_aaaaaaaaaaaaaaaaaaaaa",
        request,
      ).kind,
    ).toBe("conflict");
    expect(
      test.owner.admit(
        "actor-a",
        coordinates,
        "media_request_aaaaaaaaaaaaaaaaaaaaa",
        {
          ...request,
          prompt: "different",
        },
      ).kind,
    ).toBe("conflict");
    test.close();
  });

  it("CAS rejects stale workers and directly claims safe pre-dispatch recovery", async () => {
    const test = fixture();
    admit(test.owner);
    const claimed = await claim(test.owner);
    test.advance(5 * 60 * 1_000 + 1);
    expect(() => test.owner.recordEstimate(claimed.leaseId, 125)).toThrow();
    const recovered = await test.owner.claim();
    expect(recovered.kind).toBe("claimed");
    expect(recovered.operation.state).toBe("estimating");
    expect(recovered.leaseId).not.toBe(claimed.leaseId);
    expect(() => test.owner.recordEstimate(claimed.leaseId, 125)).toThrow();
    test.close();
  });

  it("settles an aborted provider call immediately and never retries that request", async () => {
    const test = fixture();
    admit(test.owner);
    const controller = new AbortController();
    let providerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      providerStarted = resolve;
    });
    let providerSawAbort!: () => void;
    const sawAbort = new Promise<void>((resolve) => {
      providerSawAbort = resolve;
    });
    const run = vi.fn(
      (_signal?: AbortSignal) =>
        new Promise<{ bytes: Uint8Array; format: string }>(
          (_resolve, reject) => {
            providerStarted();
            _signal?.addEventListener(
              "abort",
              () => {
                providerSawAbort();
                reject(
                  new Error("Provider observed abort", {
                    cause: _signal.reason,
                  }),
                );
              },
              { once: true },
            );
          },
        ),
    );
    const write = vi.fn(() => Promise.resolve());
    const execution = execute(
      test.owner,
      "media_request_aaaaaaaaaaaaaaaaaaaaa",
      // The generation adapter receives the same signal delivered by the owner.
      run,
      write,
      controller.signal,
    );
    await started;
    controller.abort(new Error("App lifecycle ended"));
    await sawAbort;
    await expect(execution).resolves.toEqual({ kind: "interrupted" });
    expect(test.owner.read()).toMatchObject({
      state: "interrupted",
      estimatedCostMilliunits: 125,
      image: null,
    });
    expect(write).not.toHaveBeenCalled();
    expect((await test.owner.claim()).kind).toBe("interrupted");
    await expect(
      execute(
        test.owner,
        "media_request_aaaaaaaaaaaaaaaaaaaaa",
        () => Promise.resolve({ bytes: generatedBytes, format: "png" }),
        write,
      ),
    ).resolves.toEqual({ kind: "unavailable" });
    expect(run).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    test.close();
  });

  it("makes an ambiguous generation terminal and non-retriable", async () => {
    const test = fixture();
    admit(test.owner, "request-generate");
    const claimResult = await claim(test.owner);
    test.owner.recordEstimate(claimResult.leaseId, 125);
    // The provider call may have happened, but its receipt was lost.
    test.advance(5 * 60 * 1_000 + 1);
    expect((await test.owner.claim()).kind).toBe("interrupted");
    expect((await test.owner.claim()).kind).toBe("interrupted");
    test.close();
  });

  it("reclaims an expired charge so its idempotent settlement can finish", async () => {
    const test = fixture();
    admit(test.owner, "request-charge");
    const stale = await reachCharging(test.owner);
    expect((await test.owner.claim()).kind).toBe("pending");
    test.advance(5 * 60 * 1_000 + 1);
    const recovered = await test.owner.claim();
    expect(recovered).toMatchObject({
      kind: "claimed",
      operation: { state: "charging", estimatedCostMilliunits: 125 },
    });
    expect(() =>
      test.owner.recordSucceeded(stale, {
        generationId: "media-operation-a",
        bytes: 3,
        format: "png",
        costMilliunits: 125,
      }),
    ).toThrow("Media operation conflict");
    test.close();
  });

  it("recovers an expired save lease from the retained exact output", async () => {
    const test = fixture();
    admit(test.owner, "request-write");
    const first = await claim(test.owner);
    test.owner.recordEstimate(first.leaseId, 125);
    await test.owner.recordGenerated(first.leaseId, generatedBytes, "png");
    test.advance(5 * 60 * 1_000 + 1);
    const recovered = await test.owner.claim();
    expect(recovered.kind).toBe("claimed");
    if (recovered.kind !== "claimed" || recovered.leaseId === undefined)
      throw new Error("save recovery failed");
    await expect(test.owner.readGenerated(recovered.leaseId)).resolves.toEqual(
      generatedBytes,
    );
    test.close();
  });

  it("reopens retained output and retries only the save after owner restart", async () => {
    const root = mkdtempSync(join(tmpdir(), "fungi-media-operation-"));
    const databasePath = join(root, "operation.sqlite");
    const outputs = new Map<string, Uint8Array>();
    try {
      const first = fixture(databasePath, outputs);
      admit(first.owner, "request-restart-write");
      const claimed = await claim(first.owner);
      first.owner.recordEstimate(claimed.leaseId, 125);
      await first.owner.recordGenerated(claimed.leaseId, generatedBytes, "png");
      first.owner.releaseWrite(claimed.leaseId);
      first.close();

      const reopened = fixture(databasePath, outputs);
      const save = await claim(reopened.owner);
      await expect(reopened.owner.readGenerated(save.leaseId)).resolves.toEqual(
        generatedBytes,
      );
      expect(
        reopened.owner.recordWrittenWithoutSettlement(
          save.leaseId,
          "computer-write-committed",
          { bytes: 3, format: "png" },
        ).state,
      ).toBe("written");
      reopened.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resumes the same executor request after estimating expires", async () => {
    const test = fixture();
    admit(test.owner);
    const stale = await claim(test.owner);
    test.advance(5 * 60 * 1_000 + 1);
    const run = vi.fn(() =>
      Promise.resolve({ bytes: generatedBytes, format: "png" }),
    );
    const write = vi.fn(() => Promise.resolve());
    await expect(
      execute(test.owner, "media_request_aaaaaaaaaaaaaaaaaaaaa", run, write),
    ).resolves.toMatchObject({ kind: "succeeded", costMilliunits: 125 });
    expect(run).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(generatedBytes);
    expect(test.owner.read()).toMatchObject({
      requestId: "media_request_aaaaaaaaaaaaaaaaaaaaa",
      state: "written",
    });
    expect(() => test.owner.recordEstimate(stale.leaseId, 125)).toThrow();
    test.close();
  });

  it("reopens output committed before its SQL receipt without regenerating", async () => {
    const root = mkdtempSync(join(tmpdir(), "fungi-media-output-gap-"));
    const databasePath = join(root, "operation.sqlite");
    const outputs = new Map<string, Uint8Array>();
    const run = vi.fn(() =>
      Promise.resolve({ bytes: generatedBytes, format: "png" }),
    );
    const write = vi.fn(() => Promise.resolve());
    try {
      const first = fixture(databasePath, outputs);
      const put = first.bucket.put;
      vi.spyOn(first.bucket, "put").mockImplementationOnce(
        async (key, bytes) => {
          await put(key, bytes);
          throw new Error(
            "Lost output-write acknowledgement before SQL receipt",
          );
        },
      );
      await expect(
        execute(first.owner, "media_request_aaaaaaaaaaaaaaaaaaaaa", run, write),
      ).rejects.toThrow();
      expect(first.owner.read()).toMatchObject({
        state: "generating",
        image: null,
      });
      expect(write).not.toHaveBeenCalled();
      first.advance(5 * 60 * 1_000 + 1);
      first.close();

      const reopened = fixture(databasePath, outputs);
      await expect(
        execute(
          reopened.owner,
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
          run,
          write,
        ),
      ).resolves.toMatchObject({ kind: "succeeded", costMilliunits: 125 });
      expect(run).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledExactlyOnceWith(generatedBytes);
      expect(reopened.owner.read()).toMatchObject({
        state: "written",
        requestId: "media_request_aaaaaaaaaaaaaaaaaaaaa",
      });
      expect(
        reopened.owner.admit(
          "actor-a",
          coordinates,
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
          {
            ...request,
            computerId: "computer-b",
          },
        ).kind,
      ).toBe("conflict");
      expect(
        reopened.owner.admit(
          "actor-a",
          coordinates,
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
          {
            ...request,
            path: "other.png",
          },
        ).kind,
      ).toBe("conflict");
      reopened.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fences competing recovery reads and rejects the expired writer", async () => {
    const test = fixture();
    admit(test.owner);
    const stale = await claim(test.owner);
    test.owner.recordEstimate(stale.leaseId, 125);
    const put = test.bucket.put;
    vi.spyOn(test.bucket, "put").mockImplementationOnce(async (key, bytes) => {
      await put(key, bytes);
      throw new Error("Lost output acknowledgement");
    });
    await expect(
      test.owner.recordGenerated(stale.leaseId, generatedBytes, "png"),
    ).rejects.toThrow();
    expect((await test.owner.claim()).kind).toBe("pending");
    test.advance(5 * 60 * 1_000 + 1);
    const results = await Promise.all([test.owner.claim(), test.owner.claim()]);
    expect(results.map((result) => result.kind).sort()).toEqual([
      "claimed",
      "pending",
    ]);
    const winner = results.find((result) => result.kind === "claimed");
    if (winner?.leaseId === undefined)
      throw new Error("Recovery claim missing");
    await expect(test.owner.readGenerated(winner.leaseId)).resolves.toEqual(
      generatedBytes,
    );
    await expect(
      test.owner.recordGenerated(stale.leaseId, generatedBytes, "png"),
    ).rejects.toThrow("lease_lost");
    test.close();
  });

  it("binds success facts to the stored generation, write, cost, and history facts", async () => {
    const test = fixture();
    admit(test.owner);
    const leaseId = await reachCharging(test.owner);
    expect(() =>
      test.owner.recordSucceeded(leaseId, {
        generationId: "wrong-operation",
        bytes: 3,
        format: "png",
        costMilliunits: 125,
      }),
    ).toThrow();
    expect(() =>
      test.owner.recordSucceeded(leaseId, {
        generationId: "media-operation-a",
        bytes: 3,
        format: "png",
        costMilliunits: 126,
      }),
    ).toThrow();
    const succeeded = test.owner.recordSucceeded(leaseId, {
      generationId: "media-operation-a",
      bytes: 3,
      format: "png",
      costMilliunits: 125,
    });
    expect(succeeded.state).toBe("succeeded");
    expect(test.owner.read()?.result).toEqual({
      generationId: "media-operation-a",
      bytes: 3,
      format: "png",
      costMilliunits: 125,
    });
    test.close();
  });

  it("hands its host a succeeded output and recipe to share, for its own namespace only", async () => {
    const outputs = new Map<string, Uint8Array>();
    const file = new Uint8Array(
      await sharp({
        create: { width: 60, height: 20, channels: 3, background: "#0a0" },
      })
        .png()
        .toBuffer(),
    );
    const test = fixture(
      ":memory:",
      outputs,
      undefined,
      "media:media_request_aaaaaaaaaaaaaaaaaaaaa",
    );
    try {
      admit(test.owner);
      expect(await test.owner.readShare("team-a")).toBeNull();
      const leaseId = await reachCharging(
        test.owner,
        `sha256:${"a".repeat(64)}`,
        file,
      );
      // Not shareable until settled.
      expect(await test.owner.readShare("team-a")).toBeNull();
      test.owner.recordSucceeded(leaseId, {
        generationId: "media:media_request_aaaaaaaaaaaaaaaaaaaaa",
        bytes: file.length,
        format: "png",
        costMilliunits: 125,
      });
      expect(await test.owner.readShare("team-a")).toEqual({
        requestId: "media_request_aaaaaaaaaaaaaaaaaaaaa",
        actorUserId: "actor-a",
        outputKey: "media-output/v1/media:media_request_aaaaaaaaaaaaaaaaaaaaa",
        contentType: "image/png",
        bytes: file.length,
        kind: "image",
        prompt: "a quiet greenhouse",
        model: "@cf/black-forest-labs/flux-2-klein-4b",
        // Asked for at 1024 × 768; the file is what it is.
        width: 60,
        height: 20,
        durationSeconds: null,
        computerId: "computer-a",
        savedSha256: "a".repeat(64),
      });
      expect(
        outputs.get(
          "media-output/v1/media:media_request_aaaaaaaaaaaaaaaaaaaaa",
        ),
      ).toEqual(file);
      // Another Team never learns it exists.
      expect(await test.owner.readShare("team-b")).toBeNull();
      // The copy for a page without the prompt goes when its output does.
      const requestId = "media_request_aaaaaaaaaaaaaaaaaaaaa";
      await expect(
        test.owner.retainPublicCopy("team-b", generatedBytes),
      ).rejects.toThrow();
      const copy = await test.owner.retainPublicCopy("team-a", generatedBytes);
      expect(outputs.get(copy.key)).toEqual(generatedBytes);
      expect((await test.owner.erase("team-a", requestId)).clear).toBe(true);
      expect(outputs.size).toBe(0);
    } finally {
      test.close();
    }
  });

  it("can release only a safe pre-effect estimate", async () => {
    const test = fixture();
    admit(test.owner);
    const claimed = await claim(test.owner);
    expect(test.owner.releaseEstimate(claimed.leaseId).state).toBe("admitted");
    test.close();
  });

  it("terminalizes a completed write without claiming settlement", async () => {
    const test = fixture();
    admit(test.owner);
    const claimed = await claim(test.owner);
    test.owner.recordEstimate(claimed.leaseId, 125);
    await test.owner.recordGenerated(claimed.leaseId, generatedBytes, "png");
    const written = test.owner.recordWrittenWithoutSettlement(
      claimed.leaseId,
      "computer-write-committed",
      { bytes: 3, format: "png" },
    );
    expect(written.state).toBe("written");
    expect(written.image).toEqual({ bytes: 3, format: "png" });
    expect((await test.owner.claim()).kind).toBe("succeeded");
    test.close();
  });

  describe("with a billing owner", () => {
    /** An idempotent in-memory ledger keyed by operation id, like Billing's. */
    function ledger(
      options: Readonly<{
        refuse?: MediaBillingRefusal;
        failSettle?: number;
      }> = {},
    ) {
      const holds = new Map<string, number>();
      const charges = new Map<string, number>();
      let settleFailures = options.failSettle ?? 0;
      const metering: MediaMetering = {
        admit: vi.fn(
          ({
            operationId,
            providerCostMilliunits,
          }: Parameters<MediaMetering["admit"]>[0]) => {
            if (options.refuse !== undefined)
              return Promise.reject(options.refuse);
            const price = Math.ceil(providerCostMilliunits * 1.15);
            holds.set(operationId, price);
            return Promise.resolve({ priceMilliunits: price });
          },
        ),
        settle: vi.fn(
          ({ operationId, units }: Parameters<MediaMetering["settle"]>[0]) => {
            if (settleFailures > 0) {
              settleFailures -= 1;
              return Promise.reject(new Error("Billing unavailable"));
            }
            const held = holds.get(operationId);
            if (held !== undefined) {
              holds.delete(operationId);
              charges.set(operationId, held * units);
            }
            return Promise.resolve(
              units === 0 ? ("none" as const) : ("unknown" as const),
            );
          },
        ),
      };
      return { metering, holds, charges };
    }
    const png = () => Promise.resolve({ bytes: generatedBytes, format: "png" });

    it("warns when provenance cannot be embedded in an image it should cover", async () => {
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const test = fixture();
      await execute(
        test.owner,
        "media_request_aaaaaaaaaaaaaaaaaaaaa",
        vi.fn(png),
        vi.fn(() => Promise.resolve()),
        undefined,
        ledger().metering,
      );
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Media provenance not embedded",
        { format: "png", reason: "invalid-image" },
      );
      warn.mockRestore();
    });

    it("asks for the folder again before it saves, not while the work goes on", async () => {
      const test = fixture();
      const requestId = "media_request_aaaaaaaaaaaaaaaaaaaaa";
      admit(test.owner, requestId);
      const working = await claim(test.owner);
      test.owner.recordEstimate(working.leaseId, 125);
      await test.owner.recordGenerated(working.leaseId, generatedBytes, "png");
      const billing = ledger();
      const run = vi.fn(png);
      const write = vi.fn(() => Promise.resolve());
      const folderGone = vi.fn(() => Promise.reject(new Error("no access")));
      const poll = () =>
        execute(
          test.owner,
          requestId,
          run,
          write,
          undefined,
          billing.metering,
          folderGone,
        );
      await expect(poll()).resolves.toEqual({ kind: "pending" });
      expect(folderGone).not.toHaveBeenCalled();
      test.advance(5 * 60 * 1_000 + 1);
      await expect(poll()).rejects.toMatchObject({
        stage: "destination-authorization",
      });
      expect(folderGone).toHaveBeenCalledOnce();
      expect(run).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(billing.metering.settle).not.toHaveBeenCalled();
      test.close();
    });

    it("refuses before any provider dispatch and lets the same request retry after funding", async () => {
      const test = fixture();
      const run = vi.fn(png);
      const write = vi.fn(() => Promise.resolve());
      const refused = ledger({
        refuse: new MediaBillingRefusal("insufficient_credits"),
      });
      await expect(
        execute(
          test.owner,
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
          run,
          write,
          undefined,
          refused.metering,
        ),
      ).rejects.toThrow("Media billing failed");
      expect(refused.metering.admit).toHaveBeenCalledOnce();
      expect(run).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(test.owner.read()).toMatchObject({ state: "admitted" });

      const funded = ledger();
      await expect(
        execute(
          test.owner,
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
          run,
          write,
          undefined,
          funded.metering,
        ),
      ).resolves.toEqual({
        kind: "succeeded",
        bytes: 3,
        format: "png",
        costMilliunits: 144,
      });
      expect(run).toHaveBeenCalledOnce();
      expect(funded.charges.get("media-operation-a")).toBe(144);
      expect(test.owner.read()).toMatchObject({
        state: "succeeded",
        estimatedCostMilliunits: 144,
        result: { costMilliunits: 144 },
      });
      // A replay returns the receipt and never charges again.
      await expect(
        execute(
          test.owner,
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
          run,
          write,
          undefined,
          funded.metering,
        ),
      ).resolves.toMatchObject({ kind: "succeeded", costMilliunits: 144 });
      expect(funded.metering.settle).toHaveBeenCalledOnce();
      test.close();
    });

    it.each(["metered", "unmetered"])(
      "persists enriched file size through %s completion and replay",
      async (mode) => {
        const test = fixture();
        try {
          const original = await sharp({
            create: { width: 8, height: 8, channels: 3, background: "#285a8c" },
          })
            .png()
            .toBuffer();
          const run = vi.fn(() =>
            Promise.resolve({
              bytes: new Uint8Array(original),
              format: "png",
            }),
          );
          const write = vi.fn<(bytes: Uint8Array) => Promise<void>>(() =>
            Promise.resolve(),
          );
          const billing = mode === "metered" ? ledger().metering : "unmetered";
          const result = await execute(
            test.owner,
            "enriched-size",
            run,
            write,
            undefined,
            billing,
          );
          const saved = write.mock.calls[0]?.[0];
          if (saved === undefined) throw new Error("Expected a Computer write");
          expect(saved.byteLength).toBeGreaterThan(original.byteLength);
          expect(result).toMatchObject({
            kind: "succeeded",
            bytes: saved.byteLength,
          });
          expect(test.owner.read()?.image?.bytes).toBe(saved.byteLength);
          expect(
            await execute(
              test.owner,
              "enriched-size",
              run,
              write,
              undefined,
              billing,
            ),
          ).toEqual(result);
          expect(run).toHaveBeenCalledOnce();
          expect(write).toHaveBeenCalledOnce();
        } finally {
          test.close();
        }
      },
    );

    it.each([
      {
        label: "input refusal",
        model: "@cf/black-forest-labs/flux-1-schnell",
        providerMessage:
          "8007: AiError: Input prompt contains NSFW content synthetic-private-provider-details",
        providerCode: 8007,
        status: 400,
        code: "SAFETY_FILTER_REFUSED",
        message:
          "The model refused this generation, and you weren't charged. Change the prompt or reference image and send again.",
        reason: "media_refused_uncharged",
      },
      {
        label: "captured output refusal",
        model: "@cf/black-forest-labs/flux-2-klein-4b",
        providerMessage:
          "3030: AiError: AiError: Your output has been flagged. Please choose another prompt / input image combination (5dbf4c51-d344-437d-b202-7bdd4310a043)",
        providerCode: 3030,
        status: 400,
        code: "SAFETY_FILTER_REFUSED",
        message:
          "The model refused this generation, and you weren't charged. Change the prompt or reference image and send again.",
        reason: "media_refused_uncharged",
      },
      {
        label: "unclassified provider failure",
        model: "@cf/black-forest-labs/flux-2-klein-4b",
        providerMessage: "3030: synthetic-private-provider-details",
        providerCode: 3030,
        status: 503,
        code: "MEDIA_PROVIDER_FAILURE_UNCHARGED",
        message:
          "The model couldn't complete this generation. You weren't charged. Change the prompt or model and send again.",
      },
    ])(
      "explains $label with safe facts, no charging and no replay",
      async ({
        model,
        providerMessage,
        providerCode,
        status,
        code,
        message,
        reason,
      }) => {
        const test = fixture();
        const billing = ledger();
        const write = vi.fn(() => Promise.resolve());
        const marker = "synthetic-private-provider-details";
        const report = vi
          .spyOn(console, "error")
          .mockImplementation(() => undefined);
        const run = vi.fn(() => Promise.reject(new Error(providerMessage)));
        // Flux 2 goes over REST, which answers the same refusal in its body.
        const send = vi.fn(() =>
          Promise.resolve(
            Response.json(
              {
                errors: [
                  {
                    code: providerCode,
                    message: providerMessage.replace(/^\d+: /u, ""),
                  },
                ],
              },
              { status: 400 },
            ),
          ),
        );
        vi.stubGlobal("fetch", send);
        const dispatched = model.includes("flux-2") ? send : run;
        // REST refusals carry the error name the binding gives its own.
        const category = model.includes("flux-2")
          ? "InferenceUpstreamError"
          : "Error";
        try {
          const service = createMediaService({
            scope: {
              actorId: "actor-a",
              namespace: "team-a",
              owner: "installation-a",
              destinationId: "computer-a",
            },
            operations: { getByName: () => test.owner },
            provider: createWorkersAiMediaProvider(
              { run },
              { gateway: { id: "test-gateway" } },
              {
                AI_GATEWAY_ACCOUNT_ID: "test-account",
                AI_GATEWAY_ID: "test-gateway",
                AI_GATEWAY_AUTH_TOKEN: "test-token",
              },
            ),
            metering: billing.metering,
            refusalMessages,
            destination: {
              authorize: () => Promise.resolve(),
              write,
              remove: () => Promise.resolve("absent" as const),
            },
          });
          const generationRequest = {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": "media_request_aaaaaaaaaaaaaaaaaaaaa",
            },
            body: JSON.stringify({
              path: request.path,
              settings: {
                model,
                prompt:
                  "A single tiny ink mushroom on a plain white background",
                width: 1024,
                height: 768,
              },
            }),
          };
          const response = await service.request(
            "/generate",
            generationRequest,
          );
          expect(response.status).toBe(status);
          await expect(readMediaFailure(response)).resolves.toEqual({
            ...(reason !== undefined && { reason }),
            error: message,
            stage: "provider",
            code,
            retryable: false,
            provider: {
              category,
              code: providerCode,
              ...(code === "SAFETY_FILTER_REFUSED" && {
                reason: "content_refused",
              }),
            },
          });
          expect(billing.charges.get("media-operation-a")).toBe(0);
          expect(billing.holds.size).toBe(0);
          expect(write).not.toHaveBeenCalled();
          expect((await test.owner.claim()).kind).toBe("interrupted");
          const replay = await service.request("/generate", generationRequest);
          expect(replay.status).toBe(status);
          await expect(readMediaFailure(replay)).resolves.toMatchObject({
            code,
            retryable: false,
            provider: {
              category,
              code: providerCode,
              ...(code === "SAFETY_FILTER_REFUSED" && {
                reason: "content_refused",
              }),
            },
          });
          expect(dispatched).toHaveBeenCalledOnce();
          expect(JSON.stringify(report.mock.calls)).not.toContain(marker);
        } finally {
          vi.unstubAllGlobals();
          report.mockRestore();
          test.close();
        }
      },
    );

    it("charges nothing when the provider fails and ends the request", async () => {
      const test = fixture();
      const billing = ledger();
      const write = vi.fn(() => Promise.resolve());
      await expect(
        execute(
          test.owner,
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
          () => Promise.reject(new Error("provider down")),
          write,
          undefined,
          billing.metering,
        ),
      ).rejects.toThrow("Media provider failed");
      expect(billing.charges.get("media-operation-a")).toBe(0);
      expect(billing.holds.size).toBe(0);
      expect(test.owner.read()).toMatchObject({ state: "interrupted" });
      expect(write).not.toHaveBeenCalled();
      test.close();
    });

    it("retains an interrupt failure privately without claiming a released hold", async () => {
      const test = fixture();
      const billing = ledger();
      const marker = "synthetic-private-interrupt-failure";
      const cause = new Error(marker);
      const interrupt = vi
        .spyOn(test.owner, "interruptGeneration")
        .mockImplementation(() => {
          throw cause;
        });
      const report = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const run = vi.fn(() => Promise.reject(new Error("provider down")));
      const write = vi.fn(() => Promise.resolve());
      try {
        await expect(
          execute(
            test.owner,
            "media_request_aaaaaaaaaaaaaaaaaaaaa",
            run,
            write,
            undefined,
            billing.metering,
          ),
        ).rejects.toThrow("Media provider failed");
        expect(billing.charges.size).toBe(0);
        expect(billing.holds.size).toBe(1);
        expect(test.owner.read()).toMatchObject({ state: "generating" });
        expect(run).toHaveBeenCalledOnce();
        expect(write).not.toHaveBeenCalled();
        expect(report).toHaveBeenCalledExactlyOnceWith(
          "Media service operation failed",
          {
            operation: "media-operation-interrupt",
            errorKind: "error",
            errorName: "MediaExecutionError",
            causeName: "Error",
          },
          expect.anything(),
        );
        const retained: unknown = report.mock.calls[0]?.[2];
        if (!Redacted.isRedacted(retained))
          throw new Error("Interrupt failure was not retained as redacted");
        expect(Redacted.value(retained)).toMatchObject({
          stage: "operation",
          cause,
        });
        expect(JSON.stringify(report.mock.calls)).not.toContain(marker);
        expect(inspect(report.mock.calls, { depth: null })).not.toContain(
          marker,
        );
      } finally {
        interrupt.mockRestore();
        report.mockRestore();
        test.close();
      }
    });

    it("retries a lost settlement without regenerating or rewriting", async () => {
      const test = fixture();
      const billing = ledger({ failSettle: 1 });
      const original = await sharp({
        create: { width: 8, height: 8, channels: 3, background: "#285a8c" },
      })
        .png()
        .toBuffer();
      const run = vi.fn(() =>
        Promise.resolve({ bytes: new Uint8Array(original), format: "png" }),
      );
      const write = vi.fn<(bytes: Uint8Array) => Promise<void>>(() =>
        Promise.resolve(),
      );
      await expect(
        execute(
          test.owner,
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
          run,
          write,
          undefined,
          billing.metering,
        ),
      ).rejects.toThrow("Media billing failed");
      const saved = write.mock.calls[0]?.[0];
      if (saved === undefined) throw new Error("Expected a Computer write");
      expect(saved.byteLength).toBeGreaterThan(original.byteLength);
      expect(test.owner.read()).toMatchObject({
        state: "charging",
        image: { bytes: saved.byteLength },
      });
      test.advance(5 * 60 * 1_000 + 1);
      await expect(
        execute(
          test.owner,
          "media_request_aaaaaaaaaaaaaaaaaaaaa",
          run,
          write,
          undefined,
          billing.metering,
        ),
      ).resolves.toMatchObject({ kind: "succeeded", costMilliunits: 144 });
      expect(run).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledOnce();
      expect(billing.charges.get("media-operation-a")).toBe(144);
      test.close();
    });
  });

  describe("background video", () => {
    beforeEach(() => {
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000);
    });
    const videoRequest: MediaOperationRequest = {
      model: "bytedance/seedance-2.0",
      prompt: "fern fronds unfurling",
      width: 1280,
      height: 720,
      durationSeconds: 5,
      computerId: "computer-a",
      path: "generated/fern.mp4",
    };
    /** Replayed Seedance answer: the documented `{ state, result.video }`. */
    const mp4 = Uint8Array.from([
      0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0,
      0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
    ]);
    function perSecondLedger() {
      const settlements: { operationId: string; units: number }[] = [];
      const metering: MediaMetering = {
        admit: vi.fn(() => Promise.resolve({ priceMilliunits: 86_250 })),
        settle: vi.fn((input: { operationId: string; units: number }) => {
          settlements.push(input);
          return Promise.resolve(
            input.units === 0 ? ("none" as const) : ("unknown" as const),
          );
        }),
      };
      return { metering, settlements };
    }
    function executeVideo(
      owner: MediaOperationOwner,
      metering: MediaMetering,
      write: (bytes: Uint8Array) => Promise<void>,
      run = vi.fn(),
      input: MediaOperationRequest = videoRequest,
      references: readonly MediaReferenceBytes[] = [],
    ) {
      return Effect.runPromise(
        executeMediaOperation({
          operation: owner,
          actorUserId: "actor-a",
          coordinates,
          requestId: "media_request_vvvvvvvvvvvvvvvvvvvvv",
          request: input,
          metering,
          destination: {
            authorize: () => Promise.resolve(),
            write,
            remove: () => Promise.resolve("absent" as const),
          },
          generation: {
            prepare: () =>
              Promise.resolve({
                settings: validateMediaGenerationSettings(
                  mediaGenerationSettingsSchema.strip().parse(input),
                ),
                costMilliunits: 75_000,
                references,
                audioReferences: [],
                run,
              }),
          },
        }),
      );
    }

    it("refuses disposable background work with no captured provider settings instead of reconstructing them", async () => {
      const aiRun = vi.fn(() =>
        Promise.resolve({
          state: "Completed",
          result: { video: "https://results.example/unused.mp4" },
        }),
      );
      const test = fixture(":memory:", new Map(), { run: aiRun });
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      try {
        expect(await executeVideo(test.owner, billing.metering, write)).toEqual(
          { kind: "accepted" },
        );
        test.context.storage.sql.exec("DELETE FROM hub_media_prepared");
        await expect(test.owner.alarm()).resolves.toBeUndefined();
        expect(test.owner.read()).toMatchObject({ state: "interrupted" });
        expect(aiRun).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
      } finally {
        test.close();
      }
    });

    it("retains a video safety refusal across owner restart and settles its replay at zero units", async () => {
      const marker = "synthetic-private-video-details";
      const report = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const aiRun = vi.fn(() =>
        Promise.reject(
          new Error(
            `The prompt couldn't be submitted. It might violate our policies. ${marker}`,
          ),
        ),
      );
      const test = fixture(":memory:", new Map(), { run: aiRun });
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      let owner = test.owner;
      const provider = createWorkersAiMediaProvider(
        { run: aiRun },
        { gateway: { id: "test-gateway" } },
        {},
      );
      try {
        const service = createMediaService({
          scope: {
            actorId: "actor-a",
            ...coordinates,
            destinationId: "computer-a",
          },
          operations: { getByName: () => owner },
          provider,
          metering: billing.metering,
          refusalMessages,
          destination: {
            authorize: () => Promise.resolve(),
            write,
            remove: () => Promise.resolve("absent" as const),
          },
        });
        const generationRequest = {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": "media_request_vvvvvvvvvvvvvvvvvvvvv",
          },
          body: JSON.stringify({
            path: videoRequest.path,
            settings: {
              model: "google/veo-3.1",
              prompt: "fern fronds unfurling",
              width: 1280,
              height: 720,
              durationSeconds: 4,
            },
          }),
        };
        expect(
          (await service.request("/generate", generationRequest)).status,
        ).toBe(202);
        await owner.alarm();
        owner = new MediaOperationOwner(
          test.context,
          { APP_ARTIFACTS: test.bucket },
          () => provider,
        );
        const response = await service.request("/generate", generationRequest);
        expect(response.status).toBe(400);
        await expect(readMediaFailure(response)).resolves.toEqual({
          error:
            "The model refused this generation, and you weren't charged. Change the prompt or reference image and send again.",
          reason: "media_refused_uncharged",
          stage: "provider",
          code: "SAFETY_FILTER_REFUSED",
          retryable: false,
          provider: {
            category: "Error",
            code: null,
            reason: "content_refused",
          },
        });
        expect(
          (await service.request("/generate", generationRequest)).status,
        ).toBe(400);
        await owner.alarm();
        expect(aiRun).toHaveBeenCalledOnce();
        expect(write).not.toHaveBeenCalled();
        expect(billing.settlements).toEqual([
          {
            operationId: "media-operation-a",
            units: 0,
            failedVideo: "unknown",
          },
          {
            operationId: "media-operation-a",
            units: 0,
            failedVideo: "unknown",
          },
        ]);
        expect(JSON.stringify(report.mock.calls)).not.toContain(marker);
      } finally {
        report.mockRestore();
        test.close();
      }
    });

    it.each(["missing-provider", "missing-reference"])(
      "does not hold or count a video when %s prevents supplier dispatch",
      async (fault) => {
        const outputs = new Map<string, Uint8Array>();
        const aiRun = vi.fn(() =>
          Promise.reject(new Error("must not dispatch")),
        );
        const test = fixture(
          ":memory:",
          outputs,
          fault === "missing-provider" ? undefined : { run: aiRun },
        );
        const billing = perSecondLedger();
        const write = vi.fn(() => Promise.resolve());
        const input: MediaOperationRequest =
          fault === "missing-reference"
            ? {
                ...videoRequest,
                references: [
                  { computerId: "computer-a", path: "/Pictures/panel.png" },
                ],
              }
            : videoRequest;
        try {
          await executeVideo(
            test.owner,
            billing.metering,
            write,
            vi.fn(),
            input,
            fault === "missing-reference"
              ? [
                  {
                    bytes: new Uint8Array([1, 2, 3]),
                    format: "png",
                    width: 1024,
                    height: 1024,
                  },
                ]
              : [],
          );
          outputs.clear(); // The fixture's admitted reference vanished before the alarm.
          await test.owner.alarm();
          await executeVideo(
            test.owner,
            billing.metering,
            write,
            vi.fn(),
            input,
          );
          expect(aiRun).not.toHaveBeenCalled();
          expect(billing.settlements).toContainEqual({
            operationId: "media-operation-a",
            units: 0,
            failedVideo: "uncharged",
          });
        } finally {
          test.close();
        }
      },
    );

    it("returns at once, generates once in the alarm, then saves and bills every second", async () => {
      const aiRun = vi.fn(() =>
        Promise.resolve({
          state: "Completed",
          result: { video: "https://results.example/fern.mp4" },
        }),
      );
      const results = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(mp4));

      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const test = fixture(":memory:", new Map(), { run: aiRun });
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      const workerRun = vi.fn();
      await expect(
        executeVideo(test.owner, billing.metering, write, workerRun),
      ).resolves.toEqual({ kind: "accepted" });
      expect(billing.metering.admit).toHaveBeenCalledWith({
        operationId: "media-operation-a",
        model: "bytedance/seedance-2.0",
        unit: "video_second",
        units: 5,
        providerCostMilliunits: 75_000,
      });
      expect(workerRun).not.toHaveBeenCalled();
      expect(test.owner.read()).toMatchObject({
        state: "generating",
        estimatedCostMilliunits: 86_250,
      });
      // A retry while the alarm has not finished is still pending.
      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).resolves.toEqual({ kind: "pending" });

      const beforeRepair = Date.now();
      expect(await test.owner.nextBackgroundWake()).toBeGreaterThanOrEqual(
        beforeRepair + 1_000,
      );
      await test.owner.alarm();
      await test.owner.alarm();
      expect(aiRun).toHaveBeenCalledOnce();
      expect(aiRun).toHaveBeenCalledWith(
        "bytedance/seedance-2.0",
        {
          prompt: "fern fronds unfurling",
          duration: 5,
          resolution: "720p",
          aspect_ratio: "16:9",
          generate_audio: true,
          camera_fixed: false,
          fps: 24,
          use_virtual_avatar: false,
          watermark: false,
        },
        expect.objectContaining({
          gateway: { id: "fungi-hub" },
          // SAFETY: asymmetric matcher; vitest checks the real argument is an AbortSignal.
          signal: expect.any(AbortSignal) as unknown,
        }),
      );
      expect(test.owner.read()).toMatchObject({
        state: "writing",
        image: { format: "mp4", bytes: mp4.byteLength },
      });

      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).resolves.toEqual({
        kind: "succeeded",
        bytes: mp4.byteLength,
        format: "mp4",
        costMilliunits: 86_250,
      });
      expect(write).toHaveBeenCalledExactlyOnceWith(mp4);
      // MP4 carries no embedded provenance by design, so that is not a fault.
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
      expect(billing.settlements).toEqual([
        { operationId: "media-operation-a", units: 5 },
      ]);
      // Reopening and polling the same request cannot settle the hold twice.
      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).resolves.toMatchObject({ kind: "succeeded", costMilliunits: 86_250 });
      expect(aiRun).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledOnce();
      expect(billing.settlements).toEqual([
        { operationId: "media-operation-a", units: 5 },
      ]);
      results.mockRestore();
      test.close();
    });

    it("retains an approved panel reference for the background Seedance call", async () => {
      const aiRun = vi.fn(() =>
        Promise.resolve({
          state: "Completed",
          result: { video: "https://results.example/fern.mp4" },
        }),
      );
      const results = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(mp4));

      const test = fixture(":memory:", new Map(), { run: aiRun });
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      const reference: MediaReferenceBytes = {
        bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]),
        format: "png",
        width: 1024,
        height: 1024,
      };
      const input: MediaOperationRequest = {
        ...videoRequest,
        references: [{ computerId: "computer-a", path: "/Pictures/panel.png" }],
      };
      await expect(
        executeVideo(test.owner, billing.metering, write, vi.fn(), input, [
          reference,
        ]),
      ).resolves.toEqual({ kind: "accepted" });
      await test.owner.alarm();
      expect(aiRun).toHaveBeenCalledWith(
        "bytedance/seedance-2.0",
        expect.objectContaining({
          image: `data:image/png;base64,${btoa(String.fromCharCode(...reference.bytes))}`,
        }),
        // A first-frame input bypasses the AI Gateway; metering still settles below.
        // SAFETY: asymmetric matcher; vitest checks the real argument is an AbortSignal.
        expect.objectContaining({ signal: expect.any(AbortSignal) as unknown }),
      );
      await expect(
        executeVideo(test.owner, billing.metering, write, vi.fn(), input, [
          reference,
        ]),
      ).resolves.toMatchObject({ kind: "succeeded", format: "mp4" });
      expect(billing.settlements).toEqual([
        { operationId: "media-operation-a", units: 5 },
      ]);
      results.mockRestore();
      test.close();
    });

    it("ends a background provider that never resolves as a retryable interruption", async () => {
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(1_000);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const aiRun = vi.fn(() => new Promise<never>(() => undefined));
      const test = fixture(":memory:", new Map(), { run: aiRun });
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      await executeVideo(test.owner, billing.metering, write);
      const alarm = test.owner.alarm();
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      expect(test.owner.read()).toMatchObject({ state: "generating" });
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await alarm;
      expect(test.owner.read()).toMatchObject({ state: "interrupted" });
      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).rejects.toMatchObject({ stage: "provider", customerCharge: "none" });
      expect(billing.settlements).toEqual([
        { operationId: "media-operation-a", units: 0, failedVideo: "unknown" },
      ]);
      test.close();
    });

    it("interrupts at once when an alarm retry finds a dispatched call with no output", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const aiRun = vi.fn(() => new Promise<never>(() => undefined));
      const test = fixture(":memory:", new Map(), { run: aiRun });
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      await executeVideo(test.owner, billing.metering, write);
      void test.owner.alarm();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(aiRun).toHaveBeenCalledOnce();
      // The first alarm died after dispatch; the platform retries the alarm.
      await test.owner.alarm();
      expect(aiRun).toHaveBeenCalledOnce();
      expect(test.owner.read()).toMatchObject({ state: "interrupted" });
      // The replay names the interruption: no unexplained provider failure.
      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).rejects.toMatchObject({
        stage: "provider",
        provider: { category: "media_service", failure: "interrupted" },
        customerCharge: "none",
      });
      test.close();
    });

    it("recovers the completed result when the alarm dies before retention", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const aiRun = vi.fn(() =>
        Promise.resolve({
          state: "Completed",
          result: { video: "https://results.example/fern.mp4" },
        }),
      );
      const results = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(() => Promise.resolve(new Response(mp4)));
      const test = fixture(":memory:", new Map(), { run: aiRun });
      // Retention never answers: the first alarm is stuck there when it dies.
      const storing = Promise.withResolvers<undefined>();
      const blockedPut = vi.spyOn(test.bucket, "put").mockImplementation(() => {
        storing.resolve(undefined);
        return new Promise<never>(() => undefined);
      });
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      await executeVideo(test.owner, billing.metering, write);
      void test.owner.alarm();
      await storing.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(aiRun).toHaveBeenCalledOnce();
      // A duplicate alarm in the still-live owner cannot steal its active download.
      await test.owner.alarm();
      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).resolves.toMatchObject({ kind: "pending" });
      blockedPut.mockRestore();
      const restarted = new MediaOperationOwner(
        test.context,
        { APP_ARTIFACTS: test.bucket },
        () =>
          createWorkersAiMediaProvider(
            { run: aiRun },
            { gateway: { id: "test-gateway" } },
            {},
          ),
      );
      await Promise.resolve();
      await restarted.alarm();
      // Watchdog owns the paused retry after detecting the disappeared worker.
      const due = await restarted.nextBackgroundWake();
      if (due !== null) {
        vi.setSystemTime(due);
        await restarted.alarm();
      }
      await expect(
        executeVideo(restarted, billing.metering, write),
      ).resolves.toMatchObject({ kind: "succeeded" });
      expect(aiRun).toHaveBeenCalledOnce();
      results.mockRestore();
      test.close();
    });

    it("keeps the stored output when its commit fails and recovers without another generation", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const aiRun = vi.fn(() =>
        Promise.resolve({
          state: "Completed",
          result: { video: "https://results.example/fern.mp4" },
        }),
      );
      const results = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(() => Promise.resolve(new Response(mp4)));
      const outputs = new Map<string, Uint8Array>();
      const test = fixture(":memory:", outputs, { run: aiRun });
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      await executeVideo(test.owner, billing.metering, write);
      const remove = vi.spyOn(test.bucket, "delete");
      // Refuse the actual output transition, not an earlier Watchdog transaction.
      const exec = test.context.storage.sql.exec.bind(test.context.storage.sql);
      let failedCommit = false;
      vi.spyOn(test.context.storage.sql, "exec").mockImplementation(
        (statement, ...values) => {
          if (
            !failedCommit &&
            statement.startsWith("UPDATE hub_media_operation SET state=") &&
            values[0] === "writing"
          ) {
            failedCommit = true;
            throw new Error("commit failed");
          }
          return exec(statement, ...values);
        },
      );
      await test.owner.alarm();
      expect(remove).not.toHaveBeenCalled();
      expect(
        [...outputs.keys()].filter((key) => key.startsWith("media-output/")),
      ).toHaveLength(1);
      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).resolves.toMatchObject({ kind: "pending", delivery: "bringing-home" });
      expect(billing.settlements).toEqual([]);
      await vi.advanceTimersByTimeAsync(30_000);
      await test.owner.alarm();
      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).resolves.toMatchObject({ kind: "succeeded" });
      expect(aiRun).toHaveBeenCalledOnce();
      results.mockRestore();
      test.close();
    });

    it("names a finished video that could not be stored instead of leaving the alarm to die", async () => {
      const report = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const aiRun = vi.fn(() =>
        Promise.resolve({
          state: "Completed",
          result: { video: "https://results.example/fern.mp4" },
        }),
      );
      const results = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(mp4));
      const test = fixture(":memory:", new Map(), { run: aiRun });
      // The bucket call that keeps the finished video throws.
      vi.spyOn(test.bucket, "put").mockRejectedValue(
        new TypeError("synthetic-private-marker"),
      );
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      await executeVideo(test.owner, billing.metering, write);
      // The alarm settles itself; a throw here would be retried by the platform.
      await expect(test.owner.alarm()).resolves.toBeUndefined();
      expect(aiRun).toHaveBeenCalledOnce();
      expect(test.owner.read()).toMatchObject({
        state: "generating",
        delivery: "bringing-home",
      });
      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).resolves.toMatchObject({ kind: "pending", delivery: "bringing-home" });
      expect(billing.settlements).toEqual([]);
      // The log names the store call that failed and the error it threw, never its message.
      expect(report).toHaveBeenCalledWith(
        "Media service operation failed",
        {
          operation: "media-delivered-video",
          errorKind: "error",
          errorName: "MediaExecutionError",
          causeName: "TypeError",
          code: "VIDEO_RESULT_STORE",
          step: "VIDEO_RESULT_STORE",
        },
        expect.anything(),
      );
      results.mockRestore();
      test.close();
    });

    it("reports a failed background video without claiming a verified supplier charge", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const aiRun = vi.fn(() => Promise.reject(new Error("3040: busy")));

      const test = fixture(":memory:", new Map(), { run: aiRun });
      const billing = perSecondLedger();
      const write = vi.fn(() => Promise.resolve());
      await executeVideo(test.owner, billing.metering, write);
      await test.owner.alarm();
      expect(test.owner.read()).toMatchObject({ state: "interrupted" });
      await expect(
        executeVideo(test.owner, billing.metering, write),
      ).rejects.toMatchObject({
        stage: "provider",
        provider: { category: "Error", code: 3040 },
      });
      expect(billing.settlements).toEqual([
        { operationId: "media-operation-a", units: 0, failedVideo: "unknown" },
      ]);
      expect(write).not.toHaveBeenCalled();
      test.close();
    });
  });
});

describe("durable requested image format", () => {
  it("pins the requested format in replay identity and refuses a mismatched output before storing it", async () => {
    const test = fixture();
    try {
      const input = { ...request, outputFormat: "png" as const };
      const admitted = test.owner.admit(
        "actor-a",
        coordinates,
        "format-request",
        input,
      );
      expect(admitted.kind).toBe("admitted");
      expect(
        test.owner.admit("actor-a", coordinates, "format-request", {
          ...input,
          outputFormat: "jpeg",
        }),
      ).toMatchObject({ kind: "conflict" });
      const lease = await claim(test.owner);
      test.owner.recordEstimate(lease.leaseId, 125);
      await expect(
        test.owner.recordGenerated(lease.leaseId, generatedBytes, "jpeg"),
      ).resolves.toEqual({ kind: "refused", code: "output_format_mismatch" });
      expect(test.owner.read()?.image).toBeNull();
      expect(test.owner.read()).toMatchObject({
        state: "interrupted",
        spentFailure: "output_format_mismatch",
      });
      await expect(
        test.owner.recordGenerated(lease.leaseId, generatedBytes, "png"),
      ).rejects.toThrow("lease_lost");
    } finally {
      test.close();
    }
  });
});

it("charges nothing for a provider format mismatch and never redispatches its replay", async () => {
  const test = fixture();
  const run = vi.fn(() =>
    Promise.resolve({ bytes: generatedBytes, format: "jpeg" }),
  );
  const settle = vi.fn(() => Promise.resolve("none" as const));
  const write = vi.fn(() => Promise.resolve());
  const execution = {
    operation: test.owner,
    actorUserId: "actor-a",
    coordinates,
    requestId: "mismatched-format",
    request: { ...request, outputFormat: "png" as const },
    metering: {
      admit: () => Promise.resolve({ priceMilliunits: 125 }),
      settle,
    },
    destination: {
      authorize: () => Promise.resolve(),
      write,
      remove: () => Promise.resolve("absent" as const),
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
          run,
        }),
    },
  };
  try {
    await expect(
      Effect.runPromise(executeMediaOperation(execution)),
    ).rejects.toThrow();
    expect(settle.mock.calls).toEqual([
      [{ operationId: "media-operation-a", units: 0, unusable: true }],
    ]);
    await expect(
      Effect.runPromise(executeMediaOperation(execution)),
    ).rejects.toThrow();
    expect(settle.mock.calls).toEqual([
      [{ operationId: "media-operation-a", units: 0, unusable: true }],
      [{ operationId: "media-operation-a", units: 0, unusable: true }],
    ]);
    expect(run).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  } finally {
    test.close();
  }
});

it("moves a stored speech selector and its fingerprint together for exact replay", () => {
  const test = fixture();
  try {
    const settings = validateMediaGenerationSettings({
      model: "elevenlabs/eleven-multilingual-v2",
      prompt: "Our next adventure.",
      voice: "JBFqnCBsd6RMkjVDRZzb",
    });
    const speech = {
      ...settings,
      computerId: "computer-a",
      path: "generated/story.mp3",
    };
    test.owner.admit("actor-a", coordinates, "speech-forward", speech);
    const old = JSON.stringify({
      model: settings.model,
      prompt: settings.prompt,
      voiceId: settings.voice,
      computerId: speech.computerId,
      path: speech.path,
    });
    test.storage.sql.exec(
      "UPDATE hub_media_operation SET input=?,fingerprint=? WHERE singleton=1",
      old,
      old,
    );
    test.storage.sql.exec(
      "CREATE TABLE hub_media_prepared (singleton INTEGER PRIMARY KEY CHECK(singleton=1), settings TEXT NOT NULL) STRICT",
    );
    test.storage.sql.exec(
      "INSERT INTO hub_media_prepared(singleton,settings) VALUES (1,?)",
      JSON.stringify({
        model: settings.model,
        prompt: settings.prompt,
        voiceId: settings.voice,
      }),
    );
    const reopened = new MediaOperationOwner(test.context, {
      APP_ARTIFACTS: test.bucket,
    });
    expect(
      reopened.admit("actor-a", coordinates, "speech-forward", speech).kind,
    ).toBe("replayed");
    expect(
      test.storage.sql
        .exec(
          "SELECT json_extract(input,'$.voice') AS voice,json_type(input,'$.voiceId') AS old_voice FROM hub_media_operation",
        )
        .toArray(),
    ).toEqual([{ voice: settings.voice, old_voice: null }]);
    expect(
      test.storage.sql
        .exec(
          "SELECT json_extract(settings,'$.voice') AS voice,json_type(settings,'$.voiceId') AS old_voice FROM hub_media_prepared",
        )
        .toArray(),
    ).toEqual([{ voice: settings.voice, old_voice: null }]);
    expect(
      reopened.admit("actor-a", coordinates, "speech-forward", speech).kind,
    ).toBe("replayed");
  } finally {
    test.close();
  }
});
