import { defineIdFamily } from "@fungi.computer/cairn/id";

/** Media owns saved-voice identities independently of SQL storage and provider recipes. */
export const voiceIds = defineIdFamily({
  family: "media-voice",
  version: 1,
  kinds: { voice: { prefix: "voice" } },
});
/** Host-owned identity of a Team voice; provider identities never identify a character. */
export const voiceRefSchema = voiceIds.voice.schema;
