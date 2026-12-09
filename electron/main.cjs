/**
 * Electron main process: thin wrapper over the Vite build (dist/) or the Vite dev server.
 *   ELECTRON_DEV_URL=http://localhost:5173  -> load the dev server (set by electron/dev.cjs)
 *   otherwise                               -> loadFile(dist/index.html)
 *   TD_SMOKE=/path/out.png (or TD_SMOKE=1)  -> after load, capture the page to PNG and quit
 */
'use strict';
const { app, BrowserWindow, Menu, dialog, ipcMain, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

const DEV_URL = process.env.ELECTRON_DEV_URL || '';
const SMOKE = process.env.TD_SMOKE || '';
const MAX_BYTES = 20 * 1024 * 1024;
const FILTERS = [
  { name: 'World JSON (*.world.json, *.json)', extensions: ['json'] },
  { name: 'All files', extensions: ['*'] },
];

/** @type {BrowserWindow | null} */
let win = null;

function isAppUrl(url) {
  try {
    const u = new URL(url);
    if (DEV_URL) return u.origin === new URL(DEV_URL).origin;
    return u.protocol === 'file:';
  } catch {
    return false;
  }
}

function openExternalSafe(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') shell.openExternal(u.toString());
  } catch { /* ignore malformed */ }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 650,
    title: 'TD RTS',
    backgroundColor: '#111418',
    show: !SMOKE,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (!isAppUrl(url)) {
      e.preventDefault();
      openExternalSafe(url);
    }
  });
  wc.on('will-redirect', (e, url) => {
    if (!isAppUrl(url)) e.preventDefault();
  });

  if (DEV_URL) win.loadURL(DEV_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));

  if (SMOKE) {
    wc.once('did-finish-load', () => {
      setTimeout(async () => {
        const out = SMOKE === '1' ? path.join(app.getPath('temp'), 'td-electron-smoke.png') : SMOKE;
        try {
          const img = await wc.capturePage();
          await fs.writeFile(out, img.toPNG());
          const title = await wc.executeJavaScript('document.title');
          const native = await wc.executeJavaScript('!!(window.tdNative && window.tdNative.isElectron)');
          console.log(`[TD_SMOKE] ok png=${out} size=${img.getSize().width}x${img.getSize().height} title=${JSON.stringify(title)} tdNative=${native}`);
          app.exit(0);
        } catch (err) {
          console.error('[TD_SMOKE] failed', err);
          app.exit(1);
        }
      }, 1500);
    });
    wc.once('did-fail-load', (_e, code, desc) => {
      console.error(`[TD_SMOKE] load failed ${code} ${desc}`);
      app.exit(1);
    });
  }

  win.on('closed', () => { win = null; });
}

function sendMenu(cmd) {
  const target = BrowserWindow.getFocusedWindow() || win;
  target?.webContents.send('td:menu', cmd);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Import world…', accelerator: 'CmdOrCtrl+O', click: () => sendMenu('import') },
        { label: 'Export world…', accelerator: 'CmdOrCtrl+S', click: () => sendMenu('export') },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------- IPC

function senderOk(e) {
  return !!win && e.sender === win.webContents && isAppUrl(e.senderFrame?.url ?? '');
}

function safeName(name) {
  const base = path.basename(String(name)).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').slice(0, 200);
  return base || 'world.world.json';
}

ipcMain.handle('td:saveWorldFile', async (e, suggestedName, json) => {
  if (!senderOk(e)) throw new Error('forbidden');
  if (typeof suggestedName !== 'string' || typeof json !== 'string') throw new TypeError('expected strings');
  if (suggestedName.length > 1000 || Buffer.byteLength(json, 'utf8') > MAX_BYTES) throw new RangeError('too large');
  const r = await dialog.showSaveDialog(win, {
    title: 'Export world',
    defaultPath: path.join(app.getPath('documents'), safeName(suggestedName)),
    filters: FILTERS,
  });
  if (r.canceled || !r.filePath) return false;
  await fs.writeFile(r.filePath, json, 'utf8');
  return true;
});

ipcMain.handle('td:openWorldFile', async (e) => {
  if (!senderOk(e)) throw new Error('forbidden');
  const r = await dialog.showOpenDialog(win, {
    title: 'Import world',
    properties: ['openFile'],
    filters: FILTERS,
  });
  const file = r.filePaths[0];
  if (r.canceled || !file) return null;
  const st = await fs.stat(file);
  if (!st.isFile()) throw new Error('not a file');
  if (st.size > MAX_BYTES) throw new RangeError(`file too large (${st.size} bytes, max ${MAX_BYTES})`);
  return fs.readFile(file, 'utf8');
});

// ---------------------------------------------------------------- LLM proxy (enemy AI)

const AI_MAX_BODY = 1024 * 1024;
const AI_MAX_RESPONSE = 4 * 1024 * 1024;
const AI_HEADERS = new Set(['content-type', 'authorization', 'accept']);

/** Validates an ai:chat request from the renderer; throws on anything unexpected. */
function checkAiRequest(req) {
  if (!req || typeof req !== 'object') throw new TypeError('expected a request object');
  const { url, method, headers, body, timeoutMs } = req;
  if (typeof url !== 'string' || url.length > 2000) throw new TypeError('bad url');
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new TypeError('url must be http(s)');
  if (method !== 'GET' && method !== 'POST') throw new TypeError('method must be GET or POST');
  if (body !== undefined && body !== null && (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > AI_MAX_BODY)) {
    throw new RangeError('body must be a string up to 1 MB');
  }
  const h = {};
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (!AI_HEADERS.has(k.toLowerCase())) continue;
      if (typeof v !== 'string' || v.length > 4096 || /[\r\n]/.test(v)) throw new TypeError(`bad header ${k}`);
      h[k] = v;
    }
  }
  const t = Math.min(120000, Math.max(1000, Number(timeoutMs) || 20000));
  return { url: u.toString(), method, headers: h, body: method === 'POST' ? (body ?? undefined) : undefined, timeoutMs: t };
}

async function readLimited(res, limit) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > limit) {
      await reader.cancel();
      throw new RangeError('response too large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

ipcMain.handle('ai:chat', async (e, rawReq) => {
  if (!senderOk(e)) throw new Error('forbidden');
  const req = checkAiRequest(rawReq);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), req.timeoutMs);
  try {
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: ac.signal, redirect: 'error' });
    const body = await readLimited(res, AI_MAX_RESPONSE);
    return { ok: res.ok, status: res.status, body };
  } catch (err) {
    const msg = ac.signal.aborted ? `timed out after ${Math.round(req.timeoutMs / 1000)} s` : String((err && err.message) || err);
    return { ok: false, status: 0, body: msg };
  } finally {
    clearTimeout(timer);
  }
});

// ---------------------------------------------------------------- lifecycle

app.whenReady().then(() => {
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || SMOKE) app.quit();
});

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (ev) => ev.preventDefault());
});
