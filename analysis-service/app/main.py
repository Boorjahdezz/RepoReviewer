"""RepoReviewer — Core AI & Analysis Service (FastAPI).

Endpoints (prefijos enrutados por el gateway NGINX):
  POST /api/analyze          Analiza un repositorio público de GitHub.
  GET  /api/analyze/progress Progreso de un análisis en curso.
  GET  /api/analyze/recent   Últimos repositorios analizados (caché).
  POST /api/chat             Chatbot RAG sobre un repositorio ya analizado.
  GET  /api/analyze/docs     Documentación OpenAPI (Swagger UI).

Todas las rutas de negocio exigen el JWT emitido por el auth-service.
"""
from __future__ import annotations

import logging
import os
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

import jwt
from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field

from .database import Database
from .github_client import (
    GitHubClient,
    GitHubError,
    is_manifest,
    is_readme,
    parse_repo_url,
    select_files,
)
from .llm_service import LLMError, LLMNotConfiguredError, LLMService

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("reporeviewer.analysis")

# ── Configuración ───────────────────────────────────────────────────────────
JWT_SECRET = os.environ["JWT_SECRET"]
CACHE_TTL = timedelta(hours=float(os.getenv("CACHE_TTL_HOURS", "168")))

# Troceado del código para el RAG.
CHUNK_MAX_CHARS = 1500      # tamaño aproximado de cada fragmento
CHUNK_OVERLAP_LINES = 2     # líneas repetidas entre fragmentos consecutivos
MAX_LINE_CHARS = 300        # recorta líneas enormes (código minificado, datos)
MAX_CHUNKS_PER_FILE = 30
# Cada fragmento es una petición de embedding. El nivel gratuito de Gemini admite
# 100 por minuto y 1000 al día: más fragmentos implican análisis más lentos y
# menos repositorios nuevos al día.
MAX_CHUNKS_PER_REPO = int(os.getenv("MAX_CHUNKS_PER_REPO", "100"))

CHAT_CONTEXT_CHUNKS = 8     # fragmentos recuperados por pregunta
CHAT_HISTORY_TURNS = 8      # mensajes previos que se envían al modelo

db = Database()
github: GitHubClient
llm: LLMService

# Progreso de los análisis en curso: repo_url → {percent, stage, eta_seconds, updated_at}.
# Vive en memoria, lo que basta porque el servicio corre con un único proceso de uvicorn.
progress: dict[str, dict[str, Any]] = {}


def set_progress(repo_url: str, percent: int, stage: str, eta_seconds: float | None = None) -> None:
    progress[repo_url] = {
        "percent": percent,
        "stage": stage,
        "eta_seconds": eta_seconds,
        "updated_at": time.monotonic(),
    }


@asynccontextmanager
async def lifespan(_: FastAPI):
    global github, llm
    await db.connect()
    github = GitHubClient()
    llm = LLMService()
    logger.info("Servicio listo (LLM: %s / %s)", llm.provider, " → ".join(llm.chat_models))
    yield
    await github.close()
    await db.close()


app = FastAPI(
    title="RepoReviewer — Core AI & Analysis Service",
    description="Análisis de repositorios de GitHub con IA y chatbot contextual (RAG).",
    version="1.0.0",
    lifespan=lifespan,
    docs_url="/api/analyze/docs",
    redoc_url=None,
    openapi_url="/api/analyze/openapi.json",
)


# ── Errores de dominio → respuestas HTTP ────────────────────────────────────
@app.exception_handler(GitHubError)
async def github_error_handler(_: Request, exc: GitHubError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.message})


@app.exception_handler(LLMError)
async def llm_error_handler(_: Request, exc: LLMError) -> JSONResponse:
    status = 503 if isinstance(exc, LLMNotConfiguredError) else 502
    logger.warning("Error de LLM: %s", exc)
    return JSONResponse(status_code=status, content={"detail": str(exc)})


# ── Autenticación ───────────────────────────────────────────────────────────
bearer_scheme = HTTPBearer(auto_error=False, description="JWT emitido por el auth-service")


def current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
) -> dict[str, Any]:
    """Valida el JWT (HS256, mismo secreto que el auth-service) y devuelve su payload."""
    if credentials is None:
        raise HTTPException(status_code=401, detail="Falta el token de autenticación.")
    try:
        return jwt.decode(credentials.credentials, JWT_SECRET, algorithms=["HS256"])
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="La sesión ha caducado. Inicia sesión de nuevo.")
    except jwt.InvalidTokenError:
        raise HTTPException(status_code=401, detail="Token de autenticación inválido.")


# ── Modelos ─────────────────────────────────────────────────────────────────
class AnalyzeRequest(BaseModel):
    repo_url: str = Field(min_length=3, max_length=300, examples=["https://github.com/fastapi/fastapi"])
    force_refresh: bool = Field(default=False, description="Ignora la caché y vuelve a analizar")


class KeyFile(BaseModel):
    path: str
    description: str


class Insights(BaseModel):
    architecture: str
    key_files: list[KeyFile]
    strengths: list[str]
    improvements: list[str]


class AnalysisResponse(BaseModel):
    repo_url: str
    full_name: str
    ai_summary: str
    key_points: list[str]
    tech_stack: list[str]
    dependencies: list[str]
    quality_score: int
    quality_breakdown: dict[str, int]
    insights: Insights
    raw_metadata: dict[str, Any]
    analyzed_at: datetime
    llm_model: str
    indexed_files: int
    indexed_chunks: int
    cached: bool = Field(description="true si el resultado procede de la caché de MongoDB")


class ProgressResponse(BaseModel):
    active: bool = Field(description="false si no hay ningún análisis en curso para ese repositorio")
    percent: int = 0
    stage: str = ""
    eta_seconds: int | None = Field(default=None, description="Tiempo restante estimado, si se conoce")


class RecentRepo(BaseModel):
    repo_url: str
    full_name: str
    quality_score: int
    analyzed_at: datetime


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=8000)


class ChatRequest(BaseModel):
    repo_url: str = Field(min_length=3, max_length=300)
    message: str = Field(min_length=1, max_length=2000)
    history: list[ChatMessage] = Field(default_factory=list, max_length=40)


class ChatSource(BaseModel):
    file_path: str
    similarity: float


class ChatResponse(BaseModel):
    answer: str
    sources: list[ChatSource]


# ── Lógica de análisis ──────────────────────────────────────────────────────
def canonical_repo_url(owner: str, repo: str) -> str:
    """Clave única del repositorio (GitHub no distingue mayúsculas en owner/repo)."""
    return f"https://github.com/{owner}/{repo}".lower()


def chunk_text(text: str) -> list[str]:
    """Trocea un archivo en fragmentos de ~CHUNK_MAX_CHARS respetando los saltos de línea."""
    chunks: list[str] = []
    current: list[str] = []
    size = 0
    for line in text.splitlines():
        line = line[:MAX_LINE_CHARS]
        if current and size + len(line) + 1 > CHUNK_MAX_CHARS:
            chunks.append("\n".join(current))
            current = current[-CHUNK_OVERLAP_LINES:]
            size = sum(len(item) + 1 for item in current)
        current.append(line)
        size += len(line) + 1
    if current:
        chunks.append("\n".join(current))
    return [chunk for chunk in chunks if chunk.strip()]


def build_chunks(files: dict[str, str]) -> list[tuple[str, str]]:
    """Convierte {ruta: contenido} en una lista acotada de (ruta, fragmento)."""
    result: list[tuple[str, str]] = []
    for path, content in files.items():  # el dict conserva el orden de prioridad
        for chunk in chunk_text(content)[:MAX_CHUNKS_PER_FILE]:
            result.append((path, chunk))
            if len(result) >= MAX_CHUNKS_PER_REPO:
                return result
    return result


def is_cache_fresh(document: dict[str, Any]) -> bool:
    return (
        datetime.now(timezone.utc) - document["analyzed_at"] < CACHE_TTL
        and document.get("embedding_signature") == llm.embedding_signature
    )


async def run_analysis(owner: str, repo: str, repo_url: str) -> dict[str, Any]:
    """Ejecuta el análisis y retira su entrada de progreso al terminar, vaya bien o mal."""
    try:
        return await _run_analysis(owner, repo, repo_url)
    finally:
        progress.pop(repo_url, None)


async def _run_analysis(owner: str, repo: str, repo_url: str) -> dict[str, Any]:
    """Pipeline completo: GitHub → LLM → embeddings → PostgreSQL + MongoDB."""
    set_progress(repo_url, 3, "Consultando la API de GitHub…")
    snapshot = await github.fetch_snapshot(owner, repo)
    metadata = snapshot["metadata"]

    set_progress(repo_url, 12, "Descargando el README, los manifiestos y el código…")
    files = await github.fetch_files(owner, repo, snapshot["branch"], select_files(snapshot["tree"]))
    chunks = build_chunks(files)
    if not chunks:
        raise HTTPException(
            status_code=422,
            detail="El repositorio no contiene archivos de texto o código que se puedan analizar.",
        )

    readme = next((content for path, content in files.items() if is_readme(path)), None)
    manifests = {path: content for path, content in files.items() if is_manifest(path)}

    # Primero el análisis (una sola petición) y después la vectorización: si el
    # modelo falla no se habrá gastado cuota de embeddings, que es la más limitada.
    set_progress(repo_url, 22, "Generando el resumen y la puntuación con IA…")
    analysis = await llm.analyze_repository(
        metadata, [item["path"] for item in snapshot["tree"]], readme, manifests
    )

    # La vectorización es la fase larga: ocupa del 40 % al 95 % de la barra.
    def on_embedding_progress(done: int, total: int, eta_seconds: float | None) -> None:
        set_progress(
            repo_url,
            40 + round(55 * done / total),
            f"Vectorizando el código para el chat ({done} de {total} fragmentos)…",
            eta_seconds,
        )

    # La ruta se antepone al fragmento para que el embedding capture su contexto.
    embeddings = await llm.embed(
        [f"Archivo: {path}\n{chunk}" for path, chunk in chunks], on_embedding_progress
    )

    set_progress(repo_url, 97, "Guardando los resultados…")
    await db.replace_embeddings(
        repo_url, [(path, chunk, vector) for (path, chunk), vector in zip(chunks, embeddings)]
    )

    document = {
        "repo_url": repo_url,
        "full_name": metadata["full_name"],
        "ai_summary": analysis["ai_summary"],
        "key_points": analysis["key_points"],
        "tech_stack": analysis["tech_stack"],
        "dependencies": analysis["main_dependencies"],
        "quality_score": analysis["quality_score"],
        "quality_breakdown": analysis["quality_breakdown"],
        "insights": {
            "architecture": analysis["architecture"],
            "key_files": analysis["key_files"],
            "strengths": analysis["strengths"],
            "improvements": analysis["improvements"],
        },
        "raw_metadata": metadata,
        "analyzed_at": datetime.now(timezone.utc),
        "llm_model": analysis["llm_model"],
        "embedding_signature": llm.embedding_signature,
        "indexed_files": len({path for path, _ in chunks}),
        "indexed_chunks": len(chunks),
    }
    await db.save_analysis(document)
    return document


# ── Endpoints ───────────────────────────────────────────────────────────────
@app.post("/api/analyze", response_model=AnalysisResponse, tags=["analyze"],
          summary="Analiza un repositorio público de GitHub")
async def analyze(request: AnalyzeRequest, _: dict = Depends(current_user)) -> dict[str, Any]:
    owner, repo = parse_repo_url(request.repo_url)
    repo_url = canonical_repo_url(owner, repo)

    if not request.force_refresh:
        cached = await db.get_analysis(repo_url)
        # La caché solo vale si además siguen existiendo sus embeddings compatibles.
        if cached and is_cache_fresh(cached) and await db.count_embeddings(repo_url) > 0:
            return {**cached, "cached": True}

    document = await run_analysis(owner, repo, repo_url)
    return {**document, "cached": False}


@app.get("/api/analyze/progress", response_model=ProgressResponse, tags=["analyze"],
         summary="Progreso de un análisis en curso")
async def analysis_progress(
    repo_url: str = Query(min_length=3, max_length=300), _: dict = Depends(current_user)
) -> dict[str, Any]:
    owner, repo = parse_repo_url(repo_url)
    state = progress.get(canonical_repo_url(owner, repo))
    if state is None:
        return {"active": False}

    eta = state["eta_seconds"]
    if eta is not None:  # se descuenta el tiempo pasado desde la última actualización
        eta = max(0, round(eta - (time.monotonic() - state["updated_at"])))
    return {"active": True, "percent": state["percent"], "stage": state["stage"], "eta_seconds": eta}


@app.get("/api/analyze/recent", response_model=list[RecentRepo], tags=["analyze"],
         summary="Últimos repositorios analizados")
async def recent(_: dict = Depends(current_user)) -> list[dict[str, Any]]:
    return await db.list_recent(limit=6)


@app.post("/api/chat", response_model=ChatResponse, tags=["chat"],
          summary="Pregunta al chatbot sobre un repositorio analizado")
async def chat(request: ChatRequest, _: dict = Depends(current_user)) -> dict[str, Any]:
    owner, repo = parse_repo_url(request.repo_url)
    repo_url = canonical_repo_url(owner, repo)

    analysis = await db.get_analysis(repo_url)
    if analysis is None or analysis.get("embedding_signature") != llm.embedding_signature:
        raise HTTPException(
            status_code=404,
            detail="Este repositorio todavía no está analizado. Analízalo antes de chatear.",
        )

    # RAG: vectorizar la pregunta → recuperar fragmentos afines → responder con ese contexto.
    [question_vector] = await llm.embed([request.message])
    chunks = await db.search_similar(repo_url, question_vector, CHAT_CONTEXT_CHUNKS)

    history = [turn.model_dump() for turn in request.history[-CHAT_HISTORY_TURNS:]]
    answer = await llm.answer_question(
        analysis["full_name"], analysis["ai_summary"], chunks, history, request.message
    )

    # Una entrada por archivo, con la mejor similitud (los fragmentos ya vienen ordenados).
    sources: dict[str, float] = {}
    for chunk in chunks:
        sources.setdefault(chunk["file_path"], round(float(chunk["similarity"]), 3))
    return {
        "answer": answer,
        "sources": [{"file_path": path, "similarity": score} for path, score in sources.items()],
    }


@app.get("/api/analyze/health", include_in_schema=False)
async def health() -> dict[str, str]:
    return {"status": "ok", "llm_provider": llm.provider}
