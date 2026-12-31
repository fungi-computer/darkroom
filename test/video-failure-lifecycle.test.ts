import { describe, expect, it, vi } from "vitest";
import { generate, type MediaAiPort } from "../src/cloudflare/provider.js";
import type { MediaProvider } from "../src/index.js";
import { createMediaService, type MediaServiceHost } from "../src/server.js";
import { readMediaFailure } from "../src/browser-failure.js";
import { MediaOperationOwner } from "../src/media-operation-owner.js";
import { mediaOperationFixture } from "./fixtures/media-operation.fixture.js";
import {
  readMediaBindingReply,
  mediaBindingCallSchema,
} from "../src/media-binding.js";
import { mediaRequestIds } from "@fungi.computer/agar/media-request-id";

// A real admitted video request, served entirely by offline ports below.
const settings = {
  model: "bytedance/seedance-2.0-mini",
  prompt: "fern fronds unfurling",
  width: 854,
  height: 480,
  durationSeconds: 4,
};

describe("background video diagnostic contract", () => {
  it.each([
    "dispatch",
    "download",
    "safety",
    "credits",
    "gateway-hosted",
    "gateway-oyster",
  ])(
    "retains a %s diagnostic through alarm, restart and HTTP replay without redispatch",
    async (failureKind) => {
      const requestId = mediaRequestIds.request.generate();
      const marker = "synthetic-private-background-video-details";
      const failure = new Error(
        failureKind === "credits"
          ? `2021: AiError: insufficient credits ${marker}`
          : failureKind === "safety"
            ? `3031: AiError: Input prompt contains NSFW content. ${marker}`
            : `3031: ${marker}`,
      );
      failure.name =
        failureKind === "credits" ? "Error" : "InferenceUpstreamError";
      const gatewayMissing = failureKind.startsWith("gateway-");
      const diagnostic = gatewayMissing
        ? { category: "Error", code: null, reason: "gateway_not_configured" }
        : failureKind === "download"
          ? { category: "result_download", status: 503 }
          : failureKind === "credits"
            ? { category: "Error", code: 2021, reason: "credits_exhausted" }
            : failureKind === "safety"
              ? {
                  category: "InferenceUpstreamError",
                  code: 3031,
                  reason: "content_refused",
                }
              : { category: "InferenceUpstreamError", code: 3031 };
      let dispatches = 0;
      let downloads = 0;
      let writes = 0;
      const ai: MediaAiPort = {
        run: () => {
          dispatches++;
          return failureKind !== "download"
            ? Promise.reject(failure)
            : Promise.resolve({
                state: "Completed",
                result: { video: "https://results.example/clip.mp4" },
              });
        },
      };
      const fetchResult: typeof fetch = () => {
        downloads++;
        return Promise.resolve(new Response(marker, { status: 503 }));
      };
      vi.spyOn(globalThis, "fetch").mockImplementation(fetchResult);
      const provider: MediaProvider = (selection, references, signal, format) =>
        generate(
          ai,
          selection,
          references,
          signal,
          gatewayMissing ? undefined : { gateway: { id: "test-gateway" } },
          fetchResult,
          format,
        );
      const test = mediaOperationFixture();
      let owner = new MediaOperationOwner(
        test.context,
        { APP_ARTIFACTS: test.bucket },
        () => provider,
      );
      try {
        const host = {
          scope: {
            actorId: "actor-video",
            namespace: "team-video",
            owner: "installation-video",
            destinationId: "computer-video",
          },
          operations: { getByName: () => owner },
          provider,
          metering: "unmetered",
          destination: {
            authorize: () => Promise.resolve(),
            remove: () => Promise.resolve("absent" as const),
            write: () => {
              writes++;
              return Promise.resolve();
            },
          },
        } satisfies MediaServiceHost;
        const service = createMediaService(
          failureKind === "gateway-oyster"
            ? {
                ...host,
                gatewayUnavailableHelp:
                  "Set AI_GATEWAY_ID in your Oyster's configuration.",
              }
            : host,
        );
        const request = {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": requestId,
          },
          body: JSON.stringify({ settings, path: "generated/fern.mp4" }),
        };
        expect((await service.request("/generate", request)).status).toBe(202);
        await owner.alarm();
        owner = new MediaOperationOwner(
          test.context,
          { APP_ARTIFACTS: test.bucket },
          () => provider,
        );
        const response = await service.request("/generate", request);
        if (failureKind === "download") {
          expect(response.status).toBe(202);
          expect(await response.json()).toMatchObject({
            status: "pending",
            delivery: "bringing-home",
          });
          expect(owner.read()).toMatchObject({
            state: "generating",
            providerFailure: null,
          });
          await owner.alarm();
          expect(dispatches).toBe(1);
          expect(downloads).toBe(1);
          expect(writes).toBe(0);
          return;
        }
        const status = failureKind === "safety" ? 400 : 503;
        expect(response.status).toBe(status);
        const replay = await service.request("/generate", request);
        expect(replay.status).toBe(status);
        expect(await replay.text()).not.toContain(marker);
        await owner.alarm();
        expect(dispatches).toBe(gatewayMissing ? 0 : 1);
        expect(downloads).toBe(failureKind === "download" ? 1 : 0);
        expect(writes).toBe(0);
        const body = await response.text();
        expect(body).not.toContain(marker);
        const browserFailure = await readMediaFailure(
          new Response(body, { status: response.status }),
        );
        expect(browserFailure).toMatchObject({
          stage: failureKind === "download" ? "normalization" : "provider",
        });
        expect(browserFailure?.provider).toEqual(diagnostic);
        // A video's supplier charge is unknown, so nothing calls it free.
        if (failureKind === "safety")
          expect(browserFailure?.reason).toBe("media_refused_maybe_charged");
        if (failureKind === "download")
          expect(browserFailure?.outputCode).toBe("VIDEO_RESULT_DOWNLOAD");
        if (gatewayMissing) {
          expect(browserFailure?.error).toBe(
            failureKind === "gateway-oyster"
              ? "Video is not available right now. Set AI_GATEWAY_ID in your Oyster's configuration."
              : "Video is not available right now. This is on our side.",
          );
          expect(browserFailure?.retryable).toBe(false);
        }
        const broker = await readMediaBindingReply(
          mediaBindingCallSchema.parse({
            operation: "generate",
            input: {
              kind: "video",
              requestId: mediaRequestIds.request.generate(),
              libraryPath: "/prints",
              settings: {
                model: settings.model,
                prompt: settings.prompt,
                resolution: "480p",
                durationSeconds: settings.durationSeconds,
              },
            },
          }),
          "computer-video",
          new Response(body, { status }),
        );
        expect(broker).toMatchObject({
          error:
            failureKind === "safety"
              ? "SAFETY_FILTER_REFUSED"
              : failureKind === "download"
                ? "HOST_FAILURE"
                : "MEDIA_PROVIDER_FAILURE",
          retryable: failureKind === "download",
        });
        expect(broker).toHaveProperty("provider", diagnostic);
        if (gatewayMissing)
          expect(broker).toHaveProperty("message", browserFailure?.error);
        expect(JSON.stringify(broker)).not.toContain(marker);
        const stored = test.storage.sql
          .exec(
            "SELECT failure_json FROM hub_media_provider_failure WHERE singleton=1",
          )
          .toArray();
        expect(JSON.stringify(stored)).not.toContain(marker);
      } finally {
        test.close();
      }
    },
  );
});
