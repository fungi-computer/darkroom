import { generateAndDownload as generate } from "./fixtures/generate-and-download.fixture.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { readFile } from "node:fs/promises";
import * as ts from "typescript";
import { type MediaAiPort } from "../src/cloudflare/provider.js";
import { validateMediaGenerationSettings } from "../src/index.js";
import {
  MediaExecutionError,
  MediaSafetyFilterRefusal,
} from "../src/execution-error.js";

// The cheapest catalog video selection. These tests never dispatch to a provider.
const settings = validateMediaGenerationSettings({
  model: "bytedance/seedance-2.0-mini",
  prompt: "fern fronds unfurling",
  width: 854,
  height: 480,
  durationSeconds: 4,
});
const resultUrl = "https://results.example/clip.mp4";
const completed: MediaAiPort = {
  run: () =>
    Promise.resolve({
      state: "Completed",
      result: { video: resultUrl },
    }),
};
const mp4 = Uint8Array.from([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);

describe("video provider failure diagnostics", () => {
  it("reaches the real video decoder and output download with offline ports", async () => {
    const downloaded: string[] = [];
    const fetchResult: typeof fetch = (input) => {
      downloaded.push(
        input instanceof Request
          ? input.url
          : input instanceof URL
            ? input.href
            : input,
      );
      return Promise.resolve(new Response(mp4));
    };
    await expect(
      generate(
        completed,
        settings,
        [],
        undefined,
        { gateway: { id: "test-gateway" } },
        fetchResult,
      ),
    ).resolves.toEqual({ bytes: mp4, format: "mp4" });
    expect(downloaded).toEqual([resultUrl]);
  });

  it("sends Seedance 2.0 Mini the request its Cloudflare schema documents", async () => {
    // https://developers.cloudflare.com/ai/models/bytedance/seedance-2.0-mini/
    // prompt, integer duration (4-12), resolution 480p|720p, aspect_ratio, and
    // an optional generate_audio; the answer is {state, result: {video}}.
    const run = vi.fn<MediaAiPort["run"]>(() =>
      Promise.resolve({ state: "Completed", result: { video: resultUrl } }),
    );
    const prompt = validateMediaGenerationSettings({
      model: "bytedance/seedance-2.0-mini",
      prompt: "a tiny house made of mushrooms",
      width: 1280,
      height: 720,
      durationSeconds: 5,
    });
    await generate(
      { run },
      prompt,
      [],
      undefined,
      { gateway: { id: "test-gateway" } },
      () => Promise.resolve(new Response(mp4)),
    );
    expect(run).toHaveBeenCalledExactlyOnceWith(
      "bytedance/seedance-2.0-mini",
      {
        prompt: "a tiny house made of mushrooms",
        duration: 5,
        resolution: "720p",
        aspect_ratio: "16:9",
        generate_audio: true,
        // Required by every Seedance input schema (additionalProperties: false).
        camera_fixed: false,
        fps: 24,
        use_virtual_avatar: false,
        watermark: false,
      },
      {
        gateway: { id: "test-gateway" },
        extraHeaders: { "cf-aig-collect-log-payload": "false" },
      },
    );
  });

  it.each([
    ["bytedance/seedance-2.0", false],
    ["bytedance/seedance-2.0-fast", false],
    ["bytedance/seedance-2.0-mini", false],
    ["bytedance/seedance-2.5", true],
  ] as const)(
    "%s sends every field its input schema requires",
    async (model, container) => {
      // Each Seedance schema.json lists these in `required` and sets
      // additionalProperties false; the gateway answers a body without them
      // with its 7003 "User Input Error" refusal.
      const required = [
        "prompt",
        "duration",
        "resolution",
        "aspect_ratio",
        "fps",
        "camera_fixed",
        "watermark",
        "use_virtual_avatar",
        ...(container ? ["output_format"] : []),
      ];
      const run = vi.fn<MediaAiPort["run"]>((_model, input) => {
        const body = z.record(z.string(), z.unknown()).parse(input);
        const missing = required.filter((field) => !Object.hasOwn(body, field));
        return missing.length > 0
          ? Promise.reject(
              new Error(
                `7003: Model execution failed (User Input Error): ${missing.join(", ")} is required`,
              ),
            )
          : Promise.resolve({
              state: "Completed",
              result: { video: resultUrl },
            });
      });
      const checked = validateMediaGenerationSettings({
        model,
        prompt: "a tiny house made of mushrooms",
        width: 1280,
        height: 720,
        durationSeconds: 5,
      });
      await expect(
        generate(
          { run },
          checked,
          [],
          undefined,
          { gateway: { id: "test-gateway" } },
          () => Promise.resolve(new Response(mp4)),
        ),
      ).resolves.toEqual({ bytes: mp4, format: "mp4" });
    },
  );

  it("classifies an input refusal without carrying supplier prose", async () => {
    // The gateway's documented "7003: Model execution failed (User Input
    // Error): <reason>" refusal; its reason is plain words.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refusal = new Error(
      "7003: Model execution failed (User Input Error): resolution 1080p is not supported",
    );
    const ai: MediaAiPort = { run: () => Promise.reject(refusal) };
    await expect(
      generate(ai, settings, [], undefined, {
        gateway: { id: "test-gateway" },
      }),
    ).rejects.toMatchObject({
      stage: "provider",
      provider: {
        code: 7003,
        reason: "invalid_input",
      },
    });
  });

  it("retains a bounded provider category and code without the upstream message", async () => {
    // Workers AI's ordinary Error representation, not an executable-object fixture.
    const failure = new Error("3031: sanitized upstream failure");
    failure.name = "InferenceUpstreamError";
    const ai: MediaAiPort = { run: () => Promise.reject(failure) };
    await expect(
      generate(ai, settings, [], undefined, {
        gateway: { id: "test-gateway" },
      }),
    ).rejects.toMatchObject({
      stage: "provider",
      provider: { category: "InferenceUpstreamError", code: 3031 },
    });
  });

  it("retains the native HTTP status when downloading a completed video fails", async () => {
    let downloads = 0;
    const fetchResult: typeof fetch = () => {
      downloads++;
      return Promise.resolve(new Response(null, { status: 503 }));
    };
    await expect(
      generate(
        completed,
        settings,
        [],
        undefined,
        { gateway: { id: "test-gateway" } },
        fetchResult,
      ),
    ).rejects.toMatchObject({
      stage: "normalization",
      provider: { category: "result_download", status: 503 },
    });
    expect(downloads).toBe(1);
  });

  it("does not expose an arbitrary upstream name, message or cause in diagnostic JSON", async () => {
    const marker = "synthetic-private-prompt-and-result-url";
    const failure = new Error(marker);
    failure.name = marker;
    const ai: MediaAiPort = { run: () => Promise.reject(failure) };
    const error: unknown = await generate(ai, settings, [], undefined, {
      gateway: { id: "test-gateway" },
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(MediaExecutionError);
    expect(error).toMatchObject({
      stage: "provider",
      provider: { category: "Error", code: null },
    });
    expect(JSON.stringify(error)).not.toContain(marker);
  });

  it("preserves safety-refusal identity without exposing the refusal message", async () => {
    const marker = "synthetic-private-safety-details";
    const failure = new Error(
      `3031: AiError: Input prompt contains NSFW content. ${marker}`,
    );
    failure.name = "InferenceUpstreamError";
    const ai: MediaAiPort = { run: () => Promise.reject(failure) };
    const error: unknown = await generate(ai, settings, [], undefined, {
      gateway: { id: "test-gateway" },
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(MediaSafetyFilterRefusal);
    expect(error).toMatchObject({
      provider: { category: "InferenceUpstreamError", code: 3031 },
    });
    expect(JSON.stringify(error)).not.toContain(marker);
  });
});

describe("safe provider diagnostic contract", () => {
  it("does not add Effect imports to the generated error declaration", async () => {
    const declaration = await readFile(
      new URL("../dist/execution-error.d.ts", import.meta.url),
      "utf8",
    );
    const source = ts.createSourceFile(
      "execution-error.d.ts",
      declaration,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const effectReferences: string[] = [];
    function visit(node: ts.Node) {
      if (
        ts.isStringLiteral(node) &&
        (node.text === "effect" || node.text.startsWith("effect/"))
      )
        effectReferences.push(node.text);
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(effectReferences).toEqual([]);
  });
});
