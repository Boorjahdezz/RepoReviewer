/**
 * Cliente HTTP de RepoReviewer.
 *
 * Todas las peticiones van al mismo origen: el gateway NGINX las reparte entre
 * el auth-service (/api/auth, /api/users) y el analysis-service
 * (/api/analyze, /api/chat).
 */

const TOKEN_KEY = 'reporeviewer.token';

/** Almacén del JWT en localStorage. */
export const tokenStore = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (token) => localStorage.setItem(TOKEN_KEY, token),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

/** Error de API con el código HTTP y un mensaje apto para mostrar al usuario. */
export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Fastify responde { message } y FastAPI { detail }: se unifican aquí. */
function extractMessage(data, status) {
  if (typeof data?.message === 'string') return data.message;
  if (typeof data?.detail === 'string') return data.detail;
  if (Array.isArray(data?.detail)) return 'Los datos enviados no son válidos.';
  if (status === 502 || status === 503 || status === 504) {
    return 'El servicio no está disponible en este momento. Inténtalo de nuevo en unos segundos.';
  }
  return `Error inesperado (HTTP ${status}).`;
}

async function request(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth) {
    const token = tokenStore.get();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'No se pudo conectar con el servidor. Comprueba tu conexión.');
  }

  // El gateway puede devolver HTML (p. ej. un 502) si un servicio está caído.
  const data = await response.json().catch(() => null);

  if (!response.ok) {
    // Token caducado o inválido en una ruta protegida: se avisa a la app para cerrar sesión.
    if (response.status === 401 && auth) {
      window.dispatchEvent(new CustomEvent('reporeviewer:unauthorized'));
    }
    throw new ApiError(response.status, extractMessage(data, response.status));
  }
  return data;
}

export const api = {
  // ── auth-service ──
  register: (email, password) =>
    request('/api/auth/register', { method: 'POST', body: { email, password }, auth: false }),
  login: (email, password) =>
    request('/api/auth/login', { method: 'POST', body: { email, password }, auth: false }),
  me: () => request('/api/users/me'),

  // ── analysis-service ──
  analyze: (repoUrl, forceRefresh = false) =>
    request('/api/analyze', { method: 'POST', body: { repo_url: repoUrl, force_refresh: forceRefresh } }),
  progress: (repoUrl) => request(`/api/analyze/progress?repo_url=${encodeURIComponent(repoUrl)}`),
  recent: () => request('/api/analyze/recent'),
  chat: (repoUrl, message, history) =>
    request('/api/chat', { method: 'POST', body: { repo_url: repoUrl, message, history } }),
};
