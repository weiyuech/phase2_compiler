# Robot gateway: local implementation and operator setup


**2026-11-07 server update:** The existing HTTPS Nginx virtual host has dedicated `/ws/livecast` WebSocket upgrade and `/robot-media/` routes. The prior file is saved at `/opt/miaofei-cloud-staging/backups/livecast-nginx-before-robot-wss-20261107.conf`. The [gateway Compose overlay](../deploy/robot-gateway.compose.yaml) is now active, with an exact trusted Nginx peer and a private, read-only inventory mount. A temporary synthetic identity completed a public TLS/WSS upgrade and received `hello_ack` followed by `points_sync`; an unauthenticated request returned 401, unsigned audio returned 404, and the website remained healthy. The synthetic inventory entry and its plaintext credential were removed and the app restarted. The inventory is now `[]`, so unauthenticated WSS requests return **403** until a real device is provisioned. No physical robot was assigned, no firmware URL or token was changed, and the independent `:8080` service was left intact. Do not interpret the route test as a real device connection.

This implementation uses the authoritative `01-软硬件接口协议文档-v0.3.2.md`, transport version **1**. The later quick reference disagrees in several places: the full 12-hex ESP32-C6 STA MAC is the device identity; `LC-XXXX-XXXX` contains only its last eight hex digits and **cannot reconstruct the full ID**. Duplicate connections close the old session with **4004**. `Protocol-Version: 1` is mandatory. The old public port-8080 mock and its shared development token are never used.

The new gateway code and deployment overlay are present, but the empty inventory leaves device login disabled. No firmware was changed or real device connected to this new gateway. A `dispatched` state means a command was written; only a matching `audio_started` receipt changes it to `playing`. A missing receipt eventually becomes `unknown`. Replayed receipts may settle that original stream but never resume a loop.

## Register a real device to an account

The homepage lists only devices provisioned to the logged-in tenant, including offline devices. A user-entered short code cannot claim another account's device and cannot create an inventory entry. Obtain the **full C6 STA MAC from the actual device screen/QR** and the intended tenant UUID from trusted account administration first.

Run the offline provisioning command on the trusted operator machine, with real values replacing the placeholders:

```sh
node scripts/provision-robot.mjs \
  --tenant TENANT_UUID \
  --device FULL_12_UPPERCASE_HEX_ID \
  --name '大厅机器人' \
  --inventory /private/operator/robots.json \
  --credential-output /private/operator/new-device-nvs-credential.json
```

The command generates a fresh random 32-byte token, writes a **0600** private credential file for hardware provisioning, and adds only its SHA-256 hash to the **0600** inventory file. It does not display the token, contact hardware, or flash firmware. Do not run concurrent provisioning writers against the same inventory file. Transfer the plaintext token to this exact device's NVS through the authorized hardware provisioning process, and protect/remove the temporary credential artifact according to that process. Do not put plaintext tokens in the browser, source repository, shell arguments, chat, or shared firmware defaults.

Inventory JSON has this shape (the placeholders below are intentionally invalid):

```json
[
  {"deviceId":"FULL_12_HEX_ID","tenantId":"TENANT_UUID","name":"大厅机器人","tokenHash":"SHA256_OF_DEVICE_UNIQUE_TOKEN"}
]
```

An empty or absent inventory keeps the gateway disabled. Duplicate IDs, shared token hashes and the published mock token are rejected. Inventory is loaded at startup; provisioning, token rotation/revocation or reassignment requires a controlled restart. Cross-tenant reassignment is an operator operation: resolve any old database binding first; customers cannot reassign ownership. The older dormant UUID/Ed25519 device registry is separate and is not silently treated as a protocol-v1 MAC inventory.

## Production transport

For a host process behind a proxy on the same host, set the real deployment values:

```dotenv
APP_ORIGIN=https://your-service.example
HOST=127.0.0.1
ROBOT_DEVICES_FILE=/private/operator/robots.json
ROBOT_TLS_PROXY_ADDRESSES=127.0.0.1
ROBOT_BARRAGE_ENABLED=0
```

Run the migration containing `014_robot_gateway.sql` using the existing separate migration credentials. Keep the serving database login restricted. The runtime acquires a dedicated PostgreSQL advisory lock before enabling devices; a second gateway for the same database refuses startup. The owner session is verified before every audio dispatch and loss closes the service. Local PGlite mode remains one local process only. Generated MP3 storage and receipt archives are in memory; route all device `/ws/livecast` and `/robot-media/` traffic to the same process. Shared durable audio and multi-worker ownership are not implemented.

Terminate TLS on the public reverse proxy. For a host process, add the following inside the **existing HTTPS server block** (certificate configuration is deployment-specific):

```nginx
location /ws/livecast {
    proxy_pass http://127.0.0.1:4173;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_read_timeout 70s;
    proxy_send_timeout 70s;
}
location /robot-media/ {
    proxy_pass http://127.0.0.1:4173;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_buffering off;
}
```

The private app port must be inaccessible from the public network. The proxy must **replace**, not append or forward, client-supplied `X-Forwarded-Proto`. Only explicitly configured proxy peer IP addresses can assert TLS; the header alone never grants trust. Add deployment-specific per-IP connection/rate limits at the proxy. The robot's NVS server URL must be `wss://your-service.example/ws/livecast`, with trust for that server's certificate. Merely binding a room in the website does not update its firmware URL, token, Wi-Fi or CA trust.

For the existing staged Docker deployment, Nginx is a **separate container** on `frontend`. Use `proxy_pass http://miaofei-livecast-web:4173;` in both locations above; loopback inside Nginx does not reach the web container. Keep the web service's container bind address `HOST=0.0.0.0` and its host port bound only to loopback. The recorded proxy peer is `172.20.0.10`, not `127.0.0.1`; verify it on the target host before configuring `ROBOT_TLS_PROXY_ADDRESSES`:

```sh
sudo docker inspect --format '{{range $name, $net := .NetworkSettings.Networks}}{{printf "%s %s\n" $name $net.IPAddress}}{{end}}' nginx-server
```

Select only the address on this deployment's `frontend` network and confirm it matches the app's observed socket peer. Preserve that fixed address through the existing `/opt/miaofei-cloud-staging/shared/ensure-proxy-network.py` workflow when Nginx is recreated (see [deployment notes](deployment-2026-11-04.md)). Use exact IPs, never a subnet or all-proxy trust. `TRUSTED_PROXY` is separate from the robot gateway's `ROBOT_TLS_PROXY_ADDRESSES`. The base Compose files do not forward the robot inventory/proxy variables or mount the inventory; the active overlay does. The private inventory mount is read-only in the container, readable by the non-root app user, and mode `0600`. It currently contains `[]`; add a physical device only after its full ID, account assignment and unique NVS token provisioning are confirmed. Restart the web service after changing the inventory; a plain `compose up -d` without recreation does not reload the in-memory list. The Nginx upgrade route is installed and validated; an ordinary HTTP proxy location would not suffice.

## Cloud collector deployment

The isolated Douyin collector is deployed in the `20261107-barrage-worker-r6` release and `ROBOT_BARRAGE_ENABLED=1`. It is started only when a user enables barrage for a room. Chromium runs as a non-root worker with `network_mode: none`, separate from the web process and database network. An allowlisted, DNS-pinning egress proxy supplies only public Douyin HTTPS/WSS access; the app communicates over authenticated Unix-domain WebSocket. The dedicated overlay is [barrage-worker.compose.yaml](../deploy/barrage-worker.compose.yaml). The worker currently supports **one active live-room collection at a time** across the service. See [deployment and test record](deployment-2026-11-07-barrage-worker.md) for the exact limits, evidence and rollback.

## Customer API and lifecycle

All browser APIs use the existing login, same-origin and CSRF protections. No public device-management API or cross-tenant admin control route is added.

- `GET /api/v1/devices`: `{enabled,capabilities,devices:[{deviceId,deviceCode,name,roomId,online,playback}]}`.
- `PUT /api/v1/rooms/:roomId/device`: `{deviceCode}` or `{deviceId}`. One room per device, one device per room. An existing conflicting pair requires explicit `rebind:true`. Unknown short codes fail; ambiguous short codes require full ID. Returns `{device}`.
- `DELETE /api/v1/rooms/:roomId/device`: unbind and stop the exact old stream; returns `{ok:true}`.
- `GET /api/v1/rooms/:roomId/playback`: `{enabled,capabilities,stationaryEnabled,stationary,pendingBarrage,device,playback}` with no audio URL or token exposed to the webpage.
- `POST /api/v1/rooms/:roomId/playback`: `{source:"stationary",loop:true}` checks robot and the actual cruise LLM/TTS group, then starts the saved stationary MP3/TTS route. `{source:"point",pointId}` selects a point. `{source:"barrage",text}` prepares a question/reply without replacing current playback until a valid complete reply exists. A filtered question is `skipped`.
- `POST /api/v1/rooms/:roomId/playback/stop`: `{source:"stationary"}` or `{source:"barrage"}` stops only that feature; `{}` retains the older all-stop behavior.
- `POST /api/v1/rooms/:roomId/barrage/start` checks robot and actual barrage LLM/TTS before starting collection. `GET /api/v1/rooms/:roomId/barrage` reports `ready:true` only after a real Douyin WebSocket frame has been decoded; `connecting` is not ready. `POST /api/v1/rooms/:roomId/barrage/stop` stops collection and only the barrage reply.

A live `audio_finished(completed)` advances stationary playback. Stationary TTS rewrites and synthesizes one complete MP3 per cycle. While one round plays, the server prepares the next round and selected barrage replies. At a completed round boundary, a ready reply has priority; a still-preparing reply does not hold a ready narration. Stationary MP3 waits for the whole current track: exact-position pause/resume is not in protocol v0.3.2. Disconnect/reconnect, unbind and relevant configuration changes clear continuous intent. Reconnect restores points only; it does not auto-play. All final sends recheck tenant binding, device connection, latest generation, external cancellation and process ownership. Signed audio is complete 16-kHz mono MP3; the device downloads directly over HTTPS with Range support. See [local switch and handoff contract](live-switches-local-2026-11-06.md).

## Evidence for the first real hardware join

After deployment and authorized physical provisioning, retain these observations with tokens/signatures redacted:

1. The actual device reports its complete 12-hex ID, correct firmware build, target WSS hostname/path and provisioned token identity. A shortened code alone is insufficient.
2. The TLS connection succeeds using `Authorization: Bearer <unique token>`, matching `Device-Id`/`Device-Code`, UUID `Client-Id` and `Protocol-Version: 1`; the authenticated server observes `hello` and sends `hello_ack`, then `points_sync`.
3. The intended tenant's inventory changes to online, while another tenant cannot list/control it. Binding shows the correct room and point names on the physical screen.
4. An authorized playback produces a unique `stream_id`; the physical robot directly GETs its signed MP3 URL and reports matching `audio_started` followed by `audio_finished`. **Listen to the physical speaker** to establish audible output; UI state alone is not that evidence.
5. Rapid point switching/stop keeps old receipts from overwriting the newest stream. Reconnect restores points without replay. Revoked credentials fail the next handshake after inventory restart.

These are deployment/hardware acceptance steps, not claims that this local change performed them.
