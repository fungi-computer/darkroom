import type { computerFileReadReasonSchema } from "@fungi.computer/agar/computer-contracts";
import { answerWithin } from "@fungi.computer/cairn/deadline";
import * as z from "zod";
import { computerImageResizeSchema } from "@fungi.computer/agar/computer";
import { MediaSettingsError } from "./settings-error.js";
import { reportCatchFailure } from "./failure.js";

import type { FittedReferenceImage } from "./index.js";
export { MediaSettingsError };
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
    format: computerImageResizeSchema
      .unwrap()
      .shape.format.unwrap()
      .default("jpeg"),
  }),
);
/** Requested width, quality and encoding for an App image preview. */
export type ImageResizeSettings = z.input<typeof imageResizeSettingsSchema>;
/** Decode and resize an image through the runtime's Images provider. */
export type ImageResizer = (
  bytes: Uint8Array,
  settings: ImageResizeSettings,
  signal?: AbortSignal,
) => Promise<FittedReferenceImage>;

/** A response exceeded its caller's explicit byte ceiling. */
export class MediaResponseByteLimit extends Error {}

/** Read a successful provider response within an explicit byte bound, closing its reader. */
export const readResponseBytes = async (
  response: Response,
  maximumBytes: number,
  signal?: AbortSignal,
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
      throw new MediaResponseByteLimit(
        "provider response exceeds the byte bound",
      );
    }
  }
  if (response.body === null) throw new Error("provider response had no body");
  const reader = new ReadableStreamDefaultReader<Uint8Array>(response.body);
  const cancel = () => {
    void reader.cancel(signal?.reason).catch((cause: unknown) => {
      reportCatchFailure("provider-response-reader-cancel", cause);
    });
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    signal?.throwIfAborted();
    let item = await reader.read();
    while (!item.done) {
      signal?.throwIfAborted();
      total += item.value.byteLength;
      if (total > maximumBytes)
        throw new MediaResponseByteLimit(
          "provider response exceeds the byte bound",
        );
      chunks.push(item.value);
      item = await reader.read();
    }
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener("abort", cancel);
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

/**
 * Return undefined for an original-file request. Preview reads begin only after
 * admission to the provider slot; the host enforces the supplied byte limit.
 */
export type FilePreview = (
  request: Request,
  readBytes: (limit: number, signal: AbortSignal) => Promise<Response>,
) => Promise<Response | undefined>;
const refusalHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
type PreviewRefusal = {
  error: "invalid" | "capacity" | "unavailable";
  code?: z.output<typeof computerFileReadReasonSchema>;
  reason?: string;
};
const json = (body: PreviewRefusal, status: number) =>
  Response.json(body, { status, headers: refusalHeaders });
/** String transport fields for OpenAPI; preview admission validates the raw request. */
export const imagePreviewQuerySchema = z.object({
  /** Requested preview width; the controller validates and clamps it. */
  width: z.coerce.string().optional(),
  /** Requested encoding quality; the controller validates and clamps it. */
  quality: z.coerce.string().optional(),
  /** Requested encoding: jpeg, png or webp. */
  format: z.coerce.string().optional(),
});
const querySettings = z.lazy(() =>
  z
    .object({
      width: z.coerce.number().optional(),
      quality: z.coerce.number().optional(),
      format: computerImageResizeSchema.unwrap().shape.format,
    })
    .pipe(imageResizeSettingsSchema),
);

/** One bounded private-preview pipeline per host, retaining validators and provider slots. */
export function createFilePreview(
  resolveResizer: () => ImageResizer | undefined,
): FilePreview {
  // Native Promise continuations keep queued I/O in its requesting HTTP context.
  // Abandoned waiters leave immediately rather than occupying the 128 bound.
  const waiting = new Set<() => void>();
  let active = false;
  let occupied = 0;
  const release = () => {
    occupied--;
    const next = waiting.values().next();
    if (next.done) active = false;
    else {
      waiting.delete(next.value);
      next.value();
    }
  };
  const acquire = (signal: AbortSignal, lease: { acquired: boolean }) =>
    new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener("abort", cancel);
        lease.acquired = true;
        resolve();
      };
      const cancel = () => {
        waiting.delete(grant);
        signal.removeEventListener("abort", cancel);
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error("Image preview read cancelled", {
                cause: signal.reason,
              }),
        );
      };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      else if (active) waiting.add(grant);
      else {
        active = true;
        grant();
      }
    });
  const validatedPreviews = new Set<string>();
  return async (request, readBytes) => {
    const query = new URL(request.url).searchParams;
    if (!["width", "quality", "format"].some((name) => query.has(name)))
      return undefined;
    if (query.has("byteOffset") || query.has("byteLength"))
      return json(
        { error: "invalid", reason: "Image previews require the whole file" },
        400,
      );
    const parsed = querySettings.safeParse(Object.fromEntries(query));
    if (!parsed.success)
      return json(
        {
          error: "invalid",
          reason: "Image preview width, quality, or format is invalid",
        },
        400,
      );
    const settings = parsed.data;
    const resize = resolveResizer();
    if (resize === undefined)
      return json(
        {
          error: "unavailable",
          code: "image_preview_not_configured",
          reason: "Image previews are not configured on this host",
        },
        503,
      );

    if (occupied >= 128)
      return json(
        {
          error: "capacity",
          reason: "Too many image previews are waiting; try again shortly",
        },
        429,
      );
    const deadline = AbortSignal.timeout(30_000);
    const signal = AbortSignal.any([request.signal, deadline]);
    occupied++;
    const lease = { acquired: false, providerOwned: false };
    try {
      const read = async () => {
        try {
          signal.throwIfAborted();
          const file = await answerWithin(
            { service: "The Computer", ms: 30_000, signal },
            () => readBytes(MAX_IMAGE_PREVIEW_BYTES, signal),
          );
          if (!file.ok) {
            const response = new Response(file.body, file);
            for (const [name, value] of Object.entries(refusalHeaders))
              response.headers.set(name, value);
            return response;
          }
          const bytes = await readResponseBytes(
            file,
            MAX_IMAGE_PREVIEW_BYTES,
            signal,
          );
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
          // The provider job owns only its bytes and permit, not the HTTP
          // request or read callback. A provider with no cancel API still
          // keeps its single slot until it really ends.
          const pending = resizeInSlot(
            resize,
            bytes,
            settings,
            signal,
            release,
          );
          lease.providerOwned = true;
          const output = await answerWithin(
            { service: "Image preview", ms: 30_000, signal },
            () => pending,
          );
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
        }
      };
      return await answerWithin(
        { service: "Image preview", ms: 30_000, signal },
        () => acquire(signal, lease).then(read),
      );
    } catch (cause) {
      if (signal.aborted)
        return json(
          {
            error: "unavailable" as const,
            code: deadline.aborted
              ? "computer_read_unavailable"
              : "computer_read_cancelled",
            reason: deadline.aborted
              ? "image preview timed out"
              : "image preview read cancelled",
          },
          503,
        );
      throw cause;
    } finally {
      if (!lease.providerOwned) {
        if (lease.acquired) release();
        else occupied--;
      }
    }
  };
}

/** Deliberately detached from the request's async frame. */
async function resizeInSlot(
  resize: ImageResizer,
  bytes: Uint8Array,
  settings: ImageResizeSettings,
  signal: AbortSignal,
  release: () => void,
): Promise<FittedReferenceImage> {
  try {
    return await resize(bytes, settings, signal);
  } finally {
    release();
  }
}
