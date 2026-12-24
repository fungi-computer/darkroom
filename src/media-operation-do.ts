import { DurableObject } from "cloudflare:workers";
import { DurableWakes } from "@fungi.computer/watchdog/cloudflare";
import { z } from "zod";
import {
  VoiceOperations,
  VoiceError,
  voiceReply,
  type VoicePort,
} from "./voice-operations.js";
import {
  createWorkersAiMediaProvider,
  type MediaAiPort,
} from "./cloudflare/provider.js";
import {
  mediaModels,
  type MediaCatalogue,
  type MediaProvider,
} from "./index.js";
import {
  MediaOperationOwner,
  type MediaOperationEnvironment,
} from "./media-operation-owner.js";
import {
  DailyMediaMeter,
  type DailyMediaMeterPort,
} from "./daily-media-meter.js";
export type {
  MediaOperationRequest,
  MediaOperationCoordinates,
  MediaOperationEnvironment,
} from "./media-operation-owner.js";

const erasureMarkerSchema = z.strictObject({
  destinationPath: z.string().nullable(),
  writtenSha256: z.string().nullable(),
  abandonedGeneration: z.boolean(),
});

/** Retention storage and native background provider bindings for the operation DO. */
export type MediaOperationCloudflareEnvironment = MediaOperationEnvironment &
  Readonly<{
    /** Workers AI binding for alarm-driven generation. */
    AI?: MediaAiPort;
    /** Optional AI Gateway route for background calls. */
    AI_GATEWAY_ID?: string;
  }>;

/** Cloudflare lifecycle and RPC surface around the durable media owner. */
export class MediaOperationDO
  extends DurableObject<MediaOperationCloudflareEnvironment>
  implements DailyMediaMeterPort
{
  protected readonly owner: MediaOperationOwner;
  private readonly wakes: DurableWakes;
  private readonly dailyMeter: DailyMediaMeter;
  private readonly voices: VoiceOperations;
  constructor(
    ctx: DurableObjectState,
    env: MediaOperationCloudflareEnvironment,
  ) {
    super(ctx, env);
    this.voices = new VoiceOperations({
      sql: ctx.storage.sql,
      transactionSync: (body) => ctx.storage.transactionSync(body),
    });
    this.dailyMeter = new DailyMediaMeter({
      sql: ctx.storage.sql,
      transactionSync: (body) => ctx.storage.transactionSync(body),
    });
    this.owner = new MediaOperationOwner(
      {
        id: { name: ctx.id.name },
        blockConcurrencyWhile: (body) => ctx.blockConcurrencyWhile(body),
        storage: {
          sql: ctx.storage.sql,
          transactionSync: (body) => ctx.storage.transactionSync(body),
          isErased: async () =>
            (await ctx.storage.get("botanical:erased")) === true,
          markErased: async (marker) => {
            // Facts first: the marker's presence is what means erased.
            await ctx.storage.put(
              "botanical:erased-details",
              JSON.stringify(marker),
            );
            await ctx.storage.put("botanical:erased", true);
          },
          readErasureMarker: async () => {
            const details = z
              .string()
              .optional()
              .parse(await ctx.storage.get("botanical:erased-details"));
            return details === undefined
              ? null
              : erasureMarkerSchema.parse(JSON.parse(details));
          },
          listKeys: async () => [...(await ctx.storage.list()).keys()],
          deleteAlarm: () => ctx.storage.deleteAlarm(),
          deleteKeys: async (keys) => {
            // Storage deletes at most 128 keys per call.
            for (let start = 0; start < keys.length; start += 128)
              await ctx.storage.delete(keys.slice(start, start + 128));
          },
          getAlarm: () => ctx.storage.getAlarm(),
          setAlarm: (timestamp) => this.wakes.poke(timestamp),
        },
      },
      env,
      () => this.mediaProvider(),
      {
        namespace: () => this.retainedNamespace(),
        catalogue: () => this.mediaCatalogue(),
      },
    );
    this.wakes = new DurableWakes({
      storage: ctx.storage,
      recover: () => this.recoverBackgroundOutcome(),
      sources: [
        {
          next: () => {
            const due = this.owner.nextBackgroundWake();
            return due === null ? null : { owner: "media-operation", due };
          },
          drain: () => this.owner.alarm(),
        },
      ],
    });
  }
  /** A host reconciles its bill from retained terminal facts, including after a failed wake. */
  protected recoverBackgroundOutcome(): Promise<void> {
    return Promise.resolve();
  }
  /** A host may pin the namespace through its own local lifecycle facts. */
  protected retainedNamespace(): string | null {
    const name = this.ctx.id.name;
    return name?.startsWith("media:voices:")
      ? name.slice("media:voices:".length)
      : null;
  }
  private voiceOwner(): VoiceOperations {
    if (!this.ctx.id.name?.startsWith("media:voices:") || this.owner.isErased())
      throw new VoiceError(
        "VOICE_UNAVAILABLE",
        "The Team voice library is unavailable.",
      );
    return this.voices;
  }
  /** Read the voice library in this host-selected Team object. */
  voicesList(): ReturnType<VoicePort["voicesList"]> {
    return voiceReply(() => this.voiceOwner().list());
  }
  /** Keep one verified preset, idempotently across Apps in this Team. */
  voicesKeep(
    input: Parameters<VoicePort["voicesKeep"]>[0],
  ): ReturnType<VoicePort["voicesKeep"]> {
    return voiceReply(() => this.voiceOwner().keep(input));
  }
  /** Resolve a Team voice only at the server's provider boundary. */
  voicesResolve(voiceRef: string): ReturnType<VoicePort["voicesResolve"]> {
    return voiceReply(() => this.voiceOwner().ensureVoice(voiceRef));
  }
  /**
   * A host that overrides `mediaProvider` also overrides this with that
   * provider's catalogue; the default is the Fungi gateway's.
   */
  protected mediaCatalogue(): MediaCatalogue {
    return mediaModels;
  }
  /** Hosts may supply their own provider for background generation. */
  protected mediaProvider(): MediaProvider | undefined {
    if (this.env.AI === undefined) return undefined;
    return createWorkersAiMediaProvider(
      this.env.AI,
      this.env.AI_GATEWAY_ID === undefined
        ? undefined
        : { gateway: { id: this.env.AI_GATEWAY_ID } },
    );
  }
  /** Admit one generation against today's hard stop; false means the daily limit is reached. */
  dailyAdmit(...input: Parameters<DailyMediaMeter["admit"]>): boolean {
    return this.dailyMeter.admit(...input);
  }
  /** Settle an admitted generation once its outcome is known. */
  dailySettle(...input: Parameters<DailyMediaMeter["settle"]>): void {
    this.dailyMeter.settle(...input);
  }
  /** {@inheritDoc MediaOperationOwner.read} */
  read(
    ...input: Parameters<MediaOperationOwner["read"]>
  ): ReturnType<MediaOperationOwner["read"]> {
    return this.owner.read(...input);
  }
  /** {@inheritDoc MediaOperationOwner.readShare} */
  readShare(
    ...input: Parameters<MediaOperationOwner["readShare"]>
  ): ReturnType<MediaOperationOwner["readShare"]> {
    return this.owner.readShare(...input);
  }
  /** {@inheritDoc MediaOperationOwner.retainPublicCopy} */
  retainPublicCopy(
    ...input: Parameters<MediaOperationOwner["retainPublicCopy"]>
  ): ReturnType<MediaOperationOwner["retainPublicCopy"]> {
    return this.owner.retainPublicCopy(...input);
  }
  /** {@inheritDoc MediaOperationOwner.preflightErasure} */
  preflightErasure(
    ...input: Parameters<MediaOperationOwner["preflightErasure"]>
  ): ReturnType<MediaOperationOwner["preflightErasure"]> {
    return this.owner.preflightErasure(...input);
  }
  /** {@inheritDoc MediaOperationOwner.recordWriteIntent} */
  recordWriteIntent(
    ...input: Parameters<MediaOperationOwner["recordWriteIntent"]>
  ): ReturnType<MediaOperationOwner["recordWriteIntent"]> {
    return this.owner.recordWriteIntent(...input);
  }
  /** {@inheritDoc MediaOperationOwner.erase} */
  erase(
    ...input: Parameters<MediaOperationOwner["erase"]>
  ): ReturnType<MediaOperationOwner["erase"]> {
    return this.owner.erase(...input);
  }
  /** {@inheritDoc MediaOperationOwner.stop} */
  stop(...input: Parameters<MediaOperationOwner["stop"]>) {
    return this.owner.stop(...input);
  }
  /** {@inheritDoc MediaOperationOwner.retained} */
  retained(
    ...input: Parameters<MediaOperationOwner["retained"]>
  ): ReturnType<MediaOperationOwner["retained"]> {
    return this.owner.retained(...input);
  }
  /** {@inheritDoc MediaOperationOwner.readRetained} */
  readRetained(
    ...input: Parameters<MediaOperationOwner["readRetained"]>
  ): ReturnType<MediaOperationOwner["readRetained"]> {
    return this.owner.readRetained(...input);
  }
  /** {@inheritDoc MediaOperationOwner.readErasure} */
  readErasure(
    ...input: Parameters<MediaOperationOwner["readErasure"]>
  ): ReturnType<MediaOperationOwner["readErasure"]> {
    return this.owner.readErasure(...input);
  }
  /** {@inheritDoc MediaOperationOwner.admit} */
  admit(
    ...input: Parameters<MediaOperationOwner["admit"]>
  ): ReturnType<MediaOperationOwner["admit"]> {
    return this.owner.admit(...input);
  }
  /** {@inheritDoc MediaOperationOwner.claim} */
  claim(
    ...input: Parameters<MediaOperationOwner["claim"]>
  ): ReturnType<MediaOperationOwner["claim"]> {
    return this.owner.claim(...input);
  }
  /** {@inheritDoc MediaOperationOwner.recordEstimate} */
  recordEstimate(
    ...input: Parameters<MediaOperationOwner["recordEstimate"]>
  ): ReturnType<MediaOperationOwner["recordEstimate"]> {
    return this.owner.recordEstimate(...input);
  }
  /** {@inheritDoc MediaOperationOwner.dispatchInBackground} */
  dispatchInBackground(
    ...input: Parameters<MediaOperationOwner["dispatchInBackground"]>
  ): ReturnType<MediaOperationOwner["dispatchInBackground"]> {
    return this.owner.dispatchInBackground(...input);
  }
  /**
   * Deliver pending media work and reconcile its native recovery alarm.
   * An empty or erased operation releases its leftover wake.
   */
  override alarm(): Promise<void> {
    return this.wakes.fire();
  }
  /** {@inheritDoc MediaOperationOwner.interruptGeneration} */
  interruptGeneration(
    ...input: Parameters<MediaOperationOwner["interruptGeneration"]>
  ): ReturnType<MediaOperationOwner["interruptGeneration"]> {
    return this.owner.interruptGeneration(...input);
  }
  /** {@inheritDoc MediaOperationOwner.recordGenerated} */
  recordGenerated(
    ...input: Parameters<MediaOperationOwner["recordGenerated"]>
  ): ReturnType<MediaOperationOwner["recordGenerated"]> {
    return this.owner.recordGenerated(...input);
  }
  /** {@inheritDoc MediaOperationOwner.readGenerated} */
  readGenerated(
    ...input: Parameters<MediaOperationOwner["readGenerated"]>
  ): ReturnType<MediaOperationOwner["readGenerated"]> {
    return this.owner.readGenerated(...input);
  }
  /** {@inheritDoc MediaOperationOwner.releaseWrite} */
  releaseWrite(
    ...input: Parameters<MediaOperationOwner["releaseWrite"]>
  ): ReturnType<MediaOperationOwner["releaseWrite"]> {
    return this.owner.releaseWrite(...input);
  }
  /** {@inheritDoc MediaOperationOwner.recordWritten} */
  recordWritten(
    ...input: Parameters<MediaOperationOwner["recordWritten"]>
  ): ReturnType<MediaOperationOwner["recordWritten"]> {
    return this.owner.recordWritten(...input);
  }
  /** {@inheritDoc MediaOperationOwner.recordWrittenWithoutSettlement} */
  recordWrittenWithoutSettlement(
    ...input: Parameters<MediaOperationOwner["recordWrittenWithoutSettlement"]>
  ): ReturnType<MediaOperationOwner["recordWrittenWithoutSettlement"]> {
    return this.owner.recordWrittenWithoutSettlement(...input);
  }
  /** {@inheritDoc MediaOperationOwner.recordSucceeded} */
  recordSucceeded(
    ...input: Parameters<MediaOperationOwner["recordSucceeded"]>
  ): ReturnType<MediaOperationOwner["recordSucceeded"]> {
    return this.owner.recordSucceeded(...input);
  }
  /** {@inheritDoc MediaOperationOwner.releaseEstimate} */
  releaseEstimate(
    ...input: Parameters<MediaOperationOwner["releaseEstimate"]>
  ): ReturnType<MediaOperationOwner["releaseEstimate"]> {
    return this.owner.releaseEstimate(...input);
  }
}
