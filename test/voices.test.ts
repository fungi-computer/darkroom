import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseBuffer } from "music-metadata";
import { z } from "zod";
import {
  VoiceOperations,
  VoiceError,
  voiceRefSchema,
  voiceReply,
  callVoice,
  voiceResolveReplySchema,
} from "../src/voice-operations.js";
import { createMediaService } from "../src/server.js";
import { VoiceStore } from "../src/voice-store.js";
import {
  listMediaModels,
  validateMediaGenerationSettings,
} from "../src/index.js";
import { generate } from "../src/cloudflare/provider.js";
import { createNativeSqliteFixture } from "./fixtures/native-sqlite.fixture.js";

const fixtures = new URL("./fixtures/voices/", import.meta.url);
const catalogue = () =>
  listMediaModels().find(
    (model) => model.id === "elevenlabs/eleven-multilingual-v2",
  )?.audio?.voices ?? [];
const natives: ReturnType<typeof createNativeSqliteFixture>[] = [];
afterEach(() => {
  for (const native of natives.splice(0)) native.close();
});
const team = () => {
  const native = createNativeSqliteFixture();
  natives.push(native);
  return {
    owner: new VoiceOperations(native.storage, () => 1_800_000_000_000),
    store: new VoiceStore(native.storage),
  };
};
const george = "JBFqnCBsd6RMkjVDRZzb";

describe("Team preset voices", () => {
  it("does not create unregistered SQL state when a generation looks up a missing Team voice", () => {
    const native = createNativeSqliteFixture();
    natives.push(native);
    const owner = new VoiceOperations(native.storage);
    const tables = () =>
      native.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .toArray();
    const before = tables();
    expect(() => owner.ensureVoice("voice_111111111111111111111")).toThrow(
      "This voice is not in this Team's library",
    );
    expect(tables()).toEqual(before);
    const kept = owner.keep({ presetId: george, createdBy: "member-a" });
    expect(owner.ensureVoice(kept.voiceRef)).toBe(george);
  });

  it("keeps a durable opaque identity once, shares it within a Team and never exposes provider routing", async () => {
    const { owner, store } = team();
    const voices = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        Promise.resolve(
          owner.keep({ presetId: george, createdBy: `member-${String(i)}` }),
        ),
      ),
    );
    expect(new Set(voices.map((voice) => voice.voiceRef)).size).toBe(1);
    const voice = voices[0];
    if (!voice) throw new Error("Missing fixture voice");
    expect(voiceRefSchema.parse(voice.voiceRef)).toBe(voice.voiceRef);
    expect(owner.list()).toEqual([voice]);
    expect(JSON.stringify(voice)).not.toContain(george);
    expect(voice).not.toHaveProperty("createdBy");
    expect(owner.ensureVoice(voice.voiceRef)).toBe(george);
    expect(store.read(voice.voiceRef)).toMatchObject({
      createdBy: "member-0",
      lastUsedAt: 1_800_000_000_000,
    });
    expect(
      owner.keep({ presetId: george, createdBy: "another-installation" })
        .voiceRef,
    ).toBe(voice.voiceRef);
  });

  it("refuses an unlisted preset, malformed ref, another Team's ref and suspended voice", () => {
    const first = team();
    const second = team();
    const voice = first.owner.keep({ presetId: george, createdBy: "member" });
    expect(() => second.owner.ensureVoice(voice.voiceRef)).toThrow(
      "not in this Team",
    );
    expect(() =>
      first.owner.keep({
        presetId: "TxGEqnHWrfWFTWdVfqzN",
        createdBy: "member",
      }),
    ).toThrow(VoiceError);
    expect(() => first.owner.ensureVoice(george)).toThrow(
      "saved character voice",
    );
    const record = first.store.read(voice.voiceRef);
    if (!record) throw new Error("Missing fixture record");
    first.store.write({ ...record, status: "suspended" });
    expect(() => first.owner.ensureVoice(voice.voiceRef)).toThrow(
      "unavailable",
    );
    expect(() =>
      first.owner.keep({ presetId: george, createdBy: "member" }),
    ).toThrow("unavailable");
    first.store.remove(voice.voiceRef);
    expect(first.owner.list()).toEqual([]);
    expect(() => first.owner.ensureVoice(voice.voiceRef)).toThrow(
      "not in this Team",
    );
  });

  it("curated cast contains twelve listed, recorded and varied premades", () => {
    const listing = z
      .object({
        voices: z.array(
          z.object({
            voice_id: z.string(),
            category: z.string(),
            labels: z.record(z.string(), z.string()),
          }),
        ),
      })
      .parse(
        JSON.parse(readFileSync(new URL("voices-list.json", fixtures), "utf8")),
      );
    const cast = catalogue();
    expect(cast).toHaveLength(12);
    expect(new Set(cast.map((voice) => voice.id)).size).toBe(12);
    for (const voice of cast) {
      expect(
        listing.voices.find((entry) => entry.voice_id === voice.id)?.category,
      ).toBe("premade");
      expect(voice.label).not.toBe("Default voice");
    }
    const selected = listing.voices.filter((voice) =>
      cast.some((preset) => preset.id === voice.voice_id),
    );
    for (const label of ["gender", "accent", "age"])
      expect(
        new Set(selected.map((voice) => voice.labels[label])).size,
      ).toBeGreaterThanOrEqual(3);
    expect(cast.map((voice) => voice.id)).not.toContain("21m00Tcm4TlvDq8ikWAM");
    expect(cast.map((voice) => voice.id)).not.toContain("ErXwobaYiN019PkySvjV");
  });

  it.each(catalogue())(
    "replays $label's real Unified Billing recording through the maintained speech wire",
    async (voice) => {
      const recording = z
        .object({
          request: z.object({
            model: z.string(),
            voice_id: z.string(),
            text: z.string(),
            output_format: z.literal("mp3_44100_128"),
          }),
          status: z.literal(200),
          audio: z.object({
            content_type: z.literal("audio/mpeg"),
            bytes: z.number().int().positive(),
          }),
        })
        .parse(
          JSON.parse(
            readFileSync(new URL(`speech-${voice.id}.json`, fixtures), "utf8"),
          ),
        );
      const bytes = new Uint8Array(
        readFileSync(new URL(`speech-${voice.id}.mp3`, fixtures)),
      );
      expect(bytes.byteLength).toBe(recording.audio.bytes);
      const metadata = await parseBuffer(bytes, {
        mimeType: recording.audio.content_type,
      });
      expect(metadata.format.duration).toBeGreaterThan(0);
      const url = `https://recorded-media.example/${voice.id}.mp3`;
      // The fixture records a scrubbed shape rather than private result URLs.
      // Replay that successful envelope with a local download seam; no test has credentials.
      const run = vi.fn(() =>
        Promise.resolve({ state: "Completed", result: { audio: url } }),
      );
      const { model, voice_id, ...input } = recording.request;
      expect(voice_id).toBe(voice.id);
      const result = await generate(
        { run },
        validateMediaGenerationSettings({
          model,
          prompt: input.text,
          voice: voice.id,
        }),
        [],
        undefined,
        { gateway: { id: "test-gateway" } },
        () => Promise.resolve(new Response(bytes)),
      );
      expect(run).toHaveBeenCalledWith(
        model,
        { ...input, voice_id: voice.id },
        {
          gateway: { id: "test-gateway" },
          extraHeaders: { "cf-aig-collect-log-payload": "false" },
        },
      );
      expect(result).toMatchObject({ bytes });
      expect(result.format).toBe("mp3");
    },
  );
});

it("admits voice access through the shared HTTP boundary, rejects malformed or oversized selections and takes actor identity only from the host", async () => {
  const { owner, store } = team();
  const beforeAdmit = vi.fn(() => Promise.resolve());
  const authorize = vi.fn(() => Promise.resolve());
  const service = createMediaService({
    scope: {
      actorId: "admitted-member",
      namespace: "team-a",
      owner: "prints",
      destinationId: "computer-a",
    },
    operations: {
      getByName: () => {
        throw new Error("Metadata must not open a generation operation");
      },
    },
    provider: () => Promise.reject(new Error("Metadata must not dispatch")),
    metering: "unmetered",
    destination: {
      authorize: () => Promise.reject(new Error("Metadata must not write")),
      write: () => Promise.reject(new Error("Metadata must not write")),
      remove: () => Promise.resolve("absent"),
    },
    beforeAdmit,
    authorizeGeneration: authorize,
    voices: {
      voicesList: () => voiceReply(() => owner.list()),
      voicesKeep: (input) => {
        expect(beforeAdmit).toHaveBeenLastCalledWith("voices:team-a");
        return voiceReply(() => owner.keep(input));
      },
      voicesResolve: (ref) => voiceReply(() => owner.ensureVoice(ref)),
    },
  });
  const keep = (body: string) =>
    service.fetch(
      new Request("https://media.example/voices/keep", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }),
    );
  for (const body of [
    "{",
    JSON.stringify({ presetId: george, createdBy: "caller-spoof" }),
    JSON.stringify({ presetId: "x".repeat(5000) }),
  ]) {
    const response = await keep(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      kind: "refused",
      code: "INVALID_ARGUMENT",
    });
  }
  expect(owner.list()).toEqual([]);
  const response = await keep(JSON.stringify({ presetId: george }));
  expect(response.status).toBe(200);
  const voice = owner.list()[0];
  if (!voice) throw new Error("Expected saved preset");
  expect(store.read(voice.voiceRef)?.createdBy).toBe("admitted-member");
  authorize.mockRejectedValueOnce(new Error("Member revoked"));
  const denied = await keep(
    JSON.stringify({ presetId: "EXAVITQu4vr4xnSDxMaL" }),
  );
  expect(denied.ok).toBe(false);
  expect(owner.list()).toHaveLength(1);
});

it("decodes malformed native voice replies once and redacts their rejected payload", async () => {
  const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const result = await callVoice(
      () =>
        Promise.resolve({
          kind: "accepted",
          value: { malformed: "synthetic-private-wire-detail" },
        }),
      (wire) => voiceResolveReplySchema.parse(wire),
    );
    expect(result.kind).toBe("refused");
    if (result.kind !== "refused")
      throw new Error("Expected invalid-wire refusal");
    expect(result.code).toBe("HOST_FAILURE");
    expect(result.message).toMatch(
      /^Internal voice error, ref [0-9a-f-]{36}$/u,
    );
    expect(report).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain(
      "synthetic-private-wire-detail",
    );
  } finally {
    report.mockRestore();
  }
});

it("refuses voice-store names and malformed request identities before opening any generation store", async () => {
  const test = mediaOperationFixture();
  const open = vi.fn(() => test.owner);
  const beforeAdmit = vi.fn(() => Promise.resolve());
  const provider = vi.fn(() =>
    Promise.resolve({ bytes: new Uint8Array([71, 73, 70]), format: "gif" }),
  );
  const write = vi.fn(() => Promise.resolve());
  const service = createMediaService({
    scope: {
      actorId: "member-a",
      namespace: "team-a",
      owner: "prints",
      destinationId: "computer-a",
    },
    operations: { getByName: open },
    beforeAdmit,
    provider,
    metering: "unmetered",
    destination: {
      authorize: () => Promise.resolve(),
      write,
      remove: () => Promise.resolve("absent"),
    },
  });
  const request = (id: string) =>
    service.request("/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Request-Id": id },
      body: JSON.stringify({
        path: "speech.gif",
        settings: {
          model: "@cf/black-forest-labs/flux-1-schnell",
          prompt: "a fern",
          width: 1024,
          height: 768,
        },
      }),
    });
  try {
    for (const id of [
      "voices:team-a",
      "voice_111111111111111111111",
      "request-a",
      "media_request_111",
      "media_request_AAAAAAAAAAAAAAAAAAAAA",
      "x".repeat(257),
    ]) {
      const response = await request(id);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect(open).not.toHaveBeenCalled();
    expect(beforeAdmit).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    const valid = "media_request_111111111111111111111";
    expect((await request(valid)).status).toBe(200);
    expect(open).toHaveBeenCalledExactlyOnceWith(`media:${valid}`);
    expect(provider).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
  } finally {
    test.close();
  }
});
