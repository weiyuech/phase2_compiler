"""Private aiohttp API inside the process that owns the board WebSockets."""
import asyncio
import json
import os
import re
import socket
import stat
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

from aiohttp import ClientError, ClientSession, ClientTimeout, web


DEVICE = re.compile(r"[0-9A-F]{12}")
ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
AUDIO_PATH = re.compile(r"/robot-media/" + UUID)
DEVICE_AUDIO_PATH = re.compile(r"/robot-media/[A-Za-z0-9_-]{32}\.mp3")


def matches(pattern, value):
    return isinstance(value, str) and bool(pattern.fullmatch(value))


def media_url(value, origin):
    if not isinstance(value, str) or len(value) > 2048 or not value.startswith(origin + "/robot-media/"):
        raise web.HTTPBadRequest()
    if not value.isascii() or any(ord(c) <= 32 or ord(c) == 127 for c in value):
        raise web.HTTPBadRequest()
    url = urlsplit(value)
    if url.fragment or not AUDIO_PATH.fullmatch(url.path):
        raise web.HTTPBadRequest()
    pairs = parse_qsl(url.query, keep_blank_values=True)
    params = dict(pairs)
    if len(pairs) != 4 or set(params) != {"tenant", "room", "expires", "signature"}:
        raise web.HTTPBadRequest()
    if not (re.fullmatch(UUID, params["tenant"]) and re.fullmatch(UUID, params["room"])
            and re.fullmatch(r"[0-9]{13}", params["expires"]) and int(params["expires"]) > time.time() * 1000
            and re.fullmatch(r"[0-9a-f]{64}", params["signature"])):
        raise web.HTTPBadRequest()
    return value


@dataclass
class Ownership:
    conn: object
    pending: str = None
    current: str = None
    hold_until: float = 0.0
    # Keep recently replaced IDs to correlate delayed receipts without retaining URLs.
    sent: deque = field(default_factory=lambda: deque(maxlen=128))


class PlaybackBridge:
    def __init__(self, vendor, origin, path):
        parsed = urlsplit(origin)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                or parsed.password is not None or origin != "https://" + parsed.netloc):
            raise ValueError("LIVECAST_BRIDGE_MEDIA_ORIGIN requires an exact HTTPS origin")
        if not Path(path).is_absolute():
            raise ValueError("LIVECAST_BRIDGE_SOCKET requires an absolute path")
        self.vendor = vendor
        self.origin = origin
        self.path = path
        self.owners = {}
        self.cursor = time.time_ns() // 1000
        self.events = deque(maxlen=512)

    def online(self, device_id):
        conn = self.vendor.DEVICES.get(device_id)
        if (conn is not None and conn.device_id == device_id and conn.session_id
                and conn.info and conn.bound and not conn.ws.closed):
            return conn
        return None

    async def get_state(self, request):
        devices = []
        for device_id in self.vendor.DEVICES:
            conn = self.online(device_id)
            if matches(DEVICE, device_id) and conn is not None:
                devices.append({"deviceId": device_id, "sessionId": conn.session_id})
        for device_id, owner in list(self.owners.items()):
            if owner.conn is not self.online(device_id):
                del self.owners[device_id]
        after = request.query.get("after")
        if after is not None and not re.fullmatch(r"[0-9]{1,16}", after):
            raise web.HTTPBadRequest()
        after = self.cursor if after is None else int(after)
        oldest = self.events[0]["cursor"] - 1 if self.events else self.cursor
        reset = not oldest <= after <= self.cursor
        events = [] if reset else [e for e in self.events if e["cursor"] > after]
        return web.json_response({"devices": devices, "cursor": self.cursor, "events": events, "reset": reset})

    async def target(self, request, extra=()):
        if request.content_type != "application/json":
            raise web.HTTPUnsupportedMediaType()
        try:
            data = await request.json()
        except (ValueError, UnicodeError):
            raise web.HTTPBadRequest() from None
        if not isinstance(data, dict) or set(data) - {"deviceId", "sessionId", "streamId", *extra}:
            raise web.HTTPBadRequest()
        if not (matches(DEVICE, data.get("deviceId")) and matches(ID, data.get("sessionId"))
                and matches(ID, data.get("streamId"))):
            raise web.HTTPBadRequest()
        conn = self.online(data["deviceId"])
        if conn is None or conn.session_id != data["sessionId"]:
            raise web.HTTPConflict()
        return data, conn

    async def verify_media(self, url):
        try:
            async with self.http.head(url, allow_redirects=False) as response:
                if response.status != 200 or response.content_type != "audio/mpeg":
                    raise web.HTTPUnprocessableEntity()
                paths = response.headers.getall("X-Livecast-Device-Path", [])
                if not paths:
                    return url
                if len(paths) != 1 or not matches(DEVICE_AUDIO_PATH, paths[0]):
                    raise web.HTTPUnprocessableEntity()
                return self.origin + paths[0]
        except (ClientError, asyncio.TimeoutError):
            raise web.HTTPServiceUnavailable() from None

    async def play(self, request):
        data, conn = await self.target(request, {"url", "durationMs", "pointId"})
        stream = data["streamId"]
        url = media_url(data.get("url"), self.origin)
        duration = data.get("durationMs")
        point = data.get("pointId", stream)
        if not matches(ID, point) or (duration is not None and
                                      (type(duration) is not int or not 1 <= duration <= 600000)):
            raise web.HTTPBadRequest()
        owner = self.owners.get(conn.device_id)
        if owner is None or owner.conn is not conn:
            owner = self.owners[conn.device_id] = Ownership(conn)
        if stream in owner.sent:
            return web.json_response({"ok": True})
        if stream == owner.pending:
            raise web.HTTPConflict()
        owner.pending = stream
        try:
            device_url = await self.verify_media(url)
            if (owner.pending != stream or self.online(conn.device_id) is not conn
                    or request.transport is None or request.transport.is_closing()):
                raise web.HTTPConflict()
            message = {"type": "play_audio", "stream_id": stream, "point_id": point,
                       "source": "url", "url": device_url, "codec": "mp3", "sample_rate": 16000,
                       "channels": 1, "bits": 16, "interrupt": True, "volume": 70}
            if duration is not None:
                message["duration_ms"] = duration
            # Bypass the vendor console's full outbound payload log (the URL is a bearer).
            owner.sent.append(stream)
            owner.current = stream
            owner.hold_until = time.monotonic() + (duration or 600000) / 1000 + 30
            conn.playing = stream
            await self.send(conn, message)
        finally:
            if owner.pending == stream:
                owner.pending = None
        return web.json_response({"ok": True})

    @staticmethod
    async def send(conn, message):
        try:
            async with asyncio.timeout(2):
                await conn.ws.send_str(json.dumps(message))
        except (ConnectionError, RuntimeError, asyncio.TimeoutError):
            # A partial write has an unknown outcome. Retire this session rather
            # than retrying an ambiguous audio command against the same board.
            await conn.ws.close()
            raise web.HTTPServiceUnavailable() from None

    async def stop(self, request):
        data, conn = await self.target(request)
        owner = self.owners.get(conn.device_id)
        stream = data["streamId"]
        if owner and owner.conn is conn:
            if owner.pending == stream:
                owner.pending = None
            if owner.current == stream and conn.playing == stream:
                await self.send(conn, {"type": "stop_audio", "stream_id": stream, "reason": "user_cancel"})
        return web.json_response({"ok": True})

    def holds(self, conn):
        owner = self.owners.get(conn.device_id)
        return (owner is not None and owner.conn is conn and
                (owner.pending is not None or (owner.current is not None and time.monotonic() < owner.hold_until)))

    def receipt(self, conn, payload):
        kind = payload.get("type")
        owner = self.owners.get(conn.device_id)
        stream = payload.get("stream_id")
        if (kind not in ("audio_started", "audio_finished") or not owner or owner.conn is not conn
                or stream not in owner.sent or self.online(conn.device_id) is not conn):
            return
        event = {"type": kind, "deviceId": conn.device_id, "sessionId": conn.session_id, "streamId": stream}
        if payload.get("replay") is True:
            event["replay"] = True
        if kind == "audio_finished":
            reason = payload.get("reason")
            if reason not in ("completed", "failed", "stopped"):
                return
            event["reason"] = reason
            if owner.current == stream and not event.get("replay"):
                owner.current = None
        if type(payload.get("played_ms")) is int and 0 <= payload["played_ms"] <= 2**53 - 1:
            event["playedMs"] = payload["played_ms"]
        self.cursor += 1
        self.events.append(dict(event, cursor=self.cursor))

    def bind_socket(self):
        path = Path(self.path)
        parent = path.parent.stat()
        if parent.st_uid != os.getuid() or stat.S_IMODE(parent.st_mode) != 0o700:
            raise RuntimeError("Bridge socket directory must be owned by service UID with mode 0700")
        try:
            existing = path.lstat()
        except FileNotFoundError:
            existing = None
        if existing:
            if not stat.S_ISSOCK(existing.st_mode) or existing.st_uid != os.getuid():
                raise RuntimeError("Unexpected existing socket path")
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
                probe.settimeout(0.5)
                try:
                    probe.connect(self.path)
                except ConnectionRefusedError:
                    path.unlink()
                else:
                    raise RuntimeError("The configured bridge socket already has a listener")
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.bind(self.path)
            path.chmod(0o600)
            sock.setblocking(False)
        except BaseException:
            sock.close()
            raise
        return sock

    async def lifecycle(self, _app):
        private = web.Application(client_max_size=8192)
        private.add_routes([web.get("/v1/state", self.get_state),
                            web.post("/v1/play", self.play), web.post("/v1/stop", self.stop)])
        runner = web.AppRunner(private, access_log=None, shutdown_timeout=3)
        with self.bind_socket() as sock:
            path = Path(self.path)
            inode = path.stat().st_ino
            try:
                async with ClientSession(timeout=ClientTimeout(total=3), trust_env=False) as self.http:
                    await runner.setup()
                    try:
                        await web.SockSite(runner, sock).start()
                        yield
                    finally:
                        await runner.cleanup()
            finally:
                if path.exists() and path.stat().st_ino == inode:
                    path.unlink()



def install(vendor):
    bridge = PlaybackBridge(vendor, os.environ["LIVECAST_BRIDGE_MEDIA_ORIGIN"],
                            os.environ.get("LIVECAST_BRIDGE_SOCKET", "/run/livecast-vendor/playback.sock"))
    original_message = vendor.on_device_message
    original_start = vendor.start_play
    original_send = vendor.DeviceConn.send
    original_build = vendor.build_app

    async def on_device_message(conn, payload):
        if isinstance(payload, dict):
            bridge.receipt(conn, payload)
        return await original_message(conn, payload)

    async def start_play(conn, *args, **kwargs):
        if bridge.holds(conn):
            return False
        return await original_start(conn, *args, **kwargs)

    async def device_send(conn, message):
        # A vendor point command might already be preparing when the website
        # takes control. Check again at the actual outbound write.
        if message.get("type") == "play_audio" and bridge.holds(conn):
            owner = bridge.owners[conn.device_id]
            if owner.current:
                conn.playing = owner.current
            elif conn.playing == message.get("stream_id"):
                conn.playing = None
            return
        return await original_send(conn, message)

    def build_app(*args, **kwargs):
        app = original_build(*args, **kwargs)
        app.cleanup_ctx.append(bridge.lifecycle)
        return app

    vendor.DeviceConn.send = device_send
    vendor.start_play = start_play
    vendor.on_device_message = on_device_message
    vendor.build_app = build_app
    return bridge
