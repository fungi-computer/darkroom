import worker, {
  StandaloneMedia as NativeStandaloneMedia,
} from "../examples/standalone/worker.js";
import { MediaOperationDO as NativeMediaOperationDO } from "../dist/cloudflare.js";
export default worker;

export const imageBytes = Uint8Array.from(
  globalThis.atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
  (character) => character.charCodeAt(0),
);

/** Count one provider dispatch and return its picture. */
async function supply(env) {
  const previous = await env.PROOF.get("provider-count");
  const count = previous === null ? 0 : Number(await previous.text());
  await env.PROOF.put("provider-count", String(count + 1));
  const output = await env.PROOF.get("provider-image");
  return output
    ? new Uint8Array(await output.arrayBuffer())
    : imageBytes.slice();
}

/** Inject only provider bytes and one failed destination write; SQL and R2 are native. */
export class StandaloneMedia extends NativeStandaloneMedia {
  constructor(state, env) {
    // Flux 2 leaves as a form over REST; answer it from the same supplier.
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const request = new globalThis.Request(input, init);
      if (!request.url.startsWith("https://api.cloudflare.com/"))
        return nativeFetch(input, init);
      await env.PROOF.put("provider-input", await request.text());
      const image = await supply(env);
      return globalThis.Response.json({
        result: { image: globalThis.btoa(String.fromCharCode(...image)) },
      });
    };
    super(state, {
      ...env,
      AI_GATEWAY_ACCOUNT_ID: "fixture-account",
      AI_GATEWAY_AUTH_TOKEN: "fixture-token",
      // The Images binding is not a provider; report fixed metadata for the 1x1 GIFs the proofs store.
      IMAGES: {
        info: async () => ({ format: "image/gif", width: 1, height: 1 }),
      },
      AI: { run: () => supply(env) },
      OUTPUTS: {
        head: env.OUTPUTS.head.bind(env.OUTPUTS),
        get: env.OUTPUTS.get.bind(env.OUTPUTS),
        put: async (key, bytes, options) => {
          if (await env.PROOF.get("fail-next-save")) {
            await env.PROOF.delete("fail-next-save");
            throw new Error("Injected destination failure");
          }
          return env.OUTPUTS.put(key, bytes, options);
        },
      },
    });
  }
}

/** Lose the acknowledgement after native R2 commits, before the owner records SQL. */
export class MediaOperationDO extends NativeMediaOperationDO {
  constructor(state, env) {
    super(state, {
      ...env,
      APP_ARTIFACTS: {
        delete: env.APP_ARTIFACTS.delete.bind(env.APP_ARTIFACTS),
        get: env.APP_ARTIFACTS.get.bind(env.APP_ARTIFACTS),
        head: env.APP_ARTIFACTS.head.bind(env.APP_ARTIFACTS),
        put: async (key, bytes, options) => {
          const stored = await env.APP_ARTIFACTS.put(key, bytes, options);
          if (await env.PROOF.get("fail-next-output-ack")) {
            await env.PROOF.delete("fail-next-output-ack");
            throw new Error("Lost output acknowledgement before SQL receipt");
          }
          return stored;
        },
      },
    });
  }
}
