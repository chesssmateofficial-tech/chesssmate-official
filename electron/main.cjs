const { app, BrowserWindow, ipcMain, safeStorage, session } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const BACKEND_ORIGIN = process.env.CHESSMATE_BACKEND_ORIGIN || 'http://127.0.0.1:8000';
const backendUrl = (route) => new URL(route, BACKEND_ORIGIN).href;
const BACKEND_HEALTH_URL = backendUrl('/api/health');
const BACKEND_ANALYZE_URL = backendUrl('/api/analyze');
const BACKEND_GAMES_URL = backendUrl('/api/games');
const BACKEND_SETTINGS_URL = backendUrl('/api/settings');
const BACKEND_COACH_URL = backendUrl('/api/coach');
const BACKEND_AUTH_URL = backendUrl('/api/auth');
const BACKEND_DASHBOARD_URL = backendUrl('/api/dashboard');
const BACKEND_TRAINING_URL = backendUrl('/api/training');
const DEV_RENDERER_ORIGIN = process.env.CHESSMATE_RENDERER_ORIGIN || 'http://127.0.0.1:5173';
const DEV_RENDERER_URL = new URL(DEV_RENDERER_ORIGIN);
let authSessionToken = null;
let authSessionPersistent = false;
const DEV_REACT_REFRESH_PREAMBLE = `import { injectIntoGlobalHook } from "/@react-refresh";
injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {};
window.$RefreshSig$ = () => (type) => type;`;
const DEV_REACT_REFRESH_HASH = crypto.createHash('sha256').update(DEV_REACT_REFRESH_PREAMBLE, 'utf8').digest('base64');
const DEV_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' 'sha256-${DEV_REACT_REFRESH_HASH}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  `connect-src 'self' ${DEV_RENDERER_ORIGIN} ws://${DEV_RENDERER_URL.host}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');
const PRODUCTION_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

function applyContentSecurityPolicy() {
  const productionIndexUrl = pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html')).href;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    let policy = null;
    if (!app.isPackaged && details.url.startsWith(`${DEV_RENDERER_ORIGIN}/`)) {
      policy = DEV_CONTENT_SECURITY_POLICY;
    } else if (app.isPackaged && details.url === productionIndexUrl) {
      policy = PRODUCTION_CONTENT_SECURITY_POLICY;
    }
    if (!policy) {
      callback({ responseHeaders: details.responseHeaders });
      return;
    }

    const responseHeaders = { ...(details.responseHeaders || {}) };
    for (const name of Object.keys(responseHeaders)) {
      if (name.toLowerCase() === 'content-security-policy') delete responseHeaders[name];
    }
    responseHeaders['Content-Security-Policy'] = [policy];
    callback({ responseHeaders });
  });
}

ipcMain.handle('backend:health', async () => {
  try {
    const response = await fetch(BACKEND_HEALTH_URL, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    return { ok: true, ...(await response.json()) };
  } catch {
    return { ok: false, error: 'Start the FastAPI backend to connect.' };
  }
});

ipcMain.handle('backend:analyze-position', async (_event, request) => {
  if (typeof request?.fen !== 'string' || !request.fen.trim()) {
    return { ok: false, error: 'A valid position is required.' };
  }
  const depth = Number.isInteger(request.depth) ? Math.max(1, Math.min(30, request.depth)) : 12;
  try {
    const response = await fetch(BACKEND_ANALYZE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fen: request.fen, depth }),
      signal: AbortSignal.timeout(70_000)
    });
    const data = await response.json();
    if (!response.ok) return { ok: false, error: typeof data.detail === 'string' ? data.detail : `HTTP ${response.status}` };
    return { ok: true, analysis: data };
  } catch {
    return { ok: false, error: 'Could not reach the ChessMate analysis API.' };
  }
});

async function requestBackendJson(url, options = {}, timeoutMs = 15_000) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 204) {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return null;
  }
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : `HTTP ${response.status}`);
  return data;
}

function authSessionFile() {
  return path.join(app.getPath('userData'), 'auth-session.bin');
}

async function removeStoredAuthSession() {
  try { await fs.rm(authSessionFile(), { force: true }); } catch {}
}

async function restoreStoredAuthSession() {
  authSessionToken = null;
  authSessionPersistent = false;
  if (!safeStorage.isEncryptionAvailable()) return;
  try {
    const encrypted = await fs.readFile(authSessionFile());
    const token = safeStorage.decryptString(encrypted);
    if (token && token.length <= 256) {
      authSessionToken = token;
      authSessionPersistent = true;
    }
  } catch {}
}

async function saveAuthSession(response, rememberMe) {
  if (typeof response?.session_token !== 'string' || response.session_token.length < 32 || !response.user) {
    throw new Error('The authentication service returned an invalid session.');
  }
  authSessionToken = response.session_token;
  authSessionPersistent = Boolean(rememberMe);
  await removeStoredAuthSession();
  let rememberPersisted = false;
  if (rememberMe && safeStorage.isEncryptionAvailable()) {
    const file = authSessionFile();
    const tempFile = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tempFile, safeStorage.encryptString(authSessionToken), { mode: 0o600, flag: 'wx' });
      await fs.rename(tempFile, file);
      rememberPersisted = true;
    } catch {
      try { await fs.rm(tempFile, { force: true }); } catch {}
    }
  }
  return { user: response.user, remember_persisted: rememberPersisted };
}

function requireAuthText(value, label, maxLength, minimum = 1) {
  if (typeof value !== 'string' || value.length < minimum || value.length > maxLength) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

async function requestAuthJson(route, { method = 'GET', body, token = null } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${BACKEND_AUTH_URL}${route}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 204) return null;
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(typeof data.detail === 'string' ? data.detail : `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function requireAuthSession() {
  if (!authSessionToken) throw new Error('Sign in to continue.');
  return authSessionToken;
}

const AUTH_IPC_HANDLERS = new Set();
function registerAuthIpc(channel, handler) {
  ipcMain.handle(channel, handler);
  AUTH_IPC_HANDLERS.add(channel);
}

registerAuthIpc('auth:capabilities', async () => ({ protocol: 'chessmate-auth-v2', channels: [...AUTH_IPC_HANDLERS] }));
registerAuthIpc('auth:providers', async () => requestAuthJson('/providers'));
registerAuthIpc('auth:register', async (_event, request) => {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Invalid registration details.');
  const body = {
    full_name: requireAuthText(request.full_name, 'full name', 120),
    email: requireAuthText(request.email, 'email address', 254),
    mobile_e164: request.mobile_e164 == null || request.mobile_e164 === '' ? null : requireAuthText(request.mobile_e164, 'mobile number', 16),
    password: requireAuthText(request.password, 'password', 128, 12),
    confirm_password: requireAuthText(request.confirm_password, 'password confirmation', 128, 12),
    terms_accepted: request.terms_accepted === true,
  };
  return saveAuthSession(await requestAuthJson('/register', { method: 'POST', body }), false);
});
registerAuthIpc('auth:login', async (_event, request) => {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Invalid sign-in details.');
  const body = {
    identifier: requireAuthText(request.identifier ?? request.email, 'email address or phone number', 254),
    password: requireAuthText(request.password, 'password', 128),
    remember_me: request.remember_me === true,
  };
  return saveAuthSession(await requestAuthJson('/login', { method: 'POST', body }), body.remember_me);
});
registerAuthIpc('auth:me', async () => {
  if (!authSessionToken) return null;
  try {
    const response = await requestAuthJson('/me', { token: authSessionToken });
    return response.user;
  } catch (error) {
    if (error.status === 401) {
      authSessionToken = null;
      authSessionPersistent = false;
      await removeStoredAuthSession();
      return null;
    }
    throw error;
  }
});
registerAuthIpc('auth:logout', async () => {
  const token = authSessionToken;
  let serverRevoked = false;
  try {
    if (token) { await requestAuthJson('/logout', { method: 'POST', token }); serverRevoked = true; }
  } catch {}
  authSessionToken = null;
  authSessionPersistent = false;
  await removeStoredAuthSession();
  return { ok: true, server_revoked: serverRevoked };
});
registerAuthIpc('auth:verify-email', async (_event, request) => {
  if (!request || typeof request !== 'object') throw new Error('Invalid verification details.');
  const response = await requestAuthJson('/verify-email', { method: 'POST', body: {
    email: requireAuthText(request.email, 'email address', 254),
    code: requireAuthText(request.code, 'verification code', 6, 6),
  } });
  const session = await saveAuthSession(response, false);
  return { verified: response.verified === true, user: session.user };
});
registerAuthIpc('auth:request-email-otp', async (_event, email) => requestAuthJson('/request-email-otp', {
  method: 'POST', body: { email: requireAuthText(email, 'email address', 254) },
}));
registerAuthIpc('auth:resend-email-verification', async (_event, email) => requestAuthJson('/resend-email-verification', {
  method: 'POST', body: { email: requireAuthText(email, 'email address', 254) },
}));
registerAuthIpc('auth:request-password-reset', async (_event, email) => requestAuthJson('/request-password-reset', {
  method: 'POST', body: { email: requireAuthText(email, 'email address', 254) },
}));
registerAuthIpc('auth:reset-password', async (_event, request) => {
  if (!request || typeof request !== 'object') throw new Error('Invalid password reset details.');
  return requestAuthJson('/reset-password', { method: 'POST', body: {
    token: requireAuthText(request.token, 'reset token', 256, 24),
    new_password: requireAuthText(request.new_password, 'new password', 128, 12),
  } });
});
registerAuthIpc('auth:request-mobile-otp', async (_event, request) => {
  if (!request || typeof request !== 'object' || request.consent_accepted !== true) throw new Error('Confirm WhatsApp OTP opt-in before requesting a code.');
  return requestAuthJson('/request-mobile-otp', { method: 'POST', body: {
    mobile_e164: requireAuthText(request.mobile_e164, 'mobile number', 16, 8), consent_accepted: true,
  } });
});
registerAuthIpc('auth:verify-mobile-otp', async (_event, request) => {
  if (!request || typeof request !== 'object') throw new Error('Invalid mobile verification details.');
  const data = await requestAuthJson('/verify-mobile-otp', { method: 'POST', body: {
    mobile_e164: requireAuthText(request.mobile_e164, 'mobile number', 16, 8),
    code: requireAuthText(request.code, 'verification code', 6, 6),
    remember_me: request.remember_me === true,
  } });
  return saveAuthSession(data, request.remember_me === true);
});
registerAuthIpc('auth:update-profile', async (_event, request) => {
  if (!request || typeof request !== 'object') throw new Error('Invalid profile details.');
  return requestAuthJson('/me', { method: 'PATCH', token: requireAuthSession(), body: {
    full_name: requireAuthText(request.full_name, 'full name', 120),
    mobile_e164: request.mobile_e164 == null || request.mobile_e164 === '' ? null : requireAuthText(request.mobile_e164, 'mobile number', 16),
  } });
});
registerAuthIpc('auth:change-password', async (_event, request) => {
  if (!request || typeof request !== 'object') throw new Error('Invalid password change details.');
  const rememberMe = authSessionPersistent;
  const response = await requestAuthJson('/change-password', { method: 'POST', token: requireAuthSession(), body: {
    current_password: requireAuthText(request.current_password, 'current password', 128),
    new_password: requireAuthText(request.new_password, 'new password', 128, 12),
  } });
  return saveAuthSession(response, rememberMe);
});
const REQUIRED_AUTH_IPC_HANDLERS = [
  'auth:capabilities', 'auth:providers', 'auth:register', 'auth:login', 'auth:me', 'auth:logout',
  'auth:verify-email', 'auth:request-email-otp', 'auth:resend-email-verification',
  'auth:request-password-reset', 'auth:reset-password', 'auth:request-mobile-otp',
  'auth:verify-mobile-otp', 'auth:update-profile', 'auth:change-password',
];
if (REQUIRED_AUTH_IPC_HANDLERS.some((channel) => !AUTH_IPC_HANDLERS.has(channel))) {
  throw new Error('ChessMate failed to register a required authentication IPC handler.');
}
console.info(`[ChessMate] Registered ${AUTH_IPC_HANDLERS.size} authentication IPC handlers.`);

ipcMain.handle('games:list', async () => requestBackendJson(BACKEND_GAMES_URL));
ipcMain.handle('games:load', async (_event, gameId) => {
  if (typeof gameId !== 'string' || !gameId) throw new Error('Invalid game ID.');
  return requestBackendJson(`${BACKEND_GAMES_URL}/${encodeURIComponent(gameId)}`);
});
ipcMain.handle('games:save', async (_event, request) => {
  if (!request || typeof request !== 'object' || typeof request.pgn !== 'string' || typeof request.current_fen !== 'string') {
    throw new Error('Invalid saved game data.');
  }
  const id = typeof request.id === 'string' ? request.id : null;
  const body = { name: String(request.name || 'Untitled game').trim(), pgn: request.pgn, current_fen: request.current_fen, cursor: request.cursor, analysis: request.analysis ?? undefined };
  return requestBackendJson(id ? `${BACKEND_GAMES_URL}/${encodeURIComponent(id)}` : BACKEND_GAMES_URL, {
    method: id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
});
ipcMain.handle('games:rename', async (_event, gameId, name) => {
  if (typeof gameId !== 'string' || typeof name !== 'string' || !name.trim()) throw new Error('A game name is required.');
  return requestBackendJson(`${BACKEND_GAMES_URL}/${encodeURIComponent(gameId)}/name`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name.trim() })
  });
});
ipcMain.handle('games:delete', async (_event, gameId) => {
  if (typeof gameId !== 'string' || !gameId) throw new Error('Invalid game ID.');
  return requestBackendJson(`${BACKEND_GAMES_URL}/${encodeURIComponent(gameId)}`, { method: 'DELETE' });
});
ipcMain.handle('settings:get', async () => requestBackendJson(BACKEND_SETTINGS_URL));
ipcMain.handle('settings:save', async (_event, settings) => {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid settings.');
  return requestBackendJson(BACKEND_SETTINGS_URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings }) });
});
ipcMain.handle('coach:status', async () => requestBackendJson(`${BACKEND_COACH_URL}/status`));
ipcMain.handle('coach:explain', async (_event, request) => {
  if (!request || typeof request !== 'object') throw new Error('Invalid coach request.');
  return requestBackendJson(`${BACKEND_COACH_URL}/explain`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) }, 190_000);
});
ipcMain.handle('dashboard:get', async (_event, filters = {}) => {
  const query = new URLSearchParams();
  for (const key of ['side', 'outcome', 'date_from', 'date_to']) {
    if (typeof filters[key] === 'string' && filters[key]) query.set(key, filters[key]);
  }
  return requestBackendJson(`${BACKEND_DASHBOARD_URL}?${query.toString()}`);
});
ipcMain.handle('training:get', async () => requestBackendJson(BACKEND_TRAINING_URL));
ipcMain.handle('training:refresh', async () => requestBackendJson(`${BACKEND_TRAINING_URL}/recommendations/refresh`, { method: 'POST' }));
ipcMain.handle('training:recommendation-status', async (_event, recommendationId, status) => {
  if (typeof recommendationId !== 'string' || !['new', 'in_progress', 'completed'].includes(status)) throw new Error('Invalid recommendation status.');
  return requestBackendJson(`${BACKEND_TRAINING_URL}/recommendations/${encodeURIComponent(recommendationId)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status })
  });
});
ipcMain.handle('training:attempt', async (_event, request) => {
  if (!request || typeof request !== 'object') throw new Error('Invalid training attempt.');
  return requestBackendJson(`${BACKEND_TRAINING_URL}/attempts`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request)
  });
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 760, minHeight: 560,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.webContents.on('did-finish-load', () => console.log(`Renderer loaded: ${win.webContents.getURL()}`));
  win.webContents.on('did-finish-load', async () => {
    try {
      const mountState = await win.webContents.executeJavaScript(`(() => {
        const root = document.getElementById('root');
        return {
          title: document.title,
          rootFound: Boolean(root),
          rootChildCount: root?.childElementCount ?? 0,
          appMounted: Boolean(root?.querySelector('.app-shell'))
        };
      })()`);
      console.log(`Renderer mount state: ${JSON.stringify(mountState)}`);
    } catch (error) {
      console.error('Could not inspect the renderer mount state:', error);
    }
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame) console.error(`Renderer load failed (${errorCode}): ${errorDescription} — ${validatedURL}`);
  });
  win.webContents.on('console-message', (_event, details) => {
    if (details.level >= 2) {
      console.error(`Renderer console error (${details.sourceId}:${details.lineNumber}): ${details.message}`);
    }
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error(`Renderer process exited (${details.reason}, code ${details.exitCode}).`);
  });
  if (app.isPackaged) win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  else win.loadURL(DEV_RENDERER_ORIGIN).catch((error) => console.error('Could not load the Vite renderer:', error));
}

app.whenReady().then(async () => {
  await restoreStoredAuthSession();
  applyContentSecurityPolicy();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}).catch((error) => {
  console.error('ChessMate failed to initialize Electron:', error);
  app.exit(1);
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
