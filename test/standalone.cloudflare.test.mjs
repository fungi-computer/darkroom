import { env, exports } from "cloudflare:workers";
import {
  evictDurableObject,
  runInDurableObject,
  abortAllDurableObjects,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  listMediaModels,
  validateMediaGenerationSettings,
  MAX_REFERENCE_BYTES,
} from "../dist/index.js";
import { generate as generateProvider } from "../dist/cloudflare/provider.js";
import { imageBytes } from "./standalone.worker.mjs";

const requestId = "media_request_000000000000000000001";
const body = {
  path: "greenhouse.gif",
  settings: {
    model: "@cf/black-forest-labs/flux-1-schnell",
    prompt: "greenhouse",
    width: 1024,
    height: 768,
    steps: 4,
  },
};
async function request(path, options = {}) {
  const response = await exports.default.fetch(
    new globalThis.Request(`https://media.invalid${path}`, {
      ...options,
      headers: {
        Authorization: "Bearer local-media-proof",
        ...options.headers,
      },
    }),
  );
  return new globalThis.Response(await response.arrayBuffer(), {
    status: response.status,
    headers: response.headers,
  });
}
function generate(value = body, id = requestId) {
  return request("/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Request-Id": id },
    body: JSON.stringify(value),
  });
}

it("retains native output across DO eviction and retries without another provider call", async () => {
  expect(
    (
      await exports.default.fetch(
        new globalThis.Request("https://media.invalid/models"),
      )
    ).status,
  ).toBe(401);
  const catalog = await request("/models");
  expect(catalog.status).toBe(200);
  const listed = await catalog.json();
  expect(listed).toHaveLength(listMediaModels().length);
  expect(listed.map((model) => model.billingUnit)).toEqual(
    listMediaModels().map((model) => model.billingUnit),
  );
  expect(
    (await request("/generate", { method: "POST", body: "{" })).status,
  ).toBe(400);
  expect(await env.PROOF.get("provider-count")).toBeNull();

  await env.PROOF.put("fail-next-save", "yes");
  const failed = await generate();
  expect(failed.status).toBe(503);
  expect(await failed.json()).toMatchObject({
    stage: "destination-write",
    retryable: true,
  });
  expect(await env.OUTPUTS.get(body.path)).toBeNull();
  expect(await (await env.PROOF.get("provider-count")).text()).toBe("1");
  const operation = env.MEDIA_OPERATION.getByName(`media:${requestId}`);
  const retained = await env.APP_ARTIFACTS.get(
    `media-output/v1/media:${requestId}`,
  );
  expect(new Uint8Array(await retained.arrayBuffer())).toEqual(imageBytes);
  await evictDurableObject(operation);
  await evictDurableObject(env.MEDIA_HOST.getByName("media"));

  const retry = await generate();
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({
    path: body.path,
    bytes: imageBytes.byteLength,
    format: "gif",
  });
  expect(await (await env.PROOF.get("provider-count")).text()).toBe("1");
  const saved = await request(`/object?key=${encodeURIComponent(body.path)}`);
  expect(saved.status).toBe(200);
  expect(new Uint8Array(await saved.arrayBuffer())).toEqual(imageBytes);
  expect((await generate()).status).toBe(200);
  expect(await (await env.PROOF.get("provider-count")).text()).toBe("1");
  const conflict = await generate({
    ...body,
    settings: { ...body.settings, prompt: "a different request" },
  });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    stage: "operation",
    retryable: false,
  });
  expect(await (await env.PROOF.get("provider-count")).text()).toBe("1");
});

it("adopts native output after acknowledgement loss and owner restart", async () => {
  const id = "media_request_000000000000000000002";
  const input = { ...body, path: "recovered-greenhouse.gif" };
  const before = await env.PROOF.get("provider-count");
  const expectedCalls = (before === null ? 0 : Number(await before.text())) + 1;
  await env.PROOF.put("fail-next-output-ack", "yes");
  expect((await generate(input, id)).status).toBe(503);
  const operation = env.MEDIA_OPERATION.getByName(`media:${id}`);
  expect(await operation.read()).toMatchObject({
    state: "generating",
    image: null,
  });
  const retained = await env.APP_ARTIFACTS.get(`media-output/v1/media:${id}`);
  expect(new Uint8Array(await retained.arrayBuffer())).toEqual(imageBytes);
  expect(await env.OUTPUTS.get(input.path)).toBeNull();
  // Advance the persisted lease to the crash-recovery boundary without a production test API.
  await runInDurableObject(operation, (_instance, state) => {
    state.storage.sql.exec(
      "UPDATE hub_media_operation SET lease_expires_at=0 WHERE singleton=1",
    );
  });
  await abortAllDurableObjects();
  const recovered = await generate(input, id);
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toMatchObject({
    path: input.path,
    bytes: imageBytes.byteLength,
    format: "gif",
  });
  const saved = await env.OUTPUTS.get(input.path);
  expect(new Uint8Array(await saved.arrayBuffer())).toEqual(imageBytes);
  expect(await (await env.PROOF.get("provider-count")).text()).toBe(
    String(expectedCalls),
  );
  expect((await generate(input, id)).status).toBe(200);
  expect(await (await env.PROOF.get("provider-count")).text()).toBe(
    String(expectedCalls),
  );
});

it("embeds real PNG, JPEG and transparent WebP inside workerd", async () => {
  const { embedProvenance } = await import("../dist/provenance.js");
  const { images } = await import("./provenance-images.fixture.mjs");
  for (const image of images) {
    const bytes = Uint8Array.from(globalThis.atob(image.base64), (value) =>
      value.charCodeAt(0),
    );
    const result = await embedProvenance(bytes, image.format, {
      printId: "native-provenance-proof",
      model: "flux-native-proof",
      prompt: "mushroom & moon",
      createdAt: 1_770_000_000_000,
    });
    expect(result.embedded).toBe(true);
    expect(new globalThis.TextDecoder().decode(result.bytes)).toContain(
      "native-provenance-proof",
    );
  }
});

it("writes enriched bytes through the actual generation destination and reports their size", async () => {
  const { images } = await import("./provenance-images.fixture.mjs");
  const image = images.find((image) => image.format === "png");
  expect(image).toBeDefined();
  const original = Uint8Array.from(globalThis.atob(image.base64), (value) =>
    value.charCodeAt(0),
  );
  await env.PROOF.put("provider-image", original);
  try {
    const id = "media_request_000000000000000000003";
    const path = "enriched.png";
    const response = await generate({ ...body, path }, id);
    expect(response.status).toBe(200);
    const result = await response.json();
    const saved = await request(`/object?key=${path}`);
    const output = new Uint8Array(await saved.arrayBuffer());
    expect(result.bytes).toBe(output.byteLength);
    expect(output.byteLength).toBeGreaterThan(original.byteLength);
    expect(new globalThis.TextDecoder().decode(output)).toContain(id);
    const retained = await env.APP_ARTIFACTS.get(`media-output/v1/media:${id}`);
    expect(new Uint8Array(await retained.arrayBuffer())).toEqual(original);
    const replay = await generate({ ...body, path }, id);
    expect(replay.status).toBe(200);
    expect(
      new Uint8Array(
        await (await request(`/object?key=${path}`)).arrayBuffer(),
      ),
    ).toEqual(output);
  } finally {
    await env.PROOF.delete("provider-image");
  }
});

describe("R2 references and destination", () => {
  const referenceModel = "@cf/black-forest-labs/flux-2-klein-4b";
  const referenceKey = "references/greenhouse-ref.gif";
  const marker = "R2-REFERENCE-MARKER";
  const referenceBytes = Uint8Array.from([
    ...imageBytes,
    ...new globalThis.TextEncoder().encode(marker),
  ]);
  const withReference = (path, reference) => ({
    path,
    settings: {
      model: referenceModel,
      prompt: "greenhouse",
      width: 1024,
      height: 768,
      references: [reference],
    },
  });
  const stored = { computerId: "outputs", path: referenceKey };
  const providerCalls = async () => {
    const count = await env.PROOF.get("provider-count");
    return count === null ? 0 : Number(await count.text());
  };

  it("sends a reference image stored in R2 to the provider", async () => {
    await env.OUTPUTS.put(referenceKey, referenceBytes);
    const before = await providerCalls();
    const response = await generate(
      withReference("with-reference.gif", stored),
      "media_request_000000000000000000004",
    );
    expect(response.status).toBe(200);
    expect(await providerCalls()).toBe(before + 1);
    const sent = await (await env.PROOF.get("provider-input")).text();
    expect(sent).toContain(marker);
    expect(sent).toContain("greenhouse-ref.gif");
  });

  it("refuses a reference for another destination before dispatch", async () => {
    await env.OUTPUTS.put(referenceKey, referenceBytes);
    // Control: the same reference under the admitted destination id is accepted.
    expect(
      (
        await generate(
          withReference("control-b.gif", stored),
          "media_request_000000000000000000005",
        )
      ).status,
    ).toBe(200);
    const before = await providerCalls();
    const response = await generate(
      withReference("wrong-destination.gif", {
        ...stored,
        computerId: "someone-else",
      }),
      "media_request_000000000000000000006",
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ stage: "settings" });
    expect(await providerCalls()).toBe(before);
    expect(await env.OUTPUTS.get("wrong-destination.gif")).toBeNull();
  });

  it("refuses a missing or oversized reference before dispatch", async () => {
    await env.OUTPUTS.put(referenceKey, referenceBytes);
    // Control: a stored, in-limit reference is accepted by the same host.
    expect(
      (
        await generate(
          withReference("control-c.gif", stored),
          "media_request_000000000000000000007",
        )
      ).status,
    ).toBe(200);
    await env.OUTPUTS.put(
      "references/too-big.gif",
      new Uint8Array(MAX_REFERENCE_BYTES + 1),
    );
    const before = await providerCalls();
    for (const [id, path] of [
      ["media_request_000000000000000000008", "references/absent.gif"],
      ["media_request_000000000000000000009", "references/too-big.gif"],
    ]) {
      const response = await generate(
        withReference(`${id}.gif`, { computerId: "outputs", path }),
        id,
      );
      expect(response.status, path).toBe(400);
      expect(await response.json()).toMatchObject({ stage: "settings" });
      expect(await providerCalls()).toBe(before);
      expect(await env.OUTPUTS.get(`${id}.gif`)).toBeNull();
    }
  });

  it("saves the output at the requested key and reuses it on retry", async () => {
    await env.OUTPUTS.put(referenceKey, referenceBytes);
    const input = withReference("results/from-reference.gif", stored);
    const before = await providerCalls();
    expect(
      (await generate(input, "media_request_000000000000000000010")).status,
    ).toBe(200);
    const object = await env.OUTPUTS.get("results/from-reference.gif");
    expect(new Uint8Array(await object.arrayBuffer())).toEqual(imageBytes);
    expect(object.httpMetadata.contentType).toBe("image/gif");
    expect(await providerCalls()).toBe(before + 1);
    expect(
      (await generate(input, "media_request_000000000000000000010")).status,
    ).toBe(200);
    expect(await providerCalls()).toBe(before + 1);
  });
});

it("keeps Team voice identities across native RPC and eviction without crossing Teams or exposing provider ids", async () => {
  const first = env.MEDIA_OPERATION.getByName("media:voices:voice-team-one");
  const second = env.MEDIA_OPERATION.getByName("media:voices:voice-team-two");
  const presetId = "JBFqnCBsd6RMkjVDRZzb";
  const selections = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      first.voicesKeep({ presetId, createdBy: `member-${i}` }),
    ),
  );
  expect(selections.every((reply) => reply.kind === "accepted")).toBe(true);
  const kept = selections[0];
  expect(kept.kind).toBe("accepted");
  const voiceRef = kept.value.voiceRef;
  expect(new Set(selections.map((reply) => reply.value.voiceRef)).size).toBe(1);
  expect(JSON.stringify(kept)).not.toContain(presetId);
  await evictDurableObject(first);
  expect(await first.voicesList()).toEqual({
    kind: "accepted",
    value: [kept.value],
  });
  expect(await first.voicesResolve(voiceRef)).toEqual({
    kind: "accepted",
    value: presetId,
  });
  expect(await second.voicesResolve(voiceRef)).toMatchObject({
    kind: "refused",
    code: "VOICE_NOT_FOUND",
  });
  expect(
    await first.voicesKeep({ presetId: "not-listed", createdBy: "member" }),
  ).toMatchObject({ kind: "refused", code: "INVALID_ARGUMENT" });
  const operation = env.MEDIA_OPERATION.getByName("media:not-a-voice-library");
  expect(await operation.voicesList()).toMatchObject({
    kind: "refused",
    code: "VOICE_UNAVAILABLE",
  });
});

it("erases the voice library through the existing media roster contract and cannot resurrect after eviction", async () => {
  const namespace = "voice-team-erased";
  const requestId = `voices:${namespace}`;
  const library = env.MEDIA_OPERATION.getByName(`media:${requestId}`);
  expect(
    (
      await library.voicesKeep({
        presetId: "JBFqnCBsd6RMkjVDRZzb",
        createdBy: "member",
      })
    ).kind,
  ).toBe("accepted");
  expect(
    await runInDurableObject(library, (instance) => {
      try {
        instance.preflightErasure("another-team", "voices:voice-team-erased");
        return false;
      } catch (cause) {
        return (
          cause instanceof Error && cause.message.includes("scope mismatch")
        );
      }
    }),
  ).toBe(true);
  await library.preflightErasure(namespace, requestId);
  await Promise.all([
    library.voicesKeep({
      presetId: "EXAVITQu4vr4xnSDxMaL",
      createdBy: "member",
    }),
    library.erase(namespace, requestId),
  ]);
  expect(await library.readErasure()).toMatchObject({ clear: true });
  expect(
    await library.voicesKeep({
      presetId: "JBFqnCBsd6RMkjVDRZzb",
      createdBy: "member",
    }),
  ).toMatchObject({ kind: "refused", code: "VOICE_UNAVAILABLE" });
  await evictDurableObject(library);
  expect(
    await library.voicesKeep({
      presetId: "JBFqnCBsd6RMkjVDRZzb",
      createdBy: "member",
    }),
  ).toMatchObject({ kind: "refused", code: "VOICE_UNAVAILABLE" });
  expect(await library.readErasure()).toMatchObject({ clear: true });
});

it.each(["save", "output-ack"])(
  "composes recorded speech inside native workerd and preserves timings after %s failure and eviction",
  async (failure) => {
    const prefix = failure === "save" ? "700" : "800";
    const ids = ["1", "2", "3"].map(
      (suffix) => `media_request_${prefix}${"0".repeat(17)}${suffix}`,
    );
    const bytes = Uint8Array.from(
      globalThis.atob(env.RECORDED_SPEECH),
      (character) => character.charCodeAt(0),
    );
    for (const id of ids.slice(0, 2)) {
      const source = env.MEDIA_OPERATION.getByName(`media:${id}`);
      const path = `${id}.mp3`;
      await source.admit(
        "api-token",
        { namespace: "standalone", owner: "media" },
        id,
        {
          computerId: "outputs",
          path,
          model: "elevenlabs/eleven-multilingual-v2",
          prompt: "Recorded speech.",
        },
      );
      const claimed = await source.claim();
      expect(claimed.kind).toBe("claimed");
      await source.recordEstimate(claimed.leaseId, 17);
      await source.recordGenerated(claimed.leaseId, bytes, "mp3");
      await source.recordWrittenWithoutSettlement(claimed.leaseId, "saved", {
        bytes: bytes.length,
        format: "mp3",
      });
      await env.OUTPUTS.put(path, bytes);
    }
    const providerBefore = await env.PROOF.get("provider-count");
    const providerCount =
      providerBefore === null ? null : await providerBefore.text();
    const id = ids[2];
    const path = `${id}.mp3`;
    const assemble = () =>
      request("/assemble", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Request-Id": id },
        body: JSON.stringify({
          path,
          assembly: { kind: "dialogue", sources: ids.slice(0, 2), gapMs: 250 },
        }),
      });
    await env.PROOF.put(
      failure === "save" ? "fail-next-save" : "fail-next-output-ack",
      "yes",
    );
    const failed = await assemble();
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({
      stage: failure === "save" ? "destination-write" : "artifact",
    });
    expect(
      await env.PROOF.get(
        failure === "save" ? "fail-next-save" : "fail-next-output-ack",
      ),
    ).toBeNull();
    const retained = await env.APP_ARTIFACTS.head(
      `media-output/v1/media:${id}`,
    );
    expect(retained.customMetadata?.assembly).toBeUndefined();
    const captured = await env.MEDIA_OPERATION.getByName(`media:${id}`).read();
    expect(captured.image.assembly).toMatchObject({
      kind: "dialogue",
      timings: [{ index: 0 }, { index: 1 }],
    });
    const operation = env.MEDIA_OPERATION.getByName(`media:${id}`);
    if (failure === "output-ack")
      await runInDurableObject(operation, (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE hub_media_operation SET lease_expires_at=0 WHERE singleton=1",
        );
      });
    await evictDurableObject(operation);
    await evictDurableObject(env.MEDIA_HOST.getByName("media"));
    const response = await assemble();
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({
      format: "mp3",
      costMilliunits: 0,
      assembly: {
        kind: "dialogue",
        timings: [{ index: 0, startMs: 0 }, { index: 1 }],
      },
    });
    expect(result.assembly.durationSeconds).toBeGreaterThan(1);
    const [first, second] = result.assembly.timings;
    expect(second.startMs - first.endMs).toBeGreaterThanOrEqual(250);
    expect(second.startMs - first.endMs).toBeLessThan(277);
    const saved = new Uint8Array(
      await (await env.OUTPUTS.get(path)).arrayBuffer(),
    );
    expect(saved.length).toBe(result.bytes);
    expect(new globalThis.TextDecoder().decode(saved)).toContain("AI voice");
    expect(await (await assemble()).json()).toEqual(result);
    const after = await env.PROOF.get("provider-count");
    expect(after === null ? null : await after.text()).toBe(providerCount);
  },
);

it("releases a leftover native wake after an empty media operation alarm", async () => {
  const owner = env.MEDIA_OPERATION.getByName("media:empty-wake");
  const alarm = await runInDurableObject(owner, async (instance, state) => {
    return state.blockConcurrencyWhile(async () => {
      await state.storage.setAlarm(Date.now() + 60_000);
      await instance.alarm();
      return state.storage.getAlarm();
    });
  });
  expect(alarm).toBeNull();
});

// Instantiate workerd's own AI implementation with an offline supplier, rather
// than reproducing its extraHeaders serialization in a fake ai.run method.
it.each([
  [
    "Workers AI image",
    "@cf/black-forest-labs/flux-1-schnell",
    { width: 1024, height: 768 },
  ],
  ["gateway image", "openai/gpt-image-2", { width: 1024, height: 1024 }],
  [
    "video",
    "bytedance/seedance-2.0",
    { width: 1280, height: 720, durationSeconds: 5 },
  ],
  ["speech", "elevenlabs/eleven-multilingual-v2", {}],
])(
  "%s disables payload logs on the native binding's outgoing HTTP request",
  async (_kind, model, dimensions) => {
    const requests = [];
    const ai = new env.AI.constructor({
      fetch: async (input, init) => {
        requests.push(new globalThis.Request(input, init));
        // Deliberately refuse: prove dispatch without calling a paid provider or
        // exercising unrelated image/video decoders and result downloads.
        return globalThis.Response.json(
          { errors: [{ code: 3001, message: "Offline supplier" }] },
          { status: 503 },
        );
      },
    });
    const signal = new globalThis.AbortController().signal;
    await expect(
      generateProvider(
        ai,
        validateMediaGenerationSettings({
          model,
          prompt: "Private fixture",
          ...dimensions,
        }),
        [],
        signal,
        {
          gateway: { id: "fixture-gateway" },
          extraHeaders: {
            "CF-AIG-Collect-Log-Payload": "true",
            "cf-aig-metadata": '{"execution":"fixture"}',
          },
          sessionOptions: {
            extraHeaders: {
              "Cf-Aig-Collect-Log-Payload": "true",
              "x-session": "preserved",
            },
          },
        },
      ),
    ).rejects.toMatchObject({ stage: "provider" });
    expect(requests).toHaveLength(1);
    expect(new globalThis.URL(requests[0].url).pathname).toBe(
      "/ai-gateway/run",
    );
    expect(requests[0].headers.get("cf-aig-collect-log-payload")).toBe("false");
    expect(requests[0].headers.get("cf-aig-metadata")).toBe(
      '{"execution":"fixture"}',
    );
    expect(requests[0].headers.get("x-session")).toBe("preserved");
    expect(requests[0].headers.has("cf-aig-collect-log")).toBe(false);
  },
);

// Why Flux 2 does not use the binding: workerd's own AI implementation turns a
// buffered form into an empty object and refuses a streamed one.
it("cannot carry a multipart form through AI Gateway on the native binding", async () => {
  const bodies = [];
  const ai = new env.AI.constructor({
    fetch: async (input, init) => {
      bodies.push(await new globalThis.Request(input, init).json());
      return globalThis.Response.json({ image: "" });
    },
  });
  const form = new globalThis.FormData();
  form.append("prompt", "a fern in fog");
  const encoded = () => new globalThis.Response(form);
  const options = { gateway: { id: "fixture-gateway" } };
  const contentType = encoded().headers.get("content-type");
  await ai.run(
    "@cf/black-forest-labs/flux-2-klein-4b",
    { multipart: { body: await encoded().arrayBuffer(), contentType } },
    options,
  );
  expect(bodies[0].inputs.multipart.body).toEqual({});
  await expect(
    ai.run(
      "@cf/black-forest-labs/flux-2-klein-4b",
      { multipart: { body: encoded().body, contentType } },
      options,
    ),
  ).rejects.toThrow("AI Gateway does not support ReadableStreams yet");
  expect(bodies).toHaveLength(1);
});
