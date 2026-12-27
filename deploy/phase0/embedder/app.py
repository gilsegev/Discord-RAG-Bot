import asyncio
import os
import threading
from typing import AsyncIterator, List

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
os.environ.setdefault("NUMEXPR_NUM_THREADS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

from fastapi import Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel
from sentence_transformers import SentenceTransformer


MODEL_NAME = os.getenv("MODEL_NAME", "nomic-ai/nomic-embed-text-v1.5")
MODEL_CACHE = os.getenv("MODEL_CACHE", "/models")
MODEL_MAX_CONCURRENCY = max(1, int(os.getenv("MODEL_MAX_CONCURRENCY", "1")))

hf_token = os.getenv("HF_TOKEN")
if hf_token:
    os.environ["HUGGINGFACE_HUB_TOKEN"] = hf_token

app = FastAPI(title="RAG Bot Query Embedder")
model: SentenceTransformer | None = None
model_semaphore = threading.BoundedSemaphore(MODEL_MAX_CONCURRENCY)

# How many requests may wait. Embedding one question is much faster than reranking, so the
# line can be longer. Nightly ingestion sends one request at a time and never fills it.
MODEL_MAX_WAITING = max(0, int(os.getenv("MODEL_MAX_WAITING", "20")))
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


class EmbedRequest(BaseModel):
    text: str


class EmbedResponse(BaseModel):
    embedding: List[float]
    model: str
    dimension: int


@app.on_event("startup")
def load_model() -> None:
    global model
    model = SentenceTransformer(MODEL_NAME, cache_folder=MODEL_CACHE)


@app.get("/health")
def health():
    return {"status": "ok", "model": MODEL_NAME}


@app.post("/embed", response_model=EmbedResponse, dependencies=[Depends(wait_for_turn)])
def embed(request: EmbedRequest):
    text = request.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is required")
    if model is None:
        raise HTTPException(status_code=503, detail="model is not loaded")

    with model_semaphore:
        vector = model.encode(
            text,
            normalize_embeddings=True,
            show_progress_bar=False,
        )
    embedding = vector.tolist()
    return {
        "embedding": embedding,
        "model": MODEL_NAME,
        "dimension": len(embedding),
    }
