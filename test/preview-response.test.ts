import type { FittedReferenceImage } from "../src/index.js";
import assert from "node:assert/strict";
import { Effect, Deferred } from "effect";
import { scheduler } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import {
  createFilePreview,
  MediaSettingsError,
  MAX_IMAGE_PREVIEW_BYTES,
  type FilePreview,
  type ImageResizer,
} from "../src/preview-response.js";
// These controlled provider faults cover queue/deadline laws; native host
// conformance separately exercises actual decoded image bytes.
function previewFor(resize: ImageResizer) {
  const preview = createFilePreview(() => resize);
  return async (...input: Parameters<FilePreview>) => {
    const response = await preview(...input);
    assert(response !== undefined, "The fixture must request a preview");
    return response;
  };
}
const previewOutput: FittedReferenceImage = {
  bytes: new Uint8Array([1, 2, 3]),
  format: "webp",
  width: 64,
  height: 64,
};
it("removes abandoned queued previews without retaining their source read or capacity", async () => {
  const blocked = Promise.withResolvers<FittedReferenceImage>();
  const preview = previewFor(() => blocked.promise);
  const read = vi.fn(() => Promise.resolve(new Response(new Uint8Array([1]))));
  const first = preview(
    new Request("https://host.test/photo.png?width=512"),
    read,
  );
  await vi.waitFor(() => {
    expect(read).toHaveBeenCalledOnce();
  });
  const controller = new AbortController();
  const abandonedRead = vi.fn(() =>
    Promise.resolve(new Response(new Uint8Array([2]))),
  );
  const waiting = Array.from({ length: 127 }, () =>
    preview(
      new Request("https://host.test/photo.png?width=512", {
        signal: controller.signal,
      }),
      abandonedRead,
    ),
  );
  controller.abort();
  try {
    expect(
      (await Promise.all(waiting)).every((reply) => reply.status === 503),
    ).toBe(true);
    const next = preview(
      new Request("https://host.test/photo.png?width=512"),
      read,
    );
    blocked.resolve(previewOutput);
    expect((await first).status).toBe(200);
    expect((await next).status).toBe(200);
    expect(abandonedRead).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    blocked.resolve(previewOutput);
  }
});

it("returns the closed cancelled refusal for a waiter aborted in the preview queue", async () => {
  const blocked = Promise.withResolvers<FittedReferenceImage>();
  const resize = vi.fn(() => blocked.promise);
  const preview = previewFor(resize);
  const active = preview(
    new Request("https://host.test/photo.png?width=512"),
    () => Promise.resolve(new Response(new Uint8Array([1]))),
  );
  try {
    await vi.waitFor(() => {
      expect(resize).toHaveBeenCalledOnce();
    });
    const controller = new AbortController();
    const queuedRead = vi.fn(() =>
      Promise.resolve(new Response(new Uint8Array([2]))),
    );
    const queued = preview(
      new Request("https://host.test/photo.png?width=512", {
        signal: controller.signal,
      }),
      queuedRead,
    );
    controller.abort(new Error("The queued caller stopped waiting"));
    const response = await queued;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "unavailable",
      code: "computer_read_cancelled",
      reason: "image preview read cancelled",
    });
    expect(queuedRead).not.toHaveBeenCalled();
    expect(resize).toHaveBeenCalledOnce();
  } finally {
    blocked.resolve(previewOutput);
    expect((await active).status).toBe(200);
  }
});

it("aborts an active provider and frees its slot without waiting for another response", async () => {
  let providerSignal: AbortSignal | undefined;
  let started = false;
  const resize: ImageResizer = (_bytes, _settings, signal) => {
    providerSignal = signal;
    if (started) return Promise.resolve(previewOutput);
    started = true;
    return new Promise((_resolve, reject) => {
      signal?.addEventListener(
        "abort",
        () => {
          reject(new DOMException("The preview was cancelled", "AbortError"));
        },
        {
          once: true,
        },
      );
    });
  };
  const preview = previewFor(resize);
  const controller = new AbortController();
  const read = () => Promise.resolve(new Response(new Uint8Array([1])));
  const first = preview(
    new Request("https://host.test/photo.png?width=512", {
      signal: controller.signal,
    }),
    read,
  );
  await vi.waitFor(() => {
    expect(providerSignal).toBeDefined();
  });
  controller.abort();
  expect((await first).status).toBe(503);
  expect(providerSignal?.aborted).toBe(true);
  expect(
    (await preview(new Request("https://host.test/photo.png?width=512"), read))
      .status,
  ).toBe(200);
});

it("queues image previews before reading bytes and admits one resize per Computer", async () => {
  const blocked = Deferred.makeUnsafe<FittedReferenceImage>();
  const resize = vi.fn(() => Effect.runPromise(Deferred.await(blocked)));
  const read = vi.fn(() =>
    Promise.resolve(new Response(new Uint8Array([1, 2, 3]))),
  );
  const preview = previewFor(resize);
  const request = () =>
    preview(new Request("https://host.test/photo.png?width=512"), read);
  try {
    const first = request();
    await vi.waitFor(
      () => {
        expect(resize).toHaveBeenCalledTimes(1);
      },
      { timeout: 10_000 },
    );
    const second = request();
    const third = request();
    await scheduler.yield();
    expect(read).toHaveBeenCalledTimes(1);
    expect(resize).toHaveBeenCalledTimes(1);
    Effect.runSync(Deferred.succeed(blocked, previewOutput));
    const replies = await Promise.all([first, second, third]);
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200]);
    expect(resize).toHaveBeenCalledTimes(3);
  } finally {
    Effect.runSync(Deferred.succeed(blocked, previewOutput));
  }
});

it("times out native previews after 30 seconds without overlapping unfinished provider work", async () => {
  const blocked = Deferred.makeUnsafe<FittedReferenceImage>();
  const resize = vi.fn(() => Effect.runPromise(Deferred.await(blocked)));
  const deadline = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValue(deadline.signal);
  const read = vi.fn(() =>
    Promise.resolve(new Response(new Uint8Array([1, 2, 3]))),
  );
  const preview = previewFor(resize);
  const request = () =>
    preview(new Request("https://host.test/photo.png?width=512"), read);
  try {
    const first = request();
    await vi.waitFor(
      () => {
        expect(resize).toHaveBeenCalledTimes(1);
      },
      { timeout: 10_000 },
    );
    const queued = request();
    await scheduler.yield();
    expect(timeout).toHaveBeenCalledWith(30_000);
    deadline.abort(new DOMException("preview deadline", "TimeoutError"));
    const replies = await Promise.all([first, queued]);
    expect(replies.map((reply) => reply.status)).toEqual([503, 503]);
    expect(await replies[0].json()).toMatchObject({
      reason: "image preview timed out",
    });
    timeout.mockRestore();
    const next = request();
    await scheduler.yield();
    expect(resize).toHaveBeenCalledTimes(1);
    Effect.runSync(Deferred.succeed(blocked, previewOutput));
    expect((await next).status).toBe(200);
    expect(resize).toHaveBeenCalledTimes(2);
  } finally {
    timeout.mockRestore();
    Effect.runSync(Deferred.succeed(blocked, previewOutput));
  }
});

it("caps pending previews without reading queued sources", async () => {
  const blocked = Deferred.makeUnsafe<FittedReferenceImage>();
  const resize = vi.fn(() => Effect.runPromise(Deferred.await(blocked)));
  const preview = previewFor(resize);
  const read = vi.fn(() =>
    Promise.resolve(new Response(new Uint8Array([1, 2, 3]))),
  );
  const request = () =>
    preview(new Request("https://host.test/photo.png?width=512"), read);
  const pending = Array.from({ length: 128 }, request);
  try {
    await vi.waitFor(
      () => {
        expect(resize).toHaveBeenCalledTimes(1);
      },
      { timeout: 10_000 },
    );
    const refused = await request();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({
      error: "capacity",
      reason: "Too many image previews are waiting; try again shortly",
    });
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    Effect.runSync(Deferred.succeed(blocked, previewOutput));
    await Promise.all(pending);
  }
});
it("revalidates only previews successfully decoded, including a cold validator", async () => {
  const resize = vi.fn(() => Promise.resolve(previewOutput));
  const preview = previewFor(resize);
  let bytes = new Uint8Array([1, 2, 3]);
  const read = vi.fn((limit: number) => {
    expect(limit).toBe(MAX_IMAGE_PREVIEW_BYTES);
    return Promise.resolve(new Response(bytes));
  });
  const request = (etag?: string) =>
    new Request(
      "https://host.test/photo.png?width=512&format=webp",
      etag ? { headers: { "If-None-Match": etag } } : {},
    );
  const first = await preview(request(), read);
  const etag = first.headers.get("ETag");
  expect(etag).toBeTruthy();
  expect(first.headers.get("Cache-Control")).toBe(
    "private, max-age=0, must-revalidate",
  );
  const second = await preview(request(etag ?? ""), read);
  expect(second.status).toBe(304);
  expect(second.headers.get("ETag")).toBe(etag);
  expect(resize).toHaveBeenCalledTimes(1);
  expect((await previewFor(resize)(request(etag ?? ""), read)).status).toBe(
    304,
  );
  expect(resize).toHaveBeenCalledTimes(2);
  bytes = new Uint8Array([4]);
  const changed = await preview(request(etag ?? ""), read);
  expect(changed.status).toBe(200);
  expect(changed.headers.get("ETag")).not.toBe(etag);
});
it("rejects invalid settings and decoder failures", async () => {
  const resize = vi.fn(() =>
    Promise.reject(
      new MediaSettingsError(
        "unsupported_type",
        "image is not a supported image",
      ),
    ),
  );
  const preview = previewFor(resize);
  const read = vi.fn(() => Promise.resolve(new Response(new Uint8Array([1]))));
  for (const query of ["width=NaN", "format=exe"]) {
    expect(
      (await preview(new Request(`https://host.test/photo.png?${query}`), read))
        .status,
    ).toBe(400);
  }
  expect(read).not.toHaveBeenCalled();
  expect(
    (await preview(new Request("https://host.test/photo.png?width=512"), read))
      .status,
  ).toBe(400);
});
it("returns a source refusal without invoking the resizer", async () => {
  const resize = vi.fn(() => Promise.resolve(previewOutput));
  const response = await previewFor(resize)(
    new Request("https://host.test/photo.png?width=512"),
    () =>
      Promise.resolve(Response.json({ error: "too_large" }, { status: 413 })),
  );
  expect(response.status).toBe(413);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(resize).not.toHaveBeenCalled();
});
it("copies immutable source headers before adding refusal headers", async () => {
  const source = Response.redirect("https://host.test/denied", 307);
  const resize = vi.fn(() => Promise.resolve(previewOutput));
  const response = await previewFor(resize)(
    new Request("https://host.test/photo.png?width=512"),
    () => Promise.resolve(source),
  );
  expect(response.status).toBe(307);
  expect(response.headers.get("Location")).toBe("https://host.test/denied");
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(source.headers.has("Cache-Control")).toBe(false);
  expect(resize).not.toHaveBeenCalled();
});

it("leaves original requests to storage without resolving Images", async () => {
  const resolve = vi.fn(() => undefined);
  const read = vi.fn(() => Promise.resolve(new Response("original")));
  expect(
    await createFilePreview(resolve)(
      new Request("https://host.test/photo.png"),
      read,
    ),
  ).toBeUndefined();
  expect(resolve).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});
it("cancels a queued caller before reading and admits a later retry", async () => {
  const blocked = Deferred.makeUnsafe<FittedReferenceImage>();
  const resize = vi.fn(() => Effect.runPromise(Deferred.await(blocked)));
  const preview = previewFor(resize);
  const read = vi.fn(() =>
    Promise.resolve(new Response(new Uint8Array([1, 2, 3]))),
  );
  const url = "https://host.test/photo.png?width=512";
  const first = preview(new Request(url), read);
  try {
    await vi.waitFor(
      () => {
        expect(resize).toHaveBeenCalledTimes(1);
      },
      { timeout: 10_000 },
    );
    const controller = new AbortController();
    const queued = preview(
      new Request(url, { signal: controller.signal }),
      read,
    );
    controller.abort();
    const cancelled = await queued;
    expect(cancelled.status).toBe(503);
    expect(await cancelled.json()).toMatchObject({
      error: "unavailable",
      reason: "image preview read cancelled",
    });
    expect(read).toHaveBeenCalledTimes(1);
    Effect.runSync(Deferred.succeed(blocked, previewOutput));
    expect((await first).status).toBe(200);
    expect((await preview(new Request(url), read)).status).toBe(200);
    expect(read).toHaveBeenCalledTimes(2);
    expect(resize).toHaveBeenCalledTimes(2);
  } finally {
    Effect.runSync(Deferred.succeed(blocked, previewOutput));
  }
});
it("refuses unavailable Images and preview byte windows before reading storage", async () => {
  const read = vi.fn(() => Promise.resolve(new Response("original")));
  const preview = createFilePreview(() => undefined);
  for (const window of ["byteOffset", "byteLength"]) {
    const response = await preview(
      new Request(`https://host.test/photo.png?width=64&${window}=1`),
      read,
    );
    assert(response !== undefined);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid" });
  }
  const response = await preview(
    new Request("https://host.test/photo.png?width=64"),
    read,
  );
  assert(response !== undefined);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: "unavailable",
    reason: "Image previews are not configured on this host",
  });
  expect(read).not.toHaveBeenCalled();
});
