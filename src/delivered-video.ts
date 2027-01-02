import { videoBillingSchema } from "./guide-video.js";
import { z } from "zod";
import { resultUrl, GATEWAY_VIDEO_MAX_BYTES, isMp4 } from "./gateway-wire.js";
import {
  MediaExecutionError,
  mediaOutputFailureCodeSchema,
  type MediaOutputFailureCode,
} from "./execution-error.js";
import {
  MediaResponseByteLimit,
  readResponseBytes,
} from "./preview-response.js";
import type { MediaOperationStorage } from "./media-operation-storage.js";
import {
  Watchdog,
  watchdogSqliteRowSchema,
  type WatchdogRuntime,
  type WatchdogExecutionDecision,
} from "@fungi.computer/watchdog";
import * as Schema from "effect/Schema";

/** A completed supplier video, checkpointed before its first download. Never log the URL. */
export const deliveredVideoSchema = z.strictObject({
  /** Private supplier result address; never exposed in progress or diagnostics. */
  url: resultUrl,
  /** The completed video envelope's required output format. */
  format: z.literal("mp4"),
  /** Guided supplier usage is checkpointed with its result before any download. */
  videoBilling: videoBillingSchema.optional(),
});
/** A finished video location, not permission to generate another one. */
export type DeliveredVideo = z.output<typeof deliveredVideoSchema>;
/** Images/audio arrive as bytes; video delivery and normalization are separate steps. */
export type MediaProviderResult =
  | Readonly<{
      /** Already received image or audio bytes. */
      bytes: Uint8Array;
      /** The received bytes' recognized media format. */
      format: string;
    }>
  | DeliveredVideo;

const checkpointSchema = deliveredVideoSchema.extend({
  receivedAt: z.number().int().nonnegative(),
  gone: z.number().int().min(0).max(2),
  lastGoneAt: z.number().int().nonnegative().nullable(),
});

/** Fungi's outer pickup policy, NOT the supplier's retention or signature lifetime. */
export const deliveredVideoPolicyMs = 24 * 60 * 60_000;

/** Private cargo; Watchdog alone owns attempts, pauses and disappearance recovery. */
export class DeliveredVideoCheckpoint {
  private runtime: Promise<WatchdogRuntime> | undefined;
  private prepared: WatchdogRuntime | undefined;
  private executing = false;
  private ticking = false;
  constructor(
    private readonly storage: MediaOperationStorage,
    private readonly finish: (
      signal: AbortSignal,
    ) => Promise<WatchdogExecutionDecision>,
    private readonly failed: (code: MediaOutputFailureCode) => void,
  ) {}
  ensure(): void {
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS hub_media_delivered_video (singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL) STRICT",
    );
  }
  read(): z.output<typeof checkpointSchema> | null {
    const row = this.storage.sql
      .exec(
        "SELECT checkpoint FROM hub_media_delivered_video WHERE singleton=1",
      )
      .toArray()[0];
    return row === undefined
      ? null
      : checkpointSchema.parse(
          JSON.parse(
            z.object({ checkpoint: z.string().max(16_384) }).parse(row)
              .checkpoint,
          ),
        );
  }
  private work(): Promise<WatchdogRuntime> {
    this.runtime ??= Watchdog.make({
      owner: {
        sql: {
          exec: (query, ...values) => {
            const rows = this.storage.sql.exec(query, ...values).toArray();
            const decode = Schema.decodeUnknownSync(watchdogSqliteRowSchema);
            return { toArray: () => rows.map((row) => decode(row)) };
          },
        },
        transactionSync: (body) => this.storage.transactionSync(body),
      },
      isAlive: () => Promise.resolve(this.executing),
      // Fungi's finite retry allowance, NOT a claim about supplier URL expiry.
      retryPolicy: () =>
        Promise.resolve({
          baseMs: 1_000,
          maxMs: 60 * 60_000,
          limit: {
            deadlineAt:
              (this.read()?.receivedAt ?? Date.now()) + deliveredVideoPolicyMs,
          },
        }),
      execute: async (_job, signal) => {
        this.executing = true;
        const deadline =
          (this.read()?.receivedAt ?? Date.now()) + deliveredVideoPolicyMs;
        const controller = new AbortController();
        const attemptSignal = AbortSignal.any([signal, controller.signal]);
        const stopped = Promise.withResolvers<WatchdogExecutionDecision>();
        const stop = () => {
          stopped.resolve(
            signal.aborted
              ? { kind: "cancelled" }
              : Date.now() >= deadline
                ? { kind: "failed", reason: "VIDEO_RESULT_POLICY_LIMIT" }
                : { kind: "retry" },
          );
        };
        attemptSignal.addEventListener("abort", stop, { once: true });
        // Bound storage, commits and cleanup too, even when they ignore abort.
        const timeout = setTimeout(
          () => {
            controller.abort();
          },
          Math.max(0, Math.min(30_000, deadline - Date.now())),
        );
        try {
          if (attemptSignal.aborted) {
            stop();
            return await stopped.promise;
          }
          return await Promise.race([
            this.finish(attemptSignal),
            stopped.promise,
          ]);
        } finally {
          clearTimeout(timeout);
          attemptSignal.removeEventListener("abort", stop);
          this.executing = false;
        }
      },
      project: ({ settled }) => {
        if (settled === undefined) return;
        if (settled.outcome !== "completed") {
          const parsed = mediaOutputFailureCodeSchema.safeParse(
            settled.failureReason,
          );
          this.failed(
            parsed.success ? parsed.data : "VIDEO_RESULT_POLICY_LIMIT",
          );
        }
        this.storage.sql.exec(
          "DELETE FROM hub_media_delivered_video WHERE singleton=1",
        );
      },
      wake: {
        recompute: async () => {
          const due = await this.due();
          if (due !== null) await this.storage.setAlarm(due);
        },
      },
    });
    return this.runtime;
  }
  /** Initialize Watchdog before dispatch, so checkpointing a reply never suspends. */
  async prepare(): Promise<void> {
    this.prepared = await this.work();
  }
  keep(value: DeliveredVideo): void {
    const result = deliveredVideoSchema.parse(value);
    if (result.url.length > 8_192)
      throw new MediaExecutionError("normalization", {
        outputCode: "VIDEO_RESULT_ENVELOPE",
      });
    const work = this.prepared;
    if (work === undefined)
      throw new Error("Delivered-video pickup not prepared");
    // The generation alarm is still unacknowledged. Checkpoint and enqueue in
    // its same synchronous turn, before any fetch or native-wake acknowledgement.
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO hub_media_delivered_video(singleton,checkpoint) VALUES(1,?)",
        JSON.stringify({
          ...result,
          receivedAt: Date.now(),
          gone: 0,
          lastGoneAt: null,
        }),
      );
      work.transactional.enqueueAcceptedJob({
        jobId: "delivered-video",
        queue: "delivered-video",
        lane: "pickup",
        priority: 0,
        payload: null,
        state: "queued",
      });
    });
  }
  async due(): Promise<number | null> {
    if (this.read() === null) return null;
    const state = await (await this.work()).wakeState(Date.now());
    return state.pending ? Date.now() : state.nextWakeAt;
  }
  async tick(): Promise<void> {
    if (this.ticking || this.read() === null) return;
    this.ticking = true;
    try {
      await (await this.work()).tick();
    } finally {
      this.ticking = false;
    }
  }
  /** Count only explicit gone evidence, separated by a real pause across restarts. */
  unavailable(): WatchdogExecutionDecision {
    const checkpoint = this.read();
    if (checkpoint === null) return { kind: "cancelled" };
    const now = Date.now();
    if (checkpoint.lastGoneAt !== null && now - checkpoint.lastGoneAt < 1_000)
      return { kind: "retry" };
    const observation = Math.min(2, checkpoint.gone + 1);
    this.storage.sql.exec(
      "UPDATE hub_media_delivered_video SET checkpoint=? WHERE singleton=1",
      JSON.stringify({ ...checkpoint, gone: observation, lastGoneAt: now }),
    );
    // An observed disappearance interval, not a promise about true expiry.
    // No operation payload, supplier address, headers, body or error text.
    console.info("media_video_gone", {
      elapsedMs: Math.max(0, now - checkpoint.receivedAt),
      observation,
    });
    return observation === 2
      ? { kind: "failed", reason: "VIDEO_RESULT_ADDRESS_UNAVAILABLE" }
      : { kind: "retry" };
  }
}

/** Host-owned words for closed post-delivery failure codes. No supplier text. */
export const videoOutputFailureMessage = {
  VIDEO_BILLING_USAGE:
    "Your video could not be accepted because its supplier usage could not be verified.",
  VIDEO_RESULT_ENVELOPE: "Your video's finished result could not be read.",
  VIDEO_RESULT_DOWNLOAD: "Your video could not be fetched.",
  VIDEO_RESULT_ADDRESS_UNAVAILABLE: "Your video could not be fetched.",
  VIDEO_RESULT_TOO_LARGE:
    "Your video could not be fetched within our file-size limit.",
  VIDEO_RESULT_TYPE: "Your video could not be read.",
  VIDEO_RESULT_TIMEOUT: "Your video could not be fetched.",
  VIDEO_RESULT_STORE: "Your video could not be kept.",
  VIDEO_RESULT_COMMIT: "Your video could not be kept.",
  VIDEO_RESULT_POLICY_LIMIT:
    "Your video could not be fetched within our 24-hour limit.",
} satisfies Record<MediaOutputFailureCode, string>;

/** Fetch only the already-completed file, bounded in bytes and time; never invoke AI. */
export async function downloadDeliveredVideo(
  result: DeliveredVideo,
  send: typeof fetch = (input, init) => fetch(input, init),
  signal?: AbortSignal,
  deadlineAt?: number,
): Promise<Uint8Array> {
  const controller = new AbortController();
  const cancelled =
    signal === undefined
      ? controller.signal
      : AbortSignal.any([signal, controller.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => {
        const error = new MediaExecutionError("normalization", {
          outputCode: "VIDEO_RESULT_TIMEOUT",
        });
        controller.abort(error);
        reject(error);
      },
      Math.min(
        30_000,
        deadlineAt === undefined
          ? 30_000
          : Math.max(0, deadlineAt - Date.now()),
      ),
    );
  });
  try {
    return await Promise.race([
      timeout,
      (async () => {
        const response = await send(result.url, {
          signal: cancelled,
        });
        if (!response.ok) {
          const gone = [404, 410].includes(response.status);
          if (!response.bodyUsed) await response.body?.cancel();
          throw new MediaExecutionError("normalization", {
            provider: { category: "result_download", status: response.status },
            outputCode: gone
              ? "VIDEO_RESULT_ADDRESS_UNAVAILABLE"
              : "VIDEO_RESULT_DOWNLOAD",
          });
        }
        const bytes = await readResponseBytes(
          response,
          GATEWAY_VIDEO_MAX_BYTES,
          cancelled,
        );
        if (!isMp4(bytes))
          throw new MediaExecutionError("normalization", {
            outputCode: "VIDEO_RESULT_TYPE",
          });
        return bytes;
      })(),
    ]);
  } catch (cause) {
    if (cause instanceof MediaExecutionError) throw cause;
    throw new MediaExecutionError("normalization", {
      cause,
      outputCode:
        cause instanceof MediaResponseByteLimit
          ? "VIDEO_RESULT_TOO_LARGE"
          : "VIDEO_RESULT_DOWNLOAD",
    });
  } finally {
    clearTimeout(timer);
  }
}
