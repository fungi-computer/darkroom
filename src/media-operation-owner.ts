import {
  assertGuideVideoReference,
  videoBillingSchema,
  type MediaVideoBilling,
} from "./guide-video.js";
import {
  DeliveredVideoCheckpoint,
  deliveredVideoSchema,
  downloadDeliveredVideo,
  deliveredVideoPolicyMs,
} from "./delivered-video.js";
import {
  mediaAssemblyMetadataSchema,
  mediaAssemblyRecipeSchema,
  type MediaAssemblyMetadata,
  type MediaAssemblyRecipe,
} from "./media-assembly-contract.js";
import { voiceRefSchema } from "./voice-identity.js";
import {
  ownedSqlTables,
  dropOwnedSqlTables,
} from "@fungi.computer/puffball/sql-storage";
import {
  mediaModels,
  getMediaModel,
  mediaRequestedImageFormatSchema,
  type MediaCatalogue,
} from "./model-catalog.js";
import { defineIdFamily } from "@fungi.computer/cairn/id";
import { answerWithin } from "@fungi.computer/cairn/deadline";
import {
  mediaGenerationSettingsSchema,
  mediaSettingsInput,
  validateMediaGenerationSettings,
  type MediaGenerationSettings,
} from "./index.js";
import { z } from "zod";
import type { WatchdogExecutionDecision } from "@fungi.computer/watchdog";
import type {
  MediaOperationContext,
  MediaOperationBucket,
  MediaErasureMarker,
} from "./media-operation-storage.js";
import type {
  MediaAudioReferenceBytes,
  MediaProvider,
  MediaReferenceBytes,
} from "./index.js";
import { reportCatchFailure } from "./failure.js";
import {
  MediaExecutionError,
  MediaSafetyFilterRefusal,
  mediaFailureStageSchema,
  mediaOutputFailureCodeSchema,
  type MediaOutputFailureCode,
  type MediaFailureStage,
} from "./execution-error.js";
import { backgroundProviderTimeoutMs } from "./media-run-lifetime.js";
import { mediaSize } from "./media-size.js";
import {
  mediaProviderDiagnosticWireSchema,
  type MediaProviderDiagnostic,
} from "@fungi.computer/agar/errors";
import { mediaOperationOwnerSchema } from "./media-operation-owner-schema.js";

const providerFailureSchema = z.lazy(() =>
  z.strictObject({
    stage: mediaFailureStageSchema.extract(["provider", "normalization"]),
    safetyRefused: z.boolean(),
    outputCode: mediaOutputFailureCodeSchema.optional(),
    inputRefused: z.literal(true).optional(),
    provider: mediaProviderDiagnosticWireSchema.optional(),
  }),
);

const ids = defineIdFamily({
  family: "hub-media-operation",
  version: 1,
  kinds: { lease: { prefix: "media_lease" } },
});

const text = z.lazy(() => z.string().min(1).max(256));
const path = z.lazy(() => z.string().min(1).max(1_024));
const referenceMetadataSchema = z.lazy(() =>
  z.object({
    format: z.enum(["png", "jpeg", "gif", "webp", "mp4"]),
    durationSeconds: z.coerce.number().positive().optional(),
    width: z.coerce.number().int().positive(),
    height: z.coerce.number().int().positive(),
  }),
);
const referenceKey = (operationId: string, index: number) =>
  `media-reference/v1/${operationId}/${String(index)}`;
const audioReferenceMetadataSchema = z.lazy(() =>
  z.object({
    mimeType: z.enum(["audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg"]),
    durationSeconds: z.coerce.number().positive(),
  }),
);
const audioReferenceKey = (operationId: string, index: number) =>
  `media-audio-reference/v1/${operationId}/${String(index)}`;

const activeStates: readonly MediaOperationState[] = [
  "estimating",
  "generating",
  "writing",
  "charging",
];
/** States whose billing hold the executor has not yet settled itself. */
const holdOpenStates: readonly MediaOperationState[] = [
  "estimating",
  "generating",
  "writing",
];
const writeReceiptSchema = z.lazy(() =>
  z.string().regex(/^sha256:([0-9a-f]{64})$/),
);
/** The hash of the bytes an operation wrote, or was about to write. */
function writtenSha256(record: OperationRecord | null): string | null {
  const receipt = writeReceiptSchema.safeParse(record?.writeReceipt);
  return receipt.success ? receipt.data.slice("sha256:".length) : null;
}
function erasureMarker(record: OperationRecord | null): MediaErasureMarker {
  return {
    destinationPath: record?.input.path ?? null,
    writtenSha256: writtenSha256(record),
    abandonedGeneration:
      record !== null && holdOpenStates.includes(record.state),
  };
}

const referenceKeys = (record: OperationRecord) =>
  "assembly" in record.input
    ? []
    : [
        ...(record.input.references ?? []).map((_reference, index) =>
          referenceKey(record.operationId, index),
        ),
        ...(record.input.audioReferences ?? []).map((_reference, index) =>
          audioReferenceKey(record.operationId, index),
        ),
      ];

/** Fixed generation destination captured before provider dispatch. */
export const mediaOperationDestinationSchema = z.lazy(() =>
  z.strictObject({
    /** Host-admitted destination or reference identity. */
    computerId: text,
    /** Fixed relative path in the admitted destination. */
    path,
    /** Optional verified image encoding pin. */
    outputFormat: mediaRequestedImageFormatSchema.optional(),
  }),
);
/** Normalized generation and its fixed destination, captured for exact replay. */
export type MediaGenerationOperationRequest = MediaGenerationSettings &
  z.output<typeof mediaOperationDestinationSchema>;
const assemblyOperationRequestSchema = z.lazy(() =>
  mediaOperationDestinationSchema
    .unwrap()
    .extend({ assembly: mediaAssemblyRecipeSchema }),
);
/** Local composition and its fixed destination, captured for exact replay. */
export type MediaAssemblyOperationRequest = z.output<
  typeof mediaOperationDestinationSchema
> &
  Readonly<{
    /** Recipe naming only retained operations in the admitted scope. */
    assembly: MediaAssemblyRecipe;
  }>;
/** Provider generation or local retained-media composition, both using one durable lifecycle. */
export type MediaOperationRequest =
  MediaGenerationOperationRequest | MediaAssemblyOperationRequest;

/** Decode host namespace and owner identity. */
export const mediaOperationCoordinatesSchema = z.strictObject({
  /** Host isolation namespace. */
  namespace: text,
  /** Host owner within the namespace. */
  owner: text,
});
/** Host-owned namespace and owner identity for one durable operation. */
export type MediaOperationCoordinates = z.output<
  typeof mediaOperationCoordinatesSchema
>;

/** Decode durable generation, save and settlement states. */
export const mediaOperationStateSchema = z.enum({
  /** Host identity and input captured. */
  admitted: "admitted",
  /** Exclusive input preparation lease. */
  estimating: "estimating",
  /** Provider dispatch admitted; output not yet retained. */
  generating: "generating",
  /** Generated output retained; destination save in progress. */
  writing: "writing",
  /** Destination committed; idempotent host settlement pending. */
  charging: "charging",
  /** Unmetered generation and destination write completed with a quote. */
  written: "written",
  /** Generation and settlement completed. */
  succeeded: "succeeded",
  /** Provider execution ended without a reusable output. */
  interrupted: "interrupted",
});
/** Durable generation, save and settlement states. */
export type MediaOperationState = z.output<typeof mediaOperationStateSchema>;

/** Decode retained or saved output size and encoding. */
export const mediaImageSchema = z.lazy(() =>
  z.strictObject({
    /** Output byte length. */
    bytes: z.number().int().positive(),
    /** Actual output encoding. */
    format: text,
    /** Facts from a local composition, captured with its retained bytes. */
    assembly: mediaAssemblyMetadataSchema.optional(),
    /** Guided supplier billing facts captured with these exact bytes. */
    videoBilling: videoBillingSchema.optional(),
  }),
);
/** Byte length and encoding of generated or saved output. */
export type MediaImage = z.output<typeof mediaImageSchema>;
const retainedFormatSchema = z.lazy(() =>
  z
    .enum([
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "video/mp4",
      "audio/mpeg",
    ])
    .transform(
      (mime) =>
        ({
          "image/png": "png",
          "image/jpeg": "jpeg",
          "image/gif": "gif",
          "image/webp": "webp",
          "video/mp4": "mp4",
          "audio/mpeg": "mp3",
        })[mime],
    ),
);
const outputSchema = z.lazy(() =>
  z.strictObject({
    key: text,
    version: text,
    bytes: z.number().int().positive(),
    format: text,
  }),
);
type MediaOutput = z.output<typeof outputSchema>;

/** Decode the settled receipt, including the host-admitted customer price. */
export const mediaOperationResultSchema = z.lazy(() =>
  z.strictObject({
    /** Durable operation identifier. */
    generationId: text,
    /** Output byte length. */
    bytes: z.number().int().positive(),
    /** Actual output encoding. */
    format: text,
    /** Admitted price in milliunits, where 1 cent is 1,000 milliunits. */
    costMilliunits: z.number().int().nonnegative(),
  }),
);
/** Settled generation receipt with the host-admitted customer price. */
export type MediaOperationResult = z.output<typeof mediaOperationResultSchema>;

type OperationRecord = Readonly<{
  operationId: string;
  requestId: string;
  actorUserId: string;
  namespace: string;
  owner: string;
  fingerprint: string;
  input: MediaOperationRequest;
  state: MediaOperationState;
  providerDispatched: boolean;
  leaseId: string | null;
  leaseExpiresAt: number | null;
  estimatedCostMilliunits: number | null;
  image: MediaImage | null;
  output: MediaOutput | null;
  writeReceipt: string | null;
  localRefusal: string | null;
  result: MediaOperationResult | null;
  createdAt: number;
  updatedAt: number;
}>;

/** The only operation shape safe to return outside the owner. */
export type MediaOperationProjection = Readonly<{
  /** Durable object name identifying this operation. */
  operationId: string;
  /** Retry identity chosen by the caller. */
  requestId: string;
  /** Host isolation namespace. */
  namespace: string;
  /** Host owner within the namespace. */
  owner: string;
  /** Current durable lifecycle state. */
  state: MediaOperationState;
  /** The durable provider call crossed its send boundary. */
  providerDispatched: boolean;
  /** The supplier finished; only pickup of that same result remains. */
  delivery?: "bringing-home" | undefined;
  /** Terminal format mismatch after provider execution. */
  spentFailure: "output_format_mismatch" | null;
  /** Safe terminal provider failure; no original cause or provider message. */
  providerFailure: Readonly<{
    /** Provider dispatch or output normalization, not a save failure. */
    stage: Extract<MediaFailureStage, "provider" | "normalization">;
    /** Preserve the model's safety refusal classification on replay. */
    safetyRefused: boolean;
    /** Closed post-delivery step; never supplier prose. */
    outputCode?: MediaOutputFailureCode | undefined;
    /** Absent on older failures, which cannot establish supplier cost. */
    inputRefused?: true | undefined;
    /** Allowlisted facts only; never the original error message or cause. */
    provider?: MediaProviderDiagnostic | undefined;
  }> | null;
  /** Safe terminal local input refusal, repeated unchanged on replay. */
  localRefusal: string | null;
  /** Pinned host price or unmetered quote. */
  estimatedCostMilliunits: number | null;
  /** Retained or saved image metadata. */
  image: MediaImage | null;
  /** Settled receipt when generation and billing completed. */
  result: MediaOperationResult | null;
  /** Admission timestamp in milliseconds since the epoch. */
  createdAt: number;
  /** Last transition timestamp in milliseconds since the epoch. */
  updatedAt: number;
}>;

const publicCopyKey = (outputKey: string) => `${outputKey}/public`;

/** Where a picture's public copy is kept. */
export type MediaPublicCopy = Readonly<{
  /** Its key in the host's artifacts bucket. */
  key: string;
  /** Length of the copy. */
  bytes: number;
}>;

/** What a host needs to serve one shared output: never references or receipts. */
export type MediaShareSource = Readonly<{
  /** Retry identity of the generation; a Print's id. */
  requestId: string;
  /** The person whose request generated it. */
  actorUserId: string;
  /** Retained exact provider bytes in the host's artifacts bucket. */
  outputKey: string;
  /** Media type of the retained bytes. */
  contentType: string;
  /** Length of the retained bytes. */
  bytes: number;
  /** Whether the output is a still image or a video. */
  kind: "image" | "video";
  /** The generation prompt, as sent to the model. */
  prompt: string;
  /** Catalog model identifier. */
  model: string;
  /** The file's own width in pixels, which may differ from the one asked for. */
  width: number;
  /** The file's own height in pixels. */
  height: number;
  /** Video length in whole seconds; null for an image. */
  durationSeconds: number | null;
  /** The Computer the output was saved to. */
  computerId: string;
  /** SHA-256 of the exact bytes saved there. */
  savedSha256: string;
}>;

/** An admission or claim decision with a safe operation projection. */
export type MediaOperationDecision = Readonly<{
  /** Admission or claim outcome. */
  kind:
    | "admitted"
    | "conflict"
    | "replayed"
    | "claimed"
    | "pending"
    | "succeeded"
    | "interrupted";
  /** Safe persisted projection for this decision. */
  operation: MediaOperationProjection;
  /** Exclusive dispatch or save lease when claimed. */
  leaseId?: string;
}>;

/** The request was erased, so nothing can ever run or be charged under it. */
export type MediaOperationErased = Readonly<{
  /** Final: only a new request id can generate. */
  kind: "erased";
}>;

/** Scoped inactivity observation made before destructive erasure. */
export type MediaErasurePreflight = Readonly<{
  /** Namespace supplied by the host's resource roster. */
  namespace: string;
  /** Named operation request supplied by that roster. */
  requestId: string;
  /** Whether durable erasure has already completed. */
  erased: boolean;
}>;

/** Evidence that retained output, SQL and alarms were erased. */
export type MediaErasureReadback = Readonly<{
  /** True only after all local data and retained output are absent. */
  clear: boolean;
}>;

/** How `erase` treats an operation that is still generating or saving. */
export type MediaErasePolicy =
  /** Abort it: its later writes refuse and anything that lands is deleted. */
  | "abort-active"
  /** Refuse, atomically with the erasure, so a host that waits for inactivity never aborts work. */
  | "refuse-active";

/** Result of erasing one operation: readback plus what the host may still own. */
export type MediaErasure = MediaErasureReadback &
  Readonly<{
    /**
     * The destination path this operation wrote or could have written, kept
     * through erasure so the host can delete the file it owns. Null when the
     * operation was never admitted.
     */
    destinationPath: string | null;
    /**
     * SHA-256 of the exact bytes this operation wrote, or was about to write,
     * to `destinationPath`. Delete the file only while it still matches. Null
     * when no write was ever begun.
     */
    writtenSha256: string | null;
    /**
     * True when the operation was erased before it finished, so a billing hold
     * it took may be open. The host settles it at zero units; repeating that
     * is idempotent.
     */
    abandonedGeneration: boolean;
  }>;

/** Exact provider bytes an operation retained, before any provenance. */
export type MediaRetainedBytes = Readonly<{
  /** The retained bytes. */
  bytes: Uint8Array;
  /** Actual output encoding. */
  format: string;
}>;

/** What one operation still retains, readable by operation id. */
export type MediaRetained = Readonly<{
  /** Retry identity of the generation. */
  requestId: string;
  /** Current lifecycle state. */
  state: MediaOperationState;
  /** What it cost, or is held for while it runs; null while it has no price. */
  costMilliunits: number | null;
  /** The host destination path the generation writes, or may already have written. */
  destinationPath: string;
  /** The admitted Computer; a source reference grants no read authority by itself. */
  computerId: string;
  /** The installation or other host owner captured at admission. */
  owner: string;
  /** Original safe generation facts; no reference paths or provider voice routing. */
  generation: Readonly<{
    /** Original catalog model. */
    model: string;
    /** Original spoken or visual prompt. */
    prompt: string;
    /** Original width in pixels, where applicable. */
    width?: number | undefined;
    /** Original height in pixels, where applicable. */
    height?: number | undefined;
    /** Requested duration, where applicable. */
    durationSeconds?: number | undefined;
    /** The result needs guided supplier billing evidence, not output-only estimation. */
    guideVideo?: true;
    /** Opaque saved voice reference; provider routing identities are omitted. */
    voice?: string | undefined;
  }> | null;
  /** Local composition metadata retained with its exact output. */
  assembly: MediaAssemblyMetadata | null;
  /**
   * The exact provider bytes retained in the artifacts bucket, or null before
   * any were retained. Found by key even when a crash left them unrecorded.
   */
  output: Readonly<{
    /** Retained byte length. */
    bytes: number;
    /** Actual output encoding. */
    format: string;
    /** Media type of the retained bytes. */
    contentType: string;
    /** Pinned guided price evidence, when this result came from a guide. */
    videoBilling?: MediaVideoBilling;
  }> | null;
}>;

/** Retained output projection, or a terminal spent format refusal. */
export type MediaRetentionResult =
  | MediaOperationProjection
  | Readonly<{
      /** Provider execution finished with an unusable pinned format. */
      kind: "refused";
      /** Stable mismatch reason recorded before settlement. */
      code: "output_format_mismatch";
    }>;

class MediaOperationError extends Error {
  constructor(
    /** Bounded refusal or failure reason. */
    readonly code:
      | "invalid_input"
      | "conflict"
      | "not_found"
      | "partial_init"
      | "lease_lost",
    options?: ErrorOptions,
  ) {
    super(`Media operation ${code}`, options);
    this.name = "MediaOperationError";
  }
}

/** Optional host facts that pin a namespace before operation admission. */
export type MediaOperationHooks = Readonly<{
  /** Read the namespace already owned by host-local facts, or null when unbound. */
  namespace?: () => string | null;
  /**
   * The model list of the provider this owner dispatches to. Omitted means the
   * Fungi gateway's; a host that injects its own provider supplies that
   * provider's catalogue so stored requests and alarms validate against it.
   */
  catalogue?: () => MediaCatalogue;
}>;

/** Retained-output storage supplied by the host. */
export type MediaOperationEnvironment = Readonly<{
  /** Bucket retaining exact output and background reference bytes. */
  APP_ARTIFACTS: MediaOperationBucket;
}>;

/** Stored media type for an output format. */
const outputMime = (format: string) =>
  format === "mp4"
    ? "video/mp4"
    : format === "mp3"
      ? "audio/mpeg"
      : `image/${format}`;
/** Finished work keeps its last lease, which then holds nothing. */
const finished = (state: MediaOperationState): boolean =>
  state === "written" || state === "succeeded" || state === "interrupted";

/** Whether some call still holds the work of this operation. */
const leaseHeld = (
  record: Pick<OperationRecord, "state" | "leaseId" | "leaseExpiresAt">,
  now: number,
): boolean =>
  !finished(record.state) &&
  record.leaseId !== null &&
  (record.leaseExpiresAt === null || record.leaseExpiresAt > now);

const operationRowSchema = z.lazy(() =>
  z.object({
    operation_id: z.string(),
    request_id: z.string(),
    actor_user_id: z.string(),
    team_id: z.string(),
    installation_id: z.string(),
    fingerprint: z.string(),
    input: z.string(),
    state: mediaOperationStateSchema,
    lease_id: z.string().nullable(),
    lease_expires_at: z.number().nullable(),
    estimated_cost_milliunits: z.number().nullable(),
    image: z.string().nullable(),
    output: z.string().nullable(),
    write_receipt: z.string().nullable(),
    local_refusal: z.string().min(1).max(512).nullable(),
    result: z.string().nullable(),
    created_at: z.number(),
    updated_at: z.number(),
    background: z.number(),
    dispatched_at: z.number().nullable(),
  }),
);
type OperationRow = z.output<typeof operationRowSchema>;

const schemaStatements = [
  mediaOperationOwnerSchema.createHubMediaOperation,
  mediaOperationOwnerSchema.createHubMediaSpentFailure,
  mediaOperationOwnerSchema.createHubMediaProviderFailure,
] as const;

function fingerprint(input: MediaOperationRequest): string {
  return JSON.stringify(input);
}

const objectSchema = z.lazy(() => z.record(z.string(), z.unknown()));

function decodeStoredRequest(
  serialized: string,
  catalogue: MediaCatalogue,
): MediaOperationRequest {
  let raw: unknown;
  try {
    raw = JSON.parse(serialized);
  } catch (cause) {
    throw new MediaOperationError("partial_init", { cause });
  }
  const object = objectSchema.safeParse(raw);
  if (!object.success) throw new MediaOperationError("partial_init");
  if ("assembly" in object.data) {
    const parsed = assemblyOperationRequestSchema.safeParse(object.data);
    if (!parsed.success)
      throw new MediaOperationError("partial_init", { cause: parsed.error });
    return parsed.data;
  }
  const destination = mediaOperationDestinationSchema.safeParse({
    computerId: object.data.computerId,
    path: object.data.path,
    outputFormat: object.data.outputFormat,
  });
  if (!destination.success) throw new MediaOperationError("partial_init");
  const generation = { ...object.data };
  delete generation.computerId;
  delete generation.path;
  delete generation.outputFormat;
  const parsedGeneration = mediaGenerationSettingsSchema.safeParse(generation);
  if (!parsedGeneration.success) throw new MediaOperationError("partial_init");
  let settings: MediaGenerationSettings;
  try {
    settings = validateMediaGenerationSettings(
      parsedGeneration.data,
      catalogue,
    );
  } catch (cause) {
    throw new MediaOperationError("partial_init", { cause });
  }
  return Object.freeze({
    ...settings,
    computerId: destination.data.computerId,
    path: destination.data.path,
    outputFormat: destination.data.outputFormat,
  });
}

/** Own exact replay, dispatch leases, retained output and save recovery in SQL and object storage. */
export class MediaOperationOwner {
  private erased = false;
  private retainsInFlight = 0;
  /** Output keys whose delete after a late write failed; erase retries them. */
  private readonly lateDeletes = new Set<string>();
  private readonly leaseMs = 5 * 60 * 1_000;
  /**
   * A background (video) generation holds its lease past the 15-minute alarm
   * wall-clock limit, so a live alarm is never mistaken for a lost one.
   */
  private readonly backgroundLeaseMs = 20 * 60 * 1_000;
  /** The retention call that ran last (validate, store, commit); the failure log names it. */
  private retentionStep: "validate" | "store" | "commit" = "validate";
  private initialized = false;
  private readonly delivered: DeliveredVideoCheckpoint;

  /**
   * The host supplies the provider for background alarm generations.
   */
  protected mediaProvider(): MediaProvider | undefined {
    return this.provider?.();
  }

  private catalogue(): MediaCatalogue {
    return this.hooks.catalogue?.() ?? mediaModels;
  }

  constructor(
    private readonly ctx: MediaOperationContext,
    private readonly env: MediaOperationEnvironment,
    private readonly provider?: () => MediaProvider | undefined,
    private readonly hooks: MediaOperationHooks = {},
  ) {
    this.delivered = new DeliveredVideoCheckpoint(
      ctx.storage,
      (signal) => this.finishDelivered(signal),
      (code) => {
        const record = this.requireRecord();
        if (record.state !== "generating" || record.leaseId === null) return;
        this.interruptGeneration(record.leaseId, {
          stage: "normalization",
          safetyRefused: false,
          outputCode: code,
        });
      },
    );
    const hasPriorSchema = this.hasSchema();
    void ctx.blockConcurrencyWhile(async () => {
      const durablyErased = await ctx.storage.isErased();
      if (durablyErased || this.erased) {
        this.erased = true;
        return;
      }
      if (!this.initialized && hasPriorSchema) this.ensureSchema();
    });
  }

  private hasSchema(): boolean {
    return (
      this.ctx.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='hub_media_operation'",
        )
        .toArray().length > 0
    );
  }

  private ensureSchema(): void {
    if (this.erased) throw new MediaOperationError("not_found");
    if (this.initialized) return;
    if (!this.hasSchema()) {
      for (const statement of schemaStatements)
        this.ctx.storage.sql.exec(statement);
    } else {
      // Pre-launch stores use the current fresh schema or get reset by the host.
      // Missing failure facts are not healed or incrementally migrated here.
      this.ctx.storage.sql.exec(
        "SELECT failure_json FROM hub_media_provider_failure LIMIT 0",
      );
    }
    this.delivered.ensure();
    this.migrateTerminalRefusal();
    // Move the persisted selector to the current contract. The input and its
    // replay fingerprint change in one statement, preserving paid recovery.
    const moved = this.ctx.storage.sql
      .exec(
        `
      SELECT json_remove(json_set(input,'$.voice',json_extract(input,'$.voiceId')),'$.voiceId') AS input
      FROM hub_media_operation WHERE singleton=1 AND
      CASE WHEN json_valid(input) THEN json_type(input,'$.voiceId') IS NOT NULL ELSE 0 END
    `,
      )
      .toArray()[0];
    if (moved !== undefined) {
      const serialized = z
        .strictObject({ input: z.string() })
        .parse(moved).input;
      const request = decodeStoredRequest(serialized, this.catalogue());
      this.ctx.storage.sql.exec(
        "UPDATE hub_media_operation SET input=?,fingerprint=? WHERE singleton=1",
        JSON.stringify(request),
        fingerprint(request),
      );
    }
    const prepared = this.ctx.storage.sql
      .exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='hub_media_prepared'",
      )
      .toArray()[0];
    if (prepared !== undefined)
      this.ctx.storage.sql.exec(`UPDATE hub_media_prepared
        SET settings=json_remove(json_set(settings,'$.voice',json_extract(settings,'$.voiceId')),'$.voiceId')
        WHERE CASE WHEN json_valid(settings) THEN json_type(settings,'$.voiceId') IS NOT NULL ELSE 0 END`);
    this.initialized = true;
  }

  /** Add the current nullable terminal reason without creating stores or retaining a legacy row shape. */
  private migrateTerminalRefusal(): void {
    if (
      this.ctx.storage.sql
        .exec(
          "SELECT name FROM pragma_table_info('hub_media_operation') WHERE name='local_refusal' LIMIT 1",
        )
        .toArray().length === 0
    )
      this.ctx.storage.sql.exec(
        mediaOperationOwnerSchema.alterHubMediaOperation,
      );
  }

  private decodeJson<T>(value: string, schema: z.ZodType<T>): T {
    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(value);
    } catch (cause) {
      throw new MediaOperationError("partial_init", { cause });
    }
    const parsed = schema.safeParse(parsedValue);
    if (!parsed.success) throw new MediaOperationError("partial_init");
    return parsed.data;
  }

  private decode(row: OperationRow): OperationRecord {
    const operationId = text.safeParse(row.operation_id);
    const requestId = text.safeParse(row.request_id);
    const actor = text.safeParse(row.actor_user_id);
    const coordinates = mediaOperationCoordinatesSchema.safeParse({
      namespace: row.team_id,
      owner: row.installation_id,
    });
    if (!operationId.success || !requestId.success || !actor.success)
      throw new MediaOperationError("partial_init");
    if (
      !coordinates.success ||
      !mediaOperationStateSchema.safeParse(row.state).success
    )
      throw new MediaOperationError("partial_init");
    return Object.freeze({
      operationId: operationId.data,
      requestId: requestId.data,
      actorUserId: actor.data,
      namespace: coordinates.data.namespace,
      owner: coordinates.data.owner,
      fingerprint: row.fingerprint,
      input: decodeStoredRequest(row.input, this.catalogue()),
      state: row.state,
      providerDispatched: row.dispatched_at !== null,
      leaseId: row.lease_id,
      leaseExpiresAt: row.lease_expires_at,
      estimatedCostMilliunits: row.estimated_cost_milliunits,
      image:
        row.image === null
          ? null
          : this.decodeJson(row.image, mediaImageSchema),
      output:
        row.output === null ? null : this.decodeJson(row.output, outputSchema),
      writeReceipt: row.write_receipt,
      localRefusal: row.local_refusal,
      result:
        row.result === null
          ? null
          : this.decodeJson(row.result, mediaOperationResultSchema),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }

  private project(record: OperationRecord): MediaOperationProjection {
    const failure = this.ctx.storage.sql
      .exec("SELECT code FROM hub_media_spent_failure WHERE singleton=1")
      .toArray()[0];
    const spentFailure =
      failure === undefined
        ? null
        : z
            .strictObject({
              code: z.literal("output_format_mismatch"),
            })
            .parse(failure).code;
    const failureRow = this.ctx.storage.sql
      .exec(
        "SELECT failure_json FROM hub_media_provider_failure WHERE singleton=1",
      )
      .toArray()[0];
    const providerFailure =
      failureRow === undefined
        ? null
        : this.decodeJson(
            z
              .strictObject({ failure_json: z.string().max(1024) })
              .parse(failureRow).failure_json,
            providerFailureSchema,
          );
    return Object.freeze({
      operationId: record.operationId,
      requestId: record.requestId,
      namespace: record.namespace,
      owner: record.owner,
      state: record.state,
      providerDispatched: record.providerDispatched,
      delivery:
        record.state === "generating" && this.delivered.read() !== null
          ? "bringing-home"
          : undefined,
      spentFailure,
      providerFailure,
      localRefusal: record.localRefusal,
      estimatedCostMilliunits: record.estimatedCostMilliunits,
      image: record.image,
      result: record.result,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
  }

  private readRecord(): OperationRecord | null {
    if (this.erased || (!this.initialized && !this.hasSchema())) return null;
    this.ensureSchema();
    const row = this.ctx.storage.sql
      .exec("SELECT * FROM hub_media_operation WHERE singleton=1")
      .toArray()[0];
    if (row === undefined) return null;
    const parsed = operationRowSchema.safeParse(row);
    if (!parsed.success)
      throw new MediaOperationError("partial_init", { cause: parsed.error });
    return this.decode(parsed.data);
  }

  /** Read the safe persisted operation projection, or null before admission or after erasure. */
  public read(): MediaOperationProjection | null {
    const record = this.readRecord();
    return record === null ? null : this.project(record);
  }

  /** Shared lifecycle fence, set synchronously before erasure can suspend. */
  public isErased(): boolean {
    return this.erased;
  }

  /**
   * A settled operation's retained output and recipe, for a host that lets
   * its owner share it publicly. Null before success or for another namespace,
   * so a share can never reach another Team's output. References are never
   * included.
   */
  public async readShare(namespace: string): Promise<MediaShareSource | null> {
    const record = this.readRecord();
    if (
      record?.namespace !== namespace ||
      record.state !== "succeeded" ||
      record.output === null
    )
      return null;
    const savedSha256 = writtenSha256(record);
    if (savedSha256 === null) return null;
    const metadata = record.image?.assembly;
    const generation =
      "assembly" in record.input
        ? metadata?.kind === "video-voice"
          ? metadata.video
          : undefined
        : record.input;
    if (generation === undefined || record.output.format === "mp3") return null;
    const kind = record.output.format === "mp4" ? "video" : "image";
    const file = await this.readRetained(namespace, record.requestId);
    const size = file === null ? null : await mediaSize(file.bytes, kind);
    if (size === null) return null;
    return Object.freeze({
      requestId: record.requestId,
      actorUserId: record.actorUserId,
      outputKey: record.output.key,
      contentType: outputMime(record.output.format),
      bytes: record.output.bytes,
      kind,
      prompt: generation.prompt,
      model: generation.model,
      ...size,
      durationSeconds:
        "assembly" in record.input
          ? (record.image?.assembly?.durationSeconds ?? null)
          : (record.input.durationSeconds ?? null),
      computerId: record.input.computerId,
      savedSha256,
    });
  }

  /**
   * Keep the public copy of a picture whose page hides the prompt, beside its
   * output and erased with it. Repeating replaces it.
   */
  public async retainPublicCopy(
    namespace: string,
    bytes: Uint8Array,
  ): Promise<MediaPublicCopy> {
    const record = this.requireRecord();
    if (record.namespace !== namespace || record.state !== "succeeded")
      throw new MediaOperationError("not_found");
    const key = publicCopyKey(this.erasureOutputKey());
    await this.retaining([key], () =>
      this.env.APP_ARTIFACTS.put(key, bytes, {
        httpMetadata: { contentType: "image/webp" },
      }),
    );
    return { key, bytes: bytes.byteLength };
  }

  /** Check host namespace, request identity and inactivity before erasure. */
  public preflightErasure(
    namespace: string,
    requestId: string,
  ): MediaErasurePreflight {
    if (this.erased) {
      this.assertErasureAddress(requestId);
      return { namespace, requestId, erased: true };
    }
    const record = this.readRecord();
    this.assertScope(namespace, requestId, record);
    if (
      record !== null &&
      ["estimating", "generating", "writing", "charging"].includes(record.state)
    )
      throw new Error("Media operation is still active");
    return { namespace, requestId, erased: false };
  }

  private assertErasureAddress(requestId: string) {
    if (this.ctx.id.name !== `media:${requestId}`)
      throw new Error("Media erasure address mismatch");
  }

  private assertScope(
    namespace: string,
    requestId: string,
    record: OperationRecord | null,
  ) {
    this.assertErasureAddress(requestId);
    const ownerNamespace =
      record?.namespace ?? this.hooks.namespace?.() ?? null;
    if (
      (ownerNamespace !== null && ownerNamespace !== namespace) ||
      (record !== null && record.requestId !== requestId)
    )
      throw new Error("Media erasure scope mismatch");
  }

  /** The stored record even after erasure began, while its tables still exist. */
  private readRecordForErasure(): OperationRecord | null {
    if (!this.hasSchema()) return null;
    this.migrateTerminalRefusal();
    const row = this.ctx.storage.sql
      .exec("SELECT * FROM hub_media_operation WHERE singleton=1")
      .toArray()[0];
    if (row === undefined) return null;
    const parsed = operationRowSchema.safeParse(row);
    if (!parsed.success)
      throw new MediaOperationError("partial_init", { cause: parsed.error });
    return this.decode(parsed.data);
  }

  /**
   * Erase the operation and everything it retained or could still write, even
   * mid-generation. Erasure is marked first, so an attempt still running, or a
   * lease recovered later, can neither transition nor leave output behind: a
   * write that lands after the mark is deleted. The marker is never removed, so
   * a crash cannot resurrect the operation. Safe to repeat until `clear`; a
   * repeat after a partial failure resumes the cleanup.
   */
  public async erase(
    namespace: string,
    requestId: string,
    policy: MediaErasePolicy = "abort-active",
  ): Promise<MediaErasure> {
    const record = this.readRecordForErasure();
    this.assertScope(namespace, requestId, record);
    if (!this.erased) {
      if (
        policy === "refuse-active" &&
        record !== null &&
        activeStates.includes(record.state)
      )
        throw new Error("Media operation is still active");
      // Synchronously, before any await: nothing in this object transitions again.
      this.erased = true;
    }
    if (!(await this.ctx.storage.isErased()))
      await this.ctx.storage.markErased(erasureMarker(record));
    const marker = (await this.ctx.storage.readErasureMarker()) ?? {
      destinationPath: null,
      writtenSha256: null,
      abandonedGeneration: false,
    };
    // The immutable output key is owned by this DO identity; background
    // reference copies hold the person's private inputs.
    const keys = [
      this.erasureOutputKey(),
      publicCopyKey(this.erasureOutputKey()),
      ...(record === null ? [] : referenceKeys(record)),
      ...this.lateDeletes,
    ];
    await Promise.all(keys.map((key) => this.env.APP_ARTIFACTS.delete(key)));
    this.lateDeletes.clear();
    await this.ctx.storage.deleteAlarm();
    // Never deleteAll: it would remove the marker and its facts.
    dropOwnedSqlTables(this.ctx.storage.sql);
    await this.ctx.storage.deleteKeys(
      (await this.ctx.storage.listKeys()).filter(
        (key) => !key.startsWith("botanical:erased"),
      ),
    );
    return { ...(await this.readErasure()), ...marker };
  }

  /** Read back empty SQL, alarm and retained output with the durable erasure marker. */
  public async readErasure(): Promise<MediaErasureReadback> {
    const keys = await this.ctx.storage.listKeys();
    const tables = ownedSqlTables(this.ctx.storage.sql);
    return {
      clear:
        keys.includes("botanical:erased") &&
        keys.every((key) => key.startsWith("botanical:erased")) &&
        (await this.ctx.storage.isErased()) &&
        tables.length === 0 &&
        // A put still in flight, or a late delete that failed, is not clear yet.
        this.retainsInFlight === 0 &&
        this.lateDeletes.size === 0 &&
        (await this.ctx.storage.getAlarm()) === null &&
        (await this.readArtifact(() =>
          this.env.APP_ARTIFACTS.head(this.erasureOutputKey()),
        )) === null &&
        (await this.readArtifact(() =>
          this.env.APP_ARTIFACTS.head(publicCopyKey(this.erasureOutputKey())),
        )) === null,
    };
  }

  /**
   * Run a write to the artifacts bucket. If erasure began while it was in
   * flight, delete what landed and refuse; a failed delete is remembered so
   * `erase` reports not-clear and a repeat retries it.
   */
  private async retaining<T>(
    keys: readonly string[],
    write: () => Promise<T>,
  ): Promise<T> {
    this.retainsInFlight += 1;
    try {
      const written = await write();
      if (this.erased) {
        for (const key of keys) this.lateDeletes.add(key);
        await Promise.all(
          keys.map((key) => this.env.APP_ARTIFACTS.delete(key)),
        );
        for (const key of keys) this.lateDeletes.delete(key);
        throw new MediaOperationError("not_found");
      }
      return written;
    } finally {
      this.retainsInFlight -= 1;
    }
  }

  private readArtifact<T>(
    read: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return answerWithin({ service: "Media storage", ms: 30_000, signal }, read);
  }

  private async retainedOutput(record: OperationRecord) {
    if (record.state === "interrupted") return null;
    if (record.output !== null)
      return {
        key: record.output.key,
        bytes: record.output.bytes,
        format: record.output.format,
        version: record.output.version,
      };
    // A crash after the R2 write and before its record leaves exact bytes
    // nothing points to; find them by the key this operation owns.
    const head = await this.readArtifact(() =>
      this.env.APP_ARTIFACTS.head(`media-output/v1/${record.operationId}`),
    );
    if (this.erased || this.readRecord()?.state === "interrupted") return null;
    if (head === null) return null;
    return {
      key: head.key,
      bytes: head.size,
      format: retainedFormatSchema.parse(head.httpMetadata?.contentType),
      version: head.version,
    };
  }

  /** Stop authority and the unsent fence are decided by the operation's own facts. */
  public async stop(
    input: Readonly<{
      /** Host-admitted Team namespace. */
      namespace: string;
      /** Original caller request identity. */
      requestId: string;
      /** Current person or delegated host actor. */
      actorId: string;
      /** Host-admitted App owner. */
      owner: string;
      /** Host-admitted destination Computer. */
      computerId: string;
      /** True only after the host's live Team-management check. */
      mayManage: boolean;
    }>,
  ): Promise<
    | Readonly<{
        /** No stop or monetary mutation was allowed. */
        kind: "denied";
        /** Wrong App/Computer, or a person without stop authority. */
        reason: "scope" | "actor";
      }>
    | Readonly<{
        /** Unsent work is durably fenced against a later dispatch. */
        kind: "unsent";
      }>
    | Readonly<{
        /** Existing provider work or output remains recoverable. */
        kind: "retained";
        /** Fresh lifecycle facts from the stop decision. */
        operation: MediaOperationProjection;
      }>
  > {
    const record = this.readRecord();
    this.assertScope(input.namespace, input.requestId, record);
    if (
      record !== null &&
      (record.owner !== input.owner ||
        record.input.computerId !== input.computerId)
    )
      return { kind: "denied", reason: "scope" };
    if (
      record !== null &&
      record.actorUserId !== input.actorId &&
      !input.mayManage
    )
      return { kind: "denied", reason: "actor" };
    if (
      record === null ||
      ["admitted", "estimating"].includes(record.state) ||
      (record.state === "generating" &&
        !record.providerDispatched &&
        "model" in record.input &&
        getMediaModel(record.input.model, this.catalogue())?.kind === "video")
    ) {
      await this.erase(input.namespace, input.requestId);
      return { kind: "unsent" };
    }
    return { kind: "retained", operation: this.project(record) };
  }

  /** List retained metadata; terminal failure never exposes output. Null once erased. */
  public async retained(
    namespace: string,
    requestId: string,
  ): Promise<MediaRetained | null> {
    const record = this.readRecord();
    if (record !== null && record.namespace !== namespace) return null;
    this.assertScope(namespace, requestId, record);
    if (record === null) return null;
    const output = await this.retainedOutput(record);
    if (this.erased) return null;
    const videoBilling =
      record.image?.videoBilling ??
      (output === null ? undefined : this.delivered.read()?.videoBilling);
    return Object.freeze({
      requestId: record.requestId,
      state: record.state,
      costMilliunits:
        record.result?.costMilliunits ?? record.estimatedCostMilliunits,
      destinationPath: record.input.path,
      computerId: record.input.computerId,
      owner: record.owner,
      generation:
        "assembly" in record.input
          ? null
          : {
              model: record.input.model,
              prompt: record.input.prompt,
              width: record.input.width,
              height: record.input.height,
              durationSeconds: record.input.durationSeconds,
              ...(record.input.references?.some(
                (reference) => reference.role === "guide-video",
              ) && { guideVideo: true as const }),
              voice: voiceRefSchema.safeParse(record.input.voice).success
                ? record.input.voice
                : undefined,
            },
      assembly: record.image?.assembly ?? null,
      output:
        output === null
          ? null
          : Object.freeze({
              bytes: output.bytes,
              format: output.format,
              contentType: outputMime(output.format),
              ...(videoBilling !== undefined && { videoBilling }),
            }),
    });
  }

  /**
   * Read back the exact retained provider bytes, before any provenance, so a
   * host can re-save a result whose destination write was lost. Null when
   * erased, terminally failed or nothing was retained.
   */
  public async readRetained(
    namespace: string,
    requestId: string,
  ): Promise<MediaRetainedBytes | null> {
    const record = this.readRecord();
    if (record !== null && record.namespace !== namespace) return null;
    this.assertScope(namespace, requestId, record);
    if (record === null || record.state === "interrupted") return null;
    const output = await this.retainedOutput(record);
    if (output === null) return null;
    const object = await this.readArtifact(() =>
      this.env.APP_ARTIFACTS.get(output.key),
    );
    if (object?.version !== output.version || object.size !== output.bytes)
      throw new MediaOperationError("partial_init");
    const bytes = new Uint8Array(
      await this.readArtifact(() => object.arrayBuffer()),
    );
    // Erasure may have begun while the object was read.
    if (this.erased) throw new MediaOperationError("not_found");
    if (this.readRecord()?.state === "interrupted") return null;
    return { bytes, format: output.format };
  }

  private erasureOutputKey() {
    const name = this.ctx.id.name;
    if (name === undefined)
      throw new Error("Media operation identity unavailable");
    return `media-output/v1/${name}`;
  }

  private requireRecord(): OperationRecord {
    const record = this.readRecord();
    if (record === null) throw new MediaOperationError("not_found");
    return record;
  }

  private update(
    input: Readonly<{
      expectedState: MediaOperationState;
      expectedLeaseId: string | null;
      /** Current durable lifecycle state. */
      state: MediaOperationState;
      /** Exclusive generation or save lease identifier. */
      leaseId: string | null;
      /** Lease expiry in milliseconds since the epoch. */
      leaseExpiresAt: number | null;
      /** Pinned host price or unmetered quote. */
      estimatedCostMilliunits: number | null;
      /** Retained or saved image size and encoding. */
      image: MediaImage | null;
      /** Exact retained provider output. */
      output: MediaOutput | null;
      writeReceipt: string | null;
      /** Settled generation receipt. */
      result: MediaOperationResult | null;
      allowExpired?: boolean;
    }>,
  ): OperationRecord {
    const timestamp = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE hub_media_operation SET state=?,lease_id=?,lease_expires_at=?,estimated_cost_milliunits=?,image=?,output=?,write_receipt=?,result=?,updated_at=? WHERE singleton=1 AND state=? AND lease_id IS ? AND (lease_id IS NULL OR ?=1 OR lease_expires_at>?)`,
      input.state,
      input.leaseId,
      input.leaseExpiresAt,
      input.estimatedCostMilliunits,
      input.image === null ? null : JSON.stringify(input.image),
      input.output === null ? null : JSON.stringify(input.output),
      input.writeReceipt,
      input.result === null ? null : JSON.stringify(input.result),
      timestamp,
      input.expectedState,
      input.expectedLeaseId,
      input.allowExpired === true ? 1 : 0,
      timestamp,
    );
    const changed = z
      .object({ changes: z.number().int().nonnegative() })
      .parse(
        this.ctx.storage.sql.exec("SELECT changes() AS changes").toArray()[0],
      ).changes;
    if (changed !== 1) throw new MediaOperationError("lease_lost");
    const updated = this.readRecord();
    if (updated === null) throw new MediaOperationError("partial_init");
    return updated;
  }

  private transition(
    leaseId: string,
    expectedState: MediaOperationState,
    state: MediaOperationState,
    values: Readonly<{
      /** Pinned host price or unmetered quote. */
      estimatedCostMilliunits: number | null;
      /** Retained or saved image size and encoding. */
      image: MediaImage | null;
      /** Exact retained provider output. */
      output: MediaOutput | null;
      writeReceipt: string | null;
      /** Settled generation receipt. */
      result: MediaOperationResult | null;
    }>,
  ): MediaOperationProjection {
    return this.ctx.storage.transactionSync(() => {
      const record = this.requireRecord();
      if (record.state !== expectedState || record.leaseId !== leaseId)
        throw new MediaOperationError("lease_lost");
      return this.project(
        this.update({
          expectedState,
          expectedLeaseId: leaseId,
          state,
          leaseId,
          leaseExpiresAt: Date.now() + this.leaseMs,
          ...values,
        }),
      );
    });
  }

  /**
   * Capture immutable host identity and input, replaying exact requests and
   * refusing changed input. `pending` says the same request is still being
   * worked on, so its caller has nothing to do yet.
   */
  public admit(
    actorUserId: string,
    coordinatesInput: MediaOperationCoordinates,
    requestId: string,
    input: MediaOperationRequest,
  ): MediaOperationDecision | MediaOperationErased {
    const actor = text.safeParse(actorUserId);
    const coordinates =
      mediaOperationCoordinatesSchema.safeParse(coordinatesInput);
    const requestIdentifier = text.safeParse(requestId);
    if (!actor.success || !coordinates.success)
      throw new MediaOperationError("invalid_input");
    if (!requestIdentifier.success)
      throw new MediaOperationError("invalid_input");
    // A stop erased this request for good; the caller must start a new one.
    if (this.erased) return { kind: "erased" };
    const requestFingerprint = fingerprint(input);
    return this.ctx.storage.transactionSync(() => {
      this.ensureSchema();
      const prior = this.readRecord();
      if (prior !== null) {
        if (
          prior.requestId !== requestIdentifier.data ||
          prior.actorUserId !== actor.data ||
          prior.namespace !== coordinates.data.namespace ||
          prior.owner !== coordinates.data.owner ||
          prior.fingerprint !== requestFingerprint
        )
          return {
            kind: "conflict",
            operation: this.project(prior),
          };
        return {
          kind: leaseHeld(prior, Date.now()) ? "pending" : "replayed",
          operation: this.project(prior),
        };
      }
      const namespace = this.hooks.namespace?.() ?? null;
      if (namespace !== null && namespace !== coordinates.data.namespace)
        throw new MediaOperationError("conflict");
      const operationId = text.parse(this.ctx.id.name);
      const timestamp = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT INTO hub_media_operation (singleton,operation_id,request_id,actor_user_id,team_id,installation_id,fingerprint,input,state,lease_id,lease_expires_at,estimated_cost_milliunits,image,output,write_receipt,result,created_at,updated_at) VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        operationId,
        requestIdentifier.data,
        actor.data,
        coordinates.data.namespace,
        coordinates.data.owner,
        requestFingerprint,
        JSON.stringify(input),
        "admitted",
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        timestamp,
        timestamp,
      );
      const admitted = this.requireRecord();
      return {
        kind: "admitted",
        operation: this.project(admitted),
      };
    });
  }

  /** Claim a safe dispatch or save lease, recovering retained output without redispatching inference. */
  public async claim(): Promise<MediaOperationDecision> {
    const observed = this.requireRecord();
    // Polling never owns receiver attempts or turns a recoverable pickup into
    // generation failure/zero settlement, even after the old media lease expires.
    if (observed.state === "generating" && this.delivered.read() !== null)
      return { kind: "pending", operation: this.project(observed) };
    // R2 may have committed the exact output before SQL recorded its receipt.
    // Inspect it only after generation's lease expires; never redispatch generation.
    const retained =
      observed.state === "generating" &&
      observed.leaseExpiresAt !== null &&
      observed.leaseExpiresAt <= Date.now()
        ? await this.readArtifact(() =>
            this.env.APP_ARTIFACTS.head(
              `media-output/v1/${observed.operationId}`,
            ),
          )
        : undefined;
    return this.ctx.storage.transactionSync(() => {
      const record = this.requireRecord();
      if (record.state === "succeeded" || record.state === "interrupted")
        return {
          kind: record.state,
          operation: this.project(record),
        };
      if (record.state === "written")
        return {
          kind: "succeeded",
          operation: this.project(record),
        };
      // Another claimant or the original worker may have committed while R2 was read.
      if (
        record.state !== observed.state ||
        record.leaseId !== observed.leaseId
      )
        return {
          kind: "pending",
          operation: this.project(record),
        };
      const timestamp = Date.now();
      if (leaseHeld(record, timestamp))
        return {
          kind: "pending",
          operation: this.project(record),
        };

      let output = record.output;
      if (record.state === "generating" && retained != null) {
        output = outputSchema.parse({
          key: retained.key,
          version: retained.version,
          bytes: retained.size,
          format: retainedFormatSchema.parse(
            retained.httpMetadata?.contentType,
          ),
        });
      }
      if (
        (record.state === "writing" || record.state === "generating") &&
        output !== null
      ) {
        if ("assembly" in record.input && record.image === null)
          throw new MediaOperationError("partial_init");
        const leaseId = ids.lease.generate();
        const claimed = this.update({
          expectedState: record.state,
          expectedLeaseId: record.leaseId,
          allowExpired: true,
          state: "writing",
          leaseId,
          leaseExpiresAt: timestamp + this.leaseMs,
          estimatedCostMilliunits: record.estimatedCostMilliunits,
          image:
            record.image ??
            mediaImageSchema.parse({
              bytes: output.bytes,
              format: output.format,
            }),
          output,
          // A write may have landed before the worker died; the retry writes the same bytes.
          writeReceipt: record.writeReceipt,
          result: null,
        });
        return {
          kind: "claimed",
          operation: this.project(claimed),
          leaseId,
        };
      }
      if (record.state === "charging") {
        const leaseId = ids.lease.generate();
        const claimed = this.update({
          expectedState: record.state,
          expectedLeaseId: record.leaseId,
          allowExpired: true,
          state: "charging",
          leaseId,
          leaseExpiresAt: timestamp + this.leaseMs,
          estimatedCostMilliunits: record.estimatedCostMilliunits,
          image: record.image,
          output: record.output,
          writeReceipt: record.writeReceipt,
          result: null,
        });
        return {
          kind: "claimed",
          operation: this.project(claimed),
          leaseId,
        };
      }
      if (record.state === "admitted" || record.state === "estimating") {
        const leaseId = ids.lease.generate();
        const claimed = this.update({
          expectedState: record.state,
          expectedLeaseId: record.leaseId,
          allowExpired: true,
          state: "estimating",
          leaseId,
          leaseExpiresAt: timestamp + this.leaseMs,
          estimatedCostMilliunits: null,
          image: null,
          output: null,
          writeReceipt: null,
          result: null,
        });
        return {
          kind: "claimed",
          operation: this.project(claimed),
          leaseId,
        };
      }
      const interrupted = this.update({
        expectedState: record.state,
        expectedLeaseId: record.leaseId,
        allowExpired: true,
        state: "interrupted",
        leaseId: null,
        leaseExpiresAt: null,
        estimatedCostMilliunits: record.estimatedCostMilliunits,
        image: record.image,
        output: record.output,
        writeReceipt: record.writeReceipt,
        result: null,
      });
      return {
        kind: "interrupted",
        operation: this.project(interrupted),
      };
    });
  }

  /** Pin the admitted price and begin the generation lease. */
  public recordEstimate(leaseId: string, costMilliunits: number) {
    if (!Number.isSafeInteger(costMilliunits) || costMilliunits < 0)
      throw new MediaOperationError("invalid_input");
    return this.transition(leaseId, "estimating", "generating", {
      estimatedCostMilliunits: costMilliunits,
      image: null,
      output: null,
      writeReceipt: null,
      result: null,
    });
  }

  /**
   * Hand a long (video) generation to this owner's alarm. The caller's request
   * returns at once; the alarm dispatches the provider exactly once, retains
   * the output, and releases the lease so a later retry saves and charges it.
   */
  public async dispatchInBackground(
    leaseId: string,
    references: readonly MediaReferenceBytes[],
    audioReferences: readonly MediaAudioReferenceBytes[],
    settings: MediaGenerationSettings,
  ): Promise<MediaOperationProjection> {
    const record = this.requireRecord();
    if ("assembly" in record.input)
      throw new MediaOperationError("invalid_input");
    if (record.state !== "generating" || record.leaseId !== leaseId)
      throw new MediaOperationError("lease_lost");
    const prepared = validateMediaGenerationSettings(
      mediaSettingsInput(settings),
      this.catalogue(),
    );
    if (
      prepared.model !== record.input.model ||
      prepared.prompt !== record.input.prompt
    )
      throw new MediaOperationError("invalid_input");
    await this.retaining(referenceKeys(record), async () => {
      for (const [index, reference] of references.entries()) {
        await this.env.APP_ARTIFACTS.put(
          referenceKey(record.operationId, index),
          reference.bytes,
          {
            customMetadata: {
              format: reference.format,
              width: String(reference.width),
              height: String(reference.height),
              ...(reference.format === "mp4" && {
                durationSeconds: String(reference.durationSeconds),
              }),
            },
          },
        );
      }
      for (const [index, clip] of audioReferences.entries()) {
        await this.env.APP_ARTIFACTS.put(
          audioReferenceKey(record.operationId, index),
          clip.bytes,
          {
            customMetadata: {
              mimeType: clip.mimeType,
              durationSeconds: String(clip.durationSeconds),
            },
          },
        );
      }
    });
    const timestamp = Date.now();
    this.ctx.storage.transactionSync(() => {
      // Retaining references suspends; erasure or recovery may have won meanwhile.
      const current = this.requireRecord();
      if (current.state !== "generating" || current.leaseId !== leaseId)
        throw new MediaOperationError("lease_lost");
      this.ctx.storage.sql.exec(
        mediaOperationOwnerSchema.createHubMediaPrepared,
      );
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO hub_media_prepared (singleton,settings) VALUES (1,?)",
        JSON.stringify(prepared),
      );
      this.ctx.storage.sql.exec(
        "UPDATE hub_media_operation SET background=1, lease_expires_at=?, updated_at=? WHERE singleton=1 AND state='generating' AND lease_id=?",
        timestamp + this.backgroundLeaseMs,
        timestamp,
        leaseId,
      );
    });
    await this.ctx.storage.setAlarm(timestamp);
    return this.project(this.requireRecord());
  }

  /** Local background obligation; terminal operations never retain a native wake. */
  public async nextBackgroundWake(): Promise<number | null> {
    if (this.erased) return null;
    this.ensureSchema();
    const raw = this.ctx.storage.sql
      .exec("SELECT * FROM hub_media_operation WHERE singleton=1")
      .toArray()[0];
    if (raw === undefined) return null;
    const parsed = operationRowSchema.safeParse(raw);
    if (!parsed.success)
      throw new MediaOperationError("partial_init", { cause: parsed.error });
    const row = parsed.data;
    if (this.delivered.read() !== null) return this.delivered.due();
    return row.state === "generating" &&
      row.background === 1 &&
      row.lease_id !== null
      ? // Admission already poked the initial alarm. A remaining generation
        // needs a recovery turn even if interrupting the dispatch failed.
        Date.now() + 1_000
      : null;
  }

  /** Run a background generation once; a retried alarm never redispatches. */
  public async alarm(): Promise<void> {
    if (this.erased) return;
    this.ensureSchema();
    const raw = this.ctx.storage.sql
      .exec("SELECT * FROM hub_media_operation WHERE singleton=1")
      .toArray()[0];
    if (raw === undefined) return;
    const parsed = operationRowSchema.safeParse(raw);
    if (!parsed.success)
      throw new MediaOperationError("partial_init", { cause: parsed.error });
    const row = parsed.data;
    if (this.delivered.read() !== null) {
      await this.delivered.tick();
      return;
    }
    if (row.state !== "generating" || row.background !== 1) return;
    const record = this.decode(row);
    if ("assembly" in record.input)
      throw new MediaOperationError("invalid_input");
    const leaseId = record.leaseId;
    if (leaseId === null) return;
    if (row.dispatched_at !== null) {
      // A previous alarm dispatched and then died: never call the provider
      // again. No output was retained (the state is still generating), so end
      // the operation now rather than leaving every poll pending until the
      // lease lapses.
      reportCatchFailure(
        "media-operation-alarm-retry",
        new Error("Background media alarm died after dispatch"),
      );
      try {
        this.interruptGeneration(leaseId, {
          stage: "provider",
          safetyRefused: false,
          provider: { category: "media_service", failure: "interrupted" },
        });
      } catch (cause) {
        reportCatchFailure("media-operation-interrupt", cause);
        /* A recovery claim already ended this lease. */
      }
      return;
    }
    const provider = this.mediaProvider();
    let output: Awaited<ReturnType<MediaProvider>>;
    try {
      if (provider === undefined) throw new Error("Media host has no provider");
      const references = await Promise.all(
        (record.input.references ?? []).map(async (_reference, index) => {
          const object = await this.readArtifact(() =>
            this.env.APP_ARTIFACTS.get(referenceKey(record.operationId, index)),
          );
          if (object === null)
            throw new Error("Media reference is unavailable");
          const metadata = referenceMetadataSchema.parse(object.customMetadata);
          const bytes = new Uint8Array(
            await this.readArtifact(() => object.arrayBuffer()),
          );
          if (metadata.format === "mp4") {
            if (metadata.durationSeconds === undefined)
              throw new MediaOperationError("invalid_input");
            const guide = {
              ...metadata,
              format: "mp4" as const,
              durationSeconds: metadata.durationSeconds,
              bytes,
            };
            assertGuideVideoReference(guide);
            return guide;
          }
          return { ...metadata, format: metadata.format, bytes };
        }),
      );
      const audioReferences = await Promise.all(
        (record.input.audioReferences ?? []).map(async (_reference, index) => {
          const object = await this.readArtifact(() =>
            this.env.APP_ARTIFACTS.get(
              audioReferenceKey(record.operationId, index),
            ),
          );
          if (object === null)
            throw new Error("Media audio reference is unavailable");
          const metadata = audioReferenceMetadataSchema.parse(
            object.customMetadata,
          );
          return {
            ...metadata,
            bytes: new Uint8Array(
              await this.readArtifact(() => object.arrayBuffer()),
            ),
          };
        }),
      );
      // Provider inputs were authorized and captured before durable dispatch.
      // The original request retains the opaque voice for replay identity.
      const prepared = z
        .strictObject({ settings: z.string() })
        .parse(
          this.ctx.storage.sql
            .exec("SELECT settings FROM hub_media_prepared WHERE singleton=1")
            .toArray()[0],
        );
      const settings = validateMediaGenerationSettings(
        this.decodeJson(prepared.settings, mediaGenerationSettingsSchema),
        this.catalogue(),
      );
      if (getMediaModel(settings.model, this.catalogue())?.kind === "video")
        await this.delivered.prepare();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const timeout = new MediaExecutionError("provider", {
            cause: new Error("Background media provider timed out"),
            provider: {
              category: "TimeoutError",
              code: null,
              reason: "timeout",
            },
          });
          controller.abort(timeout);
          reject(timeout);
        }, backgroundProviderTimeoutMs);
      });
      try {
        // Preparation may suspend. A stop fences the send at the last synchronous boundary.
        const current = this.requireRecord();
        if (current.state !== "generating" || current.leaseId !== leaseId)
          throw new MediaOperationError("lease_lost");
        this.ctx.storage.sql.exec(
          "UPDATE hub_media_operation SET dispatched_at=? WHERE singleton=1",
          Date.now(),
        );
        output = await Promise.race([
          provider(
            settings,
            references,
            controller.signal,
            record.input.outputFormat,
            audioReferences,
            settings.references?.some(
              (reference) => reference.role === "guide-video",
            )
              ? { executionId: record.operationId }
              : undefined,
          ),
          timedOut,
        ]);
      } finally {
        clearTimeout(timer);
      }
    } catch (cause) {
      reportCatchFailure("media-operation-provider", cause);
      // Nothing was delivered; the next retry sees interrupted and releases
      // the billing hold at zero units.
      try {
        this.interruptGeneration(
          leaseId,
          cause instanceof MediaExecutionError &&
            (cause.stage === "provider" || cause.stage === "normalization")
            ? {
                stage: cause.stage,
                outputCode: cause.outputCode,
                safetyRefused: cause instanceof MediaSafetyFilterRefusal,
                inputRefused: cause.inputRefused,
                provider: cause.provider,
              }
            : undefined,
        );
      } catch (cause) {
        reportCatchFailure("media-operation-interrupt", cause);
        /* A recovery claim already ended this lease. */
      }
      return;
    }
    if ("url" in output) {
      const current = this.requireRecord();
      if (current.state !== "generating" || current.leaseId !== leaseId) return;
      this.delivered.keep(deliveredVideoSchema.parse(output));
      await this.delivered.tick();
      return;
    }
    try {
      await this.recordGenerated(leaseId, output.bytes, output.format);
    } catch (cause) {
      // The provider answered but its output could not be kept. Log which
      // call failed and record the cause: an alarm that throws here is
      // retried and later reads as an unexplained interruption.
      reportCatchFailure("media-operation-retain", cause, {
        step: this.retentionStep,
      });
      try {
        this.interruptGeneration(leaseId, {
          stage: "provider",
          safetyRefused: false,
          provider: { category: "media_service", failure: "not_saved" },
        });
      } catch (interruptCause) {
        reportCatchFailure("media-operation-interrupt", interruptCause);
      }
      return;
    }
    await Promise.all([
      ...(record.input.references ?? []).map((_reference, index) =>
        this.env.APP_ARTIFACTS.delete(referenceKey(record.operationId, index)),
      ),
      ...(record.input.audioReferences ?? []).map((_reference, index) =>
        this.env.APP_ARTIFACTS.delete(
          audioReferenceKey(record.operationId, index),
        ),
      ),
    ]).catch((cause: unknown) => {
      reportCatchFailure("media-reference-cleanup", cause);
    });
    // Release the lease: the next retry of this request claims the save.
    this.ctx.storage.sql.exec(
      "UPDATE hub_media_operation SET lease_id=NULL, lease_expires_at=NULL WHERE singleton=1 AND state='writing' AND lease_id=?",
      leaseId,
    );
  }

  /** One Watchdog-reserved pickup; this path has no generation capability. */
  private async finishDelivered(
    signal: AbortSignal,
  ): Promise<WatchdogExecutionDecision> {
    const record = this.requireRecord();
    if (
      record.state === "writing" ||
      record.state === "charging" ||
      record.state === "succeeded"
    )
      return { kind: "completed" };
    if (record.state !== "generating") return { kind: "cancelled" };
    const leaseId = ids.lease.generate();
    this.ctx.storage.transactionSync(() => {
      this.update({
        expectedState: "generating",
        expectedLeaseId: record.leaseId,
        allowExpired: true,
        state: "generating",
        leaseId,
        leaseExpiresAt: Date.now() + this.backgroundLeaseMs,
        estimatedCostMilliunits: record.estimatedCostMilliunits,
        image: null,
        output: null,
        writeReceipt: null,
        result: null,
      });
    });
    let step: "download" | "store" = "store";
    try {
      const result = this.delivered.read();
      if (result === null) return { kind: "cancelled" };
      const record = this.requireRecord();
      const key = "media-output/v1/" + record.operationId;
      const kept = await this.readArtifact(
        () => this.env.APP_ARTIFACTS.head(key),
        signal,
      );
      signal.throwIfAborted();
      if (kept !== null) {
        if (
          retainedFormatSchema.parse(kept.httpMetadata?.contentType) !== "mp4"
        )
          throw new MediaExecutionError("normalization", {
            outputCode: "VIDEO_RESULT_TYPE",
          });
        this.retentionStep = "commit";
        this.transition(leaseId, "generating", "writing", {
          estimatedCostMilliunits: record.estimatedCostMilliunits,
          image: {
            bytes: kept.size,
            format: "mp4",
            ...(result.videoBilling !== undefined && {
              videoBilling: result.videoBilling,
            }),
          },
          output: {
            key,
            version: kept.version,
            bytes: kept.size,
            format: "mp4",
          },
          writeReceipt: null,
          result: null,
        });
      } else {
        if (Date.now() >= result.receivedAt + deliveredVideoPolicyMs)
          return { kind: "failed", reason: "VIDEO_RESULT_POLICY_LIMIT" };
        step = "download";
        const bytes = await downloadDeliveredVideo(
          result,
          undefined,
          signal,
          result.receivedAt + deliveredVideoPolicyMs,
        );
        signal.throwIfAborted();
        step = "store";
        await this.retainGenerated(
          leaseId,
          bytes,
          result.format,
          undefined,
          signal,
          result.videoBilling,
        );
      }
      signal.throwIfAborted();
      this.ctx.storage.sql.exec(
        "UPDATE hub_media_operation SET lease_id=NULL,lease_expires_at=NULL WHERE singleton=1 AND state='writing' AND lease_id=?",
        leaseId,
      );
      await Promise.all(
        referenceKeys(this.requireRecord()).map((key) =>
          this.env.APP_ARTIFACTS.delete(key),
        ),
      ).catch((cause: unknown) => {
        reportCatchFailure("media-reference-cleanup", cause);
      });
      return { kind: "completed" };
    } catch (cause) {
      if (signal.aborted || this.erased) return { kind: "cancelled" };
      const current = this.requireRecord();
      if (current.state !== "generating" || current.leaseId !== leaseId)
        return { kind: "cancelled" };
      const error =
        cause instanceof MediaExecutionError
          ? cause
          : new MediaExecutionError("normalization", {
              cause,
              outputCode:
                step === "download"
                  ? "VIDEO_RESULT_DOWNLOAD"
                  : this.retentionStep === "commit"
                    ? "VIDEO_RESULT_COMMIT"
                    : "VIDEO_RESULT_STORE",
            });
      reportCatchFailure("media-delivered-video", error, {
        step: error.outputCode ?? "VIDEO_RESULT_DOWNLOAD",
      });
      const code = error.outputCode ?? "VIDEO_RESULT_DOWNLOAD";
      const delivered = this.delivered.read();
      if (
        delivered !== null &&
        Date.now() >= delivered.receivedAt + deliveredVideoPolicyMs
      )
        return { kind: "failed", reason: "VIDEO_RESULT_POLICY_LIMIT" };
      if (code === "VIDEO_RESULT_ADDRESS_UNAVAILABLE")
        return this.delivered.unavailable();
      return { kind: "retry" };
    }
  }

  /** An aborted in-flight provider call is terminal for this request ID. */
  public interruptGeneration(
    leaseId: string,
    failureInput?: NonNullable<MediaOperationProjection["providerFailure"]>,
    localRefusalInput?: string,
  ): MediaOperationProjection {
    const failure = providerFailureSchema.optional().parse(failureInput);
    const localRefusal = z
      .string()
      .min(1)
      .max(512)
      .optional()
      .parse(localRefusalInput);
    const record = this.requireRecord();
    if (record.state !== "generating" || record.leaseId !== leaseId)
      throw new MediaOperationError("lease_lost");
    if (
      localRefusal !== undefined &&
      (!("assembly" in record.input) || failure !== undefined)
    )
      throw new MediaOperationError("invalid_input");
    return this.ctx.storage.transactionSync(() => {
      const interrupted = this.update({
        expectedState: "generating",
        expectedLeaseId: leaseId,
        state: "interrupted",
        leaseId: null,
        leaseExpiresAt: null,
        estimatedCostMilliunits: record.estimatedCostMilliunits,
        image: null,
        output: null,
        writeReceipt: null,
        result: null,
      });
      if (failure !== undefined)
        this.ctx.storage.sql.exec(
          "INSERT INTO hub_media_provider_failure(singleton,failure_json) VALUES(1,?)",
          JSON.stringify(failure),
        );
      if (localRefusal !== undefined)
        this.ctx.storage.sql.exec(
          "UPDATE hub_media_operation SET local_refusal=? WHERE singleton=1",
          localRefusal,
        );
      return this.project(
        localRefusal === undefined
          ? interrupted
          : { ...interrupted, localRefusal },
      );
    });
  }

  /** Retain immutable provider output before making the save state visible. */
  public async recordGenerated(
    leaseId: string,
    bytes: Uint8Array,
    formatInput: string,
    assembly?: MediaAssemblyMetadata,
  ): Promise<MediaRetentionResult> {
    return this.retainGenerated(leaseId, bytes, formatInput, assembly);
  }

  private async retainGenerated(
    leaseId: string,
    bytes: Uint8Array,
    formatInput: string,
    assembly?: MediaAssemblyMetadata,
    signal?: AbortSignal,
    videoBilling?: MediaVideoBilling,
  ): Promise<MediaRetentionResult> {
    signal?.throwIfAborted();
    this.retentionStep = "validate";
    const generated: MediaImage = {
      bytes: bytes.byteLength,
      format: formatInput,
    };
    if (assembly !== undefined) generated.assembly = assembly;
    if (videoBilling !== undefined) generated.videoBilling = videoBilling;
    const image = mediaImageSchema.safeParse(generated);
    if (!image.success) throw new MediaOperationError("invalid_input");
    const record = this.requireRecord();
    if (record.state !== "generating" || record.leaseId !== leaseId)
      throw new MediaOperationError("lease_lost");
    if ("assembly" in record.input) {
      const recipe = record.input.assembly;
      if (
        assembly?.kind !== recipe.kind ||
        image.data.format !== (recipe.kind === "dialogue" ? "mp3" : "mp4")
      )
        throw new MediaOperationError("invalid_input");
      if (
        recipe.kind === "dialogue" &&
        assembly.timings.length !== recipe.sources.length
      )
        throw new MediaOperationError("invalid_input");
    } else if (assembly !== undefined)
      throw new MediaOperationError("invalid_input");
    if (
      record.input.outputFormat !== undefined &&
      image.data.format !== record.input.outputFormat
    ) {
      this.ctx.storage.transactionSync(() => {
        this.update({
          expectedState: "generating",
          expectedLeaseId: leaseId,
          state: "interrupted",
          leaseId: null,
          leaseExpiresAt: null,
          estimatedCostMilliunits: record.estimatedCostMilliunits,
          image: null,
          output: null,
          writeReceipt: null,
          result: null,
        });
        this.ctx.storage.sql.exec(
          "INSERT INTO hub_media_spent_failure(singleton,code) VALUES(1,'output_format_mismatch')",
        );
      });
      return {
        kind: "refused",
        code: "output_format_mismatch",
      } as const;
    }
    // The existing image row owns full recovery facts. Checkpoint them while
    // still generating, before the object put can commit without its acknowledgement.
    if (assembly !== undefined)
      this.transition(leaseId, "generating", "generating", {
        estimatedCostMilliunits: record.estimatedCostMilliunits,
        image: image.data,
        output: null,
        writeReceipt: null,
        result: null,
      });
    const key = `media-output/v1/${record.operationId}`;
    this.retentionStep = "store";
    const stored = await this.retaining([key], () =>
      this.env.APP_ARTIFACTS.put(key, bytes, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: outputMime(image.data.format) },
      }),
    );
    if (
      signal?.aborted &&
      stored !== null &&
      this.readRecord()?.state === "interrupted"
    )
      await this.env.APP_ARTIFACTS.delete(key);
    signal?.throwIfAborted();
    this.retentionStep = "commit";
    const retained =
      stored ??
      (this.delivered.read() === null
        ? null
        : await this.readArtifact(
            () => this.env.APP_ARTIFACTS.head(key),
            signal,
          ));
    signal?.throwIfAborted();
    if (retained === null) throw new MediaOperationError("conflict");
    try {
      return this.transition(leaseId, "generating", "writing", {
        estimatedCostMilliunits: record.estimatedCostMilliunits,
        image: image.data,
        output: {
          key,
          version: retained.version,
          bytes: image.data.bytes,
          format: image.data.format,
        },
        writeReceipt: null,
        result: null,
      });
    } catch (cause) {
      // The object is stored but no state points at it: remove the orphan.
      if (this.delivered.read() === null)
        await this.env.APP_ARTIFACTS.delete(key).catch((failed: unknown) => {
          reportCatchFailure("media-output-orphan-delete", failed);
        });
      throw cause;
    }
  }

  /** Read exact retained bytes under the current save lease. */
  public async readGenerated(leaseId: string): Promise<Uint8Array> {
    const record = this.requireRecord();
    if (
      record.state !== "writing" ||
      record.leaseId !== leaseId ||
      record.output === null
    )
      throw new MediaOperationError("lease_lost");
    const key = record.output.key;
    const object = await this.readArtifact(() =>
      this.env.APP_ARTIFACTS.get(key),
    );
    if (
      object?.version !== record.output.version ||
      object.size !== record.output.bytes
    )
      throw new MediaOperationError("partial_init");
    return new Uint8Array(await this.readArtifact(() => object.arrayBuffer()));
  }

  /** A fixed-path exact-byte save is safe to retry without repeating generation. */
  public releaseWrite(leaseId: string): MediaOperationProjection {
    const record = this.requireRecord();
    if (
      record.state !== "writing" ||
      record.leaseId !== leaseId ||
      record.output === null
    )
      throw new MediaOperationError("lease_lost");
    return this.ctx.storage.transactionSync(() =>
      this.project(
        this.update({
          expectedState: "writing",
          expectedLeaseId: leaseId,
          state: "writing",
          leaseId: null,
          leaseExpiresAt: null,
          estimatedCostMilliunits: record.estimatedCostMilliunits,
          image: record.image,
          output: record.output,
          writeReceipt: record.writeReceipt,
          result: null,
        }),
      ),
    );
  }

  /**
   * Record the digest of the exact bytes about to be written to the
   * destination, before writing them. An erasure then knows which file this
   * operation owns, even if the process dies between the write and its
   * record, and refuses the write once erased.
   */
  public recordWriteIntent(
    leaseId: string,
    sha256: string,
  ): MediaOperationProjection {
    const receipt = `sha256:${sha256}`;
    if (!writeReceiptSchema.safeParse(receipt).success)
      throw new MediaOperationError("invalid_input");
    const record = this.requireRecord();
    if (record.state !== "writing" || record.leaseId !== leaseId)
      throw new MediaOperationError("lease_lost");
    return this.ctx.storage.transactionSync(() =>
      this.project(
        this.update({
          expectedState: "writing",
          expectedLeaseId: leaseId,
          state: "writing",
          leaseId,
          leaseExpiresAt: record.leaseExpiresAt,
          estimatedCostMilliunits: record.estimatedCostMilliunits,
          image: record.image,
          output: record.output,
          writeReceipt: receipt,
          result: null,
        }),
      ),
    );
  }

  // The saved file may contain embedded provenance. Persist its actual size at
  // write acknowledgement; output keeps the original provider bytes for retry.
  /** Record a destination write and move to idempotent settlement. */
  public recordWritten(leaseId: string, receipt: string, written: MediaImage) {
    const image = mediaImageSchema.safeParse(written);
    if (!image.success || !text.safeParse(receipt).success)
      throw new MediaOperationError("invalid_input");
    const record = this.requireRecord();
    if (record.state !== "writing" || record.leaseId !== leaseId)
      throw new MediaOperationError("lease_lost");
    if (image.data.format !== record.image?.format)
      throw new MediaOperationError("conflict");
    return this.transition(leaseId, "writing", "charging", {
      estimatedCostMilliunits: record.estimatedCostMilliunits,
      image: image.data,
      output: record.output,
      writeReceipt: receipt,
      result: null,
    });
  }

  /**
   * Persist a completed Computer write without claiming billing success.
   * A lost receipt may replay the exact retained bytes to the captured path;
   * it never repeats provider generation.
   */
  public recordWrittenWithoutSettlement(
    leaseId: string,
    receipt: string,
    written: MediaImage,
  ) {
    const image = mediaImageSchema.safeParse(written);
    if (!image.success || !text.safeParse(receipt).success)
      throw new MediaOperationError("invalid_input");
    const record = this.requireRecord();
    if (record.state !== "writing" || record.leaseId !== leaseId)
      throw new MediaOperationError("lease_lost");
    if (image.data.format !== record.image?.format)
      throw new MediaOperationError("conflict");
    return this.ctx.storage.transactionSync(() =>
      this.project(
        this.update({
          expectedState: "writing",
          expectedLeaseId: leaseId,
          state: "written",
          leaseId: null,
          leaseExpiresAt: null,
          estimatedCostMilliunits: record.estimatedCostMilliunits,
          image: image.data,
          output: record.output,
          writeReceipt: receipt,
          result: null,
        }),
      ),
    );
  }

  /** Commit the settled receipt after verifying the saved output and admitted price. */
  public recordSucceeded(leaseId: string, resultInput: MediaOperationResult) {
    const result = mediaOperationResultSchema.safeParse(resultInput);
    if (!result.success) throw new MediaOperationError("invalid_input");
    const record = this.requireRecord();
    if (
      record.state !== "charging" ||
      record.leaseId !== leaseId ||
      record.estimatedCostMilliunits === null ||
      record.image === null ||
      record.writeReceipt === null ||
      result.data.generationId !== record.operationId ||
      result.data.bytes !== record.image.bytes ||
      result.data.format !== record.image.format ||
      (record.image.videoBilling === undefined
        ? result.data.costMilliunits !== record.estimatedCostMilliunits
        : result.data.costMilliunits > record.estimatedCostMilliunits)
    )
      throw new MediaOperationError("conflict");
    return this.transition(leaseId, "charging", "succeeded", {
      estimatedCostMilliunits: record.estimatedCostMilliunits,
      image: record.image,
      output: record.output,
      writeReceipt: record.writeReceipt,
      result: result.data,
    });
  }

  /** Release preparation or refused admission so the same request can retry. */
  public releaseEstimate(leaseId: string): MediaOperationProjection {
    const record = this.requireRecord();
    if (record.state !== "estimating" || record.leaseId !== leaseId)
      throw new MediaOperationError("lease_lost");
    return this.ctx.storage.transactionSync(() =>
      this.project(
        this.update({
          expectedState: "estimating",
          expectedLeaseId: leaseId,
          state: "admitted",
          leaseId: null,
          leaseExpiresAt: null,
          estimatedCostMilliunits: null,
          image: null,
          output: null,
          writeReceipt: null,
          result: null,
        }),
      ),
    );
  }
}
