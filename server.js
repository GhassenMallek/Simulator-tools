#!/usr/bin/env node
// Simulator Tools: a small local web app that drives the iOS Simulator
// through `xcrun simctl`. No dependencies: run `npm start` (or `node server.js`).
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { createRelay, NETWORK_MODES } = require('./lib/relay');

const PORT = Number(process.env.PORT) || 4747;
const RELAY_PORT = Number(process.env.RELAY_PORT) || PORT + 1;
const HOST = '127.0.0.1';
const APP_URL = `http://${HOST}:${PORT}`;
const PUBLIC_DIR = path.join(__dirname, 'public');
// Where photos, screenshots and state live. Run from source, that's this
// folder; the Mac app sets it to ~/Library/Application Support/Simulator Tools
// because an app bundle must not change.
const DATA_DIR = process.env.SIMTOOLS_DATA_DIR || __dirname;
const CAPTURES_DIR = path.join(DATA_DIR, 'captures');
const STATE_DIR = path.join(DATA_DIR, '.state');
const SHIM_SOURCE = path.join(__dirname, 'shim', 'netshim.c');
// Prebuilt copy shipped inside the Mac app (in a source checkout it's the same file as SHIM_LIB).
const SHIM_BUNDLED = path.join(__dirname, 'build', 'netshim.dylib');
// The copy simulators load. It lives in DATA_DIR so its path stays valid
// even if the app is moved or was started from a read-only location.
const SHIM_LIB = path.join(DATA_DIR, 'build', 'netshim.dylib');
// Left behind by the first version, which changed the whole Mac's network.
const OLD_MAC_STATE_FILE = path.join(DATA_DIR, '.network-state.json');
const UNDO_MAC_SCRIPT = path.join(__dirname, 'scripts', 'undo-mac-network.sh');
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

// Only answer to our own address, and only accept writes from our own page.
// This stops other websites (or DNS rebinding) from driving the simulator.
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map((h) => `http://${h}`));

fs.mkdirSync(CAPTURES_DIR, { recursive: true });
fs.mkdirSync(STATE_DIR, { recursive: true });

// ---------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function run(cmd, args, { timeout = 60_000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const message = String(stderr || '').trim() || err.message;
        return reject(Object.assign(new Error(message), { code: err.code }));
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

async function simctl(...args) {
  try {
    return await run('xcrun', ['simctl', ...args]);
  } catch (err) {
    if (/current state: Shutdown/i.test(err.message)) {
      throw new HttpError(409, "That simulator isn't running. Click Boot first.");
    }
    if (/Invalid device/i.test(err.message)) {
      throw new HttpError(404, 'That simulator no longer exists. Click refresh to reload the list.');
    }
    throw err;
  }
}

const UDID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
function requireUdid(udid) {
  if (typeof udid !== 'string' || !UDID_RE.test(udid)) throw new HttpError(400, 'Pick a simulator first.');
  return udid.toUpperCase();
}

// Local date and time for file names, e.g. 2026-12-01_13-05-42.
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJson(req, limit = 64 * 1024) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new HttpError(413, 'Request is too large.');
  }
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON.');
  }
}

async function saveBody(req, file, limit) {
  let size = 0;
  try {
    await pipeline(
      req,
      async function* (source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > limit) throw new HttpError(413, 'That file is too large.');
          yield chunk;
        }
      },
      fs.createWriteStream(file),
    );
  } catch (err) {
    await fs.promises.rm(file, { force: true });
    throw err;
  }
  if (size === 0) {
    await fs.promises.rm(file, { force: true });
    throw new HttpError(400, 'The upload was empty.');
  }
}

// ---------------------------------------------------------------- devices

async function listDevices() {
  const { stdout } = await simctl('list', 'devices', 'available', '-j');
  const { devices } = JSON.parse(stdout);
  const list = [];
  for (const [runtimeId, entries] of Object.entries(devices)) {
    const m = runtimeId.match(/SimRuntime\.([A-Za-z]+)-(.+)$/);
    const runtime = m ? `${m[1]} ${m[2].replace(/-/g, '.')}` : runtimeId;
    for (const d of entries) list.push({ udid: d.udid, name: d.name, state: d.state, runtime });
  }
  const booted = (d) => (d.state === 'Booted' ? 1 : 0);
  list.sort(
    (a, b) =>
      booted(b) - booted(a) ||
      b.runtime.localeCompare(a.runtime, undefined, { numeric: true }) ||
      a.name.localeCompare(b.name),
  );
  return list;
}

// ---------------------------------------------------------------- network

// What the simulator's status bar shows for each mode (cosmetic only).
// Any --wifiMode flag keeps a (dimmed) Wi-Fi icon on screen, so the
// cellular and offline modes leave it out; overrides are cleared first so
// nothing from the previous mode lingers.
const STATUS_BAR = {
  wifi: ['--dataNetwork', 'wifi', '--wifiMode', 'active', '--wifiBars', '3', '--cellularMode', 'active', '--cellularBars', '4'],
  '5g': ['--dataNetwork', '5g', '--cellularMode', 'active', '--cellularBars', '4'],
  lte: ['--dataNetwork', 'lte', '--cellularMode', 'active', '--cellularBars', '4'],
  '3g': ['--dataNetwork', '3g', '--cellularMode', 'active', '--cellularBars', '3'],
  weak: ['--dataNetwork', '3g', '--cellularMode', 'active', '--cellularBars', '1'],
  offline: ['--dataNetwork', 'hide', '--cellularMode', 'searching', '--cellularBars', '0'],
};

// Network modes work per simulator, never on the whole Mac:
//  - shim/netshim.c is built into build/netshim.dylib and loaded into apps of
//    ONE simulator via `launchctl setenv DYLD_INSERT_LIBRARIES` inside it.
//  - The shim reads that simulator's mode from .state/<udid>.mode. Offline
//    makes DNS and connections fail; other modes send TCP through the relay
//    (lib/relay.js), which adds delay and limits speed.
const simModes = new Map(); // udid -> mode chosen in the app
const modeFile = (udid) => path.join(STATE_DIR, `${udid}.mode`);
const getMode = (udid) => simModes.get(udid) || 'wifi';

for (const file of fs.readdirSync(STATE_DIR)) {
  const m = file.match(/^([0-9A-F-]{36})\.mode$/i);
  if (!m) continue;
  const mode = fs.readFileSync(path.join(STATE_DIR, file), 'utf8').trim();
  if (NETWORK_MODES.includes(mode) && mode !== 'wifi') simModes.set(m[1].toUpperCase(), mode);
}

function writeMode(udid, mode) {
  const tmp = `${modeFile(udid)}.tmp`;
  fs.writeFileSync(tmp, `${mode}\n`);
  fs.renameSync(tmp, modeFile(udid)); // atomic, so the shim never reads half a file
  simModes.set(udid, mode);
}

const relay = createRelay({ port: RELAY_PORT, getMode });

let shimBuild = null;
function newerThanSource(file) {
  try {
    return fs.statSync(file).mtimeMs >= fs.statSync(SHIM_SOURCE).mtimeMs;
  } catch {
    return false;
  }
}

// Makes sure SHIM_LIB is current: copies the prebuilt one shipped with the
// Mac app, or compiles shim/netshim.c with Xcode's clang.
function ensureShim() {
  if (newerThanSource(SHIM_LIB)) return Promise.resolve();
  shimBuild ||= (async () => {
    // Write beside the target, then rename: apps that already loaded the old
    // copy keep running on it.
    const tmp = `${SHIM_LIB}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(SHIM_LIB), { recursive: true });
      if (SHIM_BUNDLED !== SHIM_LIB && newerThanSource(SHIM_BUNDLED)) {
        fs.copyFileSync(SHIM_BUNDLED, tmp);
        // Don't carry the download's quarantine flag over to the copy apps load.
        await run('xattr', ['-c', tmp]).catch(() => {});
      } else {
        const { stdout: sdk } = await run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path']);
        await run(
          'xcrun',
          ['--sdk', 'iphonesimulator', 'clang', '-dynamiclib', '-O2', '-arch', 'arm64', '-arch', 'x86_64',
            '-mios-simulator-version-min=14.0', '-isysroot', sdk.trim(), '-install_name', '@rpath/netshim.dylib',
            '-o', tmp, SHIM_SOURCE],
          { timeout: 180_000 },
        );
      }
      fs.renameSync(tmp, SHIM_LIB);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw new HttpError(500, `Couldn't prepare the network helper (is Xcode installed?): ${err.message}`);
    } finally {
      shimBuild = null;
    }
  })();
  return shimBuild;
}

function shimEnv(udid) {
  return {
    DYLD_INSERT_LIBRARIES: SHIM_LIB,
    SIMTOOLS_MODE_FILE: modeFile(udid),
    SIMTOOLS_UDID: udid,
    SIMTOOLS_RELAY_PORT: String(RELAY_PORT),
  };
}

async function shimActive(udid) {
  try {
    const { stdout } = await simctl('spawn', udid, 'launchctl', 'getenv', 'SIMTOOLS_MODE_FILE');
    return stdout.trim() === modeFile(udid);
  } catch {
    return false;
  }
}

// launchctl setenv inside the simulator: every app launched in it from now on
// (home screen, Xcode, flutter run) loads the shim. Other simulators and the
// Mac are not affected.
async function enableShim(udid) {
  for (const [key, value] of Object.entries(shimEnv(udid))) {
    await simctl('spawn', udid, 'launchctl', 'setenv', key, value);
  }
}

async function disableShim(udid) {
  for (const key of Object.keys(shimEnv(udid))) {
    await simctl('spawn', udid, 'launchctl', 'unsetenv', key).catch(() => {});
  }
}

async function runningUserApps(udid) {
  const { stdout: plist } = await simctl('listapps', udid);
  const { stdout: json } = await run('plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist });
  const names = new Map();
  for (const [bundleId, app] of Object.entries(JSON.parse(json))) {
    if (app.ApplicationType === 'User') names.set(bundleId, app.CFBundleDisplayName || app.CFBundleName || bundleId);
  }
  const { stdout: jobs } = await simctl('spawn', udid, 'launchctl', 'list');
  const running = [];
  for (const line of jobs.split('\n')) {
    const m = line.match(/^(\d+)\s+\S+\s+UIKitApplication:([^[\s]+)\[/);
    if (m && names.has(m[2]) && !running.some((a) => a.bundleId === m[2])) {
      running.push({ bundleId: m[2], name: names.get(m[2]) });
    }
  }
  return running;
}

// Apps that were already open don't have the shim yet, so restart them.
async function restartApps(udid, apps) {
  const restarted = [];
  for (const app of apps) {
    try {
      await simctl('launch', '--terminate-running-process', udid, app.bundleId);
      restarted.push(app.name);
    } catch (err) {
      console.error(`Couldn't restart ${app.bundleId}: ${err.message}`);
    }
  }
  return restarted;
}

function hasOldMacChange() {
  try {
    return JSON.parse(fs.readFileSync(OLD_MAC_STATE_FILE, 'utf8')).profile !== 'normal';
  } catch {
    return false;
  }
}

// Undoes the Mac-wide change the first version of this app could make.
// pf and dummynet need root, so macOS shows its own password dialog; the
// password goes straight to macOS and this app never sees it.
async function undoOldMacChange() {
  const script = [
    'on run argv',
    'do shell script "/bin/sh " & quoted form of (item 1 of argv) ' +
      'with prompt "Simulator Tools wants to remove the network limit it set on this Mac earlier." with administrator privileges',
    'end run',
  ];
  try {
    await run('osascript', script.flatMap((line) => ['-e', line]).concat([UNDO_MAC_SCRIPT]), { timeout: 5 * 60_000 });
  } catch (err) {
    if (/-128|User cancel/i.test(err.message)) throw new HttpError(400, 'Cancelled. Nothing was changed.');
    throw err;
  }
  fs.rmSync(OLD_MAC_STATE_FILE, { force: true });
}

// ---------------------------------------------------------------- routes

const MEDIA_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.heic', '.heif', '.gif', '.tif', '.tiff', '.mov', '.mp4', '.m4v']);

const routes = {
  'GET /api/devices': async () => ({ devices: await listDevices() }),

  'POST /api/boot': async (req) => {
    const udid = requireUdid((await readJson(req)).udid);
    try {
      await simctl('boot', udid);
    } catch (err) {
      if (!/current state: Booted/i.test(err.message)) throw err;
    }
    await run('open', ['-a', 'Simulator']).catch(() => {});
    return { ok: true };
  },

  'GET /api/state': async (req, url) => {
    const raw = url.searchParams.get('udid') || '';
    let mode = null;
    if (UDID_RE.test(raw)) {
      const udid = raw.toUpperCase();
      const chosen = simModes.get(udid);
      if (chosen === 'wifi' || (chosen && (await shimActive(udid)))) mode = chosen;
    }
    return { mode, oldMacChange: hasOldMacChange() };
  },

  // Raw file body. Query: ?udid=...&name=photo.jpg
  'POST /api/media': async (req, url) => {
    const udid = requireUdid(url.searchParams.get('udid'));
    const name = url.searchParams.get('name') || 'photo.jpg';
    const ext = path.extname(name).toLowerCase();
    if (!MEDIA_EXTENSIONS.has(ext)) {
      throw new HttpError(400, `The simulator can't import ${ext || 'that'} files. Use JPG, PNG, HEIC, GIF, MOV or MP4.`);
    }
    if (Number(req.headers['content-length']) > MAX_UPLOAD_BYTES) throw new HttpError(413, 'That file is too large.');
    const base = path.basename(name, path.extname(name)).replace(/[^\w.-]+/g, '_').slice(0, 60) || 'media';
    const fileName = `${stamp()}_${base}${ext}`;
    const file = path.join(CAPTURES_DIR, fileName);
    await saveBody(req, file, MAX_UPLOAD_BYTES);
    await simctl('addmedia', udid, file);
    return { url: `/captures/${encodeURIComponent(fileName)}`, file: fileName };
  },

  'POST /api/screenshot': async (req) => {
    const udid = requireUdid((await readJson(req)).udid);
    const fileName = `${stamp()}_screenshot.png`;
    await simctl('io', udid, 'screenshot', path.join(CAPTURES_DIR, fileName));
    return { url: `/captures/${encodeURIComponent(fileName)}`, file: fileName };
  },

  // Sets the network mode of ONE simulator: its status bar and what its apps get.
  'POST /api/network': async (req) => {
    const body = await readJson(req);
    const udid = requireUdid(body.udid);
    const mode = body.mode;
    if (!NETWORK_MODES.includes(mode)) throw new HttpError(400, 'Unknown network mode.');
    let restarted = [];
    if (mode !== 'wifi' && !(await shimActive(udid))) {
      await ensureShim();
      writeMode(udid, mode); // before any app starts reading it
      await enableShim(udid);
      restarted = await restartApps(udid, await runningUserApps(udid));
    } else {
      writeMode(udid, mode);
    }
    if (mode === 'offline') relay.dropConnections(udid);
    await simctl('status_bar', udid, 'clear');
    await simctl('status_bar', udid, 'override', ...STATUS_BAR[mode]);
    return { mode, restarted };
  },

  // Back to normal for ONE simulator. Apps still running keep working at full
  // speed; the shim is gone from the next time they start.
  'POST /api/network/reset': async (req) => {
    const udid = requireUdid((await readJson(req)).udid);
    writeMode(udid, 'wifi');
    simModes.delete(udid);
    await disableShim(udid);
    await simctl('status_bar', udid, 'clear');
    return { mode: null };
  },

  'POST /api/old-mac-change/undo': async () => {
    await undoOldMacChange();
    return { oldMacChange: false };
  },

  'POST /api/location': async (req) => {
    const body = await readJson(req);
    const udid = requireUdid(body.udid);
    const lat = Number(body.lat);
    const lon = Number(body.lon);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new HttpError(400, 'Latitude must be between -90 and 90, longitude between -180 and 180.');
    }
    await simctl('location', udid, 'set', `${lat.toFixed(6)},${lon.toFixed(6)}`);
    return { lat, lon };
  },

  'POST /api/location/clear': async (req) => {
    const udid = requireUdid((await readJson(req)).udid);
    await simctl('location', udid, 'clear');
    return { ok: true };
  },
};

// ---------------------------------------------------------------- static files

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
};

async function serveStatic(req, res, pathname) {
  let dir = PUBLIC_DIR;
  let rel = pathname;
  if (pathname.startsWith('/captures/')) {
    dir = CAPTURES_DIR;
    rel = pathname.slice('/captures'.length);
  }
  if (rel === '/') rel = '/index.html';
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    throw new HttpError(400, 'Bad path');
  }
  const file = path.resolve(dir, `.${decoded}`);
  if (!file.startsWith(dir + path.sep)) throw new HttpError(404, 'Not found');
  const stat = await fs.promises.stat(file).catch(() => null);
  if (!stat || !stat.isFile()) throw new HttpError(404, 'Not found');
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || '';
    if (!ALLOWED_HOSTS.has(host)) throw new HttpError(403, 'Forbidden');
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin && !ALLOWED_ORIGINS.has(req.headers.origin)) {
      throw new HttpError(403, 'Forbidden');
    }
    const url = new URL(req.url, `http://${host}`);
    const route = routes[`${req.method} ${url.pathname}`];
    if (route) return sendJson(res, 200, await route(req, url));
    if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(req, res, url.pathname);
    throw new HttpError(404, 'Not found');
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(`[${req.method} ${req.url}]`, err.message);
    if (!res.headersSent) sendJson(res, status, { error: err.message || 'Something went wrong.' });
    else res.end();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Simulator Tools may already be running: open ${APP_URL}`);
    console.error('Or start it on another port: PORT=4848 npm start');
    process.exit(1);
  }
  throw err;
});

// On quit (Ctrl+C, or the Mac app closing), put every simulator this app
// changed back to normal, so none of them stays offline or slow.
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const udids = [...simModes.keys()];
  if (udids.length) console.log('Putting simulators back to normal network…');
  const restore = Promise.all(
    udids.map(async (udid) => {
      writeMode(udid, 'wifi');
      await disableShim(udid);
      await simctl('status_bar', udid, 'clear').catch(() => {});
    }),
  );
  await Promise.race([restore, new Promise((resolve) => setTimeout(resolve, 8000))]);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Started by the Mac app: if the app disappears without stopping us (a crash),
// clean up and exit instead of running on alone.
if (process.env.SIMTOOLS_EXIT_WITH_PARENT === '1') {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) shutdown();
  }, 2000).unref();
}

server.listen(PORT, HOST, () => {
  console.log(`Simulator Tools is running at ${APP_URL}`);
  console.log(`Photos and screenshots are saved in ${CAPTURES_DIR}`);
  console.log('Press Ctrl+C to stop.');
  ensureShim().catch((err) => console.error(err.message)); // build the network helper ahead of time
  if (!process.argv.includes('--no-open')) run('open', [APP_URL]).catch(() => {});
});
