import { readGuideVideoReference } from "../guide-video-file.js";
import type {
  MediaReference,
  MediaReferenceBytes,
  ReferenceImageFitter,
} from "../index.js";
import { MediaSettingsError } from "../settings-error.js";
import { mediaContentType } from "../media-content-type.js";
import {
  readHostReference,
  referenceFilename,
  type HostReferenceSource,
} from "../reference-read.js";
import { mediaPathSchema } from "../media-path.js";
import { removeMediaIfWritten } from "../media-written.js";
import type { MediaServiceHost } from "../server.js";

/** The R2 bucket operations a Media destination needs; a native `R2Bucket` satisfies it. */
export type MediaR2Bucket = {
  /** Inspect one object without opening its body. */
  head(key: string): Promise<Readonly<{
    /** Stored byte length. */
    size: number;
  }> | null>;
  /** Read one object, or null when the key is absent. */
  get(key: string): Promise<
    | (Readonly<{
        /** Stored byte length. */ size: number;
      }> & {
        /** Load the stored bytes. */ arrayBuffer(): Promise<ArrayBuffer>;
      })
    | null
  >;
  /** Store exact bytes with their MIME type. */
  put(
    key: string,
    bytes: Uint8Array,
    options: Readonly<{
      /** MIME type recorded on the object. */
      httpMetadata: Readonly<{ /** MIME type. */ contentType: string }>;
    }>,
  ): Promise<object | null>;
  /** Delete one object; absent keys are not an error. */
  delete(key: string): Promise<void>;
};

/** Host-owned R2 destination configuration. */
export type R2MediaDestinationOptions = Readonly<{
  /** The bucket holding reference images and generated output. */
  bucket: MediaR2Bucket;
  /**
   * The destination identity the host admitted. A reference must carry this
   * same value (in `MediaReference.computerId`) or it is refused.
   */
  destinationId: string;
  /** The Images-binding reference fitter, from `createImagesReferenceFitter`. */
  fit: ReferenceImageFitter;
  /**
   * The host's own permission check for one object key. It runs before every
   * dispatch, write and reference read; throw to refuse. Omitted, any valid
   * key in `bucket` is allowed.
   */
  authorize?: ((key: string) => Promise<void> | void) | undefined;
}>;

/** The host destination over an R2 bucket, with both reference readers present. */
export type R2MediaDestination = MediaServiceHost["destination"] &
  Readonly<{
    /** Authorize, read and fit one reference image for the catalog model. */
    readReference: (
      reference: MediaReference,
      model: string,
    ) => Promise<MediaReferenceBytes>;
    /** Recheck the host's read policy for a retained source key. */
    authorizeSourceRead: (path: string) => Promise<boolean>;
    /** Authorize and read the raw bytes of one reference audio clip. */
    readAudioReference: (reference: MediaReference) => Promise<Uint8Array>;
  }>;

/**
 * A Media destination over one R2 bucket: object keys are the paths, validated
 * with Darkroom's path schema. Never accepts URLs.
 */
export function createR2MediaDestination(
  options: R2MediaDestinationOptions,
): R2MediaDestination {
  const { bucket, destinationId, fit } = options;
  const authorize = async (key: string): Promise<void> => {
    const parsed = mediaPathSchema.safeParse(key);
    if (!parsed.success)
      throw new MediaSettingsError(
        "invalid_path",
        "R2 object key is not a valid path",
      );
    await options.authorize?.(parsed.data);
  };
  const read = (kind: "image" | "audio" | "video", reference: MediaReference) =>
    readHostReference({
      reference,
      destinationId,
      kind,
      open: async (key): Promise<HostReferenceSource | null> => {
        await authorize(key);
        const object = await bucket.get(key);
        if (object === null) return null;
        return {
          size: object.size,
          bytes: async () => new Uint8Array(await object.arrayBuffer()),
        };
      },
    });
  return {
    authorize,
    write: async (key, bytes) => {
      await authorize(key);
      await bucket.put(key, bytes, {
        httpMetadata: { contentType: mediaContentType(bytes) },
      });
    },
    remove: async (key, written) => {
      await authorize(key);
      return removeMediaIfWritten(
        {
          read: async () => {
            const object = await bucket.get(key);
            return object === null
              ? null
              : new Uint8Array(await object.arrayBuffer());
          },
          delete: () => bucket.delete(key),
        },
        written.sha256,
      );
    },
    readReference: async (reference, model) => ({
      ...(reference.role === "guide-video"
        ? await readGuideVideoReference(await read("video", reference))
        : await fit(await read("image", reference), model)),
      filename: referenceFilename(reference),
    }),
    authorizeSourceRead: async (key) => {
      await authorize(key);
      return (await bucket.head(key)) !== null;
    },
    readAudioReference: (reference) => read("audio", reference),
  };
}
