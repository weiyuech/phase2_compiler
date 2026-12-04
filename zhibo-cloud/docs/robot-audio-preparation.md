# Complete MP3 preparation for robot URL playback

`server/robot-audio.js` exports `createRobotAudioPreparer({app, vault, origin,
fetchImpl, synthesize})`. Instantiate it once before Fastify is ready. It registers
`GET /robot-media/:id` and returns an asynchronous `prepareAudio` function:

```js
const audio = await prepareAudio({
  tenantId, roomId, pointId, source: 'point', signal, isCurrent,
})
// { url, expiresAt, durationMs, sampleRate: 16000, channels: 1 }
```

The gateway owns authenticated dispatch and must recheck cancellation and current
selection immediately before sending `play_audio`. This helper never invokes a
browser player, starts a local player, sends PCM, or claims robot playback began.
Only robot receipts can establish playback state.

Sources supported by the helper:

- `point`: reads the enabled point in its room; TTS uses its saved original text
  and point prompt. MP3 must also belong to that room's audio library.
- `stationary` reads saved stationary text or its MP3 pool. Each complete rewrite
  goes into one TTS request. Its MP3, group ID and duration are saved in the
  room library. `previousText` and `iteration` guide subsequent TTS rounds.
- `barrage`: accepts structured `text`, optional `nickname` and `named`; applies
  the independent barrage filter, reply prompt and saved barrage knowledge.
  A filtered result rejects with code `ROBOT_AUDIO_FILTERED`; no TTS runs.
- `transit`: uses the saved transit MP3 route, or rewrites supplied `text`.
- `manual`: converts supplied `text` directly to speech using the transit voice.

MP3 routes never resolve prompts, open provider credentials or invoke LLM/TTS.
Runtime reads the canonical room service profile, matching function tests; the
retired platform-services fallback is not used. Customer BYOK permission controls
configuration access, not ownership of runtime service credentials.

The provider must finish the whole utterance before publication. Robot TTS asks
for 16 kHz MP3; previews retain their existing default 24 kHz. Every selected or
generated MP3 is checked for complete MPEG-2 Layer III frames, exact 16 kHz mono
format, bounded length, and readable metadata. Partial frames, unexplained trailing
bytes, incompatible encodings and empty results fail preparation. This is structural
validation, not decoding, CRC verification, or proof of audible sound. A provider
that ends an incomplete utterance on a valid frame boundary cannot be detected
from MP3 framing alone.

The lessons retained from desktop preparation are complete input before dispatch,
bounded work, cancellation, and stale-result exclusion. Desktop PCM buffering and
20 ms socket pacing do not apply to robot-side HTTP download/decode/playback.
There is no sentence splitting, partial MP3 concatenation, transcoding fallback,
or automatic retry of a failed utterance.

Limits are explicit initial defaults:

- Each room has one preparation slot for program speech and one for barrage.
  Limits across rooms are two active jobs per tenant and four per process.
- Input/generated speech is at most 4,000 JavaScript string characters; an MP3
  is at most 8 MiB and 10 minutes. Preparation has a three-minute deadline.
  During stationary synthesis the configured provider timeout measures time
  between incoming audio chunks.
- A room retains up to twelve files (96 MiB) for its playing round, upcoming
  round and ten selected replies. Tenant and process limits are 192 MiB and
  256 MiB respectively, with at most 128 retained files per process.
- A queued file belongs to the caller's abort signal. Its ten-minute URL starts
  when the caller publishes the file for dispatch. HMAC covers tenant, room, asset and expiry. HTTPS is
  required except explicit HTTP loopback development origins. GET/HEAD and single
  byte ranges are supported, with no-store headers.

Preparation revalidates service, program, point, profile and prompt snapshots
before provider calls and publication, and every 800 ms while working. Caller
cancellation closes provider requests and revokes its prepared asset. Downloads
also check current selection and room existence. Caller lifecycle hooks must
cancel on disconnect, replacement, stop and configuration changes after dispatch;
already downloaded robot audio cannot be revoked by deleting its HTTP URL.

The temporary store is process memory, cleaned on expiry/abort/shutdown. Restart
invalidates existing URLs. Multi-process hosting needs shared storage or routing
to the owning process before deployment. A reverse proxy must not log the signed
query string. No source text, audio bytes, credentials or full URLs are logged by
this helper. The room library stores its copy of each stationary rewrite independently.

These changes have only undergone source review in this task. No tests, builds,
provider calls, robot playback checks or deployment were performed. Wiring a source
into a live schedule, respecting host/barrage priorities, and validating sustained
hardware playback remain responsibilities of the runtime integration.
