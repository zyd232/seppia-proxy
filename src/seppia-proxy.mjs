#!/usr/bin/env node
/**
 * seppia-proxy — single-port front for a `seppia serve` instance.
 *
 * Zero dependencies (Node >= 18). Parameterised entirely via a JSON config,
 * so others can drop the file in on any machine:
 *
 *   node seppia-proxy.mjs --config /path/to/seppia-proxy.json
 *
 * Semantics (built for LLM-Unload style ComfyUI nodes + OpenAI clients):
 *   - Listens on listenPort (default 8080, the "engine slot").
 *   - Spawns the seppia engine on an internal port (backendPort, default
 *     18080) on first use; every non-unload request waits for /health.
 *   - POST /models/unload, /v1/models/unload or /sleep  -> kills the engine
 *     (child + engine-name sweep, so a manually-started instance is released
 *     too), waits until the internal port stops answering, returns 200.
 *   - While "gracefully unloaded" (default 30 s), GET /v1/models returns an
 *     empty list (lets unload-confirmation pollers see release immediately),
 *     other requests get 503; after the grace window the next request
 *     auto-respawns the engine.
 *   - Everything else (SSE streaming included) is passed through byte-for-byte.
 *   - Direct mode (manual `seppia-start.bat` on the slot port) and proxy mode
 *     are mutually exclusive: stop one before starting the other.
 */

import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ----------------------------- config -----------------------------
function loadConfig() {
  const flag = process.argv.find((a) => a.startsWith('--config='));
  const p = flag
    ? flag.slice('--config='.length)
    : process.env.SEPPIA_PROXY_CONFIG || path.join(__dirname, '..', 'seppia-proxy.json');
  if (!existsSync(p)) {
    console.error(`[seppia-proxy] config not found: ${p}`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(p, 'utf8'));
}
const cfg = loadConfig();

const LISTEN_HOST = cfg.listenHost ?? '0.0.0.0';
const LISTEN_PORT = Number(cfg.listenPort ?? 8080);
const BACKEND_PORT = Number(cfg.backendPort ?? 18080);
const GRACE_MS = Number(cfg.unloadedGraceMs ?? 0);
const HEALTH_TIMEOUT_MS = Number(cfg.healthTimeoutMs ?? 120000);
const SEPIA_EXE = cfg.seppiaExe ?? 'seppia.exe';
const SERVE_ARGS = Array.isArray(cfg.serveArgs) ? cfg.serveArgs : [];

// Offline model announcement: derived from the serveArgs already in the
// config (--model-id / --ctx / --vision), so a killed or not-yet-started
// engine can still answer GET /v1/models with its real model entry instead
// of an empty list. No extra config needed.
function findArg(flag) {
  const i = SERVE_ARGS.indexOf(flag);
  return i >= 0 && i + 1 < SERVE_ARGS.length ? String(SERVE_ARGS[i + 1]) : null;
}
const OFFLINE_MODELS = (() => {
  const id = findArg('--model-id');
  if (!id) return [];
  const ctx = Number(findArg('--ctx'));
  const entry = {
    id,
    object: 'model',
    created: Math.floor(Date.now() / 1000),
    owned_by: 'seppia',
  };
  if (Number.isFinite(ctx) && ctx > 0) entry.max_model_len = ctx;
  if (SERVE_ARGS.includes('--vision')) entry.input_modalities = ['text', 'image'];
  return [entry];
})();

// Paths that are polled continuously by the seppia web UI and by health
// checks; logging them produces nothing but noise. Any status on these paths
// is silent; every other request (including 4xx/5xx) is logged.
const QUIET_PATHS = new Set(
  (Array.isArray(cfg.quietPaths) ? cfg.quietPaths : ['/health', '/v1/stats', '/v1/models'])
    .map((p) => String(p).split('?')[0].toLowerCase())
);

// Log file: <project root>/logs/proxy.log by default. Override with the
// "logFile" config key (relative to the project root).
const LOG_FILE = cfg.logFile
  ? path.resolve(path.join(__dirname, '..'), cfg.logFile)
  : path.join(__dirname, '..', 'logs', 'proxy.log');
try {
  mkdirSync(path.dirname(LOG_FILE), { recursive: true });
} catch {}

const log = (...a) => {
  const line = [new Date().toISOString(), ...a].join(' ');
  console.error(line);
  try {
    appendFileSync(LOG_FILE, line + '\n');
  } catch {}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backendBase = () => `http://127.0.0.1:${BACKEND_PORT}`;

// ----------------------------- state ------------------------------
let child = null; // spawned engine process (when the proxy owns it)
let stayDownUntil = 0; // epoch ms: pretend-still-unloaded window
let starting = null; // in-flight startup promise

function engineArgs() {
  return SERVE_ARGS.map((a) =>
    typeof a === 'string' && a === '{port}' ? String(BACKEND_PORT) : a
  );
}

async function probeHealthy(timeoutMs = 1500) {
  try {
    const r = await fetch(backendBase() + '/health', {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return r.status === 200;
  } catch {
    return false;
  }
}

async function startEngine() {
  if (!existsSync(SEPIA_EXE)) {
    log('seppia exe not found:', SEPIA_EXE);
    return false;
  }
  log('spawning seppia (internal port', BACKEND_PORT + ')');
  child = spawn(SEPIA_EXE, engineArgs(), {
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('exit', (code) => {
    log('seppia exited with code', code);
    child = null;
  });
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(500);
    if (await probeHealthy()) {
      log('seppia is healthy');
      return true;
    }
    if (child && child.exitCode !== null) {
      log('seppia died during startup, code', child.exitCode);
      return false;
    }
  }
  log('seppia did not become healthy within', HEALTH_TIMEOUT_MS, 'ms');
  return false;
}

async function ensureEngine() {
  if (await probeHealthy()) return true;
  if (Date.now() < stayDownUntil) return false;
  if (!starting) {
    starting = startEngine().finally(() => {
      starting = null;
    });
  }
  return starting;
}

async function unloadEngine() {
  let viaChild = false;
  if (child) {
    try {
      child.kill();
      viaChild = true;
    } catch {}
  }
  // Sweep by image name too: covers engines started outside the proxy
  // (e.g. a manual seppia-start.bat) — same effect as taskkill /F /IM.
  try {
    if (process.platform === 'win32') {
      await new Promise((res) => {
        const p = spawn('taskkill', ['/F', '/IM', path.basename(SEPIA_EXE)], {
          stdio: 'ignore',
        });
        p.on('exit', res);
      });
    } else {
      const name = path.basename(SEPIA_EXE);
      await new Promise((res) => {
        const p = spawn('pkill', ['-f', name], { stdio: 'ignore' });
        p.on('exit', res);
      });
    }
  } catch {}
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    if (!(await probeHealthy())) break;
  }
  stayDownUntil = Date.now() + GRACE_MS;
  log('engine unloaded; grace window', GRACE_MS, 'ms until auto-respawn');
  return { status: 'unloaded', viaChild };
}

// --------------------------- forwarding ---------------------------
// Returns null when the client disconnected before the whole body arrived
// (Node reports that as a plain "aborted" error during async iteration).
async function readBody(req) {
  const chunks = [];
  try {
    for await (const c of req) chunks.push(c);
  } catch (e) {
    if (e && (e.code === 'ECONNRESET' || e.message === 'aborted')) return null;
    throw e;
  }
  return Buffer.concat(chunks);
}

async function forward(req, res) {
  const body = await readBody(req);
  if (body === null) {
    // client gone; nothing to forward and nobody to answer
    res.destroy?.();
    return;
  }
  const headers = { ...req.headers };
  headers.host = `127.0.0.1:${BACKEND_PORT}`;
  // Optional server-side key injection: when the config carries "apiKey" and
  // the client did not send an Authorization/x-api-key header, add one so a
  // key-protected backend still accepts keyless LAN clients.
  if (cfg.apiKey && !headers.authorization && !headers['x-api-key']) {
    headers.authorization = 'Bearer ' + cfg.apiKey;
  }
  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: BACKEND_PORT,
      method: req.method,
      path: req.url,
      headers,
    },
    (up) => {
      const pathOnly = (req.url || '').split('?')[0].toLowerCase();
      if (!QUIET_PATHS.has(pathOnly)) log(req.method, req.url, '->', up.statusCode);
      // HTML pages must never be cached: engines swapping behind the same
      // port (llama.cpp -> seppia) otherwise leave a stale UI in the browser.
      const hdrs = { ...up.headers };
      if (hdrs['content-type'] && /^text\/html/i.test(hdrs['content-type'])) {
        hdrs['cache-control'] = 'no-store';
        hdrs['pragma'] = 'no-cache';
        delete hdrs['etag'];
        delete hdrs['last-modified'];
        delete hdrs['expires'];
      }
      res.writeHead(up.statusCode, hdrs);
      up.pipe(res);
    }
  );
  upstream.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
    }
    res.end(
      JSON.stringify({ error: { message: 'backend unreachable: ' + e.message, code: 502 } })
    );
  });
  upstream.end(body);
}

// ---------------------------- server ------------------------------
const server = http.createServer(async (req, res) => {
 try {
  const url = (req.url || '').split('?')[0];

  // unload / stop signals (llama.cpp adapter + auto-fallback candidates)
  if (
    req.method === 'POST' &&
    (url === '/models/unload' ||
      url === '/v1/models/unload' ||
      url === '/sleep' ||
      url === '/api/generate')
  ) {
    const r = await unloadEngine();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r));
    return;
  }

  // engine-down short-circuit: read-only polls (the seppia web UI probes
  // /health and /v1/stats every ~0.5 s) must never auto-respawn the engine —
  // only real (POST) requests may. Otherwise an open browser tab would keep
  // waking the model right after an unload.
  if (!(await probeHealthy())) {
    const pathOnly = (req.url || '').split('?')[0].toLowerCase();
    if (pathOnly === '/v1/models') {
      // During the unload grace window the empty list is the unload-
      // confirmation signal; once it lapses (or the engine was simply
      // killed / never started), announce the configured model instead.
      const data = Date.now() < stayDownUntil ? [] : OFFLINE_MODELS;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data }));
      return;
    }
    if (req.method === 'GET') {
      if (!QUIET_PATHS.has(pathOnly)) log(req.method, req.url, '-> 503 (engine stopped, no respawn)');
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'engine stopped; non-POST requests do not respawn it', code: 503 } })
      );
      return;
    }
  }

  const ok = await ensureEngine();
  if (!ok) {
    const pathOnly = (req.url || '').split('?')[0].toLowerCase();
    if (!QUIET_PATHS.has(pathOnly)) log(req.method, req.url, '-> 503 (engine not ready)');
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: 'seppia not ready (gracefully unloaded or starting)',
          code: 503,
        },
      })
    );
    return;
  }
  await forward(req, res);
 } catch (e) {
  // A client that disconnects mid-request must never take the proxy down.
  if (e && (e.code === 'ECONNRESET' || e.message === 'aborted')) {
    try { res.destroy(); } catch {}
    return;
  }
  log('[error] request failed:', e && e.message ? e.message : String(e));
  try {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'proxy error', code: 500 } }));
    } else {
      res.destroy();
    }
  } catch {}
 }
});

server.keepAliveTimeout = 5000;
server.headersTimeout = 10000;

server.on('error', (e) => {
  log('server error:', e.message, '(direct mode may be using the slot port)');
  process.exit(1);
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  log(
    `proxy listening on ${LISTEN_HOST}:${LISTEN_PORT} -> engine 127.0.0.1:${BACKEND_PORT}`
  );
  log('quiet paths (not logged):', [...QUIET_PATHS].join(', '));
});

process.on('SIGINT', () => {
  if (child) child.kill();
  process.exit(0);
});
process.on('SIGTERM', () => {
  if (child) child.kill();
  process.exit(0);
});
// Last-resort guards: log instead of dying. The proxy is a long-running
// service in front of the engine; a stray rejection must not kill it.
process.on('uncaughtException', (e) => {
  log('[fatal] uncaught exception:', e && e.stack ? e.stack : String(e));
});
process.on('unhandledRejection', (e) => {
  log('[fatal] unhandled rejection:', e && e.stack ? e.stack : String(e));
});
