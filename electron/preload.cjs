/** Sandboxed preload: exposes a minimal `window.tdNative` bridge (see src/native.d.ts). */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const MAX_CHARS = 20 * 1024 * 1024;
const MENU_CMDS = new Set(['import', 'export']);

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
});
