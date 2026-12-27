/**
 * One PAID Flux 2 picture through the real AI Gateway, on the product's own
 * provider (build darkroom first). Reads AI_GATEWAY_ACCOUNT_ID, AI_GATEWAY_ID
 * and AI_GATEWAY_AUTH_TOKEN from the environment and prints no value of them,
 * only the status, the picture's size and the cost.
 *
 *   node packages/darkroom/test/flux2-gateway.real.mjs
 */
import {
  estimateImageMilliunits,
  validateMediaGenerationSettings,
} from "../dist/index.js";
import { withGatewayForms } from "../dist/cloudflare/provider.js";

const model = "@cf/black-forest-labs/flux-2-klein-4b";
const size = { width: 256, height: 256 };
let answer;
const provider = withGatewayForms(
  () => Promise.reject(new Error("a Flux 2 picture left the gateway route")),
  globalThis.process.env,
  async (input, init) => {
    answer = await globalThis.fetch(input, init);
    return answer;
  },
);

try {
  const picture = await provider(
    validateMediaGenerationSettings({
      model,
      prompt: "a small red mushroom",
      ...size,
    }),
    [],
  );
  globalThis.console.log({
    status: answer.status,
    bytes: picture.bytes.byteLength,
    format: picture.format,
    gatewayLogged: answer.headers.has("cf-aig-log-id"),
    neurons: answer.headers.get("cf-ai-neurons"),
    estimatedCents:
      estimateImageMilliunits(model, { ...size, references: [] }) / 1000,
  });
} catch (error) {
  globalThis.console.log({
    status: answer?.status ?? "not sent",
    code: error.provider?.code ?? null,
    reason: error.provider?.reason ?? null,
    stage: error.stage ?? null,
  });
  throw error;
}
