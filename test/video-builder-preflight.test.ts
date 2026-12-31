import { expect, it } from "vitest";
import { gatewayInput } from "../src/gateway-models.js";
import {
  validateMediaGenerationSettings,
  validateMediaVideoSelection,
  videoAdmissionRefusal,
} from "../src/index.js";

const models = [
  "bytedance/seedance-2.5",
  "bytedance/seedance-2.0",
  "bytedance/seedance-2.0-mini",
  "bytedance/seedance-2.0-fast",
] as const;
const picture = {
  bytes: new Uint8Array([1]),
  format: "png" as const,
  width: 640,
  height: 320,
};
const clip = {
  bytes: new Uint8Array([1]),
  mimeType: "audio/wav" as const,
  durationSeconds: 2,
};
function settings(model: string, audio = false) {
  return validateMediaGenerationSettings({
    model,
    prompt: "a fern moves",
    width: 1280,
    height: 720,
    references: [{ computerId: "c", path: "/picture", role: "first-frame" }],
    audioReferences: audio ? [{ computerId: "c", path: "/sound" }] : [],
  });
}

it.each(models.slice(1))(
  "keeps stored 9:21 readable but refuses new %s admission",
  (model) => {
    expect(() =>
      gatewayInput({
        ...settings(model),
        references: [],
        width: 480,
        height: 1120,
        resolution: "480p",
        aspectRatio: "9:21",
      }),
    ).not.toThrow();
    const stored = validateMediaVideoSelection({
      model,
      prompt: "a fern moves",
      resolution: "720p",
      aspectRatio: "9:21",
    });
    expect(stored).toMatchObject({ width: 720, height: 1680 });
    expect(videoAdmissionRefusal(stored)).toContain("Choose 9:16");
  },
);

it.each(["bytedance/seedance-2.0", "bytedance/seedance-2.0-mini"])(
  "rechecks saved 2.5 settings against the changed model %s",
  (model) => {
    const saved = settings(models[0]);
    expect(() =>
      gatewayInput({ ...saved, model, durationSeconds: 30 }, [picture]),
    ).toThrow(/durationSeconds/);
    const withAudio = settings(models[0], true);
    expect(() =>
      gatewayInput({ ...withAudio, model }, [picture], "png", [clip]),
    ).toThrow("does not take audio references");
    const many = Array.from({ length: 5 }, (_, index) => ({
      computerId: "c",
      path: `/picture-${String(index)}`,
      role: "reference" as const,
    }));
    const withFivePictures = validateMediaGenerationSettings({
      ...saved,
      references: many,
      audioReferences: [...(saved.audioReferences ?? [])],
    });
    expect(() =>
      gatewayInput(
        { ...withFivePictures, model },
        many.map(() => picture),
      ),
    ).toThrow("at most 4 reference images");
    expect(() =>
      gatewayInput(
        {
          ...saved,
          model,
          references: [
            { computerId: "c", path: "/first", role: "first-frame" },
            { computerId: "c", path: "/reference", role: "reference" },
          ],
        },
        [picture, picture],
      ),
    ).toThrow("Frames and references cannot be mixed");
  },
);
