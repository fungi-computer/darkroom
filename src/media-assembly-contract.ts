import * as z from "zod";
import { mediaRequestIdSchema } from "@fungi.computer/agar/media-request-id";
import { mediaLibraryPathSchema } from "@fungi.computer/agar/media-library";
import * as Schema from "effect/Schema";
import { voiceRefSchema } from "./voice-identity.js";

/** One input/output byte budget shared by the parser, host read and muxer. */
export const MAX_ASSEMBLED_MEDIA_BYTES = 32 * 1024 * 1024;

/** Maximum measured duration of a saved composition. */
export const MAX_ASSEMBLED_MEDIA_SECONDS = 1200;

/** A local composition names only retained operations; paths and provider identities grant no read authority. */
export const mediaAssemblyRecipeSchema = /* @__PURE__ */ z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.strictObject({
      /** Which retained-media composition to perform. */
      kind: z.literal("dialogue"),
      /** Completed speech operation identities in playback order. */
      sources: z.array(mediaRequestIdSchema).min(1).max(40),
      /** Requested silence between speech lines, in milliseconds. */
      gapMs: z.number().int().min(0).max(2000),
    }),
    z.strictObject({
      /** Which retained-media composition to perform. */
      kind: z.literal("video-voice"),
      /** Recorded video source and the generation facts it retains. */
      video: mediaRequestIdSchema,
      /** Completed speech or dialogue operation identity. */
      audio: mediaRequestIdSchema,
    }),
  ]),
);
/** Validated immutable local composition recipe. */
export type MediaAssemblyRecipe = z.output<typeof mediaAssemblyRecipeSchema>;

/** Bounded trusted metadata retained beside the assembled bytes for exact replay. */
export const mediaAssemblyMetadataSchema = /* @__PURE__ */ z.lazy(() => {
  const metadataFields = {
    /** Measured duration of the encoded output, in seconds. */
    durationSeconds: z.number().positive().max(MAX_ASSEMBLED_MEDIA_SECONDS),
    /** Actual spoken-line bounds, excluding inter-line silence. */
    timings: z
      .array(
        z.strictObject({
          /** Zero-based line index. */
          index: z.number().int().min(0).max(39),
          /** First encoded speech frame on the output timeline. */
          startMs: z.number().nonnegative(),
          /** End of the final encoded speech frame. */
          endMs: z.number().positive(),
        }),
      )
      .max(40),
    /** Opaque Team voice references retained privately with the operation. */
    voices: z
      .array(
        z
          .string()
          .min(1)
          .max(64)
          .refine(
            (value) => voiceRefSchema.safeParse(value).success,
            "Invalid saved voice reference",
          ),
      )
      .max(40),
  };
  return z.discriminatedUnion("kind", [
    z.strictObject({
      /** Joined character speech. */
      kind: z.literal("dialogue"),
      ...metadataFields,
    }),
    z.strictObject({
      /** Which retained-media composition to perform. */
      kind: z.literal("video-voice"),
      ...metadataFields,
      /** Recorded video source and the generation facts it retains. */
      video: z.strictObject({
        /** Original provider model recorded for the video. */
        model: z.string().min(1).max(256),
        /** Original prompt recorded for the video. */
        prompt: z.string().max(32768),
        /** Recorded video width in pixels. */
        width: z.number().int().positive(),
        /** Recorded video height in pixels. */
        height: z.number().int().positive(),
      }),
    }),
  ]);
});
/** Public facts produced by the maintained muxer and trusted retained source records. */
export type MediaAssemblyMetadata = z.output<
  typeof mediaAssemblyMetadataSchema
>;

/** An App chooses its folder; the admitted host supplies Computer and owner authority. */
export const mediaAssemblyBindingInputSchema = /* @__PURE__ */ z.lazy(() =>
  z.strictObject({
    /** Canonical operation identity, reused for exact replay. */
    requestId: mediaRequestIdSchema,
    /** App-selected absolute library folder on the admitted Computer. */
    libraryPath: z
      .string()
      .refine(
        Schema.is(mediaLibraryPathSchema),
        "Select an absolute library folder",
      ),
    /** Immutable recipe or trusted composition facts. */
    assembly: mediaAssemblyRecipeSchema,
  }),
);
/** Saved local composition, with no invented provider model or extra provider charge. */
export const mediaAssemblyResultSchema = /* @__PURE__ */ z.lazy(() =>
  z.strictObject({
    /** Written output size in bytes. */
    bytes: z.number().int().positive(),
    /** Actual encoding of the saved output. */
    format: z.enum({
      /** Encoded MP3 speech. */
      mp3: "mp3",
      /** MP4 video with its exact speech track. */
      mp4: "mp4",
    }),
    /** Local composition adds no provider charge. */
    costMilliunits: z.literal(0),
    /** Fixed host-admitted output path. */
    path: z.string().min(1).max(1024),
    /** Immutable recipe or trusted composition facts. */
    assembly: mediaAssemblyMetadataSchema,
  }),
);
/** The scoped binding's composition result. */
export const appMediaAssemblyResultSchema = /* @__PURE__ */ z.lazy(() =>
  mediaAssemblyResultSchema
    .unwrap()
    .omit({ path: true })
    .extend({
      /** Computer and output path admitted by the host. */
      destination: z.strictObject({
        /** Host-admitted Computer identity. */
        computerId: z.string().min(1),
        /** Fixed host-admitted output path. */
        path: z.string().min(1).max(1024),
      }),
    }),
);
