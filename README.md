# Darkroom

Darkroom generates an image, keeps the result, and lets you retry a failed save
without paying for another generation.

```mermaid
flowchart LR
  App[Your host] --> Darkroom
  Darkroom -->|generate| Provider[Your model provider]
  Darkroom -->|save, retry| Destination[Your file destination]
  Darkroom --> DO[(Operation record)]
```

## Saved preset voices

The speech catalog contains twelve premade voices verified against recorded
Unified Billing responses. `test/fixtures/voices` holds the sanitized listing,
requests and MP3 recordings; tests replay those bytes without provider keys.

Hosts can supply `voices: openVoiceLibrary(admittedTeamId, env.MEDIA_OPERATION)`
to `createMediaService`. `GET /voices/list` and `POST /voices/keep` (body
`{ "presetId": "<catalog voice id>" }`) return an accepted/refused reply. Keep
reuses one opaque `voiceRef` per preset in that Team. Apps never receive the
private recipe or provider routing. Generation accepts this reference in
`settings.voice`; the host resolves it before dispatch and captures the resolved
settings for the durable alarm. Retried saves use retained audio and do not
resolve or charge again.

The library uses `media:voices:<Team>` in the existing Media namespace. Hosts
with Team erasure must register `voiceLibraryRequestId(admittedTeamId)` in their
Media roster before accessing it. Hub does this through the existing
`beforeAdmit` hook. The library shares Media's permanent erasure fence,
including concurrent writes and object eviction. Preset selection itself makes
no provider call and holds no generation quota slot; speech keeps its existing
metering.

## Quick start

Save this as `worker.ts`. TypeScript hosts use `target: "ES2024"`,
`lib: ["ES2024", "ESNext.Disposable"]`,
`types: ["@cloudflare/workers-types/experimental"]` and `skipLibCheck: true` in
the `compilerOptions` of their `tsconfig.json`. `skipLibCheck` is needed because
Effect's own types name the DOM `Storage`, which Workers types do not provide.
This local example uses a fixed provider that returns a one-pixel GIF, so you
can try the save and retry path without a model account. Replace `provider` with
your own `MediaProvider` for real generation.

```ts
/// <reference types="@cloudflare/workers-types/experimental" resolution-mode="require" />
import { listMediaModels } from "@fungi.computer/darkroom";
import { createMediaService } from "@fungi.computer/darkroom/server";
import { MediaOperationDO } from "@fungi.computer/darkroom/cloudflare";

export { MediaOperationDO };

type Bindings = {
  MEDIA_OPERATION: DurableObjectNamespace<MediaOperationDO>;
  APP_ARTIFACTS: R2Bucket;
  OUTPUTS: R2Bucket;
};

export default {
  async fetch(request: Request, env: Bindings): Promise<Response> {
    const service = createMediaService({
      scope: {
        actorId: "local-owner",
        namespace: "studio",
        owner: "illustrator",
        destinationId: "outputs",
      },
      operations: env.MEDIA_OPERATION,
      provider: async () => ({
        bytes: Uint8Array.from(
          atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
          (character) => character.charCodeAt(0),
        ),
        format: "gif",
      }),
      metering: "unmetered",
      destination: {
        authorize: async () => {},
        write: async (path, bytes) => {
          await env.OUTPUTS.put(path, bytes);
        },
        // This demo never deletes the saved file. See "Recover or erase
        // retained results" for a destination that can.
        remove: async () => "kept",
      },
    });
    if (new URL(request.url).pathname === "/catalog")
      return Response.json(listMediaModels());
    return service.fetch(request);
  },
};
```

Save this as `wrangler.json`:

```json
{
  "name": "darkroom-example",
  "main": "worker.ts",
  "compatibility_date": "2026-09-02",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [
      { "name": "MEDIA_OPERATION", "class_name": "MediaOperationDO" }
    ]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["MediaOperationDO"] }],
  "r2_buckets": [
    { "binding": "APP_ARTIFACTS", "bucket_name": "darkroom-retained" },
    { "binding": "OUTPUTS", "bucket_name": "darkroom-output" }
  ]
}
```

Run `npx wrangler dev --local`, then:

```sh
curl http://localhost:8787/models
curl http://localhost:8787/generate \
  -H 'Content-Type: application/json' -H 'X-Request-Id: media_request_111111111111111111111' \
  -d '{"path":"picture.gif","settings":{"model":"@cf/black-forest-labs/flux-1-schnell","prompt":"a quiet greenhouse","width":1024,"height":768}}'
```

The shared server requires `media_request_` followed by 21 lowercase letters or
digits, the Agar request-ID grammar. Voice-library names are never generation
request IDs. A missing saved-voice lookup reads without creating tables.

Repeat the same request to replay its saved result. Change the input with the
same ID and the service returns 409. This example admits one local owner. Add
your host's authentication and destination authorization before serving others.

## Common tasks

### Generate and save an image

The Quick start uses a fixed one-pixel provider so you need no model account.

### Use your own provider and models

See [Bring your own provider and models](#bring-your-own-provider-and-models).

### Store results in your own bucket

See [Use your own R2 bucket](#use-your-own-r2-bucket).

### Recover or erase kept results

See [Recover or erase retained results](#recover-or-erase-retained-results).

## Reference

### Overview

Generate an image, keep the output, and retry a failed save without paying for
another generation. Your host supplies identity, permissions, a provider and a
place to put the file.

## Install

```sh
npm install @fungi.computer/darkroom
npm install --save-dev wrangler @cloudflare/workers-types
```

The root catalog and `server` work without a Workers runtime. The `cloudflare`
adapter runs on workerd, celld and Cloudflare with SQLite Durable Objects and
R2.

## Core concepts

The host chooses `actorId`, `namespace`, `owner` and `destinationId`. Request
bodies cannot choose that authority. A durable operation captures its identity
and input, retains provider bytes before saving, and reuses those bytes when a
save fails. An ambiguous provider execution is never silently dispatched again.

Declare `metering: "unmetered"` when your host pays its provider directly. A
metered host supplies idempotent `admit` and `settle` functions plus its own
`refusalMessages` for insufficient credit and denied spending. Quotes are
estimates. Your metering owner decides the customer price and settlement.

A recognized provider safety refusal returns HTTP 400 with
`code: "SAFETY_FILTER_REFUSED"`, `stage: "provider"`, and `retryable: false`.
The public message asks you to reword the prompt; provider details stay
redacted. Nothing is saved or charged. The owner retains only the bounded
refusal reason, so same-ID replay and background video polling preserve that
verdict without calling the provider again. Workers AI's observed NSFW-input
refusal and
[Veo's documented input-policy refusal](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/video/responsible-ai-and-usage-guidelines)
are classified; an error number by itself is not a safety verdict.

Pre-launch operation stores must use the current fresh schema. Hosts reset old
disposable stores; Darkroom does not migrate or repair their missing refusal
fact.

Video generation runs through the operation's alarm. A 202 response tells you to
retry the same request ID after the supplied `Retry-After` delay.

## Bring your own provider and models

A provider owns its model list. The built-in Fungi gateway provider carries
today's catalogue; a host that injects its own `MediaProvider` also supplies
that provider's catalogue, as data decoded with `parseMediaCatalogue`. Darkroom
validates every request against the active provider's catalogue, so `fal-ai/...`
ids are accepted by your provider and refused by the gateway's.

Each entry carries the per-model bounds the validator enforces: prompt length,
dimensions or exact sizes, steps, prompt `guidance` (bounds and default, or
`null` when the model takes none; a caller's explicit value overrides the
default), reference counts, and for video the durations, resolution/aspect
formats and per-second prices. Mark a video model's `video.provider` as
`"host"`: your provider owns that model's wire grammar.

```ts
import {
  parseMediaCatalogue,
  type MediaProvider,
} from "@fungi.computer/darkroom";
import { createMediaService } from "@fungi.computer/darkroom/server";
import { MediaOperationDO } from "@fungi.computer/darkroom/cloudflare";

declare const FAL_KEY: string; // your fal.ai key, from the host environment

// Decoded once; throws MediaSettingsError on a malformed or contradictory entry.
export const falCatalogue = parseMediaCatalogue([
  {
    id: "fal-ai/minimax/hailuo-2.3/standard/image-to-video",
    label: "Hailuo 2.3 Standard",
    kind: "video",
    tier: "draft",
    outputFormats: [],
    maxPromptLength: 2_000,
    sizes: ["1366x768"],
    input: {
      transport: "json",
      dimensions: "own",
      maxDimension: 1366,
      maxDimensionDocumented: false,
      defaultWidth: 1366,
      defaultHeight: 768,
      steps: "fixed",
      maxSteps: null,
      defaultSteps: null,
      guidance: null,
      referenceField: "image_url",
      maxReferences: 1,
      referenceDimension: null,
      referenceFormat: "png",
    },
    video: {
      minSeconds: 6,
      maxSeconds: 10,
      defaultSeconds: 6,
      durations: [6, 10],
      provider: "host",
      formats: [
        { resolution: "768p", aspectRatio: "16:9", width: 1366, height: 768 },
      ],
      defaultResolution: "768p",
      defaultAspectRatio: "16:9",
      supportsAudio: false,
      defaultGenerateAudio: null,
      referenceRoles: ["first-frame"],
      maxReferenceImages: 0,
      referenceResolutions: [],
      prices: [
        {
          resolution: "768p",
          silentMilliunitsPerSecond: 3_000,
          audioMilliunitsPerSecond: 3_000,
        },
      ],
    },
  },
]);

// Settings arrive already validated against falCatalogue.
export const falProvider: MediaProvider = async (
  settings,
  references,
  signal,
) => {
  const first = references[0];
  if (first === undefined)
    throw new Error("image-to-video needs a first frame");
  const queued = await fetch(`https://queue.fal.run/${settings.model}`, {
    method: "POST",
    headers: {
      Authorization: `Key ${FAL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt: settings.prompt,
      duration: String(settings.durationSeconds),
      image_url: `data:image/${first.format};base64,${btoa(String.fromCharCode(...first.bytes))}`,
    }),
    signal: signal ?? null,
  });
  // ...poll the queue, download the MP4 and return it.
  return {
    bytes: new Uint8Array(await (await queued.blob()).arrayBuffer()),
    format: "mp4",
  };
};

// The durable job engine runs your provider from its alarm, so it needs the
// same catalogue.
export class FalMediaOperationDO extends MediaOperationDO {
  protected override mediaProvider() {
    return falProvider;
  }
  protected override mediaCatalogue() {
    return falCatalogue;
  }
}

// In the request path, pass the catalogue and your own quote beside the provider.
const service = createMediaService({
  // scope, operations, metering and destination as in the quick start
  provider: falProvider,
  catalogue: falCatalogue,
  estimate: (settings) => 3_000 * (settings.durationSeconds ?? 6),
  // ...
});
```

`GET /models` lists `falCatalogue`. A request for a model outside it, or
settings outside its bounds, is refused before billing or dispatch. The
gateway's own models are refused by this provider the same way.

### What a model entry tells an App

`GET /models` and `listMediaModels()` return the same typed entry
(`MediaModel`), so an App draws each model's controls from it and keeps no
per-model rules of its own. Where the host mediates, it may remove a reference
capability it cannot serve (`input.maxReferences` 0, `video.audioReferences`
null) and adds `priceEstimate`.

| An App needs          | Field                                                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Kind                  | `kind`: `image`, `video` or `audio`                                                                                   |
| Sizes and aspects     | `sizes` (`WIDTHxHEIGHT` list, null for any size within `input.maxDimension`); `video.formats` (resolution and aspect) |
| Duration options      | `video.durations`, `video.defaultSeconds`; music `audio.seconds`                                                      |
| Maximum prompt length | `maxPromptLength` (characters)                                                                                        |
| Reference images      | `input.maxReferences`; video `video.maxReferenceImages` and `video.referenceResolutions`                              |
| Video reference roles | `video.referenceRoles` (`first-frame`, `last-frame`, `reference`)                                                     |
| Audio references      | `video.audioReferences` (`{max, totalSeconds}` or null)                                                               |
| Sound on video        | `video.supportsAudio`, `video.defaultGenerateAudio`                                                                   |
| Price basis           | `billingUnit`: `image`, `video_second`, `audio_second` or `audio_character_block`                                     |

`billingUnit` names what one generation is billed in; it is derived from the
model's kind (and speech or music mode) by the same rule `mediaUnits` uses, so
it cannot drift from billing. Cost per unit depends on the settings: output
size, steps and references for images, resolution and sound for video. An App
therefore shows `priceEstimate` (a labelled estimate at the model's defaults,
added by hosts that quote) and asks its host to quote the exact settings, which
runs `quoteMediaGeneration`, before it shows a final number. Speech bills one
unit per 100 characters.

## API reference

| Import                                         | Purpose                                                                          |
| ---------------------------------------------- | -------------------------------------------------------------------------------- |
| `@fungi.computer/darkroom`                     | Model catalog, settings, references, provider wire shapes and cost estimates.    |
| `@fungi.computer/darkroom/app-media-contracts` | Runtime-neutral App catalog, destination and completed-generation schemas.       |
| `@fungi.computer/darkroom/server`              | Hono service, typed generation, metering and the portable SQL operation owner.   |
| `@fungi.computer/darkroom/cloudflare`          | Native operation DO, Workers AI provider and Images fitters.                     |
| `@fungi.computer/darkroom/provenance`          | Lossless public image downloads with private metadata removed.                   |
| `@fungi.computer/darkroom/file-preview`        | Catalogue-free Files preview admission, limits, queueing and private validators. |

For Files previews, retain the controller returned by `createFilePreview` across
requests. The host supplies an Images resolver and an authorized
`readBytes(limit)` callback that enforces the supplied byte limit. The
controller owns resize settings, source-window refusals, provider availability,
decoding, queueing and private revalidation. It returns `undefined` for an
original-file request, leaving that read to the host's storage policy. Hub and
Oyster use this same entry; the host adapters contain no preview policy.

The App-facing JSON protocol and page handles live in
`@fungi.computer/agar/media-json`. Darkroom owns host execution and its
`@fungi.computer/darkroom/browser` HTTP failure decoder.

The App contract entry exports `mediaModelsSchema`, `destinationSchema` and
`appMediaGenerationResultSchema`. The catalog bound is the maintained model
count; the host still filters models after decoding. Pending App replies use
Agar's public `pendingSchema`. `appMediaModelsOutcomeSchema` and
`appMediaGenerationOutcomeSchema` include the broker's emitted refusal payloads:
closed admission codes, the Media attachment-budget refusal, the existing
`agentAppMediaLibraryFailureSchema`, and `appMediaBrokerFailureSchema`. The
latter preserves the broker projection: HTTP `code` becomes `error`, HTTP
`error` becomes `message`, and `stage`, `retryable` and optional `provider`
facts stay unchanged. App-facing error, stage, reason and provider
classifications are bounded strings, so a later platform vocabulary does not
change an App method pin or break an already bundled refusal parser. Host
admission still uses the canonical closed classifications before projecting this
carrier; App-owned error enums remain part of the method contract. HTTP failures
and transport envelopes are separate representations and do not decode as these
outcomes.

Provider facts use Agar's canonical Media grammar: an allowlisted error category
and bounded numeric code, or `result_download` and a native HTTP status. The
provider boundary classifies code `2021` as the optional, closed
`provider.reason: "credits_exhausted"`. On 2026-10-27, a real GPT Image 2 call
returned `AiGatewayError: 2021: Insufficient AI Gateway credits`, with no HTTP
status. This is observed provider wording, not a published guarantee that every
Cloudflare `2021` means a zero balance. Apps consume the typed reason without
interpreting provider numbers or public error prose, and should direct the owner
to check AI Gateway credits and billing rather than infer the account balance.
It is separate from the host's `INSUFFICIENT_CREDIT` Team billing refusal. The
durable owner retains those facts through interruption and replay, including
safety refusals, without retaining the original error message or cause in the
failure record. A terminal provider failure never redispatches the paid attempt.
The fresh pre-release schema replaces the safety-only refusal table; old preview
stores require an explicit host reset, not an automatic migration or dual
reader.

See the [generated API](docs/api/README.md) for signatures and host ports. The
Cloudflare entry needs the native Workers type declarations in a TypeScript
host. The other entries use ordinary platform web types.

## Examples

For Workers AI, use `createWorkersAiMediaProvider(env.AI)` from `cloudflare` and
add an `AI` binding to your host. `createImagesReferenceFitter` prepares bounded
reference images through an Images binding, using the selected catalog model
passed to the fitter. Your host authorizes each reference read.

Saved PNG, JPEG and WebP images carry the AI marker, print ID, model and
creation time in XMP. The prompt is private by default: it is embedded as
`fungi:prompt` only when the host opts in per generation, with
`embedPrompt: true` on `generateMedia`'s request, or `embedPrompt: true` on the
`createMediaService` host for its `/generate` route. Omit it to keep prompts out
of generated files. `embedProvenance` takes `prompt: string | null` in its
facts; `null` leaves it out.

`stripPrivateProvenance(bytes)` from `provenance` removes prompt and lineage
metadata while preserving the AI marker, print ID and image encoding. It returns
bytes, MIME type and filename extension. The public XMP format uses
`https://fungi.computer/ns/provenance/1.0/`.

The installed package includes the runnable `examples/standalone` Worker and
Darkroom's own tests, with their sources. To check a provider or a change
against them, install the test tools in your project and run them from the
package folder:

```sh
npm install --save-dev vitest@4.1.11 sharp@0.35.4 typescript@5.9.3 \
  @cloudflare/vitest-plugin@1.1.2 wrangler@4.159.0
cd node_modules/@fungi.computer/darkroom
npx vitest run --config vitest.node.config.ts
npx vitest run --config vitest.cloudflare.config.ts
```

## Use your own R2 bucket

Keep reference images and generated output in a bucket you already own.
`createR2MediaDestination` (from `@fungi.computer/darkroom/cloudflare`) is the
whole destination: object keys are the paths, and URLs are never accepted.

```ts
import { createMediaService } from "@fungi.computer/darkroom/server";
import {
  createImagesReferenceFitter,
  createR2MediaDestination,
  createWorkersAiMediaProvider,
} from "@fungi.computer/darkroom/cloudflare";

const app = createMediaService({
  scope: {
    actorId,
    namespace: "studio",
    owner: "media",
    destinationId: "studio-bucket",
  },
  operations: env.MEDIA_OPERATION, // MediaOperationDO binding
  provider: createWorkersAiMediaProvider(env.AI),
  metering: "unmetered",
  destination: createR2MediaDestination({
    bucket: env.STUDIO_BUCKET, // your R2 binding
    destinationId: "studio-bucket", // a reference must carry this same id
    fit: createImagesReferenceFitter(env.IMAGES),
    authorize: (key) => assertActorMayUse(actorId, key), // your permission check
  }),
});
```

Select a reference with `{ computerId: "studio-bucket", path: "<object key>" }`.
The field is named `computerId` for historical reasons; it carries your
destination id.

The host still owns who may touch which key (`authorize`, which runs before
every dispatch, write and reference read; omitted, any valid key in the bucket
is allowed), the destination id it admits, the provider account and its billing.

Darkroom guarantees that every key is validated as a path, a reference for
another destination is refused, and a missing, empty or oversized reference (8
MiB for images, 16 MiB for audio) is refused. These refusals, and a failed
`authorize`, happen before any paid dispatch. Generation is priced from the
validated settings. Output is saved with its content type, and a retry with the
same request ID reuses the saved output instead of calling the provider again. A
runnable Worker is in [`examples/standalone`](examples/standalone).

## Recover or erase retained results

A generation keeps three things by operation (request) id: the exact provider
bytes in `APP_ARTIFACTS` (`media-output/v1/<operation>`), any background
reference copies, and the file it wrote to your destination path. From
`@fungi.computer/darkroom/server`, all scoped to `host.scope.namespace` (another
namespace is refused):

- `retainedMedia(host, requestId)` lists them: the state, the destination path
  and the retained output's size, format and content type. It finds output a
  crash left unrecorded (written to R2, never noted in SQL). It returns null
  once erased.
- `readRetainedMedia(host, requestId)` returns those exact provider bytes and
  their format, before any provenance, so you can re-save a result whose
  destination write was lost.
- `eraseMediaOperation(host, requestId)` erases all of it, even mid-generation.
  The operation is marked erased first, durably, and the marker is never
  removed: an attempt still running, or a lease recovered later, can no longer
  write or transition, a restart cannot resurrect it, and output that lands
  after the mark is deleted. Before each destination write the operation records
  the SHA-256 of the bytes it is about to write; erasure deletes the destination
  file only while it still holds those bytes (`destinationFile` reports
  `"removed"`, `"absent"`, `"not-ours"` for a path reused for something else, or
  `"kept"`). A generation erased before it finished has its billing hold settled
  at zero units (`metering.settle`, idempotent). It returns `clear`, and a put
  still in flight or a failed late delete keeps `clear` false: call it again
  until `clear` is true.

Your destination supplies `remove(path, { sha256 })`, required. Use
`removeMediaIfWritten` to compare and delete, or return `"kept"` when the
destination cannot delete files. `createR2MediaDestination` implements it.
`MediaOperationDO` exposes `retained(namespace, requestId)`,
`readRetained(namespace, requestId)` and `erase(namespace, requestId, policy)`.
`policy` is `"abort-active"` (default) or `"refuse-active"`, which refuses a
running operation atomically with the erase for a host that waits for
inactivity. `preflightErasure` remains an optional read-only check.

## Limits

Seedance's offered aspects are the intersection of the Gateway and ByteDance
contracts: 9:21 is not offered, including on 2.0, Mini and Fast. New admissions,
including new requests from saved 9:21 selections, get a plain correction before
billing or dispatch. Stored operations still decode and retain their original
request, replay, settlement, collection, sharing, stop and erasure lifecycle.
Nothing silently changes them to 9:16.

Each video invalid-input refusal emits one `media_video_input_refused` line with
closed request facts: model, image counts and roles, decoded pixel/aspect,
format and byte classes, output duration/resolution/aspect, effective avatar and
audio flags, audio facts, prompt-length class and a conservative encoded-body
size class. No prompt, path, filename, URL or new identifier is recorded.
Generic 7003 never identifies a picture by itself; arbitrary supplier prose is
not carried in its refusal. Person and Agent receive the same non-retryable
sentence. “You were not charged” is added only when existing settlement facts
prove that, without changing settlement.

References are bounded to four files and 20 MiB per image. Image-model
references keep a maximum 512-pixel long edge. Video-model frames and references
preserve their aspect ratio and are fitted by the short edge to 320 pixels,
growing smaller inputs when necessary; resolved video references must have a
short edge of at least 320 pixels. Still-image output and public downloads are
bounded to 32 MiB. Catalog models may impose tighter limits. Video output has
its own 64 MiB provider bound.

The 20 MiB reference budget also applies after transformation: extreme panoramas
can still exceed the encoded-byte budget, even though video references have no
512-pixel long-edge cap.

Private-provenance export supports PNG, JPEG and WebP. GIF without XMP remains
index-only. Signed, malformed and unsupported images return a typed refusal. The
original file is never changed.

## Contribute and license

MIT. See [LICENSE](LICENSE).

The `server` export provides the Promise `generateMedia(host, request, signal?)`
boundary and the relative HTTP service. Hosts composing Effect programs import
`runMediaGeneration` from `@fungi.computer/darkroom/effect`. Its advanced
declarations require the host's Effect environment; ordinary Workers consumers
need only the native Workers declarations.

## Video selections

The root export owns `mediaVideoSelectionSchema`, `validateMediaVideoSelection`,
`MediaVideoSelectionInput` and `MediaVideoSelection`. Apps select paths; their
host supplies reference authority and the MP4 destination. For example:

```ts
import {
  estimateVideoMilliunits,
  validateMediaVideoSelection,
} from "@fungi.computer/darkroom";

const selection = validateMediaVideoSelection({
  model: "bytedance/seedance-2.0-mini",
  prompt: "Fern fronds unfolding in morning light",
  resolution: "720p",
  aspectRatio: "16:9",
  durationSeconds: 5,
  references: [{ path: "fern.png", role: "first-frame" }],
});
const providerCostMilliunits = estimateVideoMilliunits(selection);
```

The strict input fields are `model`, `prompt`, optional `resolution`,
`aspectRatio`, `durationSeconds`, `generateAudio`, and optional `references`.
Each reference is `{path, role}`; role is `first-frame`, `last-frame`, or
`reference`. Normalization returns nominal `width`/`height`, explicit
resolution, aspect and duration, and the same path-only references. The host
adds its admitted `computerId` before calling the existing service. A single
untagged reference in that host service is first-frame mode, preserving the
existing Workflow caller. Unsupported combinations throw `MediaSettingsError`;
the service returns `400 INVALID_ARGUMENT` before billing admission or dispatch.

The sole model catalog describes these verified Unified AI contracts: Seedance
and Veo checked 2026-10-11, MiniMax H3 Max checked 2026-10-14. They run through
Workers `AI.run` with unprefixed IDs. Cloudflare's Workers AI `@cf/` catalog
does not supply these video IDs.

| Model                                                                                         | Resolution               | Duration                     | Reference modes                                                                          | Provider USD / output second                              |
| --------------------------------------------------------------------------------------------- | ------------------------ | ---------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Seedance 2.5 (`bytedance/seedance-2.5`)                                                       | 480p / 720p              | integers 4–30; default 5     | first frame; first + last; 1–30 reference images, plus up to 10 audio clips (30 s total) | .10 / .23                                                 |
| [Seedance 2.0](https://developers.cloudflare.com/ai/models/bytedance/seedance-2.0/)           | 480p / 720p / 1080p / 4k | integers 4–12; default 5     | first frame; first + last; 1–4 reference images except at 1080p                          | .07 / .15 / .37 / .78                                     |
| [Seedance 2.0 Fast](https://developers.cloudflare.com/ai/models/bytedance/seedance-2.0-fast/) | 480p / 720p              | integers 4–12; default 5     | first frame; first + last; 1–4 reference images                                          | .06 / .12                                                 |
| [Seedance 2.0 Mini](https://developers.cloudflare.com/ai/models/bytedance/seedance-2.0-mini/) | 480p / 720p              | integers 4–12; default 5     | first frame; first + last; 1–4 reference images                                          | .04 / .09                                                 |
| [Veo 3.1](https://developers.cloudflare.com/ai/models/google/veo-3.1/)                        | 720p / 1080p             | exactly 4 / 6 / 8; default 6 | one first image                                                                          | .20 silent / .40 audio at either resolution               |
| [Veo 3.1 Fast](https://developers.cloudflare.com/ai/models/google/veo-3.1-fast/)              | 720p / 1080p             | exactly 4 / 6 / 8; default 6 | one first image                                                                          | 720p .08 silent / .10 audio; 1080p .10 silent / .12 audio |
| [MiniMax H3 Max](https://developers.cloudflare.com/ai/models/minimax/h3-max/)                 | 480p / 768p              | integers 5–15; default 5     | first frame; first + last; 1–4 reference images, either resolution                       | .05 / .08 (no documented audio surcharge)                 |

Seedance 2.5's limits come from its Cloudflare input schema and its prices from
the Cloudflare dashboard (supplied 2026-11-13). Seedance and Veo default to 720p
and 16:9; MiniMax H3 Max defaults to 768p and 16:9. Seedance aspects are 16:9,
4:3, 1:1, 3:4, 9:16 and 21:9, with fixed 24 FPS. Historical 9:21 selectors
remain in the internal decoding catalogue, not public offerings or new
admissions. Veo aspects are 16:9, 9:16 and 1:1. MiniMax H3 Max aspects are 16:9,
4:3, 1:1, 3:4, 9:16 and 21:9 (no 9:21; its documented `adaptive` selector, which
follows the input image's own aspect instead of a fixed box, has no nominal
pixel size and is not exposed by this catalog). Seedance 2.0 prompts are at most
10,000 characters and Seedance 2.5 prompts 25,000; Veo uses Darkroom's retained
2,048-character host limit because the provider page states no prompt maximum;
MiniMax H3 Max's own limit is 7,000 but Darkroom's 2,048-character host cap
binds first. Paths are trimmed, nonblank and at most 4,096 characters;
references are bounded at 30 overall and refined per model (MiniMax H3 Max's own
page documents up to nine, which the catalog's four-reference limit for it
cannot reach). Last frame requires exactly one first frame. Frame mode cannot
mix with reference-image mode. Seedance's first image can override the requested
aspect; returned width/height are nominal selectors, not measured MP4
dimensions.

Veo audio defaults to true and is always explicit in the provider request and
quote. Seedance leaves `generate_audio` unset when `generateAudio` is omitted,
because its audio default is undocumented; its non-video-input rates are the
same for either audio choice. MiniMax H3 Max has no audio field at all: its
catalog entry carries the same silent and audio rate, and `gatewayInput` throws
`MediaSettingsError` if a caller sets `generateAudio` explicitly, rather than
silently dropping the choice. `estimateVideoMilliunits` and the gateway
estimator read the catalog prices: 1 USD = 100,000 milliunits, 1 cent = 1,000.
`mediaUnits` returns `{unit: "video_second", units: durationSeconds}`. The host
still owns admission, settlement, markup and refusal copy.

Seedance 2.0 reference limits follow the explicit Seedance parameter section's
four-image grammar; its overview's larger counts remain unsupported. Seedance
2.5 takes up to 30 reference images. Veo 4k pricing does not establish a
supported 4k input. Video/audio references and undocumented options are refused,
never silently dropped. Seedance frames and references become data URIs; Veo's
`image_input` is plain base64; MiniMax H3 Max's are data URIs inside a
multimodal `content[]` array (`{type: "image_url", image_url: {url}, role}`),
alongside the leading `{type: "text", text: prompt}` entry, a different provider
body than Seedance or Veo's flat `prompt`/`image` fields, documented only by the
raw request/response JSON schemas the Cloudflare page links, not its prose
parameter list. MiniMax H3 Max also sends its resolution selector uppercase
(`480P`/`768P`) where every other model sends it lowercase. Every admitted image
is translated, preserving its role. All successful responses use the existing
bounded HTTPS MP4 fetch and retention path (64 MiB maximum). Seedance and Veo
answer with the Unified gateway's normalized
`{state: "Completed", result: {video}}`; MiniMax H3 Max instead answers with its
own documented `{task: {status, content: {url}}}` wrapper, decoded separately
and treated as failed unless `status` is exactly `"succeeded"`. The provider
returns `{bytes, format: "mp4"}`; the service returns
`{bytes, costMilliunits, path, format, height, model, width}` on completion.
While the alarm is running, HTTP returns 202 with
`{status: "pending", retryAfterSeconds: 5}`. Retry the same request ID,
destination and settings to recover the retained result. The host chooses the
output path, such as `prints-<requestId>.mp4`; Darkroom adds no output-naming
rule or human-review gate.

#### AI-character references and stored requests

`useVirtualAvatar` is an optional boolean on generation and video selections.
Seedance sends it as `use_virtual_avatar`; other providers refuse the setting.
Its omitted default is false only at provider dispatch. Normalization preserves
omission, so existing stored commands and operation replay identities remain
valid without rewriting Oyster data. Explicit false and true are retained.

Cloudflare's structured ByteDance
`InputImageSensitiveContentDetected.PrivacyInformation` code becomes the safe
`reference_has_real_person` diagnostic. Provider messages and bodies remain
private.

#### Flux 2 and the gateway

Flux 2 takes a multipart form, even for a prompt alone. With a gateway the
Workers AI binding sends its input as JSON, so a buffered form arrives empty,
and it refuses a streamed one. Those models therefore go to the same gateway
over Cloudflare's REST API, which needs `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_ID`
and `AI_GATEWAY_AUTH_TOKEN`; without them they refuse with
`gateway_not_configured`. `createWorkersAiMediaProvider` takes those as its
third argument, and `withGatewayForms` puts the same route in front of a
provider that has no binding.

### Audio

Speech and music run through Cloudflare's Unified Billing, so Teams pay with
Team credit at the listed price and no customer key is involved. The catalog
carries `elevenlabs/eleven-multilingual-v2` (the default voice model),
`elevenlabs/eleven-v3` and `elevenlabs/music-v2`, each with `kind: "audio"` and
an `audio` block; every bound and rate comes from the model's page under
`https://developers.cloudflare.com/ai/models/elevenlabs/`. Both speech models
offer the twelve [preset voices](#saved-preset-voices); `JBFqnCBsd6RMkjVDRZzb`
is the default. Cloudflare offers no sound-effects model, and sound effects,
custom voices and cloned voices are not offered.

Speech takes `prompt` (the spoken text, up to 10,000 characters) and an optional
catalog `voice`; music takes `prompt` and `durationSeconds` from 3 through 600
(30 when omitted). Neither takes dimensions, steps, `generateAudio` or
references; `validateMediaGenerationSettings` refuses them rather than dropping
them. Speech is quoted per character (5 or 10 milliunits) and music per second
(250 milliunits). `mediaUnits` bills speech as
`{unit: "audio_character_block", units: ceil(characters / 100)}` and music as
`{unit: "audio_second", units: durationSeconds}`, so a per-character rate is
marked up once per block. Requests ask ElevenLabs for `mp3_44100_128`; the
provider fetches the result URL and returns `{bytes, format: "mp3"}`. Audio runs
through the same durable alarm as video: HTTP returns 202 until the retained MP3
is ready, and the output has no embedded provenance. Hub public sharing does not
cover audio. The MEDIA binding accepts `kind: "audio"` with `prompt`, `voice` or
`durationSeconds`, and saves `<libraryPath>/prints-<requestId>.mp3`. The
`/models` listing includes audio models with `kind: "audio"`.

Video models declare `video.audioReferences` (`{max, totalSeconds}`, or null).
Only Seedance 2.5 sets it, at 10 clips and 30 seconds, from its Cloudflare input
schema's `reference_audios`. A video selection may carry `audioReferences`
(`[{path}]`); every other model refuses them before admission, and a clip is
never dropped or trimmed. The host supplies authority through
`destination.readAudioReference(reference)`, which returns the raw bytes;
Darkroom parses each clip with music-metadata (mp3, m4a, wav, ogg or opus),
refuses unreadable bytes, and refuses a set whose count exceeds the model's
`max` or whose durations total more than `totalSeconds`, all before billing.
Clips reach the provider as `data:audio/...;base64,...` entries in
`reference_audios`, are retained in the artifacts bucket for the background
alarm like reference images, and are deleted after dispatch. A host that gives
no `readAudioReference` lists `audioReferences: null`. Standalone Oyster reads
clips from the Computer workspace; the Hub Agent host does not read audio
references yet. The parser loads with the first clip, not when a Worker starts.
Parsing pulls in music-metadata, which reads Node built-ins, so a Worker that
runs the Media service needs the `nodejs_compat` flag (the Hub and Oyster deploy
configs set it). The hub-edge provider path only forwards clips and MP3 output,
and does not load the parser.

### App MEDIA binding

The shared `@fungi.computer/darkroom/server` binding grammar and reply decoder
are used by Hub and standalone Oyster. The internal generation command carries
its image/video kind, stable request ID and App-owned library folder. Hosts
attach the admitted Computer to reference paths, read and fit those references,
and use `createMediaService` for generation, retention, replay and saving.
Guests cannot supply a principal or reference Computer ID.

Image encoding is model-native when `outputFormat` is omitted. An explicit PNG,
JPEG or WebP pin must be supported by the model; the saved result reports its
actual encoding. Catalogs retain reference support declared by the model and
available through that host. Unsupported reference selections are typed
`INVALID_ARGUMENT` settings refusals before dispatch.

Runtime-neutral App definitions import the shared binding schemas from
`@fungi.computer/darkroom/media-binding`; the server entry also re-exports them
for host composition.
