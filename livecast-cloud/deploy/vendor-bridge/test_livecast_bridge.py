import asyncio
import json
import os
import stat
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from aiohttp import ClientSession, UnixConnector, web
from multidict import CIMultiDict
from livecast_bridge import install


DEVICE = "10BDA3A890DC"
ORIGIN = "https://example.test"


class BridgeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = str(Path(self.tmp.name) / "playback.sock")

        class Device:
            async def send(device, message):
                device.console.append(message)
                await device.ws.send_str(json.dumps(message))

            def __init__(device, session):
                device.device_id = DEVICE
                device.session_id = session
                device.info = {"firmware": "test"}
                device.bound = True
                device.ws = SimpleNamespace(closed=False, send_str=AsyncMock())
                device.playing = None
                device.console = []

        self.vendor = SimpleNamespace(DeviceConn=Device, DEVICES={}, build_app=web.Application,
                                      start_play=AsyncMock(return_value=True), on_device_message=AsyncMock())
        self.conn = self.vendor.DEVICES[DEVICE] = Device("first")
        with patch.dict(os.environ, LIVECAST_BRIDGE_MEDIA_ORIGIN=ORIGIN, LIVECAST_BRIDGE_SOCKET=self.path):
            self.bridge = install(self.vendor)
        self.runner = web.AppRunner(self.vendor.build_app())
        await self.runner.setup()
        self.addAsyncCleanup(self.runner.cleanup)
        self.client = ClientSession(connector=UnixConnector(path=self.path))
        self.addAsyncCleanup(self.client.close)
        self.media_response = SimpleNamespace(status=200, content_type="audio/mpeg", headers=CIMultiDict())
        response_context = AsyncMock()
        response_context.__aenter__.return_value = self.media_response
        self.head = self.enterContext(patch.object(self.bridge.http, "head", return_value=response_context))

    def command(self, stream="s_one"):
        return {"deviceId": DEVICE, "sessionId": "first", "streamId": stream}

    def audio(self, stream="s_one"):
        url = (f"{ORIGIN}/robot-media/{uuid4()}?tenant={uuid4()}&room={uuid4()}"
               f"&expires={int(time.time() * 1000) + 30000}&signature={'a' * 64}")
        return dict(self.command(stream), url=url, durationMs=3000)

    async def request(self, route, body=None):
        method = "POST" if body is not None else "GET"
        async with self.client.request(method, "http://private/v1/" + route, json=body) as response:
            return response.status, await response.json() if response.status == 200 else None

    async def test_private_socket_only_and_exact_receipts(self):
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o600)
        self.assertEqual(list(self.runner.app.router.routes()), [])
        status, initial = await self.request("state")
        self.assertEqual(status, 200)
        self.assertEqual(initial["devices"], [{"deviceId": DEVICE, "sessionId": "first"}])
        audio = self.audio()
        self.assertEqual(await self.request("play", audio), (200, {"ok": True}))
        self.assertEqual(self.conn.console, [])
        self.assertEqual(json.loads(self.conn.ws.send_str.await_args.args[0])["url"], audio["url"])
        self.assertFalse(await self.vendor.start_play(self.conn, "p", "vendor"))
        await self.request("stop", self.command("different"))
        self.assertEqual(self.conn.ws.send_str.await_count, 1)
        await self.request("stop", self.command())
        self.assertEqual(json.loads(self.conn.ws.send_str.await_args.args[0])["type"], "stop_audio")
        await self.vendor.on_device_message(self.conn, {"type": "audio_finished", "stream_id": "vendor", "reason": "completed"})
        await self.vendor.on_device_message(self.conn, {"type": "audio_started", "stream_id": "s_one"})
        await self.vendor.on_device_message(self.conn, {"type": "audio_finished", "stream_id": "s_one",
                                                       "reason": "stopped", "played_ms": 45})
        _, state = await self.request("state?after=" + str(initial["cursor"]))
        self.assertEqual([e["type"] for e in state["events"]], ["audio_started", "audio_finished"])
        self.assertEqual(state["events"][-1]["playedMs"], 45)
        self.assertEqual(state["events"][-1]["reason"], "stopped")
        self.assertTrue(await self.vendor.start_play(self.conn, "p", "vendor"))
        self.assertEqual((await self.request("state?after=0"))[1]["reset"], True)

    async def test_stale_session_and_short_code_rejected(self):
        for change, status in (({"sessionId": "wrong"}, 409), ({"deviceId": "LC-A3A8-90DC"}, 400),
                               ({"url": "https://other.test/robot-media/id"}, 400)):
            self.assertEqual((await self.request("play", dict(self.audio(), **change)))[0], status)
        self.conn.info = {}
        self.assertEqual((await self.request("state"))[1]["devices"], [])
        self.assertEqual((await self.request("play", self.audio()))[0], 409)
        self.conn.ws.send_str.assert_not_awaited()
        self.head.assert_not_called()

    async def test_verified_device_path_is_sent_without_console_logging(self):
        path = "/robot-media/" + "A_b-" * 8 + ".mp3"
        self.media_response.headers["X-Livecast-Device-Path"] = path
        audio = self.audio()
        self.assertEqual(await self.request("play", audio), (200, {"ok": True}))
        self.head.assert_called_once_with(audio["url"], allow_redirects=False)
        self.assertEqual(json.loads(self.conn.ws.send_str.await_args.args[0])["url"], ORIGIN + path)
        self.assertEqual(self.conn.console, [])

    async def test_invalid_head_or_device_path_prevents_dispatch(self):
        path = "/robot-media/" + "a" * 32 + ".mp3"
        for status, mime, paths in (
            (302, "audio/mpeg", [path]), (403, "audio/mpeg", [path]), (200, "text/html", [path]),
            (200, "audio/mpeg", [path, path]), (200, "audio/mpeg", [""]),
            (200, "audio/mpeg", ["http://example.test" + path]),
            (200, "audio/mpeg", ["//other.test" + path]), (200, "audio/mpeg", [path + "?extra"]),
        ):
            with self.subTest(status=status, mime=mime, paths=paths):
                self.media_response.status = status
                self.media_response.content_type = mime
                self.media_response.headers = CIMultiDict(("X-Livecast-Device-Path", p) for p in paths)
                self.assertEqual((await self.request("play", self.audio()))[0], 422)
                self.conn.ws.send_str.assert_not_awaited()

    async def test_reconnect_or_stop_during_media_validation(self):
        for reconnect in (False, True):
            validating, release = asyncio.Event(), asyncio.Event()

            async def delayed_head(url):
                validating.set()
                await release.wait()

            self.bridge.verify_media = delayed_head
            dispatch = asyncio.create_task(self.request("play", self.audio()))
            await asyncio.wait_for(validating.wait(), 2)
            if reconnect:
                self.vendor.DEVICES[DEVICE] = self.vendor.DeviceConn("new")
            else:
                self.assertEqual((await self.request("stop", self.command()))[0], 200)
            release.set()
            self.assertEqual((await dispatch)[0], 409)
            self.conn.ws.send_str.assert_not_awaited()
            self.vendor.DEVICES[DEVICE].ws.send_str.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
