import { generateAndDownload as generate } from "./fixtures/generate-and-download.fixture.js";
import { createMediaService } from "../src/server.js";
import type { MediaProvider } from "../src/index.js";
import { MediaOperationOwner } from "../src/media-operation-owner.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";
import { mediaRequestIds } from "@fungi.computer/agar/media-request-id";
import { afterEach, expect, it, vi } from "vitest";
import {
  createWorkersAiMediaProvider,
  type MediaAiPort,
} from "../src/cloudflare/provider.js";
import {
  listMediaModels,
  validateMediaGenerationSettings,
} from "../src/index.js";
import { isGatewayModel } from "../src/gateway-models.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
).toString("base64");

it("refuses a missing gateway before a Workers AI generation is sent", async () => {
  const run = vi.fn<MediaAiPort["run"]>().mockResolvedValue({ image: png });
  const settings = validateMediaGenerationSettings({
    model: "@cf/black-forest-labs/flux-1-schnell",
    prompt: "fixture",
    width: 1024,
    height: 768,
  });
  await expect(generate({ run }, settings, [])).rejects.toMatchObject({
    name: "MediaExecutionError",
    stage: "provider",
    provider: {
      category: "Error",
      code: null,
      reason: "gateway_not_configured",
    },
  });
  expect(run).not.toHaveBeenCalled();
});

const bindingModels = listMediaModels()
  .filter((model) => model.input.transport === "json")
  .map((model) => model.id)
  .filter((id) => !isGatewayModel(id));
const formModels = listMediaModels()
  .filter((model) => model.input.transport === "multipart")
  .map((model) => model.id);

const gatewayKeys = {
  AI_GATEWAY_ACCOUNT_ID: "acct1",
  AI_GATEWAY_ID: "gw1",
  AI_GATEWAY_AUTH_TOKEN: "fixture-gateway-token",
};

it.each(bindingModels)(
  "sends %s through the AI Gateway on the binding",
  async (model) => {
    const run = vi.fn<MediaAiPort["run"]>().mockResolvedValue({ image: png });
    const signal = new AbortController().signal;
    const settings = validateMediaGenerationSettings({
      model,
      prompt: "fixture",
      width: 512,
      height: 512,
    });
    await generate({ run }, settings, [], signal, {
      gateway: { id: "default" },
    });
    expect(run).toHaveBeenCalledOnce();
    const [, , options] = run.mock.calls[0] ?? [];
    expect(options?.signal).toBe(signal);
    expect(options?.gateway).toEqual({ id: "default" });
    expect(options?.extraHeaders).toMatchObject({
      "cf-aig-collect-log-payload": "false",
    });
  },
);

it.each(formModels)(
  "delivers the prompt of %s to the provider as a form through the gateway",
  async (model) => {
    // What leaves the process, whichever door takes it. With a gateway the
    // binding sends `JSON.stringify({ inputs, options })` (workerd ai-api.ts).
    const sent: string[] = [];
    const requests: Request[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      sent.push(await request.clone().text());
      return Response.json({ success: true, result: { image: png } });
    });
    const run = vi.fn<MediaAiPort["run"]>((_, input, options) => {
      sent.push(JSON.stringify({ inputs: input, options }));
      return Promise.resolve({ image: png });
    });
    const provider = createWorkersAiMediaProvider(
      { run },
      { gateway: { id: "gw1" } },
      gatewayKeys,
    );

    await expect(
      provider(
        validateMediaGenerationSettings({
          model,
          prompt: "a fern in fog",
          width: 512,
          height: 384,
        }),
        [],
      ),
    ).resolves.toMatchObject({ format: "png" });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('name="prompt"\r\n\r\na fern in fog\r\n');
    expect(sent[0]).toContain('name="width"\r\n\r\n512\r\n');
    expect(run).not.toHaveBeenCalled();
    const [request] = requests;
    expect(request?.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/acct1/ai/run/${model}`,
    );
    expect(request?.headers.get("content-type")).toMatch(
      /^multipart\/form-data; boundary=/u,
    );
    expect(request?.headers.get("cf-aig-gateway-id")).toBe("gw1");
    expect(request?.headers.get("cf-aig-collect-log-payload")).toBe("false");
    expect(request?.headers.get("authorization")).toBe(
      "Bearer fixture-gateway-token",
    );
  },
);

const flux = validateMediaGenerationSettings({
  model: "@cf/black-forest-labs/flux-2-klein-4b",
  prompt: "fixture",
  width: 512,
  height: 512,
});

it.each(Object.keys(gatewayKeys))(
  "sends no form anywhere without %s",
  async (missing) => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    const run = vi.fn<MediaAiPort["run"]>();
    await expect(
      createWorkersAiMediaProvider(
        { run },
        { gateway: { id: "gw1" } },
        Object.fromEntries(
          Object.entries(gatewayKeys).filter(([name]) => name !== missing),
        ),
      )(flux, []),
    ).rejects.toMatchObject({
      stage: "provider",
      provider: { reason: "gateway_not_configured" },
    });
    expect(send).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  },
);

it("retries a form once for capacity and names the gateway's refusal", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const prompts: unknown[] = [];
  const send = vi.fn(async (input: RequestInfo, init?: RequestInit) => {
    prompts.push((await new Request(input, init).formData()).get("prompt"));
    return Response.json(
      {
        success: false,
        errors: [{ code: 3040, message: "Capacity temporarily exceeded" }],
      },
      { status: 429 },
    );
  });
  vi.stubGlobal("fetch", send);
  await expect(
    createWorkersAiMediaProvider(
      { run: vi.fn<MediaAiPort["run"]>() },
      undefined,
      gatewayKeys,
    )(flux, []),
  ).rejects.toMatchObject({
    stage: "provider",
    provider: { code: 3040, reason: "rate_limited" },
  });
  // Each attempt carries the whole form.
  expect(prompts).toEqual(["fixture", "fixture"]);
});

it.each([
  [429, "", "rate_limited"],
  [502, "<html>bad gateway</html>", "provider_unavailable"],
  [503, "", "provider_unavailable"],
  [504, "<html>timeout</html>", "timeout"],
  [429, '{"errors":[{"code":9999,"message":"Slow down"}]}', "rate_limited"],
  [429, '{"errors":[{"code":2003,"message":"Rate limited"}]}', "rate_limited"],
  [
    429,
    '{"errors":[{"code":3036,"message":"Daily allocation used"}]}',
    "spending_limit",
  ],
])("names the cause of HTTP %i %s on a form", async (status, body, reason) => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", () => Promise.resolve(new Response(body, { status })));
  await expect(
    createWorkersAiMediaProvider(
      { run: vi.fn<MediaAiPort["run"]>() },
      undefined,
      gatewayKeys,
    )(flux, []),
  ).rejects.toMatchObject({ stage: "provider", provider: { reason } });
});

const video = validateMediaGenerationSettings({
  model: "bytedance/seedance-2.0-mini",
  prompt: "fern fronds unfurling",
  width: 854,
  height: 480,
  durationSeconds: 4,
});
const frame = Buffer.from(png, "base64");
const mp4 = Uint8Array.from([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);

it.each([
  ["a text-only video", video, []],
  [
    "a first-frame video",
    {
      ...video,
      references: [
        {
          computerId: "pictures",
          path: "panel.png",
          role: "first-frame" as const,
        },
      ],
    },
    [{ bytes: frame, format: "png" as const, width: 1, height: 1 }],
  ],
])("%s retains the host gateway option", async (_, settings, references) => {
  const run = vi.fn<MediaAiPort["run"]>().mockResolvedValue({
    state: "Completed",
    result: { video: "https://results.example/clip.mp4" },
  });
  await expect(
    generate(
      { run },
      settings,
      references,
      undefined,
      { gateway: { id: "default" } },
      () => Promise.resolve(new Response(mp4)),
    ),
  ).resolves.toEqual({ bytes: mp4, format: "mp4" });
  const [, input, options] = run.mock.calls[0] ?? [];
  expect(input !== undefined && "image" in input).toBe(references.length > 0);
  expect(options?.gateway).toEqual({ id: "default" });
  expect(options?.extraHeaders).toMatchObject({
    "cf-aig-collect-log-payload": "false",
  });
});

it.each([
  ["absent options", undefined],
  ["absent gateway", {}],
  ["empty name", { gateway: { id: "" } }],
  ["blank name", { gateway: { id: " \t " } }],
] as const)(
  "refuses %s before gateway video or audio can run",
  async (_, options) => {
    for (const settings of [
      video,
      validateMediaGenerationSettings({
        model: "elevenlabs/eleven-v3",
        prompt: "Hello fern.",
      }),
    ]) {
      const run = vi.fn<MediaAiPort["run"]>().mockResolvedValue({ image: png });
      await expect(
        generate({ run }, settings, [], undefined, options),
      ).rejects.toMatchObject({
        name: "MediaExecutionError",
        stage: "provider",
        provider: {
          reason: "gateway_not_configured",
        },
      });
      expect(run).not.toHaveBeenCalled();
    }
  },
);

type GatewayFailureCopy = { gatewayUnavailableHelp?: string };

it.each([
  [
    "@cf/black-forest-labs/flux-2-klein-4b",
    "Images are",
    { width: 1024, height: 768 },
  ],
  [
    "bytedance/seedance-2.0-mini",
    "Video is",
    { width: 854, height: 480, durationSeconds: 4 },
  ],
  ["elevenlabs/eleven-v3", "Speech is", {}],
  ["elevenlabs/music-v2", "Music is", {}],
])(
  "names the requested media when %s has no gateway",
  async (model, subject, dimensions) => {
    for (const help of [
      undefined,
      "Set AI_GATEWAY_ID in your Oyster's configuration.",
    ]) {
      const test = mediaOperationFixture();
      const run = vi.fn<MediaAiPort["run"]>();
      const provider: MediaProvider = (settings, references, signal, format) =>
        generate(
          { run },
          settings,
          references,
          signal,
          undefined,
          undefined,
          format,
        );
      const owner = new MediaOperationOwner(
        test.context,
        { APP_ARTIFACTS: test.bucket },
        () => provider,
      );
      try {
        const configuration: GatewayFailureCopy = {};
        if (help !== undefined) configuration.gatewayUnavailableHelp = help;
        const service = createMediaService({
          scope: {
            actorId: "actor-a",
            namespace: "gateway-copy",
            owner: "app-a",
            destinationId: "computer-a",
          },
          operations: { getByName: () => owner },
          provider,
          metering: "unmetered",
          ...configuration,
          destination: {
            authorize: () => Promise.resolve(),
            write: () => Promise.resolve(),
            remove: () => Promise.resolve("absent" as const),
          },
        });
        const request = {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": mediaRequestIds.request.generate(),
          },
          body: JSON.stringify({
            path: "generated/result",
            settings: { model, prompt: "fern", ...dimensions },
          }),
        };
        let response = await service.request("/generate", request);
        if (response.status === 202) {
          await owner.alarm();
          response = await service.request("/generate", request);
        }
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
          error: `${subject} not available right now. ${help ?? "This is on our side."}`,
          provider: { reason: "gateway_not_configured" },
          retryable: false,
        });
        expect(run).not.toHaveBeenCalled();
      } finally {
        test.close();
      }
    }
  },
);
