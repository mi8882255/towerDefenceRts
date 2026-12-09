/** Sandboxed preload: exposes a minimal `window.tdNative` bridge (see src/native.d.ts). */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const MAX_CHARS = 20 * 1024 * 1024;
const MENU_CMDS = new Set(['import', 'export']);
const AI_MAX_BODY = 1024 * 1024;

contextBridge.exposeInMainWorld('tdNative', {
  isElectron: true,
  saveWorldFile(suggestedName, json) {
    if (typeof suggestedName !== 'string' || typeof json !== 'string') return Promise.reject(new TypeError('expected strings'));
    if (json.length > MAX_CHARS) return Promise.reject(new RangeError('world JSON too large'));
    return ipcRenderer.invoke('td:saveWorldFile', suggestedName, json);
  },
  openWorldFile() {
    return ipcRenderer.invoke('td:openWorldFile');
  },
  /** Subscribe to File-menu commands ('import' | 'export'). Returns an unsubscribe fn. */
  onMenuCommand(cb) {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, cmd) => { if (MENU_CMDS.has(cmd)) cb(cmd); };
    ipcRenderer.on('td:menu', listener);
    return () => ipcRenderer.removeListener('td:menu', listener);
  },
  /** LLM HTTP request via the main process (validated again there). */
  aiChat(req) {
    if (!req || typeof req !== 'object') return Promise.reject(new TypeError('expected a request object'));
    const { url, method, headers, body, timeoutMs } = req;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return Promise.reject(new TypeError('url must be http(s)'));
    if (method !== 'GET' && method !== 'POST') return Promise.reject(new TypeError('method must be GET or POST'));
    if (body !== undefined && (typeof body !== 'string' || body.length > AI_MAX_BODY)) return Promise.reject(new RangeError('bad body'));
    const h = {};
    if (headers && typeof headers === 'object') for (const [k, v] of Object.entries(headers)) if (typeof v === 'string') h[k] = v;
    return ipcRenderer.invoke('ai:chat', { url, method, headers: h, body, timeoutMs: Number(timeoutMs) || 20000 });
  },
});
