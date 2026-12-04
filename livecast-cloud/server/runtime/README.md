# Cloud runtime boundaries

These modules contain the new orchestration logic. They do not open a device WebSocket, call the public mock, or connect a collector automatically. The application must provide authenticated tenant/room/device scopes, enforce database ownership and bind lifecycle, then wire these modules into its worker/API.

## PlaybackCoordinator

```js
const coordinator = new PlaybackCoordinator({
  prepareAudio: async ({ tenantId, roomId, pointId, signal, isCurrent }) => {
    // Rewrite with this tenant's profile, synthesize, store privately.
    return { url: signedAudioUrl, durationMs, expiresAt }
  },
  gateway: {
    async play({ tenantId, deviceId, message, signal, isCurrent }) {
      // Revalidate device ownership and check this guard at the actual write.
      if (signal.aborted || !isCurrent()) return
      await authorizedTransport.send(deviceId, message)
    },
    async stop({ tenantId, deviceId, message }) {
      // Stop exactly message.stream_id, never an unscoped current playback.
      await authorizedTransport.send(deviceId, message)
    },
  },
  emit: event => tenantEventBus.publish(event.tenantId, event),
  onAdvance: state => advanceCurrentProgram(state),
})
await coordinator.select({ tenantId, roomId, deviceId, pointId })
coordinator.receipt({ tenantId, deviceId, streamId, type: 'audio_finished', reason: 'completed', replay: false })
```

Only confirmed live completion advances; reconnect/replayed receipts are archived. Upstream must explicitly mark replayed events. Per-device generation cancels preparation, including late failures; stream IDs are allocated at dispatch. Pending/in-flight adapter work must honor both the abort signal and the final `isCurrent()` guard. Stop deletes the device context, freeing its capacity slot. Worker ownership must ensure only one coordinator owns a device at a time; the in-memory maps are not a distributed lock or durable recovery log.

## BarragePipeline

`startSource({ tenantId, roomId, sessionId })` returns a generation-bearing scope. Pass this exact scope to `ingest(scope, raw)` and `stopSource(scope)`. The raw event may include `eventId`, `userId`, `nickname`, `text`, `occurredAt`, and `source`. uint64 IDs must arrive as strings (or BigInt); unsafe JS numbers are rejected. Scope ownership comes from server context, never the event payload.

`handle(event, { signal, isCurrent })` must honor cancellation before further external writes. Busy/cooldown messages are skipped and marked seen; they never wait in a backlog. Source replacement invalidates earlier callbacks. Dedup memory, source count, and timestamp age are bounded.

## Live platforms

`live-platforms.js` is the only place that knows a platform: how a pasted link is
normalized, which first-party hosts the egress allowlist may reach, and which DOM
nodes hold the chat. `normalizeLiveUrl()` accepts a Douyin room number or a
canonical link from either platform and returns the canonical URL; the worker
carries that URL (base64url) so a room id is never free text.

Douyin has a decodable push WebSocket, so it uses the frame adapter. Kuaishou's
page opens no WebSocket at all (measured 2026-11-21), so it uses the DOM adapter.
Both share the same anonymous browser, egress policy and pipeline.

## PublicDouyinFrameCollector (primary adapter for Douyin)

Import `PublicDouyinFrameCollector` from `./public-douyin-frame-collector.js` and construct it with `{ scope: { tenantId, roomId, sessionId }, pipeline, onStatus }`. Call `await collector.start(canonicalRoomUrl)`, `collector.getDiagnostics()`, and `await collector.stop()`. The pipeline is a `BarragePipeline`; its handler remains responsible for the reply/audio path. This adapter has no dependency on the robot gateway and no automatic DOM fallback. A server lifecycle owner must stop it when its room/session stops and avoid duplicate workers for the same scope.

The observer attaches `page.on('websocket')` before navigation and consumes `framereceived` events from the browser's own allowed Douyin `/webcast/im/push/v2/` connection. The page manages normal signing, heartbeat and ACK traffic; the adapter never sends socket messages. The shared anonymous browser setup, request/WebSocket egress checks, popup blocking, and browser sandbox remain in force.

The decoder uses an explicit subset of the [public protobuf schema](https://github.com/opedium/douyin-live-proto/blob/master/douyin_live.proto), consulted 2026-11-06, and the author's [payload-type reference](https://github.com/opedium/douyin-live-proto/blob/master/docs/complete_payload_reference.md). These are unofficial reverse-engineered protocol references, not the missing PDF proof-of-concept source. It accepts only `PushFrame` with explicit `payload_type=pb` and `payload_encoding=gzip|none`, then `Response` / `Message` / `WebcastChatMessage`. Unknown variants are ignored. Common timestamps follow the proto's documented seconds convention; unit ambiguity is not guessed. Only platform message IDs are emitted, as decimal strings. Message room IDs must match the observed socket's `room_id`; the application tenant/room/session always come from trusted `scope`. Missing IDs/timestamps and comments older than the observation start are rejected. The pipeline applies its own age, deduplication and busy/cooldown checks.

Bounds: 1 MiB incoming frame, 4 MiB decompressed payload, 8192 protobuf fields, 128 messages per frame, 256 KiB per message, 8 observed concurrent sockets and 100 frames/second. Only one decompression is in flight; excess frames are dropped without a backlog. Diagnostics contain counts only, with no raw frame retention, signed URLs, cookies or comment logging. `watching` means the observer is installed, not that real comments were received. A 30-second absence of recognized frames ends the session as `frame-schema-unconfirmed` or `barrage-websocket-unavailable`; 60 seconds without traffic after recognition ends it as `barrage-websocket-idle`.

This is local implementation only. No live capture, current schema compatibility, routed Playwright frame visibility, browser worker sandbox, or end-to-end reply has been verified. No tests or deployment were performed for this change. A real authorized live room and captured frame evidence are still required before claiming the PDF's “11 comments in 25 seconds” result is reproduced. Production still requires the isolated worker and OS/network egress restrictions described below.

## PublicWebCollector (DOM adapter, used for Kuaishou)

This is a server-side anonymous browser collector: no onsite computer, login, imported cookie, OCR, screenshot upload, or outgoing chat message is required. Each run starts its own non-persistent browser context. Configure a canonical live-room URL; the platform is derived from it. `start()` reports `watching` only after the chat DOM observer is installed; this does not claim an actual new comment was received. `unavailable`/`disconnected` are explicit and stop the source.

The adapter observes new rendered chat rows. Existing rows are ignored. DOM event IDs are scoped to the page session (`dom:<session>:<n>`) and are **not** platform message IDs. Selectors come from `live-platforms.js` and are compatibility assumptions, not official APIs. Kuaishou renders a virtual list that recycles row elements, so identity is the wrapper's `data-id` plus the row text. Rows without an identifiable nickname/text separator are ignored. Gifts/likes/system events and binary WebSocket protobuf decoding are not implemented.

Network controls reject destinations outside the platform suffix lists, private DNS results, alternate ports, non-HTTPS schemes, popups, and non-room navigation. Service workers are disabled so request routing applies. Production additionally needs an isolated worker with OS/network-level private/metadata egress denial: browser DNS cannot be pinned by Playwright's preflight lookup, and platform pages are third-party executable content.

Playwright and its browser must be installed in the collector image. No browser is downloaded at runtime. Set `browserFactory` to a controlled test factory when testing. Tests can use `LIVECAST_BROWSER_PATH` to select an already installed browser without changing the production launch configuration.

Research consulted on 2026-11-03:

- [Author's DOM implementation](https://netnr.com/1535) demonstrates MutationObserver over the chat list and data-index rows; selectors informed the configurable defaults. No third-party source was copied.
- [DyHub source project](https://github.com/ymstar/dyhub) describes browser/CDP capture plus protobuf normalization. That binary decoding layer is distinct from this DOM collector.
- [DouyinLiveWebFetcher](https://github.com/saermart/DouyinLiveWebFetcher) uses protocol/signature code and carries AGPL licensing; it is not bundled here.
- [Playwright context API](https://playwright.dev/docs/api/class-browsercontext) documents isolated contexts, request routing, and service-worker limitations.

Verification: anonymous HTTP reached the public homepage; the PDF's sample room returned an empty HTTP 200 body in this environment. The computer-use service had no available browser. Therefore anonymous collection from a current live room is **not yet verified**. The real-browser DOM fixture validates observer behavior only; it does not substitute for production-network live-room acceptance.
