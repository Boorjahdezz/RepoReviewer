/**
 * Sesión del usuario (JWT en localStorage) y vista de Login/Registro.
 */
import { api, tokenStore } from './api.js';

/** Decodifica el payload de un JWT (sin verificar la firma: eso lo hace el backend). */
function decodeToken(token) {
  try {
    const base64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** Devuelve { id, email } si hay un token guardado y no ha caducado; si no, null. */
export function getSession() {
  const token = tokenStore.get();
  if (!token) return null;

  const payload = decodeToken(token);
  if (!payload || (payload.exp && payload.exp * 1000 <= Date.now())) {
    tokenStore.clear();
    return null;
  }
  return { id: payload.sub, email: payload.email };
}

export function logout() {
  tokenStore.clear();
}

const MODES = {
  login: {
    title: 'Bienvenido de nuevo',
    subtitle: 'Accede para analizar repositorios.',
    submit: 'Entrar',
    autocomplete: 'current-password',
    action: api.login,
  },
  register: {
    title: 'Crea tu cuenta',
    subtitle: 'Solo necesitas un email y una contraseña.',
    submit: 'Crear cuenta',
    autocomplete: 'new-password',
    action: api.register,
  },
};

/**
 * Conecta el formulario de autenticación.
 * @param {(user: {id: number, email: string}) => void} onAuthenticated
 * @returns {{ showMessage: (text: string) => void }}
 */
export function initAuthView(onAuthenticated) {
  const form = document.querySelector('#auth-form');
  const emailInput = document.querySelector('#auth-email');
  const passwordInput = document.querySelector('#auth-password');
  const submitButton = document.querySelector('#auth-submit');
  const errorBox = document.querySelector('#auth-error');
  const tabs = [...form.querySelectorAll('.tabs__tab')];
  let mode = 'login';

  function showMessage(text) {
    errorBox.textContent = text;
    errorBox.hidden = !text;
  }

  function setMode(next) {
    mode = next;
    const config = MODES[mode];
    tabs.forEach((tab) => tab.classList.toggle('is-active', tab.dataset.mode === mode));
    document.querySelector('#auth-title').textContent = config.title;
    document.querySelector('#auth-subtitle').textContent = config.subtitle;
    submitButton.textContent = config.submit;
    passwordInput.autocomplete = config.autocomplete;
    showMessage('');
  }

  tabs.forEach((tab) => tab.addEventListener('click', () => setMode(tab.dataset.mode)));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const email = emailInput.value.trim();
    const password = passwordInput.value;

    if (!email || !password) return showMessage('Introduce tu email y tu contraseña.');
    if (mode === 'register' && password.length < 8) {
      return showMessage('La contraseña debe tener al menos 8 caracteres.');
    }

    submitButton.disabled = true;
    showMessage('');
    try {
      const { token, user } = await MODES[mode].action(email, password);
      tokenStore.set(token);
      form.reset();
      onAuthenticated(user);
    } catch (error) {
      showMessage(error.message);
    } finally {
      submitButton.disabled = false;
    }
  });

  return { showMessage };
}
