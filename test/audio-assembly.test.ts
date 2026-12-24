import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { BufferSource, EncodedPacketSink, Input, MP3, MP4 } from "mediabunny";
import {
  joinDialogueAudio,
  layVoiceUnderVideo,
  tagVoiceAudio,
} from "../src/audio-assembly.js";
import { embedProvenance } from "../src/provenance.js";
import { measureVideoSeconds } from "../src/video-seconds.js";

const george = new URL(
  "./fixtures/voices/speech-JBFqnCBsd6RMkjVDRZzb.mp3",
  import.meta.url,
);
const sarah = new URL(
  "./fixtures/voices/speech-EXAVITQu4vr4xnSDxMaL.mp3",
  import.meta.url,
);
const bytes = async (url: URL) => new Uint8Array(await readFile(url));
async function packets(data: Uint8Array, format: "mp3" | "mp4" = "mp3") {
  const input = new Input({
    formats: format === "mp3" ? [MP3] : [MP4],
    source: new BufferSource(data),
  });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error("Missing audio track");
    const result: Uint8Array[] = [];
    for await (const packet of new EncodedPacketSink(track).packets())
      result.push(packet.data);
    return {
      packets: result,
      duration: await track.computeDuration(),
      tags: await input.getMetadataTags(),
    };
  } finally {
    input.dispose();
  }
}
it("preserves every real recorded speech packet and discloses AI voice without exporting internal voice identities", async () => {
  const original = await bytes(george);
  const voice = "voice_111111111111111111111";
  const tagged = await tagVoiceAudio(original);
  const before = await packets(original);
  const after = await packets(tagged);
  expect(after.packets).toEqual(before.packets);
  expect(after.tags.raw).toMatchObject({
    TXXX: { "AI voice": "preset dialogue" },
  });
  expect(JSON.stringify(after.tags)).not.toContain("JBFqnCBsd6RMkjVDRZzb");
  expect(JSON.stringify(after.tags)).not.toContain(voice);
  expect(JSON.stringify(after.tags)).not.toContain("voiceRefs");
});
it("joins real speech with whole silent frames and reports the actual per-line boundaries", async () => {
  const { encodedSilence } = await import("../src/encoded-silence.js");
  const first = await bytes(george);
  const second = await bytes(sarah);
  const a = await packets(first);
  const b = await packets(second);
  const joined = await joinDialogueAudio(
    [first, second],
    250,
    encodedSilence(),
  );
  const final = await packets(joined.bytes);
  expect(final.packets.slice(0, a.packets.length)).toEqual(a.packets);
  expect(final.packets.slice(-b.packets.length)).toEqual(b.packets);
  expect(joined.timings).toHaveLength(2);
  const left = joined.timings[0];
  const right = joined.timings[1];
  expect(left?.startMs).toBe(0);
  expect((right?.startMs ?? 0) - (left?.endMs ?? 0)).toBeGreaterThanOrEqual(
    250,
  );
  expect((right?.startMs ?? 0) - (left?.endMs ?? 0)).toBeLessThan(277);
  expect(joined.durationSeconds).toBeCloseTo(final.duration, 5);
  expect(final.packets.length).toBeGreaterThan(
    a.packets.length + b.packets.length,
  );
});
it("refuses invalid speech and unbounded assemblies before producing an output", async () => {
  const first = await bytes(george);
  for (const lines of [
    Array.from({ length: 41 }, () => first),
    [new Uint8Array([0, 1, 2])],
  ]) {
    await expect(joinDialogueAudio(lines, 250, first)).rejects.toThrow();
  }
  await expect(joinDialogueAudio([first], 2001, first)).rejects.toThrow();
});
it("discloses valid speech but leaves music and invalid paid bytes intact", async () => {
  const original = await bytes(george);
  const facts = {
    printId: "print-a",
    model: "elevenlabs/eleven-multilingual-v2",
    voice: "voice_111111111111111111111",
    prompt: null,
    createdAt: 1,
  };
  expect(await embedProvenance(original, "mp3", facts)).toMatchObject({
    embedded: true,
  });
  expect(
    await embedProvenance(original, "mp3", {
      ...facts,
      model: "elevenlabs/music-v2",
    }),
  ).toMatchObject({
    bytes: original,
    embedded: false,
    reason: "unsupported-format",
  });
  const invalid = new Uint8Array([0, 1, 2]);
  expect(await embedProvenance(invalid, "mp3", facts)).toMatchObject({
    bytes: invalid,
    embedded: false,
    reason: "invalid-audio",
  });
});
it("lays the exact speech packets under a real video and refuses a shorter clip", async () => {
  const clip = await bytes(
    new URL(
      "../../../apps/prints/workbench/fixtures/viewer-generation.mp4",
      import.meta.url,
    ),
  );
  const voice = await bytes(george);
  const joined = await layVoiceUnderVideo(clip, voice);
  expect((await packets(joined.bytes, "mp4")).packets).toEqual(
    (await packets(voice)).packets,
  );
  const input = new Input({ formats: [MP4], source: new BufferSource(clip) });
  let duration: number;
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("missing video");
    duration = await track.computeDuration();
  } finally {
    input.dispose();
  }
  const original = await packets(voice);
  const count = Math.ceil(duration / original.duration) + 1;
  if (count > 40) throw new Error("The test clip exceeds bounded dialogue");
  const tooLong = await joinDialogueAudio(
    Array.from({ length: count }, () => voice),
    0,
    voice,
  );
  await expect(layVoiceUnderVideo(clip, tooLong.bytes)).rejects.toThrow(
    "shorter than its dialogue",
  );
});

it("measures a real clip and reports nothing for bytes that are no video", async () => {
  const clip = await bytes(
    new URL("./fixtures/assembly/over-duration.mp4", import.meta.url),
  );
  expect(await measureVideoSeconds(clip)).toBeGreaterThan(1200);
  expect(await measureVideoSeconds(clip.slice(0, 24))).toBeNull();
  expect(await measureVideoSeconds(new Uint8Array(64))).toBeNull();
});
