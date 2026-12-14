import { Effect, Deferred } from "effect";
import { scheduler } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import {
  createFilePreview,
  MediaSettingsError,
  MAX_IMAGE_PREVIEW_BYTES,
  type FittedReferenceImage,
} from "../src/index.js";
const previewOutput: FittedReferenceImage = {
  bytes: new Uint8Array([1, 2, 3]),
  format: "webp",
  width: 64,
  height: 64,
};
it("queues image previews before reading bytes and admits one resize per Computer", async () => {
  const blocked = Deferred.makeUnsafe<FittedReferenceImage>();
  const resize = vi.fn(() => Effect.runPromise(Deferred.await(blocked)));
  const read = vi.fn(() =>
    Promise.resolve(new Response(new Uint8Array([1, 2, 3]))),
  );
  const preview = createFilePreview(resize);
  const request = () =>
    preview(new Request("https://host.test/photo.png?width=512"), read);
  try {
    const first = request();
    await vi.waitFor(() => {
      expect(resize).toHaveBeenCalledTimes(1);
    });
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
  const preview = createFilePreview(resize);
  const request = () =>
    preview(new Request("https://host.test/photo.png?width=512"), read);
  try {
    const first = request();
    await vi.waitFor(() => {
      expect(resize).toHaveBeenCalledTimes(1);
    });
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
  const preview = createFilePreview(resize);
  const read = vi.fn(() =>
    Promise.resolve(new Response(new Uint8Array([1, 2, 3]))),
  );
  const request = () =>
    preview(new Request("https://host.test/photo.png?width=512"), read);
  const pending = Array.from({ length: 128 }, request);
  try {
    await vi.waitFor(() => {
      expect(resize).toHaveBeenCalledTimes(1);
    });
    expect((await request()).status).toBe(429);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    Effect.runSync(Deferred.succeed(blocked, previewOutput));
    await Promise.all(pending);
  }
});
it("revalidates only previews successfully decoded, including a cold validator", async () => {
  const resize = vi.fn(() => Promise.resolve(previewOutput));
  const preview = createFilePreview(resize);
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
  expect(
    (await createFilePreview(resize)(request(etag ?? ""), read)).status,
  ).toBe(304);
  expect(resize).toHaveBeenCalledTimes(2);
  bytes = new Uint8Array([4]);
  const changed = await preview(request(etag ?? ""), read);
  expect(changed.status).toBe(200);
  expect(changed.headers.get("ETag")).not.toBe(etag);
});
it("rejects invalid settings and decoder failures", async () => {
  const resize = vi.fn(() =>
    Promise.reject(new MediaSettingsError("image is not a supported image")),
  );
  const preview = createFilePreview(resize);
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
  const response = await createFilePreview(resize)(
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
  const response = await createFilePreview(resize)(
    new Request("https://host.test/photo.png?width=512"),
    () => Promise.resolve(source),
  );
  expect(response.status).toBe(307);
  expect(response.headers.get("Location")).toBe("https://host.test/denied");
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(source.headers.has("Cache-Control")).toBe(false);
  expect(resize).not.toHaveBeenCalled();
});
