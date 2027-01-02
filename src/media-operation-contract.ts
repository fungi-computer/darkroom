import type { MediaVideoBilling, MediaVideoInputQuote } from "./guide-video.js";
import type { MediaAssemblyMetadata } from "./media-assembly-contract.js";
import * as z from "zod";
import type {
  MediaOperationOwner,
  MediaOperationProjection,
  MediaOperationCoordinates,
  MediaOperationRequest,
} from "./media-operation-owner.js";
import type { MediaRemoval } from "./media-written.js";
import type { MediaUnits } from "./gateway-models.js";
import type {
  MediaGenerationSettings,
  MediaAudioReferenceBytes,
  MediaCatalogue,
  MediaReferenceBytes,
} from "./index.js";

/** Supplier evidence shared by alarm settlement, interrupted retries and stops. */
export function failedVideoCharge(
  operation: Pick<
    MediaOperationProjection,
    "providerDispatched" | "providerFailure"
  >,
): "uncharged" | "unknown" {
  if (!operation.providerDispatched) return "uncharged";
  // Only the initial gateway call can reject input. After it returns a
  // result, even a failed download is work the supplier may have billed.
  const failure = operation.providerFailure;
  return failure?.stage === "provider" &&
    !failure.safetyRefused &&
    failure.inputRefused === true
    ? "uncharged"
    : "unknown";
}

/**
 * The host's billing owner for Media. Every call is keyed by the durable
 * operation id and must be idempotent: a lost acknowledgement is retried with
 * the same id and must never admit, hold, or charge twice.
 */
export type MediaMetering = Readonly<{
  /**
   * Admit one generation and hold its price before any provider dispatch.
   * Throws {@link MediaBillingRefusal} for a definitive refusal. Returns the
   * customer price in milliunits (1 cent = 1,000 milliunits).
   */
  admit: (
    input: Readonly<{
      /** Durable operation name. */
      operationId: string;
      /** Provider catalog model identifier. */
      model: string;
      /** Billing unit and count: one image, or seconds of video. */
      unit: MediaUnits["unit"];
      /** Number of admitted or delivered units. */
      units: number;
      /** Provider cost of all units together. */
      providerCostMilliunits: number;
      /** Native conditioning prices and ceilings, separate from output units. */
      videoInput?: MediaVideoInputQuote;
    }>,
  ) => Promise<
    Readonly<{
      /** Host-admitted customer price. */
      priceMilliunits: number;
    }>
  >;
  /**
   * Settle delivered units, preserving any earlier stop and supplier receipt.
   * Return `none` only when Billing confirms no customer charge; `unknown`
   * makes no such promise. Zero submitted units alone are not that proof.
   */
  settle: (
    input: Readonly<{
      /** Durable operation name. */
      operationId: string;
      /** Number of admitted or delivered units. */
      units: number;
      /** Supplier-reported conditioning quantities at the admitted rates. */
      videoInput?: Readonly<{ seconds: number; referenceImages: number }>;
      /** No video arrived: unknown supplier charge, or an attributable uncharged refusal/unsent call. */
      failedVideo?: "unknown" | "uncharged";
      /** The provider answered with something unusable: nothing is charged, but a host's own spending limit still counts the work. */
      unusable?: true;
      /** A person stopped unfinished work; the host retains verified usage billing. */
      cancelled?: true;
    }>,
  ) => Promise<
    | "none"
    | "unknown"
    | Readonly<{
        /** Actual customer amount recorded by the credit ledger. */ costMilliunits: number;
      }>
  >;
}>;

/** Local or RPC methods consumed by a replay-safe generation. */
export type MediaOperation = {
  [
    Method in
      | "admit"
      | "claim"
      | "dispatchInBackground"
      | "interruptGeneration"
      | "readGenerated"
      | "recordEstimate"
      | "recordGenerated"
      | "recordSucceeded"
      | "recordWritten"
      | "recordWrittenWithoutSettlement"
      | "releaseEstimate"
      | "releaseWrite"
      | "recordWriteIntent"
      | "retained"
      | "stop"
      | "readRetained"
      | "erase"
  ]: (
    ...input: Parameters<MediaOperationOwner[Method]>
  ) =>
    | ReturnType<MediaOperationOwner[Method]>
    | Promise<Awaited<ReturnType<MediaOperationOwner[Method]>>>;
};

/** Admitted identity, durable operation and host effects for one generation. */
export type MediaExecution = Readonly<{
  /** Durable owner methods for this generation. */
  operation: MediaOperation;
  /** Host-admitted actor identifier. */
  actorUserId: string;
  /** Host namespace and owner identity. */
  coordinates: MediaOperationCoordinates;
  /** Stable caller request identity reused on retries. */
  requestId: string;
  /** Captured generation and fixed destination. */
  request: MediaOperationRequest;
  /** The active provider's model list; omitted means the Fungi gateway's. */
  catalogue?: MediaCatalogue | undefined;
  /** The billing owner, or `unmetered` when the host pays its own provider. */
  metering: MediaMetering | "unmetered";
  /** Optional cancellation signal. */
  signal?: AbortSignal;
  /**
   * Publish the prompt in the image's XMP as `fungi:prompt`. Omitted or false
   * keeps the prompt out of the file: a host must opt in per generation.
   */
  embedPrompt?: boolean | undefined;
  /** Host-owned destination authorization and writing. */
  destination: Readonly<{
    /** Check host permission before writing or dispatching generation. */
    authorize: () => Promise<void>;
    /** Save exact generated bytes to the admitted destination. */
    write: (bytes: Uint8Array) => Promise<void>;
    /**
     * Delete the file this generation wrote, only while it still holds the
     * bytes with this SHA-256. Called when the operation was erased while the
     * write was in flight, so the saved file does not outlive it.
     */
    remove: (sha256: string) => Promise<MediaRemoval>;
  }>;
  /** Reference preparation and provider dispatch effects. */
  generation: Readonly<{
    /** Resolve references and price before provider dispatch. */
    prepare: () => Promise<
      Readonly<{
        /** Provider inputs for an alarm; local compositions have no provider settings. */
        settings?: MediaGenerationSettings;
        /** Estimated provider cost in milliunits, where 1 cent is 1,000 milliunits. */
        costMilliunits: number;
        /** Host-authorized reference images. */
        references: readonly MediaReferenceBytes[];
        /** Host-authorized reference audio clips, parsed and within the model's budget. */
        audioReferences: readonly MediaAudioReferenceBytes[];
        /** Dispatch one provider call with the prepared inputs. */
        run: (signal?: AbortSignal) => Promise<
          Readonly<{
            /** Generated output bytes. */
            bytes: Uint8Array;
            /** Actual output encoding. */
            format: string;
            /** Actual local composition facts retained with these bytes. */
            assembly?: MediaAssemblyMetadata;
            /** Guided supplier price evidence retained with the finished video. */
            videoBilling?: MediaVideoBilling;
          }>
        >;
      }>
    >;
  }>;
}>;

/** Decode a completed generation, destination path and estimated or settled price. */
export const mediaResultSchema = z.strictObject({
  /** Output byte length. */
  bytes: z.number().int().positive(),
  /** Admitted price in milliunits, where 1 cent is 1,000 milliunits. */
  costMilliunits: z.number().int().nonnegative(),
  /** Fixed destination or reference file path. */
  path: z.string().min(1).max(1_024),
  /** Actual output encoding. */
  format: z.enum({
    /** PNG image encoding. */
    png: "png",
    /** JPEG image encoding. */
    jpeg: "jpeg",
    /** GIF image encoding. */
    gif: "gif",
    /** WebP image encoding. */
    webp: "webp",
    /** MP4 video encoding. */
    mp4: "mp4",
    /** MP3 audio encoding. */
    mp3: "mp3",
  }),
  /** Requested image height or nominal video selector, not decoded MP4 dimensions; absent for audio. */
  height: z.number().int().positive().optional(),
  /** Provider catalog model identifier. */
  model: z.string().min(1).max(256),
  /** Requested image width or nominal video selector, not decoded MP4 dimensions; absent for audio. */
  width: z.number().int().positive().optional(),
});
