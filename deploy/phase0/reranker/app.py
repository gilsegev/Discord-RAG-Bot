import asyncio
import os
import threading
import time
import urllib.request
from datetime import datetime, timezone
from typing import Any, AsyncIterator, Dict, List

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("NUMEXPR_NUM_THREADS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

MODEL_NAME = os.getenv("MODEL_NAME", "cross-encoder/ms-marco-MiniLM-L-6-v2")
MODEL_CACHE = os.getenv("MODEL_CACHE", "/models")
# Railway sleeps this service when it sees no outgoing traffic, and replies over the
# private network do not appear to count. See signal_keep_awake below. Unset = off.
KEEP_AWAKE_URL = os.getenv("KEEP_AWAKE_URL", "").strip()
KEEP_AWAKE_INTERVAL_SECONDS = 60.0
KEEP_AWAKE_TIMEOUT_SECONDS = 5.0
MODEL_MAX_CONCURRENCY = max(1, int(os.getenv("MODEL_MAX_CONCURRENCY", "1")))
os.environ.setdefault("HF_HOME", MODEL_CACHE)
os.environ.setdefault("SENTENCE_TRANSFORMERS_HOME", MODEL_CACHE)
os.environ.setdefault("TRANSFORMERS_CACHE", MODEL_CACHE)

from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel, Field
from sentence_transformers import CrossEncoder

app = FastAPI(title="Discord RAG Bot Reranker")
model: CrossEncoder | None = None
model_semaphore = threading.BoundedSemaphore(MODEL_MAX_CONCURRENCY)
_keep_awake_in_flight = threading.Lock()
_keep_awake_last_sent: float | None = None
_keep_awake_failure: Dict[str, str] | None = None


def _send_keep_awake() -> None:
    global _keep_awake_failure
    try:
        with urllib.request.urlopen(KEEP_AWAKE_URL, timeout=KEEP_AWAKE_TIMEOUT_SECONDS) as reply:
            reply.read(1)
    except Exception as error:
        # Best effort: a failed signal must never affect reranking. The next reply mentions
        # it once, so n8n can queue an alert.
        _keep_awake_failure = {
            "service": "reranker",
            "error": f"{type(error).__name__}: {error}"[:200],
            "failed_at": datetime.now(timezone.utc).isoformat(),
        }
    finally:
        _keep_awake_in_flight.release()


async def signal_keep_awake() -> None:
    """Send one small outgoing request so Railway sees that the service is in use.

    Runs after the reply has been sent. The request itself runs on its own thread, so it
    holds neither the model nor the connection. Nothing repeats on a timer: when rerank
    requests stop, the signals stop and the service can sleep.
    """
    global _keep_awake_last_sent
    if not KEEP_AWAKE_URL:
        return
    now = time.monotonic()
    if _keep_awake_last_sent is not None and now - _keep_awake_last_sent < KEEP_AWAKE_INTERVAL_SECONDS:
        return
    if not _keep_awake_in_flight.acquire(blocking=False):
        return
    _keep_awake_last_sent = now
    try:
        threading.Thread(target=_send_keep_awake, name="keep-awake", daemon=True).start()
    except Exception:
        _keep_awake_in_flight.release()


# How many requests may wait. Each takes about 3 seconds and n8n gives up after 30, so the
# last one in a full line still finishes in about 21 seconds.
MODEL_MAX_WAITING = max(0, int(os.getenv("MODEL_MAX_WAITING", "6")))
_model_turn = asyncio.Semaphore(MODEL_MAX_CONCURRENCY)
_waiting = 0


async def wait_for_turn(request: Request) -> AsyncIterator[None]:
    """Let requests reach the model in order, and refuse new ones when the line is full.

    n8n retries a 503 every few seconds, so an immediate "busy" is better than a wait that
    ends in a timeout. A request whose caller has already given up is skipped.
    """
    global _waiting
    if _model_turn.locked() and _waiting >= MODEL_MAX_WAITING:
        raise HTTPException(status_code=503, detail="busy, try again")
    _waiting += 1
    try:
        await _model_turn.acquire()
    finally:
        _waiting -= 1
    try:
        if await request.is_disconnected():
            raise HTTPException(status_code=499, detail="caller has gone")
        yield
    finally:
        _model_turn.release()


class Candidate(BaseModel):
    id: str
    text: str
    metadata: Dict[str, Any] = Field(default_factory=dict)


class RerankRequest(BaseModel):
    query: str
    candidates: List[Candidate]


@app.on_event("startup")
def load_model() -> None:
    global model
    model = CrossEncoder(MODEL_NAME, cache_dir=MODEL_CACHE)


@app.get("/health")
def health() -> Dict[str, str]:
    return {"status": "ok", "model": MODEL_NAME}


@app.post("/rerank", dependencies=[Depends(wait_for_turn)])
def rerank(request: RerankRequest, background_tasks: BackgroundTasks) -> Dict[str, Any]:
    global _keep_awake_failure
    if model is None:
        return {
            "model": MODEL_NAME,
            "latency_ms": 0,
            "results": [],
            "error": "model_not_loaded",
        }

    if not request.candidates:
        return {"model": MODEL_NAME, "latency_ms": 0, "results": []}

    started = time.time()
    pairs = [(request.query, candidate.text) for candidate in request.candidates]
    with model_semaphore:
        scores = model.predict(pairs).tolist()  # type: ignore[union-attr]

    results = []
    for candidate, score in zip(request.candidates, scores):
        results.append(
            {
                "id": candidate.id,
                "reranker_score": float(score),
                "metadata": candidate.metadata,
            }
        )

    background_tasks.add_task(signal_keep_awake)
    results.sort(key=lambda item: item["reranker_score"], reverse=True)
    reply = {
        "model": MODEL_NAME,
        "latency_ms": int((time.time() - started) * 1000),
        "results": results,
    }
    failure, _keep_awake_failure = _keep_awake_failure, None
    if failure:
        reply["keep_alive_failure"] = failure
    return reply
