import {
  MAX_ASSEMBLED_MEDIA_BYTES,
  MAX_ASSEMBLED_MEDIA_SECONDS,
} from "./media-assembly-contract.js";
import {
  BufferSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MP3,
  MP4,
  Mp3OutputFormat,
  Mp4OutputFormat,
  Output,
} from "mediabunny";
/**
 * What a guide clip is read with. A dynamic import of the package itself would
 * put all of it in a host's bundle; named here, only the used parts are.
 */
export { BufferSource, Input, MP4 };

/** A known input or duration refusal from the maintained media parser/muxer. */
export class MediaAssemblyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MediaAssemblyError";
  }
}

/** Actual encoded-frame boundaries in the joined speech, in milliseconds. */
export type DialogueTiming = Readonly<{
  index: number;
  startMs: number;
  endMs: number;
}>;
/** Byte-only result: maintained muxer types stay private to this module. */
export type AssembledAudio = Readonly<{
  bytes: Uint8Array;
  durationSeconds: number;
  timings: readonly DialogueTiming[];
}>;
const MAX_BYTES = MAX_ASSEMBLED_MEDIA_BYTES;
const MAX_PACKETS = 40_000;

function mediaInput(bytes: Uint8Array, format: "mp3" | "mp4") {
  if (bytes.length === 0 || bytes.length > MAX_BYTES)
    throw new MediaAssemblyError(
      "Media assembly needs a nonempty file of at most 32 MB.",
    );
  return new Input({
    formats: format === "mp3" ? [MP3] : [MP4],
    source: new BufferSource(bytes),
  });
}
function completedBytes(target: BufferTarget) {
  if (!target.buffer || target.buffer.byteLength > MAX_BYTES)
    throw new MediaAssemblyError(
      "The assembled output exceeds the 32 MB limit.",
    );
  return new Uint8Array(target.buffer);
}

/** Copy speech packets without decoding or changing the voice; whole silence frames make the requested gaps. */
export async function joinDialogueAudio(
  lines: readonly Uint8Array[],
  gapMs: number,
  silence: Uint8Array,
): Promise<AssembledAudio> {
  if (
    lines.length < 1 ||
    lines.length > 40 ||
    !Number.isInteger(gapMs) ||
    gapMs < 0 ||
    gapMs > 2000 ||
    lines.reduce((size, line) => size + line.length, 0) > MAX_BYTES
  )
    throw new MediaAssemblyError(
      "Dialogue needs 1–40 lines, a gap of 0–2000 ms and at most 32 MB of speech.",
    );
  const target = new BufferTarget();
  const output = new Output({ format: new Mp3OutputFormat(), target });
  const source = new EncodedAudioPacketSource("mp3");
  output.addAudioTrack(source);
  output.setMetadataTags({
    raw: {
      TXXX: {
        "AI voice": "preset dialogue",
      },
    },
  });
  await output.start();
  const timings: DialogueTiming[] = [];
  let offset = 0;
  let count = 0;
  let rate: number | undefined;
  let channels: number | undefined;
  for (const [index, bytes] of lines.entries()) {
    const input = mediaInput(bytes, "mp3");
    try {
      const track = await input.getPrimaryAudioTrack();
      const config = await track?.getDecoderConfig();
      if (!track || !config || (await track.getCodec()) !== "mp3")
        throw new MediaAssemblyError(
          "A dialogue line has no supported MP3 speech track.",
        );
      rate ??= config.sampleRate;
      channels ??= config.numberOfChannels;
      if (config.sampleRate !== rate || config.numberOfChannels !== channels)
        throw new MediaAssemblyError(
          "Dialogue speech tracks must use the same sample rate and channel count.",
        );
      if (
        offset + (await track.computeDuration()) >
        MAX_ASSEMBLED_MEDIA_SECONDS
      )
        throw new MediaAssemblyError(
          "Dialogue exceeds the 1200 seconds composition cap. Shorten it or split it into smaller parts.",
        );
      let first: number | undefined;
      let end = offset;
      for await (const packet of new EncodedPacketSink(track).packets()) {
        if (++count > MAX_PACKETS)
          throw new MediaAssemblyError(
            "The dialogue exceeds the encoded-frame limit.",
          );
        first ??= packet.timestamp;
        const timestamp = offset + packet.timestamp - first;
        await source.add(packet.clone({ timestamp }), {
          decoderConfig: config,
        });
        end = Math.max(end, timestamp + packet.duration);
      }
      if (first === undefined || end <= offset)
        throw new MediaAssemblyError("A dialogue line has no playable speech.");
      timings.push({ index, startMs: offset * 1000, endMs: end * 1000 });
      offset = end;
      if (index < lines.length - 1 && gapMs > 0) {
        const quiet = mediaInput(silence, "mp3");
        try {
          const quietTrack = await quiet.getPrimaryAudioTrack();
          const quietConfig = await quietTrack?.getDecoderConfig();
          const packet = quietTrack
            ? await new EncodedPacketSink(quietTrack).getFirstPacket()
            : null;
          if (
            !packet ||
            quietConfig?.sampleRate !== rate ||
            quietConfig.numberOfChannels !== channels ||
            packet.duration <= 0
          )
            throw new MediaAssemblyError(
              "This speech encoding cannot use the recorded silence frame.",
            );
          const frames = Math.ceil(gapMs / (packet.duration * 1000));
          for (let at = 0; at < frames; at += 1) {
            if (++count > MAX_PACKETS)
              throw new MediaAssemblyError(
                "The dialogue exceeds the encoded-frame limit.",
              );
            await source.add(packet.clone({ timestamp: offset }), {
              decoderConfig: quietConfig,
            });
            offset += packet.duration;
          }
        } finally {
          quiet.dispose();
        }
      }
    } finally {
      input.dispose();
    }
  }
  source.close();
  await output.finalize();
  return { bytes: completedBytes(target), durationSeconds: offset, timings };
}

/** How long a generated clip really is; null when it is no readable MP4. */
export async function readVideoSeconds(
  bytes: Uint8Array,
): Promise<number | null> {
  const clip = new Input({ formats: [MP4], source: new BufferSource(bytes) });
  try {
    if (!(await clip.canRead())) return null;
    const track = await clip.getPrimaryVideoTrack();
    return track === null ? null : await track.computeDuration();
  } finally {
    clip.dispose();
  }
}

/** Replace a generated clip's audio with the exact speech packets, refusing any truncation. */
export async function layVoiceUnderVideo(
  videoBytes: Uint8Array,
  voiceBytes: Uint8Array,
): Promise<Readonly<{ bytes: Uint8Array; durationSeconds: number }>> {
  const clip = mediaInput(videoBytes, "mp4");
  const speech = mediaInput(voiceBytes, "mp3");
  try {
    const videoTrack = await clip.getPrimaryVideoTrack();
    const audioTrack = await speech.getPrimaryAudioTrack();
    const videoConfig = await videoTrack?.getDecoderConfig();
    const audioConfig = await audioTrack?.getDecoderConfig();
    const codec = await videoTrack?.getCodec();
    if (
      !videoTrack ||
      !audioTrack ||
      !videoConfig ||
      !audioConfig ||
      !codec ||
      (await audioTrack.getCodec()) !== "mp3"
    )
      throw new MediaAssemblyError(
        "The clip needs a supported video track and an MP3 dialogue track.",
      );
    const durationSeconds = await videoTrack.computeDuration();
    const voiceSeconds = await audioTrack.computeDuration();
    if (
      durationSeconds > MAX_ASSEMBLED_MEDIA_SECONDS ||
      voiceSeconds > MAX_ASSEMBLED_MEDIA_SECONDS
    )
      throw new MediaAssemblyError(
        "The clip or dialogue exceeds the 1200 seconds composition cap. Choose a shorter print.",
      );
    if (voiceSeconds > durationSeconds + 0.001)
      throw new MediaAssemblyError(
        "The clip is shorter than its dialogue. Generate a longer clip; speech will not be cut.",
      );
    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat(), target });
    const video = new EncodedVideoPacketSource(codec);
    const audio = new EncodedAudioPacketSource("mp3");
    output.addVideoTrack(video);
    output.addAudioTrack(audio);
    output.setMetadataTags({ comment: "AI voice · exact preset dialogue" });
    await output.start();
    await Promise.all([
      (async () => {
        for await (const packet of new EncodedPacketSink(videoTrack).packets())
          await video.add(packet, { decoderConfig: videoConfig });
        video.close();
      })(),
      (async () => {
        for await (const packet of new EncodedPacketSink(audioTrack).packets())
          await audio.add(packet, { decoderConfig: audioConfig });
        audio.close();
      })(),
    ]);
    await output.finalize();
    return { bytes: completedBytes(target), durationSeconds };
  } finally {
    clip.dispose();
    speech.dispose();
  }
}

/** Add AI voice disclosure while preserving every speech packet. */
export async function tagVoiceAudio(bytes: Uint8Array): Promise<Uint8Array> {
  const result = await joinDialogueAudio([bytes], 0, bytes);
  return result.bytes;
}

/** The size a player shows this MP4 at, or null when it has no video. */
export async function videoSize(
  bytes: Uint8Array,
): Promise<Readonly<{ width: number; height: number }> | null> {
  const clip = mediaInput(bytes, "mp4");
  try {
    const track = await clip.getPrimaryVideoTrack();
    return track === null
      ? null
      : {
          width: await track.getDisplayWidth(),
          height: await track.getDisplayHeight(),
        };
  } finally {
    clip.dispose();
  }
}
