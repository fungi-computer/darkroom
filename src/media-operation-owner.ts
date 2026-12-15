import {
  ownedSqlTables,
  dropOwnedSqlTables,
} from "@fungi.computer/puffball/sql-storage";
import {
  mediaModels,
  mediaRequestedImageFormatSchema,
  type MediaCatalogue,
} from "./model-catalog.js";
import { defineIdFamily } from "@fungi.computer/cairn/id";
import {
  mediaGenerationSettingsSchema,
  mediaSettingsInput,
  validateMediaGenerationSettings,
  type MediaGenerationSettings,
} from "./index.js";
import { z } from "zod";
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
  type MediaFailureStage,
} from "./execution-error.js";
import { backgroundProviderTimeoutMs } from "./media-run-lifetime.js";
import {
  mediaProviderDiagnosticWireSchema,
  type MediaProviderDiagnostic,
} from "@fungi.computer/agar/errors";

const providerFailureSchema = z.strictObject({
  stage: mediaFailureStageSchema.extract(["provider", "normalization"]),
  safetyRefused: z.boolean(),
  provider: mediaProviderDiagnosticWireSchema.optional(),
});

const ids = defineIdFamily({
  family: "hub-media-operation",
  version: 1,
  kinds: { lease: { prefix: "media_lease" } },
});

const text = z.string().min(1).max(256);
const path = z.string().min(1).max(1_024);
const referenceMetadataSchema = z.lazy(() =>
  z.object({
    format: z.enum(["png", "jpeg", "gif", "webp"]),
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
const writeReceiptSchema = z.string().regex(/^sha256:([0-9a-f]{64})$/);
function erasureMarker(record: OperationRecord | null): MediaErasureMarker {
  const receipt = writeReceiptSchema.safeParse(record?.writeReceipt);
  return {
    destinationPath: record?.input.path ?? null,
    writtenSha256: receipt.success
      ? receipt.data.slice("sha256:".length)
      : null,
    abandonedGeneration:
      record !== null && holdOpenStates.includes(record.state),
  };
}

const referenceKeys = (record: OperationRecord) => [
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
export type MediaOperationRequest = MediaGenerationSettings &
  z.output<typeof mediaOperationDestinationSchema>;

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
  leaseId: string | null;
  leaseExpiresAt: number | null;
  estimatedCostMilliunits: number | null;
  image: MediaImage | null;
  output: MediaOutput | null;
  writeReceipt: string | null;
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
  /** Terminal format mismatch after provider execution. */
  spentFailure: "output_format_mismatch" | null;
  /** Safe terminal provider failure; no original cause or provider message. */
  providerFailure: Readonly<{
    /** Provider dispatch or output normalization, not a save failure. */
    stage: Extract<MediaFailureStage, "provider" | "normalization">;
    /** Preserve the model's safety refusal classification on replay. */
    safetyRefused: boolean;
    /** Allowlisted facts only; never the original error message or cause. */
    provider?: MediaProviderDiagnostic | undefined;
  }> | null;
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
  /** Requested width in pixels. */
  width: number;
  /** Requested height in pixels. */
  height: number;
  /** Video length in whole seconds; null for an image. */
  durationSeconds: number | null;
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
  /** The host destination path the generation writes, or may already have written. */
  destinationPath: string;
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
    result: z.string().nullable(),
    created_at: z.number(),
    updated_at: z.number(),
    background: z.number(),
    dispatched_at: z.number().nullable(),
  }),
);
type OperationRow = z.output<typeof operationRowSchema>;

const schemaStatements = [
  `CREATE TABLE hub_media_operation (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    operation_id TEXT NOT NULL UNIQUE,
    request_id TEXT NOT NULL UNIQUE,
    actor_user_id TEXT NOT NULL,
    team_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    input TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('admitted','estimating','generating','writing','charging','written','succeeded','interrupted')),
    lease_id TEXT,
    lease_expires_at INTEGER,
    estimated_cost_milliunits INTEGER,
    image TEXT,
    output TEXT,
    write_receipt TEXT,
    result TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    background INTEGER NOT NULL DEFAULT 0,
    dispatched_at INTEGER
  ) STRICT`,
  "CREATE TABLE hub_media_spent_failure (singleton INTEGER PRIMARY KEY CHECK(singleton=1),code TEXT NOT NULL CHECK(code='output_format_mismatch')) STRICT",
  "CREATE TABLE hub_media_provider_failure (singleton INTEGER PRIMARY KEY CHECK(singleton=1),failure_json TEXT NOT NULL) STRICT",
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
    void ctx.blockConcurrencyWhile(async () => {
      const durablyErased = await ctx.storage.isErased();
      if (durablyErased || this.erased) {
        this.erased = true;
        return;
      }
      this.ensureSchema();
    });
  }

  private ensureSchema(): void {
    if (this.erased) throw new MediaOperationError("not_found");
    if (this.initialized) return;
    const existing = this.ctx.storage.sql
      .exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='hub_media_operation'",
      )
      .toArray()[0];
    if (existing === undefined) {
      for (const statement of schemaStatements)
        this.ctx.storage.sql.exec(statement);
    } else {
      // Pre-launch stores use the current fresh schema or get reset by the host.
      // Missing failure facts are not healed or incrementally migrated here.
      this.ctx.storage.sql.exec(
        "SELECT failure_json FROM hub_media_provider_failure LIMIT 0",
      );
    }
    this.initialized = true;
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
      spentFailure,
      providerFailure,
      estimatedCostMilliunits: record.estimatedCostMilliunits,
      image: record.image,
      result: record.result,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
  }

  private readRecord(): OperationRecord | null {
    if (this.erased) return null;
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
  public readShare(namespace: string): MediaShareSource | null {
    const record = this.readRecord();
    if (
      record?.namespace !== namespace ||
      record.state !== "succeeded" ||
      record.output === null ||
      // Public sharing covers pictures and video; audio has no dimensions to
      // show and no public page yet.
      record.input.width === undefined ||
      record.input.height === undefined
    )
      return null;
    return Object.freeze({
      requestId: record.requestId,
      actorUserId: record.actorUserId,
      outputKey: record.output.key,
      contentType: outputMime(record.output.format),
      bytes: record.output.bytes,
      kind: record.output.format === "mp4" ? "video" : "image",
      prompt: record.input.prompt,
      model: record.input.model,
      width: record.input.width,
      height: record.input.height,
      durationSeconds: record.input.durationSeconds ?? null,
    });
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
    const table = this.ctx.storage.sql
      .exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='hub_media_operation'",
      )
      .toArray()[0];
    if (table === undefined) return null;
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
        (await this.env.APP_ARTIFACTS.head(this.erasureOutputKey())) === null,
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

  private async retainedOutput(record: OperationRecord) {
    if (record.output !== null)
      return {
        key: record.output.key,
        bytes: record.output.bytes,
        format: record.output.format,
        version: record.output.version,
      };
    // A crash after the R2 write and before its record leaves exact bytes
    // nothing points to; find them by the key this operation owns.
    const head = await this.env.APP_ARTIFACTS.head(
      `media-output/v1/${record.operationId}`,
    );
    if (head === null) return null;
    return {
      key: head.key,
      bytes: head.size,
      format: retainedFormatSchema.parse(head.httpMetadata?.contentType),
      version: head.version,
    };
  }

  /** List what this operation retains: its destination path and exact provider output. Null once erased. */
  public async retained(
    namespace: string,
    requestId: string,
  ): Promise<MediaRetained | null> {
    const record = this.readRecord();
    this.assertScope(namespace, requestId, record);
    if (record === null) return null;
    const output = await this.retainedOutput(record);
    return Object.freeze({
      requestId: record.requestId,
      state: record.state,
      destinationPath: record.input.path,
      output:
        output === null
          ? null
          : Object.freeze({
              bytes: output.bytes,
              format: output.format,
              contentType: outputMime(output.format),
            }),
    });
  }

  /**
   * Read back the exact retained provider bytes, before any provenance, so a
   * host can re-save a result whose destination write was lost. Null when
   * erased or nothing was retained.
   */
  public async readRetained(
    namespace: string,
    requestId: string,
  ): Promise<MediaRetainedBytes | null> {
    const record = this.readRecord();
    this.assertScope(namespace, requestId, record);
    if (record === null) return null;
    const output = await this.retainedOutput(record);
    if (output === null) return null;
    const object = await this.env.APP_ARTIFACTS.get(output.key);
    if (object?.version !== output.version || object.size !== output.bytes)
      throw new MediaOperationError("partial_init");
    const bytes = new Uint8Array(await object.arrayBuffer());
    // Erasure may have begun while the object was read.
    if (this.erased) throw new MediaOperationError("not_found");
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

  /** Capture immutable host identity and input, replaying exact requests and refusing changed input. */
  public admit(
    actorUserId: string,
    coordinatesInput: MediaOperationCoordinates,
    requestId: string,
    input: MediaOperationRequest,
  ): MediaOperationDecision {
    const actor = text.safeParse(actorUserId);
    const coordinates =
      mediaOperationCoordinatesSchema.safeParse(coordinatesInput);
    const requestIdentifier = text.safeParse(requestId);
    if (!actor.success || !coordinates.success)
      throw new MediaOperationError("invalid_input");
    if (!requestIdentifier.success)
      throw new MediaOperationError("invalid_input");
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
          kind: "replayed",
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
    // R2 may have committed the exact output before SQL recorded its receipt.
    // Inspect it only after generation's lease expires; never redispatch generation.
    const retained =
      observed.state === "generating" &&
      observed.leaseExpiresAt !== null &&
      observed.leaseExpiresAt <= Date.now()
        ? await this.env.APP_ARTIFACTS.head(
            `media-output/v1/${observed.operationId}`,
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
      if (
        record.leaseId !== null &&
        (record.leaseExpiresAt === null || record.leaseExpiresAt > timestamp)
      )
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
        const leaseId = ids.lease.generate();
        const claimed = this.update({
          expectedState: record.state,
          expectedLeaseId: record.leaseId,
          allowExpired: true,
          state: "writing",
          leaseId,
          leaseExpiresAt: timestamp + this.leaseMs,
          estimatedCostMilliunits: record.estimatedCostMilliunits,
          image: {
            bytes: output.bytes,
            format: output.format,
          },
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
        "CREATE TABLE IF NOT EXISTS hub_media_prepared (singleton INTEGER PRIMARY KEY CHECK(singleton=1), settings TEXT NOT NULL) STRICT",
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
    if (row.state !== "generating" || row.background !== 1) return;
    const record = this.decode(row);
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
    this.ctx.storage.sql.exec(
      "UPDATE hub_media_operation SET dispatched_at=? WHERE singleton=1",
      Date.now(),
    );
    const provider = this.mediaProvider();
    let output: Readonly<{
      bytes: Uint8Array;
      format: string;
    }>;
    try {
      if (provider === undefined) throw new Error("Media host has no provider");
      const references = await Promise.all(
        (record.input.references ?? []).map(async (_reference, index) => {
          const object = await this.env.APP_ARTIFACTS.get(
            referenceKey(record.operationId, index),
          );
          if (object === null)
            throw new Error("Media reference is unavailable");
          const metadata = referenceMetadataSchema.parse(object.customMetadata);
          return {
            ...metadata,
            bytes: new Uint8Array(await object.arrayBuffer()),
          };
        }),
      );
      const audioReferences = await Promise.all(
        (record.input.audioReferences ?? []).map(async (_reference, index) => {
          const object = await this.env.APP_ARTIFACTS.get(
            audioReferenceKey(record.operationId, index),
          );
          if (object === null)
            throw new Error("Media audio reference is unavailable");
          const metadata = audioReferenceMetadataSchema.parse(
            object.customMetadata,
          );
          return {
            ...metadata,
            bytes: new Uint8Array(await object.arrayBuffer()),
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
        output = await Promise.race([
          provider(
            settings,
            references,
            controller.signal,
            record.input.outputFormat,
            audioReferences,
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
                safetyRefused: cause instanceof MediaSafetyFilterRefusal,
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

  /** An aborted in-flight provider call is terminal for this request ID. */
  public interruptGeneration(
    leaseId: string,
    failureInput?: NonNullable<MediaOperationProjection["providerFailure"]>,
  ): MediaOperationProjection {
    const failure = providerFailureSchema.optional().parse(failureInput);
    const record = this.requireRecord();
    if (record.state !== "generating" || record.leaseId !== leaseId)
      throw new MediaOperationError("lease_lost");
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
      return this.project(interrupted);
    });
  }

  /** Retain immutable provider output before making the save state visible. */
  public async recordGenerated(
    leaseId: string,
    bytes: Uint8Array,
    formatInput: string,
  ): Promise<MediaRetentionResult> {
    this.retentionStep = "validate";
    const image = mediaImageSchema.safeParse({
      bytes: bytes.byteLength,
      format: formatInput,
    });
    if (!image.success) throw new MediaOperationError("invalid_input");
    const record = this.requireRecord();
    if (record.state !== "generating" || record.leaseId !== leaseId)
      throw new MediaOperationError("lease_lost");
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
    const key = `media-output/v1/${record.operationId}`;
    this.retentionStep = "store";
    const stored = await this.retaining([key], () =>
      this.env.APP_ARTIFACTS.put(key, bytes, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: outputMime(image.data.format) },
      }),
    );
    this.retentionStep = "commit";
    if (stored === null) throw new MediaOperationError("conflict");
    try {
      return this.transition(leaseId, "generating", "writing", {
        estimatedCostMilliunits: record.estimatedCostMilliunits,
        image: image.data,
        output: {
          key,
          version: stored.version,
          bytes: image.data.bytes,
          format: image.data.format,
        },
        writeReceipt: null,
        result: null,
      });
    } catch (cause) {
      // The object is stored but no state points at it: remove the orphan.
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
    const object = await this.env.APP_ARTIFACTS.get(record.output.key);
    if (
      object?.version !== record.output.version ||
      object.size !== record.output.bytes
    )
      throw new MediaOperationError("partial_init");
    return new Uint8Array(await object.arrayBuffer());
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
      result.data.costMilliunits !== record.estimatedCostMilliunits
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
