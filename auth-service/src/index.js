/**
 * RepoReviewer — Auth & User Service (Fastify)
 *
 * Responsabilidades:
 *   - Registro e inicio de sesión de usuarios (tabla `users` en PostgreSQL).
 *   - Emisión y validación de tokens JWT (HS256, secreto compartido con el
 *     analysis-service, que valida los mismos tokens).
 *   - Perfil del usuario autenticado.
 *   - Documentación OpenAPI 3 en /api/auth/docs.
 *
 * Todas las rutas cuelgan de /api/auth o /api/users, que son los prefijos que
 * el gateway NGINX enruta hacia este servicio.
 */
import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import fastifyPostgres from '@fastify/postgres';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import bcrypt from 'bcryptjs';

// ── Configuración ───────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT ?? 3000);
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN ?? '24h';
const { DATABASE_URL, JWT_SECRET } = process.env;
const BCRYPT_ROUNDS = 10;

if (!DATABASE_URL || !JWT_SECRET) {
  console.error('Faltan variables de entorno obligatorias: DATABASE_URL y/o JWT_SECRET');
  process.exit(1);
}

// Hash de relleno: permite ejecutar bcrypt.compare aunque el email no exista,
// para que el tiempo de respuesta del login no revele qué emails están registrados.
const DUMMY_HASH = bcrypt.hashSync('reporeviewer-dummy-password', BCRYPT_ROUNDS);

const app = Fastify({ logger: true });

// ── Plugins ─────────────────────────────────────────────────────────────────
// Swagger debe registrarse antes que las rutas para poder recoger sus esquemas.
await app.register(fastifySwagger, {
  openapi: {
    openapi: '3.0.3',
    info: {
      title: 'RepoReviewer — Auth & User Service',
      description: 'Registro, login, validación de JWT y perfiles de usuario.',
      version: '1.0.0',
    },
    tags: [
      { name: 'auth', description: 'Registro, login y validación de tokens' },
      { name: 'users', description: 'Perfil del usuario autenticado' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
    },
  },
});
await app.register(fastifySwaggerUi, { routePrefix: '/api/auth/docs' });
await app.register(fastifyPostgres, { connectionString: DATABASE_URL });
await app.register(fastifyJwt, { secret: JWT_SECRET, sign: { expiresIn: JWT_EXPIRES_IN } });

// ── Utilidades ──────────────────────────────────────────────────────────────
const HTTP_ERROR_NAMES = {
  400: 'Bad Request',
  401: 'Unauthorized',
  404: 'Not Found',
  409: 'Conflict',
  500: 'Internal Server Error',
};

/** Cuerpo de error homogéneo para todas las respuestas no exitosas. */
function httpError(statusCode, message) {
  return { statusCode, error: HTTP_ERROR_NAMES[statusCode] ?? 'Error', message };
}

/** Firma un JWT. `sub` va como string, tal y como exige el estándar (RFC 7519). */
function signToken(user) {
  return app.jwt.sign({ sub: String(user.id), email: user.email });
}

/** Hook de protección de rutas: exige un `Authorization: Bearer <jwt>` válido. */
app.decorate('authenticate', async (request, reply) => {
  try {
    await request.jwtVerify();
  } catch {
    return reply.code(401).send(httpError(401, 'Token inválido o caducado. Inicia sesión de nuevo.'));
  }
});

app.setErrorHandler((error, request, reply) => {
  if (error.validation) {
    return reply
      .code(400)
      .send(httpError(400, 'Datos no válidos: revisa el email y que la contraseña tenga entre 8 y 72 caracteres.'));
  }
  const statusCode = error.statusCode && error.statusCode < 500 ? error.statusCode : 500;
  if (statusCode === 500) {
    request.log.error(error);
    return reply.code(500).send(httpError(500, 'Error interno del servicio de autenticación.'));
  }
  return reply.code(statusCode).send(httpError(statusCode, error.message));
});

// ── Esquemas JSON (validación + documentación OpenAPI) ──────────────────────
const errorSchema = {
  type: 'object',
  properties: {
    statusCode: { type: 'integer' },
    error: { type: 'string' },
    message: { type: 'string' },
  },
};

const userSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    email: { type: 'string', format: 'email' },
    created_at: { type: 'string', format: 'date-time' },
  },
};

const sessionSchema = {
  type: 'object',
  properties: {
    token: { type: 'string', description: 'JWT a enviar en la cabecera Authorization: Bearer' },
    user: userSchema,
  },
};

// bcrypt solo tiene en cuenta los primeros 72 bytes, de ahí el máximo.
const registerBodySchema = {
  type: 'object',
  required: ['email', 'password'],
  properties: {
    email: { type: 'string', format: 'email', maxLength: 255 },
    password: { type: 'string', minLength: 8, maxLength: 72 },
  },
};

// En el login no se exige longitud mínima: una contraseña corta debe dar 401, no 400.
const loginBodySchema = {
  type: 'object',
  required: ['email', 'password'],
  properties: {
    email: { type: 'string', format: 'email', maxLength: 255 },
    password: { type: 'string', minLength: 1, maxLength: 72 },
  },
};

const bearerSecurity = [{ bearerAuth: [] }];

// ── Rutas: /api/auth ────────────────────────────────────────────────────────
app.post(
  '/api/auth/register',
  {
    schema: {
      tags: ['auth'],
      summary: 'Registra un usuario y devuelve su JWT',
      body: registerBodySchema,
      response: { 201: sessionSchema, 400: errorSchema, 409: errorSchema },
    },
  },
  async (request, reply) => {
    const email = request.body.email.trim().toLowerCase();
    const passwordHash = await bcrypt.hash(request.body.password, BCRYPT_ROUNDS);

    let user;
    try {
      const { rows } = await app.pg.query(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email, created_at',
        [email, passwordHash],
      );
      user = rows[0];
    } catch (err) {
      // 23505 = unique_violation: el email ya está registrado.
      if (err.code === '23505') {
        return reply.code(409).send(httpError(409, 'Ya existe una cuenta con ese email.'));
      }
      throw err;
    }

    return reply.code(201).send({ token: signToken(user), user });
  },
);

app.post(
  '/api/auth/login',
  {
    schema: {
      tags: ['auth'],
      summary: 'Inicia sesión y devuelve un JWT',
      body: loginBodySchema,
      response: { 200: sessionSchema, 400: errorSchema, 401: errorSchema },
    },
  },
  async (request, reply) => {
    const email = request.body.email.trim().toLowerCase();
    const { rows } = await app.pg.query(
      'SELECT id, email, password_hash, created_at FROM users WHERE email = $1',
      [email],
    );
    const user = rows[0];

    const passwordOk = await bcrypt.compare(request.body.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !passwordOk) {
      return reply.code(401).send(httpError(401, 'Email o contraseña incorrectos.'));
    }

    return { token: signToken(user), user };
  },
);

app.get(
  '/api/auth/verify',
  {
    onRequest: [app.authenticate],
    schema: {
      tags: ['auth'],
      summary: 'Comprueba que el JWT enviado es válido',
      security: bearerSecurity,
      response: {
        200: {
          type: 'object',
          properties: {
            valid: { type: 'boolean' },
            user: {
              type: 'object',
              properties: { id: { type: 'integer' }, email: { type: 'string' } },
            },
          },
        },
        401: errorSchema,
      },
    },
  },
  async (request) => ({
    valid: true,
    user: { id: Number(request.user.sub), email: request.user.email },
  }),
);

// ── Rutas: /api/users ───────────────────────────────────────────────────────
app.get(
  '/api/users/me',
  {
    onRequest: [app.authenticate],
    schema: {
      tags: ['users'],
      summary: 'Perfil del usuario autenticado',
      security: bearerSecurity,
      response: { 200: userSchema, 401: errorSchema, 404: errorSchema },
    },
  },
  async (request, reply) => {
    const { rows } = await app.pg.query('SELECT id, email, created_at FROM users WHERE id = $1', [
      Number(request.user.sub),
    ]);
    if (rows.length === 0) {
      return reply.code(404).send(httpError(404, 'El usuario ya no existe.'));
    }
    return rows[0];
  },
);

// Comprobación de estado (incluye la conexión con PostgreSQL).
app.get('/api/auth/health', { schema: { hide: true } }, async (request, reply) => {
  try {
    await app.pg.query('SELECT 1');
    return { status: 'ok' };
  } catch {
    return reply.code(503).send({ status: 'database_unavailable' });
  }
});

// ── Arranque y apagado ordenado ─────────────────────────────────────────────
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await app.close();
    process.exit(0);
  });
}

try {
  await app.listen({ port: PORT, host: '0.0.0.0' });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
