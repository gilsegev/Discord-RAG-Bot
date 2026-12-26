import http.client
import json
import socket
import sys
import threading
import time
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

scored = []
gate = threading.Event()  # The fake model waits for this, so tests control when it is busy.
seconds_each = 0.0


class _Scores(list):
    def tolist(self):
        return list(self)


class _FakeModel:
    def __init__(self, *args, **kwargs):
        pass

    def predict(self, pairs):
        scored.append(pairs[0][0])
        gate.wait(10)
        time.sleep(seconds_each)
        return _Scores(float(len(text)) for _, text in pairs)


# The model is not needed to test the queue.
sys.modules["sentence_transformers"] = types.SimpleNamespace(CrossEncoder=_FakeModel)

import app as service  # noqa: E402
import uvicorn  # noqa: E402

LIMIT = service.MODEL_MAX_WAITING


def body(name):
    return json.dumps({"query": name, "candidates": [{"id": "a", "text": "xx"}]})


class QueueLimitTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Another test file may have loaded the service first, with its own fake model.
        fake = mock.patch.object(service, "CrossEncoder", _FakeModel)
        fake.start()
        cls.addClassCleanup(fake.stop)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            cls.port = probe.getsockname()[1]
        cls.server = uvicorn.Server(uvicorn.Config(service.app, port=cls.port, log_level="error"))
        cls.thread = threading.Thread(target=cls.server.run, daemon=True)
        cls.thread.start()
        deadline = time.time() + 15
        while not cls.server.started and time.time() < deadline:
            time.sleep(0.02)
        assert cls.server.started

    @classmethod
    def tearDownClass(cls):
        gate.set()
        cls.server.should_exit = True
        cls.thread.join(10)

    def setUp(self):
        global seconds_each
        seconds_each = 0.0
        gate.set()
        self.wait_until(lambda: service._waiting == 0 and not service._model_turn.locked())
        scored.clear()

    def wait_until(self, condition):
        deadline = time.time() + 10
        while not condition():
            self.assertLess(time.time(), deadline, "timed out")
            time.sleep(0.005)

    def send(self, name):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        connection.request("POST", "/rerank", body(name), {"content-type": "application/json"})
        return connection

    def finish(self, connection):
        response = connection.getresponse()
        response.read()
        connection.close()
        return response.status

    def fill(self, count):
        """Occupy the model, then line up `count` requests in a known order."""
        gate.clear()
        connections = [self.send("running")]
        self.wait_until(lambda: scored == ["running"])
        for number in range(count):
            connections.append(self.send(f"waiting-{number}"))
            self.wait_until(lambda: service._waiting == number + 1)
        return connections

    def test_full_line_answers_busy_at_once_and_the_rest_finish_in_order(self):
        connections = self.fill(LIMIT)
        started = time.monotonic()
        self.assertEqual(self.finish(self.send("too-many")), 503)
        self.assertLess(time.monotonic() - started, 1)
        gate.set()
        self.assertEqual([self.finish(item) for item in connections], [200] * (LIMIT + 1))
        self.assertEqual(scored, ["running"] + [f"waiting-{number}" for number in range(LIMIT)])

    def test_health_answers_while_the_line_is_full(self):
        connections = self.fill(LIMIT)
        health = http.client.HTTPConnection("127.0.0.1", self.port, timeout=2)
        health.request("GET", "/health")
        self.assertEqual(self.finish(health), 200)
        gate.set()
        for item in connections:
            self.finish(item)

    def test_requests_given_up_on_are_skipped(self):
        connections = self.fill(LIMIT)
        for abandoned in connections[1:-1]:
            abandoned.close()
        time.sleep(0.1)  # Let the server notice the closed connections.
        gate.set()
        self.assertEqual(self.finish(connections[0]), 200)
        self.assertEqual(self.finish(connections[-1]), 200)
        self.assertEqual(scored, ["running", f"waiting-{LIMIT - 1}"])

    def test_burst_of_48_leaves_the_service_usable(self):
        global seconds_each
        seconds_each = 0.03
        with ThreadPoolExecutor(48) as pool:
            statuses = list(pool.map(lambda number: self.finish(self.send(str(number))), range(48)))
        self.assertEqual(set(statuses), {200, 503})
        self.assertGreaterEqual(statuses.count(200), LIMIT + 1)
        self.assertEqual(self.finish(self.send("afterwards")), 200)
        self.assertEqual(service._waiting, 0)


if __name__ == "__main__":
    unittest.main()
