import asyncio
import os
import threading
import time
from typing import Any, AsyncIterator, Dict, List

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("NUMEXPR_NUM_THREADS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

MODEL_NAME = os.getenv("MODEL_NAME", "cross-encoder/ms-marco-MiniLM-L-6-v2")
MODEL_CACHE = os.getenv("MODEL_CACHE", "/models")
MODEL_MAX_CONCURRENCY = max(1, int(os.getenv("MODEL_MAX_CONCURRENCY", "1")))
os.environ.setdefault("HF_HOME", MODEL_CACHE)
os.environ.setdefault("SENTENCE_TRANSFORMERS_HOME", MODEL_CACHE)
os.environ.setdefault("TRANSFORMERS_CACHE", MODEL_CACHE)

from fastapi import Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel, Field
from sentence_transformers import CrossEncoder

app = FastAPI(title="Discord RAG Bot Reranker")
model: CrossEncoder | None = None
model_semaphore = threading.BoundedSemaphore(MODEL_MAX_CONCURRENCY)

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
def rerank(request: RerankRequest) -> Dict[str, Any]:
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

    results.sort(key=lambda item: item["reranker_score"], reverse=True)
    return {
        "model": MODEL_NAME,
        "latency_ms": int((time.time() - started) * 1000),
        "results": results,
    }
