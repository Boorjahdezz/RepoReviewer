"""Acceso a datos del analysis-service.

- MongoDB (colección `analyzed_repos`): caché documental de los análisis.
- PostgreSQL + pgvector (tabla `code_embeddings`): fragmentos de código
  vectorizados para la búsqueda semántica del chatbot.
"""
from __future__ import annotations

import asyncio
import logging
import os
from typing import Any

import asyncpg
from pymongo import AsyncMongoClient, DESCENDING

logger = logging.getLogger("reporeviewer.database")

CONNECT_ATTEMPTS = 15
CONNECT_RETRY_SECONDS = 2


def _vector_literal(vector: list[float]) -> str:
    """Representación textual de pgvector: '[0.1,0.2,...]'."""
    return "[" + ",".join(map(str, vector)) + "]"


class Database:
    def __init__(self) -> None:
        self._pg: asyncpg.Pool | None = None
        self._mongo: AsyncMongoClient | None = None
        self._repos: Any = None

    # ── Ciclo de vida ───────────────────────────────────────────────────────
    async def connect(self) -> None:
        """Abre las conexiones, reintentando mientras las bases de datos arrancan."""
        database_url = os.environ["DATABASE_URL"]
        mongo_url = os.environ["MONGO_URL"]

        for attempt in range(1, CONNECT_ATTEMPTS + 1):
            try:
                self._pg = await asyncpg.create_pool(database_url, min_size=1, max_size=10)
                break
            except (OSError, asyncpg.PostgresError) as exc:
                if attempt == CONNECT_ATTEMPTS:
                    raise
                logger.warning("PostgreSQL no disponible todavía (%s). Reintentando...", exc)
                await asyncio.sleep(CONNECT_RETRY_SECONDS)

        # tz_aware: las fechas vuelven con zona horaria UTC y se serializan bien a ISO 8601.
        self._mongo = AsyncMongoClient(mongo_url, tz_aware=True, serverSelectionTimeoutMS=30_000)
        await self._mongo.admin.command("ping")
        self._repos = self._mongo[os.getenv("MONGO_DB", "reporeviewer")]["analyzed_repos"]
        await self._repos.create_index("repo_url", unique=True)
        await self._repos.create_index([("analyzed_at", DESCENDING)])

    async def close(self) -> None:
        if self._pg is not None:
            await self._pg.close()
        if self._mongo is not None:
            await self._mongo.close()

    # ── MongoDB: análisis en caché ──────────────────────────────────────────
    async def get_analysis(self, repo_url: str) -> dict[str, Any] | None:
        return await self._repos.find_one({"repo_url": repo_url}, {"_id": 0})

    async def save_analysis(self, document: dict[str, Any]) -> None:
        await self._repos.replace_one({"repo_url": document["repo_url"]}, document, upsert=True)

    async def list_recent(self, limit: int) -> list[dict[str, Any]]:
        projection = {"_id": 0, "repo_url": 1, "full_name": 1, "quality_score": 1, "analyzed_at": 1}
        cursor = self._repos.find({}, projection).sort("analyzed_at", DESCENDING).limit(limit)
        return await cursor.to_list(length=limit)

    # ── PostgreSQL: embeddings ──────────────────────────────────────────────
    async def replace_embeddings(
        self, repo_url: str, rows: list[tuple[str, str, list[float]]]
    ) -> None:
        """Sustituye de forma atómica los fragmentos de un repositorio.

        `rows` es una lista de (file_path, content_chunk, embedding).
        """
        records = [
            (repo_url, file_path, chunk, _vector_literal(embedding))
            for file_path, chunk, embedding in rows
        ]
        async with self._pg.acquire() as conn, conn.transaction():
            await conn.execute("DELETE FROM code_embeddings WHERE repo_url = $1", repo_url)
            # El parámetro viaja como texto y se convierte a `vector` en el servidor,
            # así no hace falta registrar un códec de pgvector en asyncpg.
            await conn.executemany(
                "INSERT INTO code_embeddings (repo_url, file_path, content_chunk, embedding) "
                "VALUES ($1, $2, $3, $4::text::vector)",
                records,
            )

    async def count_embeddings(self, repo_url: str) -> int:
        return await self._pg.fetchval(
            "SELECT COUNT(*) FROM code_embeddings WHERE repo_url = $1", repo_url
        )

    async def search_similar(
        self, repo_url: str, embedding: list[float], limit: int
    ) -> list[dict[str, Any]]:
        """Fragmentos del repositorio más cercanos al vector dado (distancia coseno)."""
        rows = await self._pg.fetch(
            "SELECT file_path, content_chunk, "
            "       1 - (embedding <=> $2::text::vector) AS similarity "
            "FROM code_embeddings WHERE repo_url = $1 "
            "ORDER BY embedding <=> $2::text::vector LIMIT $3",
            repo_url,
            _vector_literal(embedding),
            limit,
        )
        return [dict(row) for row in rows]
