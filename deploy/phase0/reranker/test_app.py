import http.client
import json
import socket
import sys
import threading
import time
import types
import unittest
from unittest import mock


class _Scores(list):
    def tolist(self):
        return list(self)


class _FakeCrossEncoder:
    def __init__(self, *args, **kwargs):
        pass

    def predict(self, pairs):
        return _Scores(float(len(text)) for _, text in pairs)


# The model is not needed to test the web service.
sys.modules["sentence_transformers"] = types.SimpleNamespace(CrossEncoder=_FakeCrossEncoder)

import app as reranker  # noqa: E402
import uvicorn  # noqa: E402

BODY = json.dumps({"query": "q", "candidates": [{"id": "a", "text": "xx"}, {"id": "b", "text": "xxxx"}]})


class KeepAwakeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            cls.port = probe.getsockname()[1]
        cls.server = uvicorn.Server(uvicorn.Config(reranker.app, port=cls.port, log_level="error"))
        cls.thread = threading.Thread(target=cls.server.run, daemon=True)
        cls.thread.start()
        deadline = time.time() + 15
        while not cls.server.started and time.time() < deadline:
            time.sleep(0.05)
        assert cls.server.started

    @classmethod
    def tearDownClass(cls):
        cls.server.should_exit = True
        cls.thread.join(10)

    def setUp(self):
        self.assertTrue(reranker._keep_awake_in_flight.acquire(timeout=5))
        reranker._keep_awake_in_flight.release()
        reranker._keep_awake_last_sent = None
        reranker._keep_awake_failure = None
        self.connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        self.addCleanup(self.connection.close)
        url = mock.patch.object(reranker, "KEEP_AWAKE_URL", "http://keep-awake.test/")
        url.start()
        self.addCleanup(url.stop)

    def rerank(self):
        self.connection.request("POST", "/rerank", BODY, {"content-type": "application/json"})
        response = self.connection.getresponse()
        body = json.loads(response.read())
        self.assertEqual(response.status, 200)
        self.assertEqual([item["id"] for item in body["results"]], ["b", "a"])
        return body

    def test_hanging_target_never_delays_replies_on_the_same_connection(self):
        entered, release = threading.Event(), threading.Event()

        def hang(*args, **kwargs):
            entered.set()
            release.wait(10)
            raise TimeoutError

        with mock.patch.object(reranker.urllib.request, "urlopen", side_effect=hang) as urlopen:
            try:
                started = time.monotonic()
                self.rerank()
                self.assertTrue(entered.wait(2))
                # Even once another signal is due, only one may be in flight.
                reranker._keep_awake_last_sent -= reranker.KEEP_AWAKE_INTERVAL_SECONDS
                for _ in range(5):
                    self.rerank()
                self.assertLess(time.monotonic() - started, 3)
                self.assertTrue(reranker.model_semaphore.acquire(blocking=False))
                reranker.model_semaphore.release()
                self.assertEqual(urlopen.call_count, 1)
            finally:
                release.set()

    def test_reply_is_sent_before_the_signal(self):
        order = []
        real_signal = reranker.signal_keep_awake

        class RecordingApp:
            async def __call__(self, scope, receive, send):
                async def record(message):
                    await send(message)
                    if message["type"] == "http.response.body":
                        order.append("reply")

                await reranker.app(scope, receive, record)

        async def run():
            sent = False

            async def receive():
                nonlocal sent
                if not sent:
                    sent = True
                    return {"type": "http.request", "body": BODY.encode(), "more_body": False}
                await asyncio.Event().wait()  # The caller stays connected.

            async def send(message):
                pass

            scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST",
                     "scheme": "http", "path": "/rerank", "raw_path": b"/rerank", "query_string": b"",
                     "root_path": "", "headers": [(b"content-type", b"application/json")],
                     "client": ("test", 1), "server": ("test", 80)}
            await RecordingApp()(scope, receive, send)

        import asyncio

        async def signal():
            order.append("signal")
            await real_signal()

        with mock.patch.object(reranker, "signal_keep_awake", signal), \
                mock.patch.object(reranker.urllib.request, "urlopen", side_effect=OSError):
            asyncio.run(run())
        self.assertEqual(order, ["reply", "signal"])

    def test_at_most_one_signal_per_interval(self):
        done = threading.Event()

        def answer(*args, **kwargs):
            done.set()
            return mock.MagicMock()

        with mock.patch.object(reranker.urllib.request, "urlopen", side_effect=answer) as urlopen:
            self.rerank()
            self.assertTrue(done.wait(2))
            for _ in range(3):
                self.rerank()
            time.sleep(0.1)
            self.assertEqual(urlopen.call_count, 1)
            done.clear()
            reranker._keep_awake_last_sent -= reranker.KEEP_AWAKE_INTERVAL_SECONDS
            self.rerank()
            self.assertTrue(done.wait(2))
            self.assertEqual(urlopen.call_count, 2)

    def test_failures_are_ignored_and_the_next_signal_still_goes_out(self):
        called = threading.Event()

        def fail(*args, **kwargs):
            called.set()
            raise OSError("unreachable")

        with mock.patch.object(reranker.urllib.request, "urlopen", side_effect=fail) as urlopen:
            for expected in (1, 2):
                called.clear()
                self.rerank()
                self.assertTrue(called.wait(2))
                self.assertTrue(reranker._keep_awake_in_flight.acquire(timeout=2))
                reranker._keep_awake_in_flight.release()
                self.assertEqual(urlopen.call_count, expected)
                reranker._keep_awake_last_sent -= reranker.KEEP_AWAKE_INTERVAL_SECONDS

    def test_failed_signal_is_reported_once_in_the_next_reply(self):
        with mock.patch.object(reranker.urllib.request, "urlopen", side_effect=OSError("unreachable")):
            self.assertNotIn("keep_alive_failure", self.rerank())
            deadline = time.time() + 2
            while reranker._keep_awake_failure is None and time.time() < deadline:
                time.sleep(0.01)
            failure = self.rerank()["keep_alive_failure"]
            self.assertEqual(failure["service"], "reranker")
            self.assertEqual(failure["error"], "OSError: unreachable")
            self.assertTrue(failure["failed_at"])
            self.assertNotIn("keep_alive_failure", self.rerank())

    def test_successful_signal_reports_nothing(self):
        with mock.patch.object(reranker.urllib.request, "urlopen", return_value=mock.MagicMock()):
            self.rerank()
            self.assertTrue(reranker._keep_awake_in_flight.acquire(timeout=2))
            reranker._keep_awake_in_flight.release()
            self.assertNotIn("keep_alive_failure", self.rerank())

    def test_disabled_when_url_is_unset(self):
        with mock.patch.object(reranker, "KEEP_AWAKE_URL", ""), \
                mock.patch.object(reranker.urllib.request, "urlopen") as urlopen:
            self.rerank()
            time.sleep(0.1)
            urlopen.assert_not_called()


if __name__ == "__main__":
    unittest.main()
