"""Cliente asíncrono de la API pública de GitHub.

Se usa la API REST (limitada a 60 peticiones/hora sin token) solo para lo
imprescindible —metadatos, lenguajes y árbol de archivos: 3 peticiones por
análisis— y el contenido de los archivos se descarga desde
raw.githubusercontent.com, que no consume ese límite.
"""
from __future__ import annotations

import asyncio
import os
import re
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

import httpx

GITHUB_API = "https://api.github.com"
RAW_BASE = "https://raw.githubusercontent.com"

# ── Límites de lo que se descarga para analizar/vectorizar ──────────────────
MAX_FILES = 40            # archivos descargados por repositorio
MAX_FILE_BYTES = 100_000  # los archivos más grandes se ignoran
MAX_CONCURRENT_DOWNLOADS = 8

# Manifiestos de dependencias y de infraestructura: siempre interesan.
MANIFEST_FILES = {
    "package.json", "requirements.txt", "pyproject.toml", "Pipfile", "setup.py",
    "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts",
    "composer.json", "Gemfile", "Dockerfile", "docker-compose.yml", "docker-compose.yaml",
}

TEXT_EXTENSIONS = {
    ".py", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".java", ".kt", ".kts", ".go",
    ".rs", ".rb", ".php", ".cs", ".c", ".h", ".cpp", ".hpp", ".cc", ".swift", ".scala",
    ".dart", ".lua", ".r", ".sh", ".sql", ".vue", ".svelte", ".html", ".css", ".scss",
    ".md", ".rst", ".yml", ".yaml", ".toml", ".gradle", ".tf", ".ex", ".exs", ".hs",
}

SKIP_DIRS = {
    "node_modules", "vendor", "dist", "build", "out", "target", "bin", "obj", "coverage",
    "__pycache__", "venv", ".venv", "env", "third_party", "assets", "static", "public",
    "fixtures", "migrations", "locales", "i18n",
}

SKIP_FILES = {
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "cargo.lock",
    "composer.lock", "gemfile.lock", "go.sum", "changelog.md", "license.md",
    "code_of_conduct.md",
}

_REPO_URL_RE = re.compile(
    r"^(?:https?://)?(?:www\.)?github\.com/([A-Za-z0-9-]+)/([A-Za-z0-9._-]+?)(?:\.git)?(?:/.*)?$",
    re.IGNORECASE,
)
_SHORT_REPO_RE = re.compile(r"^([A-Za-z0-9-]+)/([A-Za-z0-9._-]+?)(?:\.git)?$")


# ── Errores ─────────────────────────────────────────────────────────────────
class GitHubError(Exception):
    """Error al hablar con GitHub. `status_code` es el HTTP que verá el cliente."""

    status_code = 502

    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.message = message
        if status_code is not None:
            self.status_code = status_code


class InvalidRepoUrlError(GitHubError):
    status_code = 400


class RepoNotFoundError(GitHubError):
    status_code = 404


class RateLimitError(GitHubError):
    status_code = 429


# ── Funciones puras ─────────────────────────────────────────────────────────
def parse_repo_url(url: str) -> tuple[str, str]:
    """Extrae (owner, repo) de una URL de GitHub o de la forma corta `owner/repo`."""
    cleaned = url.strip().split("?")[0].split("#")[0].rstrip("/")
    match = _REPO_URL_RE.match(cleaned) or _SHORT_REPO_RE.match(cleaned)
    if not match:
        raise InvalidRepoUrlError(
            "URL no válida. Usa el formato https://github.com/usuario/repositorio."
        )
    return match.group(1), match.group(2)


def is_readme(path: str) -> bool:
    return "/" not in path and path.lower().startswith("readme")


def is_manifest(path: str) -> bool:
    return path.rsplit("/", 1)[-1] in MANIFEST_FILES


def select_files(tree: list[dict[str, Any]]) -> list[str]:
    """Elige qué archivos del árbol merece la pena descargar.

    Prioridad: README, manifiestos, y después código fuente (primero el menos
    anidado y dejando los tests para el final), hasta MAX_FILES.
    """
    candidates: list[tuple[tuple, str]] = []
    for item in tree:
        path: str = item["path"]
        parts = path.split("/")
        name = parts[-1]
        lower_name = name.lower()

        if item.get("size", 0) > MAX_FILE_BYTES or item.get("size", 0) == 0:
            continue
        if any(part.lower() in SKIP_DIRS or part.startswith(".") for part in parts[:-1]):
            continue
        if lower_name in SKIP_FILES or ".min." in lower_name or lower_name.endswith(".d.ts"):
            continue

        extension = os.path.splitext(lower_name)[1]
        if is_readme(path):
            priority = 0
        elif name in MANIFEST_FILES:
            priority = 1
        elif extension in TEXT_EXTENSIONS and not name.startswith("."):
            is_test = any(p.lower() in {"test", "tests", "__tests__", "spec", "e2e"} for p in parts)
            is_test = is_test or ".test." in lower_name or ".spec." in lower_name
            is_docs = extension in {".md", ".rst"} or "docs" in (p.lower() for p in parts)
            priority = 4 if is_test else 3 if is_docs else 2
        else:
            continue

        candidates.append(((priority, len(parts), path.lower()), path))

    candidates.sort()
    return [path for _, path in candidates[:MAX_FILES]]


# ── Cliente ─────────────────────────────────────────────────────────────────
class GitHubClient:
    def __init__(self) -> None:
        self._api_headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        token = os.getenv("GITHUB_TOKEN", "").strip()
        if token:
            self._api_headers["Authorization"] = f"Bearer {token}"
        # follow_redirects: GitHub redirige los repositorios renombrados.
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(20.0),
            follow_redirects=True,
            headers={"User-Agent": "RepoReviewer"},
        )

    async def close(self) -> None:
        await self._client.aclose()

    async def _api_get(self, path: str) -> Any:
        try:
            response = await self._client.get(f"{GITHUB_API}{path}", headers=self._api_headers)
        except httpx.HTTPError as exc:
            raise GitHubError("No se pudo contactar con GitHub. Inténtalo de nuevo.") from exc

        if response.status_code == 200:
            return response.json()
        raise self._error_from_response(response)

    @staticmethod
    def _error_from_response(response: httpx.Response) -> GitHubError:
        status = response.status_code
        body = response.text.lower()

        if status in (403, 429) and (
            response.headers.get("x-ratelimit-remaining") == "0" or "rate limit" in body
        ):
            wait = ""
            reset = response.headers.get("x-ratelimit-reset")
            if reset and reset.isdigit():
                seconds = int(reset) - int(datetime.now(timezone.utc).timestamp())
                wait = f" Se restablece en unos {max(1, seconds // 60 + 1)} minutos."
            return RateLimitError(
                "Se ha alcanzado el límite de peticiones de la API de GitHub."
                f"{wait} Configura GITHUB_TOKEN en el .env para ampliarlo."
            )
        if status == 404:
            return RepoNotFoundError(
                "Repositorio no encontrado. Comprueba la URL y que el repositorio sea público."
            )
        if status == 401:
            return GitHubError("El GITHUB_TOKEN configurado no es válido.")
        if status == 409:
            return GitHubError("El repositorio está vacío: no hay nada que analizar.", 422)
        if status == 451:
            return GitHubError("El repositorio no está disponible por motivos legales.", 404)
        return GitHubError(f"GitHub devolvió un error inesperado (HTTP {status}).")

    async def fetch_snapshot(self, owner: str, repo: str) -> dict[str, Any]:
        """Metadatos, lenguajes y árbol de archivos del repositorio."""
        base = f"/repos/{quote(owner)}/{quote(repo)}"
        repo_data = await self._api_get(base)
        branch = repo_data.get("default_branch") or "main"

        languages, tree_data = await asyncio.gather(
            self._api_get(f"{base}/languages"),
            self._api_get(f"{base}/git/trees/{quote(branch, safe='')}?recursive=1"),
        )
        tree = [item for item in tree_data.get("tree", []) if item.get("type") == "blob"]

        license_info = repo_data.get("license") or {}
        metadata = {
            "full_name": repo_data.get("full_name", f"{owner}/{repo}"),
            "html_url": repo_data.get("html_url"),
            "description": repo_data.get("description"),
            "homepage": repo_data.get("homepage"),
            "avatar_url": (repo_data.get("owner") or {}).get("avatar_url"),
            "default_branch": branch,
            "stars": repo_data.get("stargazers_count", 0),
            "forks": repo_data.get("forks_count", 0),
            "open_issues": repo_data.get("open_issues_count", 0),
            "topics": repo_data.get("topics", []),
            "license": license_info.get("spdx_id") or license_info.get("name"),
            "primary_language": repo_data.get("language"),
            "languages": languages,
            "archived": repo_data.get("archived", False),
            "created_at": repo_data.get("created_at"),
            "pushed_at": repo_data.get("pushed_at"),
            "file_count": len(tree),
            "tree_truncated": bool(tree_data.get("truncated")),
        }
        return {"metadata": metadata, "tree": tree, "branch": branch}

    async def _fetch_raw(self, owner: str, repo: str, branch: str, path: str) -> str | None:
        """Descarga un archivo de texto; devuelve None si falla o es binario."""
        url = f"{RAW_BASE}/{quote(owner)}/{quote(repo)}/{quote(branch)}/{quote(path)}"
        try:
            response = await self._client.get(url)
        except httpx.HTTPError:
            return None
        if response.status_code != 200 or len(response.content) > MAX_FILE_BYTES:
            return None
        text = response.text
        return None if "\x00" in text else text

    async def fetch_files(
        self, owner: str, repo: str, branch: str, paths: list[str]
    ) -> dict[str, str]:
        """Descarga en paralelo los archivos indicados. Devuelve {ruta: contenido}."""
        semaphore = asyncio.Semaphore(MAX_CONCURRENT_DOWNLOADS)

        async def fetch(path: str) -> tuple[str, str | None]:
            async with semaphore:
                return path, await self._fetch_raw(owner, repo, branch, path)

        results = await asyncio.gather(*(fetch(path) for path in paths))
        return {path: content for path, content in results if content and content.strip()}
