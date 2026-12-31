import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMediaService } from "../src/server.js";
import { readMediaFailure } from "../src/browser-failure.js";
import { MediaOperationOwner } from "../src/media-operation-owner.js";
import { createWorkersAiMediaProvider } from "../src/cloudflare/provider.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";
import { downloadDeliveredVideo } from "../src/delivered-video.js";
import { GATEWAY_VIDEO_MAX_BYTES } from "../src/gateway-wire.js";
import type { MediaMetering } from "../src/media-operation-contract.js";
import { DurableWakes } from "@fungi.computer/watchdog/cloudflare";
import { mediaBindingRequest } from "../src/media-binding.js";

// Entirely invented supplier result. No Gateway or production request is sent.
const url = "https://results.example/invented-private.mp4?signature=private";
const mp4 = Uint8Array.from([
  0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 105, 115,
  111, 109, 109, 112, 52, 49,
]);
const day = 24 * 60 * 60_000;

function setup() {
  const run = vi.fn(() =>
    Promise.resolve({
      state: "Completed",
      result: { video: url },
    }),
  );
  const fixture = mediaOperationFixture(
    ":memory:",
    new Map(),
    { run },
    "media:media_request_ddddddddddddddddddddd",
  );
  let owner = fixture.owner;
  const write = vi.fn(() => Promise.resolve());
  const admit = vi.fn(() => Promise.resolve({ priceMilliunits: 702000 }));
  const settle = vi.fn<MediaMetering["settle"]>(() =>
    Promise.resolve("none" as const),
  );
  const service = createMediaService({
    scope: {
      actorId: "invented-actor",
      namespace: "invented-team",
      owner: "invented-app",
      destinationId: "invented-computer",
    },
    operations: { getByName: () => owner },
    provider: createWorkersAiMediaProvider(
      { run },
      { gateway: { id: "invented" } },
      {},
    ),
    metering: { admit, settle },
    refusalMessages: {},
    destination: {
      authorize: () => Promise.resolve(),
      write,
      remove: () => Promise.resolve("absent" as const),
    },
  });
  return {
    ...fixture,
    run,
    write,
    admit,
    settle,
    current: () => owner,
    restart: () => {
      owner = new MediaOperationOwner(
        fixture.context,
        { APP_ARTIFACTS: fixture.bucket },
        () =>
          createWorkersAiMediaProvider(
            { run },
            { gateway: { id: "invented" } },
            {},
          ),
      );
    },
    call: () =>
      service.request("/generate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "media_request_ddddddddddddddddddddd",
        },
        body: JSON.stringify({
          path: "generated/invented.mp4",
          settings: {
            model: "bytedance/seedance-2.0",
            prompt: "invented fern",
            width: 1280,
            height: 720,
            durationSeconds: 5,
          },
        }),
      }),
    next: async () => {
      const due = await owner.nextBackgroundWake();
      expect(due).not.toBeNull();
      if (due === null) throw new Error("Missing pickup wake");
      vi.setSystemTime(due);
      await owner.alarm();
    },
  };
}
beforeEach(() => {
  // Effect's fiber scheduler remains real; only the domain clock is advanced.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-31T02:00:00Z"));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([30_000, 2 * 60 * 60_000])(
  "keeps pickup pending and recovers after restart at %i ms, with one paid dispatch and one admitted price",
  async (delay) => {
    const download = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError(url))
      .mockImplementation(() => Promise.resolve(new Response(mp4)));
    const f = setup();
    try {
      expect((await f.call()).status).toBe(202);
      await f.current().alarm();
      const pending = await f.call();
      expect(await pending.json()).toMatchObject({
        status: "pending",
        delivery: "bringing-home",
      });
      expect(f.settle).not.toHaveBeenCalled();
      expect(f.write).not.toHaveBeenCalled();
      f.restart();
      vi.setSystemTime(Date.now() + delay);
      await f.current().alarm();
      const reply = await f.call();
      expect(reply.status).toBe(200);
      expect(f.write).toHaveBeenCalled();
      expect(f.settle).toHaveBeenCalledWith(
        expect.objectContaining({ units: 5 }),
      );
      expect(f.run).toHaveBeenCalledTimes(1);
      expect(f.admit).toHaveBeenCalledTimes(1);
      expect(download).toHaveBeenCalledTimes(2);
      expect((await f.call()).status).toBe(200);
      expect(f.settle).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  },
);

it.each([404, 410])(
  "requires two paused %i responses, survives restart, and logs elapsed time without supplier data",
  async (status) => {
    const log = vi.mocked(console.info);
    const download = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() =>
        Promise.resolve(new Response("invented-private-body", { status })),
      );
    const f = setup();
    try {
      await f.call();
      const deliveredAt = Date.now();
      await f.current().alarm();
      expect((await f.call()).status).toBe(202);
      await f.current().alarm(); // An early/duplicate wake cannot count again.
      expect(download).toHaveBeenCalledTimes(1);
      f.restart();
      await f.next();
      const elapsedMs = Date.now() - deliveredAt;
      expect(elapsedMs).toBeGreaterThan(0);
      const failed = await readMediaFailure(await f.call());
      expect(failed).toMatchObject({
        outputCode: "VIDEO_RESULT_ADDRESS_UNAVAILABLE",
        retryable: false,
      });
      expect(failed?.error).toBe(
        "Your video could not be fetched. You were not charged. You can make it again.",
      );
      expect(log).toHaveBeenCalledWith(
        "media_video_gone",
        expect.objectContaining({
          elapsedMs,
          observation: 2,
        }),
      );
      const publicText = JSON.stringify([
        failed,
        log.mock.calls,
        vi.mocked(console.error).mock.calls,
      ]);
      expect(publicText).not.toContain("results.example");
      expect(publicText).not.toContain("invented-private");
      expect(f.settle).toHaveBeenCalledWith(
        expect.objectContaining({ units: 0 }),
      );
      expect(f.write).not.toHaveBeenCalled();
      expect(f.run).toHaveBeenCalledTimes(1);
      expect(await f.current().nextBackgroundWake()).toBeNull();
    } finally {
      f.close();
    }
  },
);

it("retries 403 without expiry evidence instead of pretending it proves the video gone", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(() =>
    Promise.resolve(new Response("private denial", { status: 403 })),
  );
  const f = setup();
  try {
    await f.call();
    await f.current().alarm();
    await f.next();
    expect((await f.call()).status).toBe(202);
    expect(f.settle).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it.each([
  [
    "application/xml",
    "<Error><Code>RequestExpired</Code><Message>invented-private-body</Message></Error>",
  ],
  [
    "application/xml",
    "<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>",
  ],
  [
    "application/json",
    '{"Code":"ExpiredToken","Message":"invented-private-body"}',
  ],
])(
  "ignores a supplier's %s error body and retries 403 until Fungi's policy limit",
  async (contentType, body) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        new Response(body, {
          status: 403,
          headers: { "content-type": contentType },
        }),
      ),
    );
    const f = setup();
    try {
      await f.call();
      await f.current().alarm();
      expect((await f.call()).status).toBe(202);
      await f.next();
      expect((await f.call()).status).toBe(202);
      expect(f.settle).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + day);
      await f.current().alarm();
      expect((await readMediaFailure(await f.call()))?.outputCode).toBe(
        "VIDEO_RESULT_POLICY_LIMIT",
      );
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
        "invented-private",
      );
    } finally {
      f.close();
    }
  },
);

it("uses the absolute 24-hour Fungi policy, with growing pauses capped at an hour, never fresh holds or generations", async () => {
  const download = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() =>
      Promise.resolve(new Response("private fault", { status: 503 })),
    );
  const f = setup();
  try {
    await f.call();
    const end = Date.now() + day;
    await f.current().alarm();
    let turns = 0;
    const pauses: number[] = [];
    while (f.current().read()?.state === "generating" && turns++ < 100) {
      const due = await f.current().nextBackgroundWake();
      expect(due).not.toBeNull();
      if (due === null) throw new Error("Missing pickup wake");
      expect(due).toBeLessThanOrEqual(end);
      pauses.push(due - Date.now());
      await f.next();
    }
    expect(turns).toBeLessThan(100);
    expect(Date.now()).toBe(end);
    expect(Math.max(...pauses)).toBe(60 * 60_000);
    expect(pauses[0]).toBeLessThan(60_000);
    expect(pauses.some((pause) => pause >= 60_000 && pause < 60 * 60_000)).toBe(
      true,
    );
    expect((await readMediaFailure(await f.call()))?.outputCode).toBe(
      "VIDEO_RESULT_POLICY_LIMIT",
    );
    const attempts = download.mock.calls.length;
    f.restart();
    await f.current().alarm();
    await f.call();
    expect(download).toHaveBeenCalledTimes(attempts);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.admit).toHaveBeenCalledTimes(1);
    expect(f.settle.mock.calls.every(([input]) => input.units === 0)).toBe(
      true,
    );
  } finally {
    f.close();
  }
});

it("does not claim no charge when the existing meter cannot prove settlement", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(() =>
    Promise.resolve(new Response("private gone", { status: 410 })),
  );
  const f = setup();
  f.settle.mockRejectedValue(new Error("meter unavailable"));
  try {
    await f.call();
    await f.current().alarm();
    await f.next();
    const failed = await readMediaFailure(await f.call());
    expect(failed?.error).not.toContain("You were not charged");
    expect(failed?.error).toContain("Billing");
  } finally {
    f.close();
  }
});

it("checkpoints the delivered result before a wake acknowledgement can be lost", async () => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("invented fault"));
  const f = setup();
  try {
    await f.call();
    vi.spyOn(f.context.storage, "setAlarm").mockRejectedValueOnce(
      new Error("invented wake acknowledgement lost"),
    );
    await expect(f.current().alarm()).rejects.toThrow();
    expect(f.current().read()?.delivery).toBe("bringing-home");
    f.restart();
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(new Response(mp4)),
    );
    await f.next();
    expect((await f.call()).status).toBe(200);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.admit).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

it("recovers a retained file whose put acknowledgement was lost, without downloading or paying twice", async () => {
  const download = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() => Promise.resolve(new Response(mp4)));
  const f = setup();
  const original = f.bucket.put;
  vi.spyOn(f.bucket, "put").mockImplementationOnce(async (...input) => {
    await original(...input);
    throw new Error("invented put acknowledgement lost");
  });
  try {
    await f.call();
    await f.current().alarm();
    expect((await f.call()).status).toBe(202);
    f.restart();
    await f.next();
    expect((await f.call()).status).toBe(200);
    expect(download).toHaveBeenCalledTimes(1);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.settle).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

it("wakes after a day offline and abandons without another supplier request", async () => {
  const download = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("invented fault"));
  const f = setup();
  try {
    await f.call();
    await f.current().alarm();
    f.restart();
    vi.setSystemTime(Date.now() + day + 1);
    await f.current().alarm();
    expect((await readMediaFailure(await f.call()))?.outputCode).toBe(
      "VIDEO_RESULT_POLICY_LIMIT",
    );
    expect(download).toHaveBeenCalledTimes(1);
    expect(f.run).toHaveBeenCalledTimes(1);
  } finally {
    f.close();
  }
});

it.each([
  [
    "size header",
    "VIDEO_RESULT_TOO_LARGE",
    () =>
      new Response(new Uint8Array([1]), {
        headers: { "content-length": String(GATEWAY_VIDEO_MAX_BYTES + 1) },
      }),
  ],
  [
    "stream size",
    "VIDEO_RESULT_TOO_LARGE",
    () => new Response(new Uint8Array(GATEWAY_VIDEO_MAX_BYTES + 1)),
  ],
  [
    "file type",
    "VIDEO_RESULT_TYPE",
    () => new Response("invented-private-not-mp4"),
  ],
])(
  "bounds the %s without retaining supplier data",
  async (_name, code, response) => {
    await expect(
      downloadDeliveredVideo({ url, format: "mp4" }, () =>
        Promise.resolve(response()),
      ),
    ).rejects.toMatchObject({ outputCode: code });
  },
);

it("aborts a hung download within its per-attempt limit without logging its address", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let signal: AbortSignal | undefined;
  const work = downloadDeliveredVideo(
    { url, format: "mp4" },
    (_input, options) => {
      signal = options?.signal ?? undefined;
      return new Promise<never>(() => undefined);
    },
  );
  const checked = expect(work).rejects.toMatchObject({
    outputCode: "VIDEO_RESULT_TIMEOUT",
  });
  await vi.advanceTimersByTimeAsync(30_000);
  await checked;
  expect(signal?.aborted).toBe(true);
});

it("ends a stuck store at the pickup deadline and ignores its late completion", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error("invented pickup interruption"))
    .mockImplementation(() => Promise.resolve(new Response(mp4)));
  const f = setup();
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const finished = Promise.withResolvers<undefined>();
  const original = f.bucket.put;
  vi.spyOn(f.bucket, "put").mockImplementationOnce(async (...input) => {
    started.resolve(undefined);
    await release.promise;
    const result = await original(...input);
    finished.resolve(undefined);
    return result;
  });
  let wake: Promise<void> | undefined;
  try {
    await f.call();
    const deliveredAt = Date.now();
    const first = f.current().alarm();
    await vi.advanceTimersByTimeAsync(0);
    await first;
    vi.setSystemTime(deliveredAt + day - 1_000);
    let ended = false;
    wake = f
      .current()
      .alarm()
      .then(() => {
        ended = true;
      });
    await vi.advanceTimersByTimeAsync(0);
    await started.promise;
    await vi.advanceTimersByTimeAsync(1_001);
    expect(ended).toBe(true);
    await wake;
    expect((await readMediaFailure(await f.call()))?.outputCode).toBe(
      "VIDEO_RESULT_POLICY_LIMIT",
    );
    expect(f.write).not.toHaveBeenCalled();
    expect(f.settle.mock.calls.every(([input]) => input.units === 0)).toBe(
      true,
    );
    const settlements = f.settle.mock.calls.length;
    release.resolve(undefined);
    await finished.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.current().read()?.state).toBe("interrupted");
    expect(f.settle).toHaveBeenCalledTimes(settlements);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.admit).toHaveBeenCalledTimes(1);
    const head = vi.spyOn(f.bucket, "head");
    expect(
      await f
        .current()
        .retained("invented-team", "media_request_ddddddddddddddddddddd"),
    ).toMatchObject({ state: "interrupted", output: null });
    expect(
      await f
        .current()
        .readRetained("invented-team", "media_request_ddddddddddddddddddddd"),
    ).toBeNull();
    expect(head).not.toHaveBeenCalled();
  } finally {
    release.resolve(undefined);
    await wake;
    f.close();
  }
});

it("releases the durable wake when pickup and Hub recovery artifact reads hang, then recovers", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error("invented pickup interruption"))
    .mockImplementation(() => Promise.resolve(new Response(mp4)));
  const f = setup();
  const blocked = Promise.withResolvers<null>();
  const head = vi.spyOn(f.bucket, "head");
  const recover = vi.fn(async () => {
    const record = f.current().read();
    if (record === null) return;
    const retained = await f
      .current()
      .retained(record.namespace, record.requestId);
    if (retained?.output)
      await f.current().readRetained(record.namespace, record.requestId);
  });
  const wakes = new DurableWakes({
    storage: {
      ...f.context.storage,
      transaction: async (body) => body(),
    },
    sources: [
      {
        next: async () => {
          const due = await f.current().nextBackgroundWake();
          return due === null ? null : { owner: "media-operation", due };
        },
        drain: () => f.current().alarm(),
      },
    ],
    recover,
  });
  let wake: Promise<void> | undefined;
  try {
    await f.call();
    await f.current().alarm();
    const due = await f.current().nextBackgroundWake();
    expect(due).not.toBeNull();
    if (due === null) throw new Error("Missing pickup wake");
    vi.setSystemTime(due);
    head.mockClear().mockImplementation(() => blocked.promise);
    let ended = false;
    wake = wakes.fire().then(
      () => {
        ended = true;
      },
      () => {
        ended = true;
      },
    );
    await vi.waitFor(() => {
      expect(head).toHaveBeenCalledTimes(1);
    });
    await vi.advanceTimersByTimeAsync(30_001);
    await vi.waitFor(() => {
      expect(head).toHaveBeenCalledTimes(2);
    });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(recover).toHaveBeenCalledTimes(1);
    expect(ended).toBe(true);
    head.mockRestore();
    await vi.advanceTimersByTimeAsync(1_001);
    await wakes.fire();
    expect(recover).toHaveBeenCalledTimes(2);
    expect((await f.call()).status).toBe(200);
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(f.admit).toHaveBeenCalledTimes(1);
  } finally {
    blocked.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    await wake;
    f.close();
  }
});

it.each(["get", "body"] as const)(
  "bounds a retained artifact's %s read used by Hub recovery",
  async (stage) => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(new Response(mp4)),
    );
    const f = setup();
    const blocked = Promise.withResolvers<null>();
    const get = f.bucket.get;
    let reading: ReturnType<MediaOperationOwner["readRetained"]> | undefined;
    try {
      await f.call();
      await f.current().alarm();
      vi.spyOn(f.bucket, "get").mockImplementation(async (key) => {
        if (stage === "get") await blocked.promise;
        const object = await get(key);
        return object === null || stage !== "body"
          ? object
          : {
              ...object,
              arrayBuffer: async () => {
                await blocked.promise;
                return object.arrayBuffer();
              },
            };
      });
      reading = f
        .current()
        .readRetained("invented-team", "media_request_ddddddddddddddddddddd");
      const checked = expect(reading).rejects.toMatchObject({
        name: "NoAnswerError",
      });
      await vi.advanceTimersByTimeAsync(30_001);
      await checked;
    } finally {
      blocked.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      if (reading !== undefined) await Promise.allSettled([reading]);
      f.close();
    }
  },
);

it("the MEDIA binding owns the video filename for each request", () => {
  const input: Parameters<typeof mediaBindingRequest>[0] = {
    kind: "video",
    libraryPath: "/Prints",
    requestId: "media_request_ddddddddddddddddddddd",
    settings: {
      model: "bytedance/seedance-2.0",
      prompt: "invented fern",
      resolution: "720p",
      aspectRatio: "16:9",
      durationSeconds: 5,
    },
  };
  expect(mediaBindingRequest(input, "invented-computer").path).toBe(
    "/Prints/prints-media_request_ddddddddddddddddddddd.mp4",
  );
  expect(
    mediaBindingRequest(
      {
        ...input,
        requestId: "media_request_eeeeeeeeeeeeeeeeeeeee",
      },
      "invented-computer",
    ).path,
  ).toBe("/Prints/prints-media_request_eeeeeeeeeeeeeeeeeeeee.mp4");
});
