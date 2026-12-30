import { providerReason } from "../src/cloudflare/provider-reason.js";
import { afterEach, expect, it, vi } from "vitest";
import { generate, type MediaAiPort } from "../src/cloudflare/provider.js";
import { MediaExecutionError } from "../src/execution-error.js";
import { reportCatchFailure } from "../src/failure.js";
import { validateMediaGenerationSettings } from "../src/index.js";

afterEach(() => vi.restoreAllMocks());

const settings = validateMediaGenerationSettings({
  model: "bytedance/seedance-2.0-mini",
  prompt: "a mushroom knight waves",
  width: 854,
  height: 480,
  durationSeconds: 4,
});

function failed(name: string, message: string) {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const error = new Error(message);
  error.name = name;
  const run = vi.fn<MediaAiPort["run"]>().mockRejectedValue(error);
  return generate({ run }, settings, [], undefined, {
    gateway: { id: "test-gateway" },
  }).then(
    () => {
      throw new Error("expected a provider failure");
    },
    (cause: unknown) => {
      if (!(cause instanceof MediaExecutionError)) throw cause;
      return cause;
    },
  );
}

// Messages are the documented wording:
// https://developers.cloudflare.com/workers-ai/platform/errors/
// https://developers.cloudflare.com/ai-gateway/reference/troubleshooting/
it.each([
  [
    "Error",
    "Binding AI needs to be run remotely",
    { code: null, reason: "remote_binding_disabled" },
  ],
  [
    "AiGatewayError",
    "7003: Model execution failed (User Input Error): image dimensions are too small",
    {
      code: 7003,
      reason: "invalid_input",
      detail: "image dimensions are too small",
    },
  ],
  [
    "AiGatewayError",
    "7003: User Input Error",
    { code: 7003, reason: "invalid_input" },
  ],
  [
    "Error",
    "3006: Request is too large",
    { code: 3006, reason: "invalid_input" },
  ],
  [
    "Error",
    "3040: Capacity temporarily exceeded, please try again.",
    { code: 3040, reason: "rate_limited" },
  ],
  [
    "AiGatewayError",
    "2018: Unified billing rate limit exceeded for this gateway. Please reduce request rate or use BYOK.",
    { code: 2018, reason: "rate_limited" },
  ],
  [
    "InferenceUpstreamError",
    "2003: Rate limited",
    { code: 2003, reason: "rate_limited" },
  ],
  ["Error", "3007: Request timeout", { code: 3007, reason: "timeout" }],
  [
    "TimeoutError",
    "The operation timed out",
    { code: null, reason: "timeout" },
  ],
  [
    "Error",
    "3036: You have used up your daily free allocation of 10,000 neurons.",
    { code: 3036, reason: "spending_limit" },
  ],
  [
    "AiGatewayError",
    "2052: Insufficient unified billing balance for this request. Your available balance is $0.01.",
    { code: 2052, reason: "credits_exhausted" },
  ],
  [
    "AiGatewayError",
    "2021: Insufficient AI Gateway credits",
    { code: 2021, reason: "credits_exhausted" },
  ],
  [
    "AiGatewayError",
    "7005: Unified billing is temporarily unavailable for this provider; retry, or configure your own provider API key (BYOK).",
    { code: 7005, reason: "provider_unavailable" },
  ],
  [
    "AiGatewayError",
    "2002: Model execution failed (Error)",
    { code: 2002, reason: "provider_unavailable" },
  ],
  [
    "AiGatewayError",
    "2005: Failed to get response from provider",
    { code: 2005, reason: "provider_unavailable" },
  ],
  [
    "Error",
    "3030: AiError: AiError: Your output has been flagged. Please choose another prompt / input image combination (5dbf4c51-d344-437d-b202-7bdd4310a043)",
    { code: 3030, reason: "content_refused" },
  ],
  [
    "AiGatewayError",
    "7003: Model execution failed (User Input Error): The input image may violate our policies, so it might violate our policies",
    { code: 7003, reason: "content_refused" },
  ],
] as const)("classifies %s %j", async (name, message, expected) => {
  const cause = await failed(name, message);
  expect(cause).toMatchObject({ stage: "provider", provider: expected });
});

it("keeps a short plain provider sentence for an unclassified error", async () => {
  const cause = await failed("Error", "3999: The frame rate is not supported");
  expect(cause).toMatchObject({
    provider: { code: 3999, detail: "The frame rate is not supported" },
  });
});

it.each([
  `3999: {"error":{"message":"bad"}}`,
  "3999: Bearer abcdefghijklmnopqrstuvwxyz0123456789",
  "3999: key sk-live-abcdefghijklmnopqrstuvwxyz",
  `3999: ${"x".repeat(200)}`,
  "3999: see https://example.com/a",
])("never keeps unsafe provider text %#", async (message) => {
  const cause = await failed("Error", message);
  expect(cause).toMatchObject({ provider: { code: 3999 } });
  expect(JSON.stringify(cause.provider)).not.toContain("detail");
});

it("logs codes and carries a 7003 schema rejection's own words, still redacting the cause", async () => {
  const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const secret = "synthetic-signed-url-marker";
  const rejection = new Error(
    `7003: Model execution failed (User Input Error): must have required property 'camera_fixed' ${secret}`,
  );
  const ai: MediaAiPort = { run: () => Promise.reject(rejection) };
  const failure = await generate(ai, settings, [], undefined, {
    gateway: { id: "test-gateway" },
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(MediaExecutionError);
  // The sentence ends in a long private-looking token, so it is withheld whole.
  expect(JSON.stringify(report.mock.calls)).not.toContain(secret);
  report.mockClear();

  const plain = new Error(
    "7003: Model execution failed (User Input Error): must have required property 'camera_fixed'",
  );
  const rejected = await generate(
    { run: () => Promise.reject(plain) },
    settings,
    [],
    undefined,
    { gateway: { id: "test-gateway" } },
  ).catch((error: unknown) => error);
  const detail = "must have required property 'camera_fixed'";
  // The failure reason Prints reads.
  expect(rejected).toMatchObject({
    provider: { code: 7003, reason: "invalid_input", detail },
  });
  // Provider log fields.
  expect(report).toHaveBeenCalledWith(
    "Media provider request failed",
    expect.objectContaining({
      providerCode: 7003,
      reason: "invalid_input",
    }),
    expect.anything(),
  );
  expect(JSON.stringify(report.mock.calls)).not.toContain(detail);
  // The service operation log.
  report.mockClear();
  reportCatchFailure("media-operation-provider", rejected);
  expect(report).toHaveBeenCalledWith(
    "Media service operation failed",
    expect.objectContaining({
      provider: {
        category: "Error",
        code: 7003,
        reason: "invalid_input",
      },
    }),
    expect.anything(),
  );
  expect(JSON.stringify(report.mock.calls)).not.toContain(detail);
});

it.each([
  "invalid value 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYzzzzzzzzzz'",
  "cannot fetch storage.example.com/u/9f8e7d6c5b4a/a1b2c3d4e5f6/out.png",
  "invalid value 'AbCdEfGhIjKlMnOpQr.StUvWxYz01234567.89abcdefGhIjKlMn'",
])("withholds a slash-split opaque run: %s", async (sentence) => {
  const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const failure = await generate(
    {
      run: () =>
        Promise.reject(
          new Error(
            `7003: Model execution failed (User Input Error): ${sentence}`,
          ),
        ),
    },
    settings,
    [],
    undefined,
    { gateway: { id: "test-gateway" } },
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    provider: { code: 7003, reason: "invalid_input" },
  });
  expect(failure).not.toHaveProperty("provider.detail");
  const logged = JSON.stringify(report.mock.calls);
  for (const secret of ["K7MDENG", "9f8e7d6c5b4a", "StUvWxYz01234567"])
    expect(logged).not.toContain(secret);
});

it("keeps an ordinary sentence with periods", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const failure = await generate(
    {
      run: () =>
        Promise.reject(
          new Error(
            "7003: Model execution failed (User Input Error): the image is too small. Use a larger one.",
          ),
        ),
    },
    settings,
    [],
    undefined,
    { gateway: { id: "test-gateway" } },
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    provider: { detail: "the image is too small. Use a larger one." },
  });
});

// A numeric input error alone never proves a reference refusal.
// Preserve explicit validation causes, text-only inputs and other providers.
it.each([
  ["bytedance/seedance-2.0", true, "7003: User Input Error", "invalid_input"],
  ["bytedance/seedance-2.5", true, "7003: User Input Error", "invalid_input"],
  [
    "bytedance/seedance-2.0-mini",
    true,
    "7003: User Input Error",
    "invalid_input",
  ],
  [
    "bytedance/seedance-2.0",
    true,
    "7003: Model execution failed (User Input Error): User Input Error",
    "invalid_input",
  ],
  ["bytedance/seedance-2.0", false, "7003: User Input Error", "invalid_input"],
  ["google/veo-3.1", true, "7003: User Input Error", "invalid_input"],
  [
    "bytedance/seedance-2.0",
    true,
    "7003: Model execution failed (User Input Error): image dimensions are too small",
    "invalid_input",
  ],
  [
    "bytedance/seedance-2.0",
    true,
    "7005: Provider unavailable",
    "provider_unavailable",
  ],
] as const)(
  "classifies %s image=%s %s as %s",
  async (model, image, message, reason) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = vi
      .fn<MediaAiPort["run"]>()
      .mockRejectedValue(new Error(message));
    const references = image
      ? [
          {
            bytes: new Uint8Array([0]),
            format: "png" as const,
            width: 1280,
            height: 720,
          },
        ]
      : [];
    const failure = await generate(
      { run },
      validateMediaGenerationSettings({
        prompt: "fern fronds unfurling",
        model,
        width: 1280,
        height: 720,
        durationSeconds: 4,
        ...(image && {
          references: [
            {
              computerId: "fixture",
              path: "/image.png",
              role: "first-frame" as const,
            },
          ],
        }),
      }),
      references,
      undefined,
      { gateway: { id: "test-gateway" } },
    ).catch((cause: unknown) => cause);
    expect(run).toHaveBeenCalledOnce();
    expect(failure).toMatchObject({ stage: "provider", provider: { reason } });
    if (message.endsWith(": User Input Error"))
      expect(failure).not.toHaveProperty("provider.detail");
  },
);

it.each([
  '{"error":{"code":"InputImageSensitiveContentDetected.PrivacyInformation","message":"The input image may contain real person"}}',
  "{error:{code:'InputImageSensitiveContentDetected.PrivacyInformation',message:'The input image may contain real person'}}",
])(
  "names the ByteDance real-person refusal without forwarding its body: %s",
  async (body) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = vi
      .fn<MediaAiPort["run"]>()
      .mockRejectedValue(
        new Error(`7003: Model execution failed (User Input Error): ${body}`),
      );
    const input = validateMediaGenerationSettings({
      model: "bytedance/seedance-2.0",
      prompt: "a virtual mushroom knight waves",
      width: 854,
      height: 480,
      durationSeconds: 4,
      references: [
        { computerId: "fixture", path: "/character.png", role: "first-frame" },
      ],
    });
    const failure = await generate(
      { run },
      input,
      [
        {
          bytes: new Uint8Array([0]),
          format: "png",
          width: 854,
          height: 480,
        },
      ],
      undefined,
      { gateway: { id: "test-gateway" } },
    ).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({
      provider: { code: 7003, reason: "reference_has_real_person" },
    });
    expect(failure).not.toHaveProperty("provider.detail");
  },
);

it.each([
  "{error:{code:'OtherProviderCode',message:'InputImageSensitiveContentDetected.PrivacyInformation'}}",
  "{error:{code:['InputImageSensitiveContentDetected.PrivacyInformation']}}",
  "{error:{code:'InputImageSensitiveContentDetected.PrivacyInformation'",
])("requires the complete typed ByteDance code, not prose: %s", (body) => {
  expect(
    providerReason(
      "AiGatewayError",
      `7003: Model execution failed (User Input Error): ${body}`,
      { seedanceWithImage: true },
    ),
  ).toBe("invalid_input");
});
