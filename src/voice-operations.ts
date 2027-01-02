import * as z from "zod";
import { correlationKey } from "@fungi.computer/cairn";
import { listMediaModels } from "./model-catalog.js";
import { VoiceStore, voiceRecordSchema } from "./voice-store.js";
import type { VoiceRecord, VoiceStorage } from "./voice-store.js";
import { reportCatchFailure } from "./failure.js";

import { voiceRefSchema } from "./voice-identity.js";
export { voiceRefSchema } from "./voice-identity.js";
export type { VoiceStorage } from "./voice-store.js";

/** The Team voice projection available to Apps; provider routing remains private. */
export const voiceSchema = /* @__PURE__ */ (() =>
  voiceRecordSchema.omit({
    recipe: true,
    providerVoiceId: true,
    createdBy: true,
  }))();
/** Safe Team voice metadata. */
export type Voice = z.output<typeof voiceSchema>;
const projectVoice = (record: VoiceRecord): Voice =>
  voiceSchema.strip().parse(record);

/** Refusals cross RPC as data, preserving their cause through native Error serialization. */
export const voiceRefusalSchema = /* @__PURE__ */ (() =>
  z.strictObject({
    /** This operation was refused. */
    kind: z.literal("refused"),
    /** Stable cause, independent of presentation copy. */
    code: z.enum({
      /** The requested preset or reference is malformed or unsupported. */
      INVALID_ARGUMENT: "INVALID_ARGUMENT",
      /** This Team does not own the saved reference. */
      VOICE_NOT_FOUND: "VOICE_NOT_FOUND",
      /** The voice or library cannot be used. */
      VOICE_UNAVAILABLE: "VOICE_UNAVAILABLE",
      /** Unexpected host failure; the message carries a public reference. */
      HOST_FAILURE: "HOST_FAILURE",
    }),
    /** Safe explanation shown by the App. */
    message: z.string().min(1).max(512),
  }))();
/** A serializable voice operation result. */
export type VoiceReply<T> =
  | Readonly<{
      /** The operation completed. */
      kind: "accepted";
      /** Decoded operation value. */
      value: T;
    }>
  | z.output<typeof voiceRefusalSchema>;
/** Decode the public library reply. */
export const voiceListReplySchema = /* @__PURE__ */ (() =>
  z.union([
    z.strictObject({
      /** The library was read. */
      kind: z.literal("accepted"),
      /** Safe saved voices in this Team. */
      value: z.array(voiceSchema),
    }),
    voiceRefusalSchema,
  ]))();
/** Decode a saved voice reply. */
export const voiceKeepReplySchema = /* @__PURE__ */ (() =>
  z.union([
    z.strictObject({
      /** The selection was kept or replayed. */
      kind: z.literal("accepted"),
      /** Safe metadata for the kept voice. */
      value: voiceSchema,
    }),
    voiceRefusalSchema,
  ]))();
/** Decode server-only provider resolution, never returned to an App. */
export const voiceResolveReplySchema = /* @__PURE__ */ (() =>
  z.union([
    z.strictObject({
      /** The host resolved this reference. */
      kind: z.literal("accepted"),
      /** Private provider identity for dispatch only. */
      value: z.string().min(1).max(64),
    }),
    voiceRefusalSchema,
  ]))();

/** A bounded refusal that the host can expose without provider credentials. */
export class VoiceError extends Error {
  constructor(
    /** Stable reason the selection or library was refused. */
    readonly code: "INVALID_ARGUMENT" | "VOICE_NOT_FOUND" | "VOICE_UNAVAILABLE",
    message: string,
  ) {
    super(message);
    this.name = "VoiceError";
  }
}

/** Preserve a validated library refusal through the generation boundary. */
export class VoiceResolutionError extends Error {
  constructor(readonly refusal: z.output<typeof voiceRefusalSchema>) {
    super(refusal.message);
    this.name = "VoiceResolutionError";
  }
}

const refusalPolicies = {
  INVALID_ARGUMENT: { status: 400, code: "INVALID_ARGUMENT", retryable: false },
  VOICE_NOT_FOUND: { status: 404, code: "INVALID_ARGUMENT", retryable: false },
  VOICE_UNAVAILABLE: { status: 503, code: "HOST_FAILURE", retryable: false },
  HOST_FAILURE: { status: 500, code: "HOST_FAILURE", retryable: true },
} as const;

/** One refusal policy for metadata and generation, without widening Media's public codes. */
export function voiceRefusalPolicy(
  refusal: z.output<typeof voiceRefusalSchema>,
) {
  return refusalPolicies[refusal.code];
}

/** A preset selection from an App; the host supplies the member identity. */
export const voicePresetSelectionSchema = /* @__PURE__ */ (() =>
  z.strictObject({
    /** One supported preset from the model catalog. */
    presetId: z.string().min(1).max(64),
  }))();
const keepInput = /* @__PURE__ */ (() =>
  voicePresetSelectionSchema.extend({
    /** Identity supplied by the admitted host, never by an App. */
    createdBy: z.string().min(1).max(256),
  }))();

/** Trusted host RPC port to the already selected Team voice object. */
export type VoicePort = Readonly<{
  /** Read safe metadata from the admitted Team library. */
  voicesList():
    Promise<VoiceReply<readonly Voice[]>> | VoiceReply<readonly Voice[]>;
  /** Keep a catalog preset using the host's creator identity. */
  voicesKeep(
    input: z.output<typeof keepInput>,
  ): Promise<VoiceReply<Voice>> | VoiceReply<Voice>;
  /** Resolve private routing immediately before generation dispatch. */
  voicesResolve(
    voiceRef: string,
  ): Promise<VoiceReply<string>> | VoiceReply<string>;
}>;

/** Preserve expected refusals and log unexpected failures once with a public reference. */
export function voiceReply<T>(operation: () => T): VoiceReply<T> {
  try {
    return { kind: "accepted", value: operation() };
  } catch (cause) {
    if (cause instanceof VoiceError)
      return { kind: "refused", code: cause.code, message: cause.message };
    const ref = correlationKey();
    reportCatchFailure(`voices.${ref}`, cause);
    return {
      kind: "refused",
      code: "HOST_FAILURE",
      message: `Internal voice error, ref ${ref}`,
    };
  }
}

/** Decode a native RPC reply and give unexpected transport/shape failures one public reference. */
export async function callVoice<T, Wire>(
  operation: () => Wire,
  decode: (wire: Awaited<Wire>) => VoiceReply<T>,
): Promise<VoiceReply<T>> {
  try {
    return decode(await operation());
  } catch (cause) {
    return voiceReply<T>(() => {
      throw cause;
    });
  }
}

/** Team object address, derived only from host-admitted namespace identity. */
export function voiceStoreName(namespace: string): string {
  return `media:${voiceLibraryRequestId(namespace)}`;
}

/** Stable resource identity used by the existing media erasure roster. */
export function voiceLibraryRequestId(namespace: string): string {
  return `voices:${z.string().min(1).max(240).parse(namespace)}`;
}

/** Adapt either host's native namespace without opening an object until it is used. */
export function openVoiceLibrary(
  namespace: string,
  objects: Readonly<{ getByName(name: string): VoicePort }>,
): VoicePort {
  const name = voiceStoreName(namespace);
  return {
    voicesList: () => objects.getByName(name).voicesList(),
    voicesKeep: (input) => objects.getByName(name).voicesKeep(input),
    voicesResolve: (voiceRef) =>
      objects.getByName(name).voicesResolve(voiceRef),
  };
}

/** Preset identity, reuse and routing, shared unchanged by Hub and Oyster. */
export class VoiceOperations {
  private readonly store: VoiceStore;
  constructor(
    storage: VoiceStorage,
    private readonly now: () => number = Date.now,
  ) {
    this.store = new VoiceStore(storage);
  }

  /** List saved voices without exposing provider ids or recipes. */
  list(): readonly Voice[] {
    return this.store.list().map(projectVoice);
  }

  /** Reuse one verified preset per Team, across characters and installations. */
  keep(input: z.output<typeof keepInput>): Voice {
    const parsed = keepInput.safeParse(input);
    if (!parsed.success)
      throw new VoiceError("INVALID_ARGUMENT", "Choose a preset voice.");
    const preset = this.preset(parsed.data.presetId);
    const record = this.store.keep({
      kind: "preset",
      label: preset.label.split(" · ")[0] ?? preset.label,
      recipe: { presetId: preset.id },
      providerVoiceId: preset.id,
      samplePath: null,
      createdBy: parsed.data.createdBy,
      createdAt: this.now(),
      lastUsedAt: null,
      status: "active",
    });
    this.requireActive(record);
    return projectVoice(record);
  }

  /** Resolve immediately before dispatch; no App chooses a provider route. */
  ensureVoice(voiceRef: string): string {
    if (!voiceRefSchema.safeParse(voiceRef).success)
      throw new VoiceError(
        "INVALID_ARGUMENT",
        "Choose a saved character voice.",
      );
    const record = this.store.read(voiceRef);
    if (record === null)
      throw new VoiceError(
        "VOICE_NOT_FOUND",
        "This voice is not in this Team's library. Choose a voice again.",
      );
    this.requireActive(record);
    const preset = this.preset(record.recipe.presetId);
    this.store.write({
      ...record,
      lastUsedAt: Math.max(record.lastUsedAt ?? 0, this.now()),
    });
    return preset.id;
  }

  private requireActive(record: VoiceRecord): void {
    if (record.status !== "active")
      throw new VoiceError(
        "VOICE_UNAVAILABLE",
        "This voice is unavailable. Choose another preset voice.",
      );
  }

  private preset(presetId: string) {
    const preset = listMediaModels()
      .filter((model) => model.audio?.mode === "speech")
      .flatMap((model) => model.audio?.voices ?? [])
      .find((voice) => voice.id === presetId);
    if (preset === undefined)
      throw new VoiceError(
        "INVALID_ARGUMENT",
        "This preset voice is not supported. Choose a voice from the list.",
      );
    return preset;
  }
}
