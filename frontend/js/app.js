/**
 * RepoReviewer — lógica principal de la SPA.
 *
 * Gestiona las dos vistas (autenticación y dashboard), el análisis de
 * repositorios (panel izquierdo) y el chat con el código (panel derecho).
 * Todo se renderiza en el cliente, sin recargar la página.
 */
import { api } from './api.js';
import { getSession, initAuthView, logout } from './auth.js';

const LAST_REPO_KEY = 'reporeviewer.lastRepo';
const EXAMPLE_REPOS = ['fastify/fastify', 'pallets/flask', 'expressjs/express'];
const CHAT_SUGGESTIONS = [
  '¿Cómo está organizada la arquitectura?',
  '¿Cuál es el punto de entrada de la aplicación?',
  '¿Cómo se ejecutan los tests?',
];
const PROGRESS_POLL_MS = 1000; // cada cuánto se consulta el progreso del análisis
const HISTORY_LIMIT = 8; // mensajes previos que se envían al backend como contexto

const state = {
  analysis: null,     // análisis mostrado actualmente
  analyzing: false,
  chats: new Map(),   // repo_url → [{ role, content, sources?, error? }]
  waitingReply: false,
};

// ── Utilidades de DOM ───────────────────────────────────────────────────────
const $ = (selector) => document.querySelector(selector);

/** Crea un elemento. Los textos se insertan como nodos de texto (sin riesgo de XSS). */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const ICONS = {
  spark: '<svg viewBox="0 0 24 24"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>',
};

/** Icono SVG estático (contenido fijo de ICONS, nunca datos externos). */
function icon(name, className) {
  const wrapper = el('span', { class: className, 'aria-hidden': 'true' });
  wrapper.innerHTML = ICONS[name];
  return wrapper;
}

const numberFormat = new Intl.NumberFormat('es-ES', { notation: 'compact', maximumFractionDigits: 1 });
const relativeFormat = new Intl.RelativeTimeFormat('es', { numeric: 'auto' });

/** "hace 3 días", "hace 2 meses"… */
function timeAgo(isoDate) {
  if (!isoDate) return '—';
  const seconds = (new Date(isoDate).getTime() - Date.now()) / 1000;
  const units = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return relativeFormat.format(Math.round(seconds / size), unit);
  }
  return 'hace un momento';
}

function scoreColor(score) {
  if (score >= 75) return 'var(--green)';
  if (score >= 50) return 'var(--amber)';
  return 'var(--red)';
}

function scoreLabel(score) {
  if (score >= 85) return 'Excelente';
  if (score >= 70) return 'Buena';
  if (score >= 50) return 'Mejorable';
  return 'Baja';
}

function escapeHtml(text) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return text.replace(/[&<>"']/g, (char) => map[char]);
}

/**
 * Markdown mínimo para las respuestas del chat: bloques de código, `código`,
 * **negrita** y listas. Primero se escapa todo el HTML, así que es seguro.
 */
function renderMarkdown(text) {
  return text
    .split('```')
    .map((segment, index) => {
      if (index % 2 === 1) {
        const code = segment.replace(/^[\w+#.-]*\n/, '').trimEnd();
        return `<pre><code>${escapeHtml(code)}</code></pre>`;
      }
      return escapeHtml(segment.trim())
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/^#{1,6} +(.+)$/gm, '<strong>$1</strong>')
        .replace(/^\s*[-*] +/gm, '• ')
        .replace(/\n/g, '<br>');
    })
    .join('');
}

// ── Vistas ──────────────────────────────────────────────────────────────────
const authView = $('#auth-view');
const dashboardView = $('#dashboard-view');
const results = $('#results');
const searchInput = $('#search-input');
const searchSubmit = $('#search-submit');
const chatMessages = $('#chat-messages');
const chatInput = $('#chat-input');
const chatSend = $('#chat-send');

function showAuth() {
  dashboardView.hidden = true;
  authView.hidden = false;
}

function showDashboard(user) {
  authView.hidden = true;
  dashboardView.hidden = false;
  $('#user-email').textContent = user.email;
  $('#user-avatar').textContent = user.email[0].toUpperCase();

  const lastRepo = localStorage.getItem(LAST_REPO_KEY);
  if (lastRepo) {
    // Normalmente se resuelve al instante desde la caché de MongoDB.
    analyzeRepo(lastRepo, { silent: true });
  } else {
    renderEmpty();
  }
  renderChat();
}

function resetDashboard() {
  state.analysis = null;
  state.chats.clear();
  searchInput.value = '';
  results.replaceChildren();
}

// ── Panel izquierdo: resultados ─────────────────────────────────────────────
async function renderEmpty() {
  const examples = el('div', { class: 'chips' },
    EXAMPLE_REPOS.map((name) =>
      el('button', { type: 'button', class: 'chip', onclick: () => analyzeRepo(`https://github.com/${name}`) }, name)));

  const recentGroup = el('div', { class: 'empty__group', hidden: true },
    el('h3', {}, 'Analizados recientemente'));

  results.replaceChildren(
    el('div', { class: 'card empty' },
      icon('search', 'empty__icon'),
      el('h1', {}, 'Analiza un repositorio de GitHub'),
      el('p', {}, 'Pega la URL de un repositorio público en el buscador y obtén un resumen, su stack tecnológico, una puntuación de calidad y un asistente para preguntar sobre el código.'),
      el('div', { class: 'empty__group' }, el('h3', {}, 'Prueba con un ejemplo'), examples),
      recentGroup,
    ),
  );

  // Los recientes son un extra: si la petición falla, simplemente no se muestran.
  try {
    const recent = await api.recent();
    if (recent.length === 0) return;
    recentGroup.append(
      el('div', { class: 'chips' },
        recent.map((repo) =>
          el('button', { type: 'button', class: 'chip', onclick: () => analyzeRepo(repo.repo_url) },
            repo.full_name, el('b', {}, repo.quality_score)))));
    recentGroup.hidden = false;
  } catch { /* sin recientes */ }
}

/** "45 s", "1 min 30 s"… redondeado a 5 s para que no baile en cada actualización. */
function formatDuration(totalSeconds) {
  const seconds = Math.max(5, Math.ceil(totalSeconds / 5) * 5);
  if (seconds < 60) return `${seconds} s`;
  const rest = seconds % 60;
  return rest ? `${Math.floor(seconds / 60)} min ${rest} s` : `${seconds / 60} min`;
}

/**
 * Pantalla de carga con barra de progreso real: consulta periódicamente al
 * backend en qué fase está el análisis. Devuelve una función para detenerla.
 */
function renderLoading(repoUrl) {
  const stage = el('p', {}, 'Iniciando el análisis…');
  const fill = el('div', { class: 'progress__fill' });
  const bar = el('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, fill);
  const percent = el('span', { class: 'progress__percent' }, '0%');
  const eta = el('span', {});

  results.replaceChildren(
    el('div', { class: 'card loading' },
      el('div', { class: 'spinner' }),
      el('h2', {}, 'Analizando el repositorio'),
      stage,
      bar,
      el('div', { class: 'progress__meta' }, percent, eta),
      el('p', { class: 'meta-line' }, repoUrl),
    ),
  );

  let stopped = false;
  let timer = null;
  let shown = 0; // la barra nunca retrocede

  async function poll() {
    try {
      const data = await api.progress(repoUrl);
      if (stopped) return;
      if (data.active) {
        shown = Math.max(shown, data.percent);
        fill.style.width = `${shown}%`;
        bar.setAttribute('aria-valuenow', shown);
        percent.textContent = `${shown}%`;
        stage.textContent = data.stage;
        eta.textContent = data.eta_seconds != null ? `Quedan unos ${formatDuration(data.eta_seconds)}` : '';
      }
    } catch { /* un fallo puntual de la consulta no interrumpe el análisis */ }
    if (!stopped) timer = setTimeout(poll, PROGRESS_POLL_MS);
  }
  timer = setTimeout(poll, 300);

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function renderError(message) {
  results.prepend(
    el('div', { class: 'alert', role: 'alert' },
      el('div', {}, el('b', {}, 'No se pudo completar el análisis'), message)),
  );
}

function scoreRing(score) {
  const radius = 40;
  const circumference = 2 * Math.PI * radius;
  const wrapper = el('div');
  // Solo se interpolan números calculados aquí.
  wrapper.innerHTML = `
    <svg class="ring" viewBox="0 0 100 100" role="img" aria-label="Puntuación ${score} de 100">
      <circle class="ring__track" cx="50" cy="50" r="${radius}"/>
      <circle class="ring__value" cx="50" cy="50" r="${radius}" stroke="${scoreColor(score)}"
              stroke-dasharray="${circumference}" stroke-dashoffset="${circumference}"/>
      <text x="50" y="51" fill="${scoreColor(score)}">${score}</text>
    </svg>`;
  const ring = wrapper.firstElementChild;
  // Se anima desde 0 hasta la puntuación en el siguiente frame.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    ring.querySelector('.ring__value').style.strokeDashoffset = circumference * (1 - score / 100);
  }));
  return ring;
}

function tagList(items, { colored = false, emptyText }) {
  if (!items?.length) return el('p', { class: 'muted' }, emptyText);
  return el('div', { class: 'tags' },
    items.map((item, index) => el('span', { class: colored ? `tag tag--c${index % 6}` : 'tag' }, item)));
}

function bulletList(items) {
  return el('ul', {}, items.map((item) => el('li', {}, item)));
}

function accordionItem(title, body, open = false) {
  return el('details', { open }, el('summary', {}, title), el('div', { class: 'accordion__body' }, body));
}

function renderAnalysis(analysis) {
  const meta = analysis.raw_metadata ?? {};
  const insights = analysis.insights ?? {};
  const score = analysis.quality_score;

  const header = el('div', { class: 'repo-header' },
    el('div', {},
      el('div', { class: 'repo-header__title' },
        meta.avatar_url && el('img', { src: meta.avatar_url, alt: '' }),
        el('h1', {}, el('a', { href: meta.html_url ?? analysis.repo_url, target: '_blank', rel: 'noopener' }, analysis.full_name)),
        analysis.cached
          ? el('span', { class: 'badge badge--blue', title: 'Resultado servido desde la caché, sin consumir tokens del LLM' }, 'Desde caché')
          : el('span', { class: 'badge badge--green' }, 'Analizado'),
      ),
      meta.description && el('p', {}, meta.description),
    ),
    el('button', {
      type: 'button', class: 'btn btn--ghost btn--small',
      title: 'Ignora la caché y vuelve a analizar el repositorio',
      onclick: () => analyzeRepo(analysis.repo_url, { force: true }),
    }, 'Volver a analizar'),
  );

  const stats = el('div', { class: 'stats' },
    el('div', { class: 'card' },
      el('h3', { class: 'card__title' }, 'Puntuación de calidad'),
      el('div', { class: 'score' },
        el('div', {},
          el('div', { class: 'score__value' }, score, el('small', {}, '/100')),
          el('div', { class: 'score__label', style: `color:${scoreColor(score)}` }, scoreLabel(score))),
        scoreRing(score))),
    el('div', { class: 'card' },
      el('h3', { class: 'card__title' }, 'Stack tecnológico'),
      tagList(analysis.tech_stack, { colored: true, emptyText: 'No detectado' })),
    el('div', { class: 'card' },
      el('h3', { class: 'card__title' }, 'Dependencias principales'),
      tagList(analysis.dependencies, { emptyText: 'No se encontraron manifiestos de dependencias' })),
    el('div', { class: 'card' },
      el('h3', { class: 'card__title' }, 'Repositorio'),
      el('ul', { class: 'facts' },
        el('li', {}, el('span', {}, 'Estrellas'), el('span', {}, `★ ${numberFormat.format(meta.stars ?? 0)}`)),
        el('li', {}, el('span', {}, 'Forks'), el('span', {}, numberFormat.format(meta.forks ?? 0))),
        el('li', {}, el('span', {}, 'Último push'), el('span', {}, timeAgo(meta.pushed_at))),
        el('li', {}, el('span', {}, 'Licencia'), el('span', {}, meta.license && meta.license !== 'NOASSERTION' ? meta.license : '—')))),
  );

  const summary = el('div', { class: 'card summary' },
    el('h3', { class: 'card__title' }, 'Resumen de la IA'),
    el('p', {}, analysis.ai_summary),
    analysis.key_points?.length > 0 && bulletList(analysis.key_points),
  );

  const breakdownLabels = {
    documentation: 'Documentación',
    structure: 'Estructura',
    testing: 'Tests',
    maintainability: 'Mantenibilidad',
  };
  const breakdown = el('div', { class: 'card' },
    el('h3', { class: 'card__title' }, 'Desglose de calidad'),
    el('div', { class: 'bars' },
      Object.entries(breakdownLabels).map(([key, label]) => {
        const value = analysis.quality_breakdown?.[key] ?? 0;
        return el('div', {},
          el('div', { class: 'bar__head' }, el('span', {}, label), el('b', {}, value)),
          el('div', { class: 'bar__track' },
            el('div', { class: 'bar__fill', style: `width:${value}%;background:${scoreColor(value)}` })));
      })),
  );

  const sections = [];
  if (insights.key_files?.length) {
    sections.push(accordionItem('Archivos clave',
      el('ul', {}, insights.key_files.map((file) =>
        el('li', {}, el('code', {}, file.path), file.description && ` — ${file.description}`))), true));
  }
  if (insights.architecture) sections.push(accordionItem('Notas de arquitectura', el('p', {}, insights.architecture)));
  if (insights.strengths?.length) sections.push(accordionItem('Puntos fuertes', bulletList(insights.strengths)));
  if (insights.improvements?.length) sections.push(accordionItem('Mejoras recomendadas', bulletList(insights.improvements)));

  const insightsCard = sections.length > 0 && el('div', { class: 'card' },
    el('h3', { class: 'card__title' }, 'Estructura y calidad en detalle'),
    el('div', { class: 'accordion' }, sections));

  const footer = el('p', { class: 'meta-line' },
    `Analizado ${timeAgo(analysis.analyzed_at)} con ${analysis.llm_model} · `,
    `${analysis.indexed_files} archivos y ${analysis.indexed_chunks} fragmentos indexados para el chat`,
    meta.file_count ? ` · ${numberFormat.format(meta.file_count)} archivos en el repositorio` : '');

  results.replaceChildren(header, stats, summary, breakdown, insightsCard || '', footer);
}

async function analyzeRepo(repoUrl, { force = false, silent = false } = {}) {
  if (state.analyzing) return;
  state.analyzing = true;
  searchSubmit.disabled = true;
  searchInput.value = repoUrl;

  const previous = state.analysis;
  const stopLoading = renderLoading(repoUrl);
  try {
    const analysis = await api.analyze(repoUrl, force);
    state.analysis = analysis;
    localStorage.setItem(LAST_REPO_KEY, analysis.repo_url);
    if (force) state.chats.delete(analysis.repo_url); // el índice del chat ha cambiado
    renderAnalysis(analysis);
    renderChat();
  } catch (error) {
    // Se restaura lo que había en pantalla y, salvo en la carga automática, se muestra el error.
    if (silent) localStorage.removeItem(LAST_REPO_KEY);
    if (previous) renderAnalysis(previous);
    else await renderEmpty();
    if (!silent && error.status !== 401) renderError(error.message);
  } finally {
    stopLoading();
    state.analyzing = false;
    searchSubmit.disabled = false;
  }
}

// ── Panel derecho: chat ─────────────────────────────────────────────────────
function currentChat() {
  const key = state.analysis.repo_url;
  if (!state.chats.has(key)) state.chats.set(key, []);
  return state.chats.get(key);
}

function messageNode({ role, content, sources, error }) {
  if (role === 'user') {
    return el('div', { class: 'msg msg--user' }, el('div', { class: 'msg__bubble' }, content));
  }
  const bubble = el('div', { class: 'msg__bubble' });
  bubble.innerHTML = renderMarkdown(content); // HTML ya escapado dentro de renderMarkdown
  if (sources?.length) {
    bubble.append(el('div', { class: 'msg__sources', title: 'Archivos consultados para responder' },
      sources.slice(0, 5).map((source) => el('span', {}, source.file_path))));
  }
  return el('div', { class: `msg msg--assistant${error ? ' msg--error' : ''}` },
    icon('spark', 'msg__avatar'), bubble);
}

function scrollChatToEnd() {
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function renderChat() {
  const ready = Boolean(state.analysis);
  chatInput.disabled = !ready;
  chatSend.disabled = !ready || state.waitingReply;
  chatInput.placeholder = ready ? 'Pregunta lo que quieras sobre este código…' : 'Analiza un repositorio para empezar';
  $('#chat-repo').textContent = ready ? state.analysis.full_name : 'Sin repositorio';

  if (!ready) {
    chatMessages.replaceChildren(
      el('p', { class: 'chat__placeholder' }, 'Cuando analices un repositorio podrás hacerme preguntas sobre su código.'));
    return;
  }

  const messages = currentChat();
  const welcome = messageNode({
    role: 'assistant',
    content: `He indexado **${state.analysis.full_name}**. Pregúntame sobre su arquitectura, sus archivos o cómo funciona cualquier parte del código.`,
  });
  const suggestions = messages.length === 0 && el('div', { class: 'chat__suggestions' },
    CHAT_SUGGESTIONS.map((text) =>
      el('button', { type: 'button', class: 'chip', onclick: () => sendMessage(text) }, text)));

  chatMessages.replaceChildren(welcome, suggestions || '', ...messages.map(messageNode));
  if (state.waitingReply) chatMessages.append(typingNode());
  scrollChatToEnd();
}

function typingNode() {
  return el('div', { class: 'typing', role: 'status' },
    el('span', { class: 'typing__dots' }, el('i'), el('i'), el('i')), 'Escribiendo…');
}

async function sendMessage(text) {
  const message = text.trim();
  if (!message || !state.analysis || state.waitingReply) return;

  // Se fija el repositorio de esta pregunta por si el usuario cambia de repo mientras espera.
  const repoUrl = state.analysis.repo_url;
  const messages = currentChat();
  const history = messages
    .filter((item) => !item.error)
    .slice(-HISTORY_LIMIT)
    .map(({ role, content }) => ({ role, content }));

  messages.push({ role: 'user', content: message });
  state.waitingReply = true;
  chatInput.value = '';
  renderChat(); // muestra el mensaje y el indicador de "escribiendo…"

  try {
    const { answer, sources } = await api.chat(repoUrl, message, history);
    messages.push({ role: 'assistant', content: answer, sources });
  } catch (error) {
    messages.push({ role: 'assistant', content: error.message, error: true });
  } finally {
    state.waitingReply = false;
    renderChat();
    if (!chatInput.disabled) chatInput.focus();
  }
}

// ── Arranque ────────────────────────────────────────────────────────────────
const authView$ = initAuthView((user) => showDashboard(user));

$('#search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const repoUrl = searchInput.value.trim();
  if (repoUrl) analyzeRepo(repoUrl);
});

$('#chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  sendMessage(chatInput.value);
});

function endSession(message = '') {
  logout();
  resetDashboard();
  showAuth();
  authView$.showMessage(message);
}

$('#logout-btn').addEventListener('click', () => {
  localStorage.removeItem(LAST_REPO_KEY);
  endSession();
});

// Cualquier 401 en una ruta protegida (token caducado o inválido) devuelve al login.
window.addEventListener('reporeviewer:unauthorized', () => {
  if (!dashboardView.hidden) endSession('Tu sesión ha caducado. Inicia sesión de nuevo.');
});

// Protección de rutas: sin un JWT vigente solo se muestra la vista de autenticación.
const session = getSession();
if (session) showDashboard(session);
else showAuth();
