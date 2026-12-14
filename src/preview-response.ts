import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as z from "zod";
import {
  mediaRequestedImageFormatSchema,
  MediaSettingsError,
} from "./model-catalog.js";
import { reportCatchFailure } from "./failure.js";
import type { FittedReferenceImage } from "./index.js";
/** Maximum encoded source or output bytes admitted by an App image preview. */
export const MAX_IMAGE_PREVIEW_BYTES = 12 * 1024 * 1024;
/** Maximum decoded source pixels admitted before an App preview transform. */
export const MAX_IMAGE_PREVIEW_PIXELS = 25_000_000;

/** Resize options for private App previews; source bytes are always decoded. */
export const imageResizeSettingsSchema = /* @__PURE__ */ z.lazy(() =>
  z.object({
    /** Target width in pixels, clamped to 64–4096; defaults to 1024. */
    width: z
      .number()
      .transform((value) => Math.min(4096, Math.max(64, Math.round(value))))
      .default(1024),
    /** Encoding quality, clamped to 1–100; defaults to 82. */
    quality: z
      .number()
      .transform((value) => Math.min(100, Math.max(1, Math.round(value))))
      .default(82),
    /** Raster output encoding; defaults to JPEG. */
    format: mediaRequestedImageFormatSchema.default("jpeg"),
  }),
);
/** Requested width, quality and encoding for an App image preview. */
export type ImageResizeSettings = z.input<typeof imageResizeSettingsSchema>;
/** Decode and resize an image through the runtime's Images provider. */
export type ImageResizer = (
  bytes: Uint8Array,
  settings: ImageResizeSettings,
) => Promise<FittedReferenceImage>;

/** Read a successful provider response within an explicit byte bound, closing its reader. */
export const readResponseBytes = async (
  response: Response,
  maximumBytes: number,
): Promise<Uint8Array> => {
  if (!response.ok)
    throw new Error(`provider response status ${String(response.status)}`);
  const claimedLength = response.headers.get("content-length");
  if (claimedLength !== null) {
    const length = Number(claimedLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > maximumBytes) {
      await response.body?.cancel().catch((cause: unknown) => {
        reportCatchFailure("provider-response-reader-cancel", cause);
      });
      throw new Error("provider response exceeds the byte bound");
    }
  }
  if (response.body === null) throw new Error("provider response had no body");
  const reader = new ReadableStreamDefaultReader<Uint8Array>(response.body);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    let item = await reader.read();
    while (!item.done) {
      total += item.value.byteLength;
      if (total > maximumBytes)
        throw new Error("provider response exceeds the byte bound");
      chunks.push(item.value);
      item = await reader.read();
    }
  } finally {
    // Closing a rejected stream must not hide its original read/bound failure.
    await reader.cancel().catch((cause: unknown) => {
      reportCatchFailure("provider-response-reader-cancel", cause);
    });
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

/** The host reads only after admission to the preview slot and enforces the byte limit. */
export type FilePreview = (
  request: Request,
  readBytes: (limit: number) => Promise<Response>,
) => Promise<Response>;
const refusalHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
type PreviewRefusal = {
  error: "invalid" | "capacity" | "unavailable";
  reason?: string;
};
const json = (body: PreviewRefusal, status: number) =>
  Response.json(body, { status, headers: refusalHeaders });
const querySettings = z.lazy(() =>
  z
    .object({
      width: z.coerce.number().optional(),
      quality: z.coerce.number().optional(),
      format: z.string().optional(),
    })
    .pipe(imageResizeSettingsSchema),
);

/** One bounded private-preview pipeline per host, retaining validators and provider slots. */
export function createFilePreview(resize: ImageResizer): FilePreview {
  const resizeSlots = Semaphore.makeUnsafe(1);
  let pendingResizes = 0;
  const validatedPreviews = new Set<string>();
  return async (request, readBytes) => {
    const parsed = querySettings.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (!parsed.success) return json({ error: "invalid" }, 400);
    const settings = parsed.data;

    // Bound queued request state as well as encoded image memory.
    if (pendingResizes >= 128) return json({ error: "capacity" as const }, 429);
    pendingResizes += 1;
    const deadline = AbortSignal.timeout(30_000);
    const signal = AbortSignal.any([request.signal, deadline]);
    try {
      await Effect.runPromise(resizeSlots.take(1), { signal });
      // Release only when the actual provider work settles, even if its caller times out.
      const pending = (async () => {
        try {
          signal.throwIfAborted();
          const file = await readBytes(MAX_IMAGE_PREVIEW_BYTES);
          if (!file.ok) {
            const response = new Response(file.body, file);
            for (const [name, value] of Object.entries(refusalHeaders))
              response.headers.set(name, value);
            return response;
          }
          const bytes = await readResponseBytes(file, MAX_IMAGE_PREVIEW_BYTES);
          signal.throwIfAborted();
          const digest = new Uint8Array(
            await crypto.subtle.digest("SHA-256", bytes.slice().buffer),
          );
          signal.throwIfAborted();
          const etag = `"${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}-${String(settings.width)}-${String(settings.quality)}-${settings.format}"`;
          const headers = {
            "Cache-Control": "private, max-age=0, must-revalidate",
            ETag: etag,
            "X-Content-Type-Options": "nosniff",
          };
          if (
            request.headers.get("If-None-Match") === etag &&
            validatedPreviews.has(etag)
          ) {
            return new Response(null, { status: 304, headers });
          }
          const output = await resize(bytes, settings);
          signal.throwIfAborted();
          if (validatedPreviews.size >= 128) {
            const oldest = validatedPreviews.values().next();
            if (!oldest.done) validatedPreviews.delete(oldest.value);
          }
          validatedPreviews.add(etag);
          if (request.headers.get("If-None-Match") === etag)
            return new Response(null, { status: 304, headers });
          return new Response(output.bytes.slice().buffer, {
            headers: {
              ...headers,
              "Content-Type": `image/${output.format}`,
              "Content-Length": String(output.bytes.byteLength),
            },
          });
        } catch (cause) {
          if (cause instanceof MediaSettingsError)
            return json(
              { error: "invalid" as const, reason: cause.message },
              400,
            );
          throw cause;
        } finally {
          await Effect.runPromise(resizeSlots.release(1));
        }
      })();
      const result = await Effect.runPromise(
        Effect.match(
          Effect.tryPromise({
            try: () => pending,
            catch: (cause) => cause,
          }),
          {
            onSuccess: (value) => ({ value }),
            onFailure: (cause) => ({ cause }),
          },
        ),
        { signal },
      );
      if ("cause" in result) throw result.cause;
      return result.value;
    } catch (cause) {
      if (signal.aborted)
        return json(
          {
            error: "unavailable" as const,
            reason: deadline.aborted
              ? "image preview timed out"
              : "image preview read cancelled",
          },
          503,
        );
      throw cause;
    } finally {
      pendingResizes -= 1;
    }
  };
}
