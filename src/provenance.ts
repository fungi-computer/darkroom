import { getMediaModel } from "./model-catalog.js";
import { Buffer as NodeBuffer } from "node:buffer";
import { replacePngXmp } from "./provenance-png.js";
import { replaceJpegXmp } from "./provenance-jpeg.js";
import { hasC2paSignature } from "./provenance-signed.js";
import type { ImageFormat } from "./index.js";
import type { ImageResizer } from "./preview-response.js";
import { reportCatchFailure } from "./failure.js";

/** Public file facts only; actor, namespace, billing and reference paths stay private. */
export type ProvenanceFacts = Readonly<{
  printId: string;
  model: string;
  /**
   * The prompt to publish in the file's XMP, or null to leave it out. The host
   * decides per generation; a prompt is private unless the host opts in.
   */
  prompt: string | null;
  createdAt: number;
}>;
export type ProvenanceEmbedResult =
  | Readonly<{ bytes: Uint8Array; embedded: true }>
  | Readonly<{
      bytes: Uint8Array;
      embedded: false;
      reason:
        | "unsupported-format"
        | "signed-image"
        | "invalid-image"
        | "invalid-audio";
    }>;

// The XMP builder and WebP muxer load on the first embed: a Worker that hosts
// this module never pays to evaluate them at startup.
async function packet(
  facts: Omit<ProvenanceFacts, "printId"> &
    Readonly<{ printId: string | null }>,
): Promise<string> {
  const { create } = await import("xmlbuilder2");
  const document = create({ invalidCharReplacement: "�" });
  const description = document
    .ele("adobe:ns:meta/", "x:xmpmeta")
    .ele("http://www.w3.org/1999/02/22-rdf-syntax-ns#", "rdf:RDF")
    .ele("rdf:Description")
    .att("rdf:about", "")
    .att("xmlns:xmp", "http://ns.adobe.com/xap/1.0/")
    .att("xmlns:Iptc4xmpExt", "http://iptc.org/std/Iptc4xmpExt/2008-02-29/")
    .att("xmlns:fungi", "https://fungi.computer/ns/provenance/1.0/");
  description
    .ele("xmp:CreateDate")
    .txt(new Date(facts.createdAt).toISOString());
  description
    .ele("Iptc4xmpExt:DigitalSourceType")
    .txt(
      "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia",
    );
  if (facts.printId !== null)
    description.ele("fungi:printId").txt(facts.printId);
  description.ele("fungi:model").txt(facts.model);
  if (facts.prompt !== null) description.ele("fungi:prompt").txt(facts.prompt);
  return document.end({ headless: true });
}

async function embedWebp(bytes: Uint8Array, xmp: string): Promise<Uint8Array> {
  const { default: webp } = await import("node-webpmux");
  const image = new webp.Image();
  await image.load(NodeBuffer.from(bytes));
  image.xmp = NodeBuffer.from(xmp, "utf8");
  return image.save(null);
}

/** Largest side of a picture's public copy, the resizer's own limit. */
const PUBLIC_COPY_SIDE = 4096;

/**
 * A picture for a page that hides its prompt. Suppliers may write the prompt
 * anywhere in a file, so nothing of the original file is kept: the image
 * service decodes its pixels and encodes them again as WebP, and the muxer
 * writes only that image and our own AI mark (IPTC's digital source type). A
 * supplier's signature cannot cover new bytes, so the mark takes its place.
 * Throws when there is no such copy; the original is never the answer.
 */
export async function publicPictureCopy(
  bytes: Uint8Array,
  resize: ImageResizer,
  facts: Readonly<{ model: string; createdAt: number }>,
): Promise<Uint8Array> {
  const copy = await resize(bytes, {
    width: PUBLIC_COPY_SIDE,
    quality: 90,
    format: "webp",
  });
  const { default: webp } = await import("node-webpmux");
  const image = new webp.Image();
  // Reads WebP only, so an answer in another format is refused here.
  await image.load(NodeBuffer.from(copy.bytes));
  image.exif = undefined;
  // A colour profile holds free text as well; without one, a viewer takes sRGB.
  image.iccp = undefined;
  image.xmp = NodeBuffer.from(
    await packet({ ...facts, printId: null, prompt: null }),
    "utf8",
  );
  return image.save(null);
}

/** Deterministic enrichment. A failed embed never replaces or loses paid bytes.
 * Conservative C2PA detection preserves signed outputs unchanged rather than
 * claiming their old signatures still cover a modified file. */
export async function embedProvenance(
  bytes: Uint8Array,
  format: ImageFormat | "mp4" | "mp3",
  facts: ProvenanceFacts,
): Promise<ProvenanceEmbedResult> {
  if (format === "mp3") {
    if (getMediaModel(facts.model)?.audio?.mode !== "speech")
      return { bytes, embedded: false, reason: "unsupported-format" };
    try {
      const { tagVoiceAudio } = await import("./audio-assembly.js");
      return {
        bytes: await tagVoiceAudio(bytes),
        embedded: true,
      };
    } catch (cause) {
      reportCatchFailure("embed-voice-provenance", cause);
      return { bytes, embedded: false, reason: "invalid-audio" };
    }
  }
  if (format === "gif" || format === "mp4")
    return { bytes, embedded: false, reason: "unsupported-format" };
  if (hasC2paSignature(bytes))
    return { bytes, embedded: false, reason: "signed-image" };
  try {
    const xmp = await packet(facts);
    const output =
      format === "png"
        ? replacePngXmp(bytes, xmp)
        : format === "jpeg"
          ? replaceJpegXmp(bytes, xmp)
          : await embedWebp(bytes, xmp);
    return { bytes: output, embedded: true };
  } catch (cause) {
    reportCatchFailure("embed-provenance", cause);
    return { bytes, embedded: false, reason: "invalid-image" };
  }
}
