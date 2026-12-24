import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import webp from "node-webpmux";
import { create } from "xmlbuilder2";
import extract from "png-chunks-extract";
import encode from "png-chunks-encode";
import {
  embedProvenance,
  publicPictureCopy,
  type ProvenanceFacts,
} from "../src/provenance.js";
import { mediaSize } from "../src/media-size.js";

const facts: ProvenanceFacts = {
  printId: "media_op_abc123",
  model: "@cf/black-forest-labs/flux-2-klein-4b",
  prompt: "a fungus wearing a tiny hat & <raincoat>",
  createdAt: 1_770_000_000_000,
};
const forged =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:fungi="https://fungi.computer/ns/provenance/1.0/"><fungi:printId>FORGED</fungi:printId></rdf:Description></rdf:RDF></x:xmpmeta>';
const formats = ["png", "jpeg", "webp"] as const;
async function image(
  format: (typeof formats)[number],
  options: { lossless?: boolean; alpha?: boolean; xmp?: boolean } = {},
) {
  let pipeline = sharp({
    create: {
      width: 64,
      height: 48,
      channels: options.alpha ? 4 : 3,
      background: { r: 40, g: 90, b: 140, alpha: 0.4 },
    },
  });
  if (options.xmp) pipeline = pipeline.withXmp(forged);
  return pipeline
    .toFormat(format, { lossless: options.lossless ?? false })
    .toBuffer();
}
async function verify(original: Uint8Array, output: Uint8Array) {
  const before = await sharp(original)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const after = await sharp(output).raw().toBuffer({ resolveWithObject: true });
  expect(after).toEqual(before);
  const metadata = await sharp(output).metadata();
  expect(metadata.width).toBe(64);
  expect(metadata.height).toBe(48);
  const packet = metadata.xmp
    ? new TextDecoder().decode(metadata.xmp)
    : undefined;
  expect(packet).toBeDefined();
  if (!packet) throw new Error("Missing XMP");
  const document = create(packet);
  const values = document.node.ownerDocument ?? document.node;
  expect(values.textContent).toBeDefined();
  expect(packet).toContain("media_op_abc123");
  expect(packet).toContain("trainedAlgorithmicMedia");
  expect(packet).not.toContain("FORGED");
  expect(packet).not.toMatch(/actorUserId|costMilliunits/);
  return packet;
}
describe("the prompt is private unless the host opts in", () => {
  for (const format of formats) {
    it(`${format}: XMP has no fungi:prompt when the prompt is null, and has it when supplied`, async () => {
      const original = await image(format);
      const omitted = await embedProvenance(original, format, {
        ...facts,
        prompt: null,
      });
      expect(omitted.embedded).toBe(true);
      const omittedPacket = await verify(original, omitted.bytes);
      expect(omittedPacket).not.toContain("fungi:prompt");
      expect(omittedPacket).not.toContain("fungus");
      const included = await embedProvenance(original, format, facts);
      expect(await verify(original, included.bytes)).toContain(
        "<fungi:prompt>a fungus wearing a tiny hat &amp; &lt;raincoat&gt;</fungi:prompt>",
      );
    });
  }
});
describe("provenance preserves real provider images", () => {
  for (const format of formats) {
    it(`${format}: replaces provider XMP, preserves decoded pixels and is deterministic`, async () => {
      const original = await image(format, { xmp: true });
      const result = await embedProvenance(original, format, facts);
      expect(result.embedded).toBe(true);
      await verify(original, result.bytes);
      expect(await embedProvenance(original, format, facts)).toEqual(result);
      expect(
        (await embedProvenance(result.bytes, format, facts)).bytes,
      ).toEqual(result.bytes);
    });
  }
  for (const lossless of [false, true]) {
    it(`WebP ${lossless ? "VP8L alpha" : "VP8"}: dimensions come from pixels, not request`, async () => {
      const original = await image("webp", { lossless, alpha: lossless });
      const result = await embedProvenance(original, "webp", facts);
      expect(result.embedded).toBe(true);
      await verify(original, result.bytes);
    });
  }
  it("keeps Exif before the replacement JPEG packet and refuses truncated headers", async () => {
    const original = await sharp({
      create: { width: 64, height: 48, channels: 3, background: "#285a8c" },
    })
      .withExif({ IFD0: { Artist: "fixture" } })
      .jpeg()
      .toBuffer();
    const result = await embedProvenance(original, "jpeg", facts);
    expect(result.embedded).toBe(true);
    await verify(original, result.bytes);
    const text = new TextDecoder().decode(result.bytes);
    expect(text.indexOf("Exif")).toBeLessThan(
      text.indexOf("http://ns.adobe.com/xap/1.0/"),
    );
    for (const length of [2, 5, 16, original.length - 1]) {
      const truncated = original.subarray(0, length);
      expect(await embedProvenance(truncated, "jpeg", facts)).toMatchObject({
        embedded: false,
        bytes: truncated,
      });
    }
  });
  it("replaces legacy PNG text XMP rather than leaving a contradictory packet", async () => {
    const chunks = extract(await image("png"));
    chunks.splice(1, 0, {
      name: "tEXt",
      data: new TextEncoder().encode(`XML:com.adobe.xmp\0${forged}`),
    });
    const original = encode(chunks);
    const result = await embedProvenance(original, "png", facts);
    await verify(original, result.bytes);
    expect(
      extract(result.bytes).filter((chunk) =>
        ["iTXt", "tEXt"].includes(chunk.name),
      ),
    ).toHaveLength(1);
  });
  it("replaces XML-illegal prompt characters while keeping Unicode and escapes", async () => {
    const original = await image("png");
    const result = await embedProvenance(original, "png", {
      ...facts,
      prompt: "hi\u0001 & <moon> 🍄",
    });
    const packet = await verify(original, result.bytes);
    expect(packet.includes(String.fromCharCode(1))).toBe(false);
    expect(packet).toContain("🍄");
    expect(packet).toContain("&amp;");
  });
  it("preserves provider C2PA containers without invalidating signatures", async () => {
    const chunks = extract(await image("png"));
    chunks.splice(1, 0, {
      name: "caBX",
      data: new TextEncoder().encode("c2pa proof manifest"),
    });
    const signed = encode(chunks);
    const result = await embedProvenance(signed, "png", facts);
    expect(result).toMatchObject({ embedded: false, reason: "signed-image" });
    expect(result.bytes).toEqual(signed);
  });
  it("refuses malformed and mismatched containers without losing their bytes", async () => {
    for (const format of formats) {
      const invalid = new Uint8Array([1, 2, 3]);
      const result = await embedProvenance(invalid, format, facts);
      expect(result).toMatchObject({ embedded: false });
      expect(result.bytes).toEqual(invalid);
    }
    const png = await image("png");
    expect(await embedProvenance(png, "jpeg", facts)).toMatchObject({
      embedded: false,
      bytes: png,
    });
  });
  it("leaves unsupported GIF/video bytes intact with an explicit disposition", async () => {
    for (const format of ["gif", "mp4"] as const) {
      const original = new Uint8Array([1, 2, 3]);
      expect(await embedProvenance(original, format, facts)).toMatchObject({
        embedded: false,
        reason: "unsupported-format",
        bytes: original,
      });
    }
  });
});

describe("the public copy of a picture that hides its prompt", () => {
  const secret = "a secret prompt about a purple badger";
  const text = new TextEncoder().encode(secret);
  /** The image service's work: decode the pixels, encode them again. */
  const resize = async (bytes: Uint8Array) => {
    const { data, info } = await sharp(bytes, { failOn: "none" })
      .webp({ quality: 90 })
      .toBuffer({ resolveWithObject: true });
    return {
      bytes: new Uint8Array(data),
      format: "webp" as const,
      width: info.width,
      height: info.height,
    };
  };
  const pngWith = async (...chunks: { name: string; data: Uint8Array }[]) => {
    const parts = extract(await image("png"));
    parts.splice(1, 0, ...chunks);
    return encode(parts);
  };
  const jpegWith = async (marker: number) => {
    const bytes = await image("jpeg");
    const segment = Buffer.concat([
      Buffer.from([0xff, marker, 0, text.length + 2]),
      text,
    ]);
    return Buffer.concat([bytes.subarray(0, 2), segment, bytes.subarray(2)]);
  };
  const files = {
    "a JPEG comment and a byte after its end": async () =>
      Buffer.concat([await jpegWith(0xfe), Buffer.from("\n")]),
    "a JPEG APP2 that is no colour profile": () => jpegWith(0xe2),
    "text after the end of a JPEG": async () =>
      Buffer.concat([await image("jpeg"), text]),
    "text after the end of a PNG": async () =>
      Buffer.concat([await image("png"), text]),
    "a private PNG chunk": () => pngWith({ name: "prVt", data: text }),
    "an unsigned PNG that says c2pa": () =>
      pngWith({
        name: "tEXt",
        data: Buffer.concat([Buffer.from("c2pa\0"), text]),
      }),
    "a PNG whose Exif has a wrong checksum": async () => {
      const bytes = Buffer.from(await pngWith({ name: "eXIf", data: text }));
      const end = bytes.indexOf(Buffer.from(text)) + text.length;
      bytes.writeUInt32BE(1, end);
      return bytes;
    },
    "a WebP with an unannounced Exif chunk": async () => {
      const webp = await image("webp");
      const size = Buffer.alloc(4);
      size.writeUInt32LE(text.length);
      const bytes = Buffer.concat([
        webp,
        Buffer.from("EXIF"),
        size,
        text,
        Buffer.alloc(text.length % 2),
      ]);
      bytes.writeUInt32LE(bytes.length - 8, 4);
      return bytes;
    },
  } satisfies Record<string, () => Promise<Uint8Array>>;
  for (const [name, make] of Object.entries(files))
    it(`leaves out ${name}`, async () => {
      const dirty = await make();
      expect(Buffer.from(dirty).includes(secret)).toBe(true);
      const copy = Buffer.from(await publicPictureCopy(dirty, resize, facts));
      expect(copy.includes(secret)).toBe(false);
      const { xmp, exif, width, height } = await sharp(copy).metadata();
      expect([width, height]).toEqual([64, 48]);
      expect(exif).toBeUndefined();
      const mark = new TextDecoder().decode(xmp);
      expect(mark).toContain("trainedAlgorithmicMedia");
      expect(mark).toContain(facts.model);
      expect(mark).not.toMatch(/fungi:prompt|fungi:printId/u);
    });

  it("carries over nothing the image service leaves in its answer", async () => {
    const answer = new webp.Image();
    await answer.load(
      await sharp(await image("png"))
        .withExif({ IFD0: { ImageDescription: secret } })
        .webp()
        .toBuffer(),
    );
    answer.iccp = Buffer.from(secret);
    const kept = await answer.save(null);
    expect(kept.toString("latin1").split(secret)).toHaveLength(3);
    const copy = await publicPictureCopy(
      await image("png"),
      () =>
        Promise.resolve({ bytes: kept, format: "webp", width: 64, height: 48 }),
      facts,
    );
    expect(Buffer.from(copy).includes(secret)).toBe(false);
  });

  it("answers with an error, never the original, when there is no copy", async () => {
    const original = await image("png");
    const answers = [
      () => Promise.reject(new Error("image service down")),
      () =>
        Promise.resolve({
          bytes: new Uint8Array(original),
          format: "png" as const,
          width: 64,
          height: 48,
        }),
    ];
    for (const answer of answers)
      await expect(
        publicPictureCopy(original, answer, facts),
      ).rejects.toThrow();
  });
});

it("reads a picture's size as a viewer shows it", async () => {
  expect(await mediaSize(await image("png"), "image")).toEqual({
    width: 64,
    height: 48,
  });
  const turned = await sharp(await image("jpeg"))
    .withMetadata({ orientation: 6 })
    .toBuffer();
  expect(await mediaSize(turned, "image")).toEqual({ width: 48, height: 64 });
  const clip = await readFile(
    new URL(
      "../../../apps/prints/workbench/fixtures/viewer-generation.mp4",
      import.meta.url,
    ),
  );
  expect(await mediaSize(clip, "video")).toEqual({
    width: 1280,
    height: 720,
  });
  expect(await mediaSize(new Uint8Array([1, 2, 3]), "image")).toBeNull();
  expect(await mediaSize(new Uint8Array([1, 2, 3]), "video")).toBeNull();
});

it("gives up quickly on a file that only starts like a JPEG", async () => {
  // image-size before 2.1.0 needed quadratic time for such a file.
  const hostile = new Uint8Array(20 * 1024 * 1024);
  hostile.set([0xff, 0xd8, 0xff, 0xe0]);
  expect(await mediaSize(hostile, "image")).toBeNull();
});

it("reads the size of a picture above the resizer's byte limit from its start", async () => {
  const large = new Uint8Array(20 * 1024 * 1024);
  large.set(await image("png"));
  expect(await mediaSize(large, "image")).toEqual({ width: 64, height: 48 });
});
