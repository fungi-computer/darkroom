import { afterEach, expect, it, vi } from "vitest";
import { generate, type MediaAiPort } from "../src/cloudflare/provider.js";
import {
  validateMediaGenerationSettings,
  validateMediaVideoSelection,
  mediaGenerationSettingsSchema,
} from "../src/index.js";

afterEach(() => vi.restoreAllMocks());
const legacy = {
  model: "bytedance/seedance-2.0",
  prompt: "a virtual mushroom knight waves",
  width: 854,
  height: 480,
  durationSeconds: 4,
};
it("keeps existing stored video settings valid and preserves omission across replay", () => {
  const settings = validateMediaGenerationSettings(legacy);
  expect(settings).not.toHaveProperty("useVirtualAvatar");
  expect(
    validateMediaGenerationSettings(
      mediaGenerationSettingsSchema.parse(JSON.parse(JSON.stringify(settings))),
    ),
  ).toEqual(settings);
});
it.each([false, true])(
  "carries the explicit AI-character choice %s to Seedance",
  async (useVirtualAvatar) => {
    const settings = validateMediaGenerationSettings({
      ...legacy,
      useVirtualAvatar,
    });
    expect(settings.useVirtualAvatar).toBe(useVirtualAvatar);
    const run = vi
      .fn<MediaAiPort["run"]>()
      .mockRejectedValue(new Error("fixture dispatch stop"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      generate({ run }, settings, [], undefined, {
        gateway: { id: "test-gateway" },
      }),
    ).rejects.toMatchObject({
      stage: "provider",
    });
    expect(run.mock.calls[0]?.[1]).toHaveProperty(
      "use_virtual_avatar",
      useVirtualAvatar,
    );
  },
);
it("preserves the flag through the path-only video selection", () => {
  expect(
    validateMediaVideoSelection({
      model: legacy.model,
      prompt: legacy.prompt,
      useVirtualAvatar: true,
    }),
  ).toHaveProperty("useVirtualAvatar", true);
});
it("refuses an AI-character flag on a model that does not support it", () => {
  expect(() =>
    validateMediaGenerationSettings({
      ...legacy,
      model: "google/veo-3.1",
      useVirtualAvatar: true,
    }),
  ).toThrow(/AI character/u);
});
