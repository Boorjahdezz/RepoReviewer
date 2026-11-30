-- Inicialización de PostgreSQL para RepoReviewer.
-- El contenedor ejecuta este script automáticamente la primera vez que se
-- crea el volumen de datos (docker-entrypoint-initdb.d).

CREATE EXTENSION IF NOT EXISTS vector;

-- Usuarios (propiedad del auth-service).
CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    email         VARCHAR(255) NOT NULL UNIQUE,
    password_hash TEXT         NOT NULL,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Fragmentos de código vectorizados (propiedad del analysis-service).
-- 1536 dimensiones: text-embedding-3-small (OpenAI) y gemini-embedding-001
-- (Gemini, con output_dimensionality=1536). Debe coincidir con
-- EMBEDDING_DIMENSIONS en analysis-service/app/llm_service.py.
CREATE TABLE IF NOT EXISTS code_embeddings (
    id            BIGSERIAL PRIMARY KEY,
    repo_url      TEXT         NOT NULL,
    file_path     TEXT         NOT NULL,
    content_chunk TEXT         NOT NULL,
    embedding     vector(1536) NOT NULL
);

-- Las búsquedas siempre filtran por repositorio y cada uno tiene unos pocos
-- cientos de fragmentos, así que basta este índice y una búsqueda exacta por
-- distancia coseno. (Un índice HNSW/IVFFlat global devolvería menos resultados
-- de los pedidos al combinarse con el filtro por repo_url.)
CREATE INDEX IF NOT EXISTS idx_code_embeddings_repo_url ON code_embeddings (repo_url);
