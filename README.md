# RepoReviewer

Aplicación web para **analizar repositorios públicos de GitHub con IA** y **chatear con su código**. Pegas la URL de un repositorio y obtienes un resumen, el stack tecnológico, las dependencias principales, una puntuación de calidad y un asistente (RAG) que responde preguntas sobre el código.

## Arquitectura

```text
                         ┌──────────────────────────────┐
  Navegador ── :80 ────▶ │  NGINX (API Gateway)         │
                         │  /            → Frontend SPA │
                         │  /api/auth/*  ─┐             │
                         │  /api/users/* ─┤             │
                         │  /api/analyze/*┼─┐           │
                         │  /api/chat/*  ─┘ │           │
                         └────────┬─────────┼───────────┘
                                  ▼         ▼
                     ┌────────────────┐  ┌──────────────────────┐
                     │ auth-service   │  │ analysis-service     │──▶ API de GitHub
                     │ Node + Fastify │  │ Python + FastAPI     │──▶ OpenAI / Gemini
                     └───────┬────────┘  └────┬───────────┬─────┘
                             ▼                ▼           ▼
                     ┌──────────────────────────┐   ┌───────────┐
                     │ PostgreSQL + pgvector    │   │ MongoDB   │
                     │ users · code_embeddings  │   │ analyzed_ │
                     └──────────────────────────┘   │ repos     │
                                                    └───────────┘
```

| Servicio | Tecnología | Responsabilidad |
|---|---|---|
| `gateway` | NGINX | Único punto de entrada (puerto 80). Sirve el frontend y hace de proxy inverso. |
| `auth-service` | Node.js + Fastify | Registro, login, emisión/validación de JWT y perfil de usuario. |
| `analysis-service` | Python + FastAPI | Consulta GitHub, genera el análisis con el LLM, vectoriza el código y atiende el chat RAG. |
| `postgres` | `pgvector/pgvector:pg16` | Tabla `users` y tabla `code_embeddings` (búsqueda semántica). |
| `mongo` | MongoDB 7 | Colección `analyzed_repos`: caché de análisis para no volver a gastar tokens. |

Solo el gateway publica un puerto; el resto de servicios y las bases de datos viven en una red interna de Docker.

## Puesta en marcha

**Requisitos:** Docker con Docker Compose y una API key de OpenAI o de Google Gemini.

1. **Crea el archivo `.env`** a partir de la plantilla:

   ```bash
   cp .env.example .env
   ```

2. **Edita `.env`** y rellena como mínimo:

   | Variable | Descripción |
   |---|---|
   | `JWT_SECRET` | Secreto con el que se firman los tokens. Genera uno con `openssl rand -hex 32`. |
   | `POSTGRES_PASSWORD` | Contraseña de PostgreSQL (solo letras y números). |
   | `LLM_PROVIDER` | `openai` o `gemini`. |
   | `OPENAI_API_KEY` / `GEMINI_API_KEY` | La API key del proveedor elegido. |

   Con Gemini, usa como modelo un alias como `gemini-flash-latest` o `gemini-flash-lite-latest`: las versiones concretas se retiran con el tiempo.

   Opcionales: `GITHUB_TOKEN` (sube el límite de la API de GitHub de 60 a 5000 peticiones/hora), `CACHE_TTL_HOURS` (validez de la caché, 168 h = una semana por defecto), `GATEWAY_PORT` (si el puerto 80 está ocupado) y los nombres de los modelos.

3. **Levanta todo:**

   ```bash
   docker-compose up --build
   ```

4. Abre **http://localhost**, crea una cuenta y pega la URL de un repositorio público.

Para parar: `docker-compose down`. Para borrar también los datos (usuarios, embeddings y caché): `docker-compose down -v`.

## API

Todas las rutas se consumen a través del gateway (`http://localhost`). Las marcadas con 🔒 requieren la cabecera `Authorization: Bearer <token>`.

| Método | Ruta | Servicio | Descripción |
|---|---|---|---|
| POST | `/api/auth/register` | auth | Crea un usuario. Body: `{ email, password }` → `{ token, user }` |
| POST | `/api/auth/login` | auth | Inicia sesión. Body: `{ email, password }` → `{ token, user }` |
| GET | `/api/auth/verify` 🔒 | auth | Comprueba que el token es válido. |
| GET | `/api/users/me` 🔒 | auth | Perfil del usuario autenticado. |
| POST | `/api/analyze` 🔒 | analysis | Analiza un repositorio. Body: `{ repo_url, force_refresh? }` |
| GET | `/api/analyze/progress?repo_url=…` 🔒 | analysis | Progreso de un análisis en curso: `{ active, percent, stage, eta_seconds }` |
| GET | `/api/analyze/recent` 🔒 | analysis | Últimos repositorios analizados. |
| POST | `/api/chat` 🔒 | analysis | Pregunta sobre un repositorio analizado. Body: `{ repo_url, message, history }` → `{ answer, sources }` |

**Documentación OpenAPI interactiva (Swagger UI):**

- Auth & User Service: http://localhost/api/auth/docs
- Core AI & Analysis Service: http://localhost/api/analyze/docs

## Cómo funciona el análisis

1. El frontend envía la URL a `POST /api/analyze`.
2. Si el repositorio está en MongoDB y el análisis es reciente, se devuelve desde la **caché** (aparece la etiqueta «Desde caché») sin llamar al LLM.
3. Si no, el servicio pide a GitHub los metadatos, los lenguajes y el árbol de archivos, y descarga el README, los manifiestos (`package.json`, `requirements.txt`, …) y hasta 40 archivos de código relevantes.
4. En paralelo, el LLM genera el resumen, el stack, las dependencias y la puntuación de calidad, y el código se trocea y se **vectoriza** (embeddings de 1536 dimensiones).
5. Los vectores se guardan en `code_embeddings` (pgvector) y el análisis en `analyzed_repos` (MongoDB).
6. En el **chat**, cada pregunta se vectoriza, se recuperan los 8 fragmentos de código más parecidos y el LLM responde usándolos como contexto, citando los archivos consultados.

## Estructura del proyecto

```text
reporeviewer/
├── docker-compose.yml
├── .env.example
├── db/init.sql               # Extensión vector + tablas (se ejecuta al crear el volumen)
├── nginx/nginx.conf          # Gateway: estáticos + proxy inverso
├── frontend/                 # SPA (HTML + CSS + ES Modules, sin build)
│   ├── index.html
│   ├── css/styles.css
│   └── js/{app,api,auth}.js
├── auth-service/             # Node.js + Fastify
│   └── src/index.js
└── analysis-service/         # Python + FastAPI
    └── app/{main,github_client,llm_service,database}.py
```

## Notas

- **Nivel gratuito de Gemini:** admite 100 embeddings por minuto y 1000 al día, y cada fragmento de código es uno. El servicio se autolimita a 90 por minuto (`EMBEDDINGS_PER_MINUTE`) enviando lotes pequeños, así que un análisis nuevo tarda en torno a 1 minuto, y con `MAX_CHUNKS_PER_REPO` (100 por defecto) caben unos 10 repositorios nuevos al día. Al agotarse la cuota diaria la aplicación lo indica; los repositorios ya analizados siguen disponibles desde la caché.
- **Progreso del análisis:** la pantalla de carga consulta `GET /api/analyze/progress` cada segundo y muestra el porcentaje, la fase y el tiempo restante estimado.
- **Modelos de reserva:** si el modelo principal (`GEMINI_CHAT_MODEL`) está saturado, sin cuota o retirado, se prueban en orden los de `GEMINI_FALLBACK_MODEL` (lista separada por comas). Los errores temporales del proveedor se reintentan. El pie del análisis indica qué modelo respondió.
- **Cambio de proveedor de IA:** los embeddings de OpenAI y de Gemini no son comparables entre sí. Si cambias `LLM_PROVIDER` o el modelo de embeddings, los repositorios se vuelven a analizar automáticamente la próxima vez que los abras.
- **`db/init.sql` solo se ejecuta la primera vez** (cuando el volumen de PostgreSQL está vacío). Si cambias el esquema o las credenciales, recrea el volumen con `docker-compose down -v`.
- **Límite de la API de GitHub:** sin `GITHUB_TOKEN` son 60 peticiones/hora por IP (cada análisis nuevo usa 3). Al superarlo, la aplicación muestra un aviso con el tiempo de espera.
- **El frontend se monta como volumen** en NGINX: los cambios en `frontend/` se ven al recargar el navegador, sin reconstruir nada.
