import * as z from "zod";
import { defineIdFamily } from "@fungi.computer/cairn/id";
import type { MediaOperationStorage } from "./media-operation-storage.js";

const ids = defineIdFamily({
  family: "media-voice",
  version: 1,
  kinds: { voice: { prefix: "voice" } },
});

/** Host-owned identity of a Team voice; provider identities never identify a character. */
export const voiceRefSchema = ids.voice.schema;

/** Durable preset recipe. New voice kinds belong here, behind the same owner. */
const voiceRecipeSchema = z.strictObject({
  /** Verified catalog preset selector. */
  presetId: z.string().min(1).max(64),
});

/** A private voice record, stored only by the Team's Media owner. */
export const voiceRecordSchema = z.strictObject({
  /** Opaque identity shared by characters in this Team. */
  voiceRef: voiceRefSchema,
  /** Preset recipe kind. */
  kind: z.literal("preset"),
  /** Short name shown in the character editor. */
  label: z.string().trim().min(1).max(32),
  /** Private preset selection used for provider routing. */
  recipe: voiceRecipeSchema,
  /** Private provider identity; null when not materialized. */
  providerVoiceId: z.string().min(1).max(64).nullable(),
  /** Optional saved sample in the Prints library. */
  samplePath: z.string().min(1).max(4096).nullable(),
  /** Host-admitted creator; omitted from App replies. */
  createdBy: z.string().min(1).max(256),
  /** Creation time in Unix milliseconds. */
  createdAt: z.number().int().nonnegative(),
  /** Last dispatch preparation in Unix milliseconds, or null before use. */
  lastUsedAt: z.number().int().nonnegative().nullable(),
  /** Whether the saved voice can be used. */
  status: z.enum({
    /** Available for speech. */
    active: "active",
    /** Not currently materialized. */
    parked: "parked",
    /** Suspended by the operator. */
    suspended: "suspended",
  }),
});

/** Private durable facts; Apps receive a projection without recipes or provider ids. */
export type VoiceRecord = z.output<typeof voiceRecordSchema>;

const storedRow = z.strictObject({ record: z.string() });

/** SQLite in the host-selected Team object, never selected by a guest request. */
export type VoiceStorage = Pick<
  MediaOperationStorage,
  "sql" | "transactionSync"
>;

/** One Team's voice records, with atomic preset reuse across installations. */
export class VoiceStore {
  private ready = false;
  constructor(private readonly storage: VoiceStorage) {}

  private ensureSchema(): void {
    if (this.ready) return;
    this.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS media_voices (voice_ref TEXT PRIMARY KEY, preset_id TEXT NOT NULL UNIQUE, record TEXT NOT NULL) STRICT",
    );
    this.ready = true;
  }

  private decode(row: unknown): VoiceRecord {
    return voiceRecordSchema.parse(JSON.parse(storedRow.parse(row).record));
  }

  /** Read the Team library in stable identity order. */
  list(): readonly VoiceRecord[] {
    this.ensureSchema();
    return this.storage.sql
      .exec("SELECT record FROM media_voices ORDER BY voice_ref")
      .toArray()
      .map((row) => this.decode(row));
  }

  /** Read only inside this Team's storage. */
  read(voiceRef: string): VoiceRecord | null {
    if (!this.ready) {
      const existing = this.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='media_voices'",
        )
        .toArray();
      if (existing.length === 0) return null;
      this.ready = true;
    }
    const row = this.storage.sql
      .exec("SELECT record FROM media_voices WHERE voice_ref=?", voiceRef)
      .toArray()[0];
    return row === undefined ? null : this.decode(row);
  }

  /** Keep a preset once; racing or replayed selections return the existing identity. */
  keep(input: Omit<VoiceRecord, "voiceRef">): VoiceRecord {
    this.ensureSchema();
    return this.storage.transactionSync(() => {
      const row = this.storage.sql
        .exec(
          "SELECT record FROM media_voices WHERE preset_id=?",
          input.recipe.presetId,
        )
        .toArray()[0];
      if (row !== undefined) return this.decode(row);
      const record = voiceRecordSchema.parse({
        ...input,
        voiceRef: ids.voice.generate(),
      });
      this.storage.sql.exec(
        "INSERT INTO media_voices (voice_ref,preset_id,record) VALUES (?,?,?)",
        record.voiceRef,
        record.recipe.presetId,
        JSON.stringify(record),
      );
      return record;
    });
  }

  /** Persist a validated record without changing its preset identity. */
  write(input: VoiceRecord): void {
    this.ensureSchema();
    const record = voiceRecordSchema.parse(input);
    this.storage.sql.exec(
      "UPDATE media_voices SET record=? WHERE voice_ref=? AND preset_id=?",
      JSON.stringify(record),
      record.voiceRef,
      record.recipe.presetId,
    );
  }

  /** Delete only this Team's record; already generated audio remains independent. */
  remove(voiceRef: string): void {
    this.ensureSchema();
    this.storage.sql.exec(
      "DELETE FROM media_voices WHERE voice_ref=?",
      voiceRef,
    );
  }
}
