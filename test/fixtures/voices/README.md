# ElevenLabs Unified Billing fixtures

Recorded 2026-12-15. No tokens or account ids.

Route: `POST https://api.cloudflare.com/client/v4/accounts/{account}/ai/run`
with header `cf-aig-gateway-id: {gateway}`, bearer gateway token, body
`{model: "elevenlabs/eleven-multilingual-v2", input: {text, voice_id, output_format}}`.
Answer is JSON `{result: {state, result: {audio: <https url>}}}`-style; the
audio is fetched from the URL.

Voice list:
`GET https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/elevenlabs/v1/voices`
(passthrough, `cf-aig-authorization` header) returned 21 premade voices:
voices-list.json.

Working ids (12): CwhRBWXzGAHq8TQ4Fs17, EXAVITQu4vr4xnSDxMaL,
JBFqnCBsd6RMkjVDRZzb, pNInz6obpgDQGcFmaJgB, 21m00Tcm4TlvDq8ikWAM,
ErXwobaYiN019PkySvjV, IKne3meq5aSn9XLyUdCD, Xb7hH8MSUJpSbSDYk0k2,
SOYHLrjzK2X1ezoPC6cr, pFZP5JQG7iQjIQuC4Bku, pqHfZKP75CvOlQylNhV4,
SAz9YHcvj6GT2YYXdXww Refused ids (0): none Rachel (21m00Tcm4TlvDq8ikWAM) and
Antoni (ErXwobaYiN019PkySvjV) are not in the voice list but speak. See each
speech-<id>.json for status and shape.

Added later: working FGY2WhTYpPnrIDTdsKH5, cgSgspJ2msm6clMCkdW9 (Laura,
Jessica); refused none.
