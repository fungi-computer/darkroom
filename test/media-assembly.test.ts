import { Output } from "mediabunny";
import { mediaFailureSchema } from "../src/browser-failure.js";
import { mediaAssemblyResultSchema } from "../src/media-assembly-contract.js";
import { joinDialogueAudio } from "../src/audio-assembly.js";
import {
  MediaOperationOwner,
  type MediaGenerationOperationRequest,
} from "../src/media-operation-owner.js";
import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createMediaService, type MediaServiceHost } from "../src/server.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";

const ids = {
  first: "media_request_aaaaaaaaaaaaaaaaaaaaa",
  second: "media_request_bbbbbbbbbbbbbbbbbbbbb",
  joined: "media_request_ccccccccccccccccccccc",
  missing: "media_request_ddddddddddddddddddddd",
};
const fixtures: ReturnType<typeof mediaOperationFixture>[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close();
  vi.restoreAllMocks();
});

async function setup(namespace = "team") {
  const operations = new Map<
    string,
    ReturnType<typeof mediaOperationFixture>
  >();
  function get(name: string) {
    let fixture = operations.get(name);
    if (!fixture) {
      fixture = mediaOperationFixture(":memory:", new Map(), undefined, name);
      fixtures.push(fixture);
      operations.set(name, fixture);
    }
    return fixture;
  }
  const bytes = new Uint8Array(
    await readFile(
      new URL(
        "./fixtures/voices/speech-JBFqnCBsd6RMkjVDRZzb.mp3",
        import.meta.url,
      ),
    ),
  );
  const seed = async (
    requestId: string,
    data: Uint8Array,
    format: "mp3" | "mp4",
    facts: Pick<
      MediaGenerationOperationRequest,
      "model" | "prompt" | "width" | "height"
    >,
  ) => {
    const owner = get(`media:${requestId}`).owner;
    owner.admit("member", { namespace: "team", owner: "prints" }, requestId, {
      ...facts,
      computerId: "computer",
      path: `/prints/${requestId}.${format}`,
    });
    const claim = await owner.claim();
    if (claim.kind !== "claimed" || !claim.leaseId)
      throw new Error("Source admission failed");
    owner.recordEstimate(claim.leaseId, 17);
    await owner.recordGenerated(claim.leaseId, data, format);
    owner.recordWrittenWithoutSettlement(claim.leaseId, "saved", {
      bytes: data.length,
      format,
    });
  };
  for (const requestId of [ids.first, ids.second])
    await seed(requestId, bytes, "mp3", {
      model: "elevenlabs/eleven-multilingual-v2",
      prompt: "Recorded speech.",
    });
  const write = vi.fn(() => Promise.resolve());
  const read = vi.fn(() => Promise.resolve(true));
  const provider = vi.fn(() =>
    Promise.reject(new Error("Composition must not call a provider")),
  );
  const admit = vi.fn(() =>
    Promise.reject(new Error("Composition must not reserve provider credit")),
  );
  const settle = vi.fn(() =>
    Promise.reject(new Error("Composition must not settle provider credit")),
  );
  const beforeAdmit = vi.fn(() => Promise.resolve());
  const host: MediaServiceHost = {
    scope: {
      actorId: "member",
      namespace,
      owner: "prints",
      destinationId: "computer",
    },
    operations: { getByName: (name) => get(name).owner },
    provider,
    refusalMessages: {
      insufficient_credits: "credit",
      denied: "denied",
      daily_limit_reached: "limit",
    },
    metering: { admit, settle },
    beforeAdmit,
    destination: {
      authorize: () => Promise.resolve(),
      authorizeSourceRead: read,
      write,
      remove: () => Promise.resolve("absent"),
    },
  };
  const service = createMediaService(host);
  const request = (sources = [ids.first, ids.second]) =>
    service.request("/assemble", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": ids.joined,
      },
      body: JSON.stringify({
        path: "/prints/dialogue.mp3",
        assembly: { kind: "dialogue", sources, gapMs: 250 },
      }),
    });
  return {
    seed,
    bytes,
    get,
    host,
    service,
    request,
    write,
    read,
    provider,
    admit,
    settle,
    beforeAdmit,
  };
}

it("joins retained recordings with real timings, replays the saved identity, and never charges twice", async () => {
  const test = await setup();
  const response = await test.request();
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result).toMatchObject({
    format: "mp3",
    costMilliunits: 0,
    assembly: { kind: "dialogue", timings: [{ index: 0 }, { index: 1 }] },
  });
  expect(test.read).toHaveBeenCalledTimes(2);
  expect(test.beforeAdmit).toHaveBeenCalledWith(ids.joined);
  const replay = await test.request();
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(result);
  expect(test.write).toHaveBeenCalledTimes(1);
  expect(test.read).toHaveBeenCalledTimes(2);
  expect(test.provider).not.toHaveBeenCalled();
  expect(test.admit).not.toHaveBeenCalled();
  expect(test.settle).not.toHaveBeenCalled();
  expect((await test.request([ids.second, ids.first])).status).toBe(409);
});

it("retries a failed save from exact retained output without rereading sources", async () => {
  const test = await setup();
  test.write.mockRejectedValueOnce(
    new Error("Computer temporarily unavailable"),
  );
  expect((await test.request()).status).toBe(503);
  const sourceReads = test.read.mock.calls.length;
  const retained = await test
    .get(`media:${ids.joined}`)
    .owner.readRetained("team", ids.joined);
  expect(retained?.format).toBe("mp3");
  expect((await test.request()).status).toBe(200);
  expect(test.read).toHaveBeenCalledTimes(sourceReads);
  expect(test.write).toHaveBeenCalledTimes(2);
  expect(test.provider).not.toHaveBeenCalled();
});

it("refuses an unknown source without creating its SQL tables", async () => {
  const test = await setup();
  const missing = test.get(`media:${ids.missing}`);
  const tables = () =>
    missing.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray();
  const before = tables();
  const response = await test.request([ids.missing]);
  expect(response.status).toBe(400);
  expect(tables()).toEqual(before);
  expect(test.read).not.toHaveBeenCalled();
  expect(test.write).not.toHaveBeenCalled();
});

it.each(["owner", "destinationId"] as const)(
  "refuses a source outside the admitted %s",
  async (field) => {
    const test = await setup();
    const service = createMediaService({
      ...test.host,
      scope: { ...test.host.scope, [field]: "different" },
    });
    const response = await service.request("/assemble", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": ids.joined,
      },
      body: JSON.stringify({
        path: "/prints/dialogue.mp3",
        assembly: { kind: "dialogue", sources: [ids.first], gapMs: 0 },
      }),
    });
    expect(response.status).toBe(400);
    expect(test.read).not.toHaveBeenCalled();
    expect(test.write).not.toHaveBeenCalled();
  },
);

it("refuses an erased source before opening the Computer file", async () => {
  const test = await setup();
  await test.get(`media:${ids.first}`).owner.erase("team", ids.first);
  expect((await test.request()).status).toBe(400);
  expect(test.read).not.toHaveBeenCalled();
  expect(test.write).not.toHaveBeenCalled();
});

it("terminates a refused local composition immediately without recording a provider failure", async () => {
  const test = await setup();
  const videoId = "media_request_eeeeeeeeeeeeeeeeeeeee";
  const audioId = "media_request_fffffffffffffffffffff";
  const clip = new Uint8Array(
    await readFile(
      new URL(
        "../../../apps/prints/workbench/fixtures/viewer-generation.mp4",
        import.meta.url,
      ),
    ),
  );
  await test.seed(videoId, clip, "mp4", {
    model: "bytedance/seedance-2.5",
    prompt: "A quiet greenhouse.",
    width: 1280,
    height: 720,
  });
  const long = await joinDialogueAudio(
    Array.from({ length: 20 }, () => test.bytes),
    0,
    test.bytes,
  );
  await test.seed(audioId, long.bytes, "mp3", {
    model: "elevenlabs/eleven-multilingual-v2",
    prompt: "Recorded speech.",
  });
  const response = await test.service.request("/assemble", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Request-Id": ids.joined },
    body: JSON.stringify({
      path: "/prints/voiced.mp4",
      assembly: { kind: "video-voice", video: videoId, audio: audioId },
    }),
  });
  expect(response.status).toBe(400);
  const failure = mediaFailureSchema.parse(await response.json());
  expect(failure.code).toBe("INVALID_ARGUMENT");
  expect(failure.retryable).toBe(false);
  expect(failure.error).toContain("shorter than its dialogue");
  const operation = test.get(`media:${ids.joined}`).owner.read();
  expect(operation).toMatchObject({
    state: "interrupted",
    providerFailure: null,
  });
  expect(test.write).not.toHaveBeenCalled();
  expect(test.provider).not.toHaveBeenCalled();
});

it("retains a valid long video prompt in SQL rather than R2 custom metadata", async () => {
  const test = await setup();
  const videoId = "media_request_eeeeeeeeeeeeeeeeeeeee";
  const prompt = "fern".repeat(5000);
  const clip = new Uint8Array(
    await readFile(
      new URL(
        "../../../apps/prints/workbench/fixtures/viewer-generation.mp4",
        import.meta.url,
      ),
    ),
  );
  await test.seed(videoId, clip, "mp4", {
    model: "bytedance/seedance-2.5",
    prompt,
    width: 1280,
    height: 720,
  });
  const operation = test.get(`media:${ids.joined}`);
  const put = vi.spyOn(operation.bucket, "put");
  const response = await test.service.request("/assemble", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Request-Id": ids.joined },
    body: JSON.stringify({
      path: "/prints/voiced.mp4",
      assembly: { kind: "video-voice", video: videoId, audio: ids.first },
    }),
  });
  expect(response.status).toBe(200);
  const result = mediaAssemblyResultSchema.parse(await response.json());
  expect(result.assembly.kind).toBe("video-voice");
  expect(
    result.assembly.kind === "video-voice"
      ? result.assembly.video.prompt.length
      : null,
  ).toBe(prompt.length);
  expect(put).toHaveBeenCalledOnce();
  expect(
    JSON.stringify(put.mock.calls[0]?.[2]?.customMetadata ?? {}),
  ).toHaveLength(2);
  const assembly = operation.owner.read()?.image?.assembly;
  expect(assembly?.kind).toBe("video-voice");
  expect(
    assembly?.kind === "video-voice" ? assembly.video.prompt.length : null,
  ).toBe(prompt.length);
});

it("gives one missing-source refusal before reading retained bytes or writing output", async () => {
  const test = await setup();
  test.read.mockResolvedValue(false);
  const response = await test.request();
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "The saved media source is missing. Choose another print.",
    code: "INVALID_ARGUMENT",
    retryable: false,
  });
  expect(test.write).not.toHaveBeenCalled();
});

it("refuses the aggregate retained size before reading any source bytes", async () => {
  const test = await setup();
  const readers = [];
  for (const id of [ids.first, ids.second]) {
    const owner = test.get(`media:${id}`).owner;
    const retained = await owner.retained("team", id);
    if (!retained?.output) throw new Error("Missing retained source");
    vi.spyOn(owner, "retained").mockResolvedValue({
      ...retained,
      output: { ...retained.output, bytes: 20 * 1024 * 1024 },
    });
    readers.push(vi.spyOn(owner, "readRetained"));
  }
  const response = await test.request();
  expect(response.status).toBe(400);
  expect(mediaFailureSchema.parse(await response.json()).error).toContain(
    "32 MB",
  );
  for (const read of readers) expect(read).not.toHaveBeenCalled();
  expect(test.read).not.toHaveBeenCalled();
});
it("refuses another Team's source with the same completed-print error as an absent source", async () => {
  const test = await setup("another-team");
  const response = await test.request();
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    code: "INVALID_ARGUMENT",
    retryable: false,
    error: "Choose a completed print from this App on the selected Computer.",
  });
  expect(test.read).not.toHaveBeenCalled();
  expect(test.write).not.toHaveBeenCalled();
});
it("refuses a tiny over-duration header before composition and releases the local lease", async () => {
  const test = await setup();
  // One encoded video frame, declared as 1201 seconds; no TTS, long audio or fixture composition runs in this test.
  const video = new Uint8Array(
    await readFile(
      new URL("./fixtures/assembly/over-duration.mp4", import.meta.url),
    ),
  );
  expect(video.length).toBeLessThan(32768);
  await test.seed(ids.missing, video, "mp4", {
    model: "bytedance/seedance-2.5",
    prompt: "Long retained video",
    width: 1280,
    height: 720,
  });
  const owner = test.get(`media:${ids.joined}`).owner;
  const recorded = vi.spyOn(owner, "recordGenerated");
  const compose = vi.spyOn(Output.prototype, "start");
  const request = () =>
    test.service.request("/assemble", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Request-Id": ids.joined,
      },
      body: JSON.stringify({
        path: "/prints/long.mp4",
        assembly: { kind: "video-voice", video: ids.missing, audio: ids.first },
      }),
    });
  const response = await request();
  expect(response.status).toBe(400);
  const refusal = mediaFailureSchema.parse(await response.json());
  expect(refusal.error).toContain("1200 seconds");
  expect(owner.read()?.state).toBe("interrupted");
  expect(recorded).not.toHaveBeenCalled();
  expect(test.write).not.toHaveBeenCalled();
  expect(compose).not.toHaveBeenCalled();
  expect(test.provider).not.toHaveBeenCalled();
  const reads = test.read.mock.calls.length;
  const entry = test.get(`media:${ids.joined}`);
  const restarted = new MediaOperationOwner(entry.context, {
    APP_ARTIFACTS: entry.bucket,
  });
  const select = test.host.operations.getByName.bind(test.host.operations);
  vi.spyOn(test.host.operations, "getByName").mockImplementation((name) =>
    name === `media:${ids.joined}` ? restarted : select(name),
  );
  const retry = await request();
  expect(retry.status).toBe(400);
  expect(mediaFailureSchema.parse(await retry.json())).toEqual(refusal);
  expect(test.read).toHaveBeenCalledTimes(reads);
  expect(recorded).not.toHaveBeenCalled();
});

it("validates every composed metadata bound inside the interruptible local run", async () => {
  const test = await setup();
  for (const [index, id] of [ids.first, ids.second].entries()) {
    const owner = test.get(`media:${id}`).owner;
    const retained = await owner.retained("team", id);
    if (!retained) throw new Error("Missing retained source");
    vi.spyOn(owner, "retained").mockResolvedValue({
      ...retained,
      assembly: {
        kind: "dialogue",
        durationSeconds: 1,
        timings: [],
        voices: Array.from(
          { length: 40 },
          (_, at) => `voice_${String(index * 40 + at).padStart(21, "0")}`,
        ),
      },
    });
  }
  const owner = test.get(`media:${ids.joined}`).owner;
  const recorded = vi.spyOn(owner, "recordGenerated");
  const response = await test.request();
  expect(response.status).toBe(400);
  expect(mediaFailureSchema.parse(await response.json()).error).toContain(
    "40 voices",
  );
  expect(owner.read()?.state).toBe("interrupted");
  expect(recorded).not.toHaveBeenCalled();
  expect(test.write).not.toHaveBeenCalled();
});

it("erases an old-shape operation after a cold durable erasure fence", async () => {
  const test = await setup();
  const entry = test.get(`media:${ids.first}`);
  entry.storage.sql.exec(
    "ALTER TABLE hub_media_operation DROP COLUMN local_refusal",
  );
  await entry.context.storage.markErased({
    destinationPath: `/prints/${ids.first}.mp3`,
    writtenSha256: null,
    abandonedGeneration: false,
  });
  const cold = new MediaOperationOwner(entry.context, {
    APP_ARTIFACTS: entry.bucket,
  });
  await Promise.resolve();
  expect(await cold.erase("team", ids.first)).toMatchObject({ clear: true });
  expect(await cold.readRetained("team", ids.first)).toBeNull();
  expect(test.provider).not.toHaveBeenCalled();
});
