import { readFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    cloudflareTest({
      main: "./test/standalone.worker.mjs",
      remoteBindings: false,
      miniflare: {
        compatibilityDate: "2026-09-02",
        compatibilityFlags: ["nodejs_compat"],
        ai: { binding: "AI" },
        bindings: {
          MEDIA_TOKEN: "local-media-proof",
          AI_GATEWAY_ID: "default",
          RECORDED_SPEECH: readFileSync(
            new URL(
              "./test/fixtures/voices/speech-JBFqnCBsd6RMkjVDRZzb.mp3",
              import.meta.url,
            ),
          ).toString("base64"),
        },
        durableObjects: {
          MEDIA_HOST: { className: "StandaloneMedia", useSQLite: true },
          MEDIA_OPERATION: { className: "MediaOperationDO", useSQLite: true },
        },
        r2Buckets: ["APP_ARTIFACTS", "OUTPUTS", "PROOF"],
      },
    }),
  ],
  test: {
    include: ["test/standalone.cloudflare.test.mjs"],
    deps: { optimizer: { ssr: { enabled: true, include: ["mediabunny"] } } },
  },
});
