import { appMediaAssemblyResultSchema } from "./media-assembly-contract.js";
export {
  appMediaAssemblyResultSchema,
  mediaAssemblyMetadataSchema,
} from "./media-assembly-contract.js";
import * as z from "zod";
import {
  voiceListReplySchema,
  voiceKeepReplySchema,
} from "./voice-operations.js";
import { listMediaModels, mediaModelSchema } from "./model-catalog.js";
import { mediaResultSchema } from "./media-operation-contract.js";
import { pendingSchema } from "@fungi.computer/agar/backend-definition";
import { mediaFailureSchema } from "./browser-failure.js";
import { platformFailureCodeSchema } from "@fungi.computer/agar/failure";
import { appMediaProviderDiagnosticSchema } from "@fungi.computer/agar/errors";
import { mediaGenerationSettingsSchema } from "./index.js";

/** A labelled estimate for one explicitly described generation, never a receipt. */
export const mediaModelPriceEstimateSchema = /* @__PURE__ */ (() =>
  z.strictObject({
    /** Quotes are indicative; the admitted generation owns its charge. */
    kind: /* @__PURE__ */ z.literal("estimate"),
    /** Unmetered hosts pay provider cost; funded hosts apply their billing policy. */
    basis: /* @__PURE__ */ z.enum({
      /** Provider cost before the host's billing policy. */
      "provider-cost": "provider-cost",
      /** Team charge estimate after the host's billing policy. */
      "team-price": "team-price",
    }),
    /** Milliunits of a cent, at the quoted settings. */
    costMilliunits: /* @__PURE__ */ z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER),
    /** Defaults and a one-character prompt; catalog estimates never include references. */
    settings: mediaGenerationSettingsSchema.omit({
      references: true,
      audioReferences: true,
    }),
  }))();
/** Host catalog projection; provider metadata remains owned by the sole catalog. */
export const mediaCatalogModelSchema = /* @__PURE__ */ mediaModelSchema
  .unwrap()
  .extend({
    /** Optional host estimate with explicit assumptions and funding basis. */
    priceEstimate: /* @__PURE__ */ mediaModelPriceEstimateSchema.optional(),
  })
  .readonly();

/** Bounded catalog decoded by the App media broker before host filtering. */
export const mediaModelsSchema = /* @__PURE__ */ z.lazy(() =>
  z.array(mediaCatalogModelSchema).max(listMediaModels().length),
);

/** An absolute output path on the Computer admitted by the App host. */
export const destinationSchema = /* @__PURE__ */ z.strictObject({
  /** Computer admitted by the host. */
  computerId: /* @__PURE__ */ z.string().min(1).max(256),
  /** Absolute Computer output path. */
  path: /* @__PURE__ */ z.string().startsWith("/").max(1_024),
});

/** Completed App generation output, with its admitted Computer destination. */
export const appMediaGenerationResultSchema = /* @__PURE__ */ (() =>
  mediaResultSchema.omit({ path: true }).extend({
    /** Admitted Computer and absolute output path. */
    destination: destinationSchema,
  }))();

/** Authority refusals emitted by Media admission before a host call. */
export const appMediaAdmissionErrorSchema = /* @__PURE__ */ (() =>
  z.strictObject({
    /** Existing admission refusal code. */
    error: /* @__PURE__ */ z.enum({
      /** The captured App selection or attachment changed. */
      revoked: "revoked",
      /** The caller does not hold this Media grant. */
      not_granted: "not_granted",
      /** The attachment's grantor no longer holds authority. */
      grantor_lost_authority: "grantor_lost_authority",
      /** Admission could not resolve the current resource. */
      unavailable: "unavailable",
    }),
  }))();

/** Attachment budget refusal emitted by the Media reservation owner. */
export const appMediaBudgetRefusalSchema = /* @__PURE__ */ z.lazy(() =>
  z.strictObject({
    /** The attachment's operation budget refused this request. */
    error: z.literal("attachment_budget_exceeded"),
    /** Media reservations use the Media budget, not exec or write. */
    kind: z.literal("media"),
    /** Delay emitted by the reservation owner. */
    retryAfterMs: z.number(),
  }),
);

/** Existing Media admission refusals, without an admitted selector or callable. */
export const appMediaAdmissionRefusalSchema = /* @__PURE__ */ z.union([
  appMediaAdmissionErrorSchema,
  appMediaBudgetRefusalSchema,
]);

/** Admission errors plus invalid/oversized inputs emitted directly by the broker. */
export const appMediaBrokerErrorSchema = /* @__PURE__ */ (() =>
  appMediaAdmissionErrorSchema.extend({
    /** Existing broker refusal code. */
    error: /* @__PURE__ */ z.enum({
      ...appMediaAdmissionErrorSchema.shape.error.enum,
      /** The broker refused the input representation or selection. */
      invalid: "invalid",
      /** The input exceeds the existing broker byte ceiling. */
      too_large: "too_large",
    }),
  }))();

/** Missing-library refusal decoded and returned by the App media broker. */
export const agentAppMediaLibraryFailureSchema = /* @__PURE__ */ z.lazy(() =>
  z.strictObject({
    /** The calling Installation's library is unavailable. */
    error: z.literal("library_unavailable"),
    /** Existing library-owner presentation copy. */
    message: z.string().max(4096),
  }),
);

/** Broker projection of an HTTP failure: code becomes error and error becomes message. */
export const appMediaBrokerFailureSchema = /* @__PURE__ */ (() =>
  z.strictObject({
    /** Original typed HTTP failure code. */
    error: platformFailureCodeSchema,
    /** Original HTTP failure presentation copy. */
    message: mediaFailureSchema.shape.error,
    /** Original failure stage. */
    stage: platformFailureCodeSchema,
    /** Original retry truth. */
    retryable: mediaFailureSchema.shape.retryable,
    /** Original bounded provider facts, when available. */
    provider: appMediaProviderDiagnosticSchema.optional(),
    /** Original stated cause, when the host named one. */
    reason: platformFailureCodeSchema.optional(),
    /** Original host log reference, for the host's own failure. */
    ref: mediaFailureSchema.shape.ref,
  }))();

/** Refusal payloads emitted by the App media broker, separate from transport errors. */
export const appMediaRefusalSchema = /* @__PURE__ */ z.union([
  appMediaBrokerErrorSchema,
  appMediaBudgetRefusalSchema,
  agentAppMediaLibraryFailureSchema,
  appMediaBrokerFailureSchema,
]);

/** Model-list payload or an existing broker refusal. */
export const appMediaModelsOutcomeSchema = /* @__PURE__ */ z.union([
  mediaModelsSchema,
  appMediaRefusalSchema,
]);

/** Completed generation, Agar polling result, or an existing broker refusal. */
export const appMediaGenerationOutcomeSchema = /* @__PURE__ */ z.union([
  appMediaGenerationResultSchema,
  pendingSchema,
  appMediaRefusalSchema,
]);

/** Team voice library or a typed Media admission refusal. */
export const appMediaVoiceListOutcomeSchema = /* @__PURE__ */ z.union([
  voiceListReplySchema,
  appMediaRefusalSchema,
]);
/** Kept preset voice or a typed Media admission refusal. */
export const appMediaVoiceKeepOutcomeSchema = /* @__PURE__ */ z.union([
  voiceKeepReplySchema,
  appMediaRefusalSchema,
]);

/** Saved local composition, durable polling, or an existing admission refusal. */
export const appMediaAssemblyOutcomeSchema = /* @__PURE__ */ (() =>
  z.union([
    appMediaAssemblyResultSchema,
    pendingSchema,
    appMediaRefusalSchema,
  ]))();
