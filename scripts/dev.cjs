const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const rendererPortStart = 5173;
const rendererPortEnd = 5192;
const apiPortStart = 8000;
const apiPortEnd = 8019;
const viteCli = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const python = path.join(root, 'backend', '.venv', 'Scripts', 'python.exe');
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const children = [];

let requestedSignal = null;
let resolveSignal;
const signalRequested = new Promise((resolve) => { resolveSignal = resolve; });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    requestedSignal = signal;
    resolveSignal(signal);
  });
}

function log(message) {
  process.stdout.write(`[ChessMate] ${message}\n`);
}

function startOwnedProcess(label, command, args, windowsHide = true, extraEnv = {}) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit',
    windowsHide,
  });
  const entry = { label, child, spawnError: null };
  children.push(entry);

  child.on('error', (error) => {
    entry.spawnError = error;
    log(`${label} could not start: ${error.message}`);
  });
  child.on('exit', (code, signal) => {
    entry.exitCode = code;
    entry.exitSignal = signal;
    log(`${label} exited (code ${code ?? 'unknown'}, signal ${signal ?? 'none'}).`);
  });
  entry.closePromise = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      entry.closed = true;
      if (entry.exitCode === undefined) entry.exitCode = code;
      if (entry.exitSignal === undefined) entry.exitSignal = signal;
      resolve(entry.exitCode);
    });
  });

  log(`Started ${label} (PID ${child.pid ?? 'pending'}).`);
  return entry;
}

function canBindLoopbackPort(port) {
  const net = require('node:net');
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.close((error) => resolve(!error));
    });
  });
}

async function findServiceUrl(label, portStart, portEnd, route, validate) {
  for (let port = portStart; port <= portEnd; port += 1) {
    const url = `http://127.0.0.1:${port}${route}`;
    const current = await getServiceState(url, validate);
    if (current.ready) {
      log(`Found an already-running ${label} at ${url}.`);
      return { url, port, alreadyReady: true };
    }
    if (current.reachable) {
      log(`${label} port ${port} serves an unexpected response; leaving it untouched.`);
      continue;
    }
    if (await canBindLoopbackPort(port)) return { url, port, alreadyReady: false };
    log(`${label} port ${port} is occupied but did not expose a usable service; leaving it untouched.`);
  }
  throw new Error(`No usable ${label} port found between ${portStart} and ${portEnd}.`);
}

async function getServiceState(url, validate) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1200) });
    const text = await response.text();
    return {
      reachable: true,
      ready: response.ok && validate(response, text),
      status: response.status,
      text,
    };
  } catch (error) {
    return { reachable: false, ready: false, error: error.message };
  }
}

async function getBackendState(origin) {
  const checks = [
    {
      name: 'health',
      path: '/api/health',
      validate: (data) => data?.status === 'ok' && data?.service === 'chessmate-api',
    },
    {
      name: 'dashboard',
      path: '/api/dashboard?side=white&outcome=all',
      validate: (data) => typeof data?.total_games_analyzed === 'number'
        && data.classification_counts && typeof data.classification_counts === 'object'
        && Array.isArray(data.common_weaknesses)
        && Array.isArray(data.recent_performance)
        && Array.isArray(data.improvement_by_month),
    },
    {
      name: 'training',
      path: '/api/training',
      validate: (data) => Array.isArray(data?.mistakes)
        && Array.isArray(data.recommendations)
        && data.progress && typeof data.progress === 'object' && !Array.isArray(data.progress),
    },
    {
      name: 'auth providers',
      path: '/api/auth/providers',
      validate: (data) => data?.local_password?.available === true
        && ['google', 'facebook', 'email', 'whatsapp', 'sms'].every((provider) => typeof data?.[provider]?.status === 'string'),
    },
    {
      name: 'auth routes',
      path: '/openapi.json',
      validate: (data) => {
        const paths = data?.paths || {};
        return [
          ['/api/auth/register', 'post'], ['/api/auth/login', 'post'], ['/api/auth/request-email-otp', 'post'],
          ['/api/auth/logout', 'post'], ['/api/auth/me', 'get'],
          ['/api/auth/verify-email', 'post'], ['/api/auth/resend-email-verification', 'post'],
          ['/api/auth/request-password-reset', 'post'], ['/api/auth/reset-password', 'post'],
          ['/api/auth/request-mobile-otp', 'post'], ['/api/auth/verify-mobile-otp', 'post'],
        ].every(([route, method]) => Boolean(paths[route]?.[method]));
      },
    },
  ];

  const results = await Promise.all(checks.map(async (check) => {
    try {
      const response = await fetch(new URL(check.path, origin), { signal: AbortSignal.timeout(1500) });
      const text = await response.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        // A non-JSON response is still useful evidence that a service owns this port.
      }
      return {
        name: check.name,
        reachable: true,
        status: response.status,
        compatible: response.status === 200 && check.validate(data),
      };
    } catch (error) {
      return { name: check.name, reachable: false, compatible: false, error: error.message };
    }
  }));

  return {
    reachable: results.some((result) => result.reachable),
    ready: results.every((result) => result.compatible),
    checks: results,
  };
}

function describeBackendState(state) {
  return state.checks.map((check) => (
    check.reachable
      ? `${check.name}=HTTP ${check.status}${check.compatible ? ' (compatible)' : ' (incompatible)'}`
      : `${check.name}=unavailable (${check.error})`
  )).join(', ');
}

async function findBackendOrigin(portStart, portEnd) {
  for (let port = portStart; port <= portEnd; port += 1) {
    const origin = `http://127.0.0.1:${port}`;
    const current = await getBackendState(origin);
    if (current.ready) {
      log(`Found a compatible existing FastAPI backend at ${origin}.`);
      return { origin, port, alreadyReady: true };
    }
    if (current.reachable) {
      log(`FastAPI port ${port} has an incompatible API (${describeBackendState(current)}); leaving it untouched.`);
      if (await canBindLoopbackPort(port)) return { origin, port, alreadyReady: false };
      log(`FastAPI port ${port} is occupied by the incompatible service; leaving it untouched.`);
      continue;
    }
    if (await canBindLoopbackPort(port)) return { origin, port, alreadyReady: false };
    log(`FastAPI port ${port} is occupied but did not expose a usable service; leaving it untouched.`);
  }
  throw new Error(`No compatible FastAPI backend or free port found between ${portStart} and ${portEnd}. Existing services were left untouched.`);
}

async function waitForBackend(origin, childEntry, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    if (requestedSignal) throw new Error(`Startup interrupted by ${requestedSignal}.`);
    if (childEntry?.spawnError) throw new Error(`FastAPI backend failed to start: ${childEntry.spawnError.message}`);
    if (childEntry?.child.exitCode !== null && childEntry?.child.exitCode !== undefined) {
      throw new Error(`FastAPI backend exited before application readiness passed (code ${childEntry.child.exitCode}).`);
    }

    lastState = await getBackendState(origin);
    if (lastState.ready) {
      log(`FastAPI backend is application-ready at ${origin} (health, dashboard, training and auth checks passed).`);
      return;
    }
    if (lastState.reachable) {
      throw new Error(`FastAPI backend responded at ${origin} but failed application readiness: ${describeBackendState(lastState)}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`FastAPI backend did not pass application readiness within ${timeoutMs} ms. Last check: ${describeBackendState(lastState)}.`);
}

async function ensureBackendService(origin, port) {
  const current = await getBackendState(origin);
  if (current.ready) {
    log(`Using the compatible existing FastAPI backend at ${origin}; it will not be stopped by this launcher.`);
    return null;
  }
  if (current.reachable) {
    throw new Error(`FastAPI responded at ${origin}, but its API is incompatible (${describeBackendState(current)}). Refusing to start a duplicate on the occupied port.`);
  }

  const entry = startOwnedProcess(
    'FastAPI backend',
    python,
    ['-m', 'uvicorn', 'app.main:app', '--app-dir', 'backend', '--host', '127.0.0.1', '--port', String(port), '--env-file', 'backend/.env'],
  );
  await waitForBackend(origin, entry);
  return entry;
}

async function waitForService(label, url, validate, childEntry, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    if (requestedSignal) throw new Error(`Startup interrupted by ${requestedSignal}.`);
    if (childEntry?.spawnError) throw new Error(`${label} failed to start: ${childEntry.spawnError.message}`);
    if (childEntry?.child.exitCode !== null && childEntry?.child.exitCode !== undefined) {
      throw new Error(`${label} exited before its health check passed (code ${childEntry.child.exitCode}).`);
    }

    lastState = await getServiceState(url, validate);
    if (lastState.ready) {
      log(`${label} is ready at ${url} (HTTP ${lastState.status}).`);
      return;
    }
    if (lastState.reachable && !lastState.ready) {
      throw new Error(`${label} responded at ${url} but failed its health check (HTTP ${lastState.status}).`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} did not become ready within ${timeoutMs} ms. Last check: ${lastState?.error || 'no response'}`);
}

async function ensureService(label, url, validate, command, args, extraEnv = {}) {
  const current = await getServiceState(url, validate);
  if (current.ready) {
    log(`Using the already-running ${label} at ${url} (HTTP ${current.status}); it will not be stopped by this launcher.`);
    return null;
  }
  if (current.reachable) {
    throw new Error(`${label} is already responding at ${url}, but returned an unexpected response (HTTP ${current.status}). Refusing to start a duplicate.`);
  }

  const entry = startOwnedProcess(label, command, args, true, extraEnv);
  await waitForService(label, url, validate, entry);
  return entry;
}

function waitForExit(child) {
  const entry = children.find((item) => item.child === child);
  if (entry?.closed) return Promise.resolve(entry.exitCode);
  return entry?.closePromise || Promise.resolve(child.exitCode);
}

function killProcessTree(pid) {
  if (!pid || process.platform !== 'win32') return Promise.resolve('not applicable');
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return new Promise((resolve) => {
    let settled = false;
    const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killer.kill();
      resolve('taskkill timed out');
    }, 3000);
    killer.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(`taskkill failed: ${error.message}`);
    });
    killer.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code === 0 ? 'taskkill completed' : `taskkill exited with code ${code}`);
    });
  });
}

async function stopOwnedChildren() {
  for (const entry of [...children].reverse()) {
    const { child, label } = entry;
    if (entry.closed || entry.exitCode !== undefined || entry.exitSignal !== undefined || entry.spawnError) continue;
    log(`Stopping owned ${label} process tree (PID ${child.pid}).`);
    if (process.platform !== 'win32') {
      child.kill('SIGTERM');
      const closed = await Promise.race([waitForExit(child).then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 2000))]);
      if (!closed) log(`Could not confirm ${label} shutdown within 2 seconds.`);
      continue;
    }

    child.kill();
    let closed = await Promise.race([waitForExit(child).then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 1500))]);
    if (!closed) {
      const result = await killProcessTree(child.pid);
      log(`${label} process-tree cleanup: ${result}.`);
      closed = await Promise.race([waitForExit(child).then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 1500))]);
    }
    if (!closed) log(`Could not confirm ${label} shutdown; PID ${child.pid} may still be running.`);
  }
}

async function run() {
  if (process.platform !== 'win32') throw new Error('The ChessMate development supervisor currently expects Windows 11.');
  for (const [label, filePath] of [['Vite CLI', viteCli], ['FastAPI virtual environment', python], ['Electron executable', electron]]) {
    const fs = require('node:fs');
    if (!fs.existsSync(filePath)) throw new Error(`${label} is missing: ${filePath}`);
  }

  const rendererTarget = await findServiceUrl(
    'Vite renderer', rendererPortStart, rendererPortEnd, '/',
    (_response, body) => body.includes('<title>ChessMate</title>'),
  );
  const rendererUrl = `http://127.0.0.1:${rendererTarget.port}/`;
  const viteEntry = await ensureService(
    'Vite renderer',
    rendererUrl,
    (_response, body) => body.includes('<title>ChessMate</title>'),
    process.execPath,
    [viteCli, '--host', '127.0.0.1', '--port', new URL(rendererUrl).port, '--strictPort'],
  );
  const apiTarget = await findBackendOrigin(apiPortStart, apiPortEnd);
  const apiOrigin = apiTarget.origin;
  const apiEntry = await ensureBackendService(apiOrigin, apiTarget.port);

  if (requestedSignal) return requestedSignal === 'SIGINT' ? 130 : 143;
  log(`Vite and FastAPI passed readiness checks. Launching Electron with renderer ${rendererUrl.replace(/\/$/, '')} and backend ${apiOrigin}.`);
  const electronEntry = startOwnedProcess('Electron', electron, ['.'], false, {
    CHESSMATE_RENDERER_ORIGIN: rendererUrl.replace(/\/$/, ''),
    CHESSMATE_BACKEND_ORIGIN: apiOrigin,
  });
  const exitCode = await Promise.race([electronEntry.closePromise, signalRequested.then(() => 130)]);
  if (requestedSignal) return requestedSignal === 'SIGINT' ? 130 : 143;
  log(`Electron closed with code ${exitCode}. Shutting down services started by this launcher.`);
  return exitCode === 0 ? 0 : 1;
}

run()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`[ChessMate] Startup failed: ${error.stack || error.message}\n`);
    process.exitCode = requestedSignal === 'SIGINT' ? 130 : requestedSignal === 'SIGTERM' ? 143 : 1;
  })
  .finally(async () => {
    await stopOwnedChildren();
    if (process.exitCode === undefined) process.exitCode = 0;
  });
