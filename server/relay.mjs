// Relay WebSocket server (phase 8b): attaches RelayCore (src/net/relay-core.ts) to an existing
// http(s) server on a path (default /relay). Used by the Vite plugin (dev/preview) and serve.mjs.
import { WebSocketServer } from 'ws';
import { RelayCore } from '../src/net/relay-core.ts';

/**
 * @param {import('node:http').Server} httpServer
 * @param {{ path?: string, log?: (m: string) => void }} [opts]
 * @returns {{ core: RelayCore, close: () => void }}
 */
export function attachRelay(httpServer, opts = {}) {
  const path = opts.path ?? '/relay';
  const log = opts.log ?? ((m) => console.log(`[relay] ${m}`));
  const core = new RelayCore({ log });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

  const onUpgrade = (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url ?? '', 'http://x').pathname; } catch { /* ignore */ }
    if (pathname !== path) return; // not ours (e.g. Vite HMR)
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  httpServer.on('upgrade', onUpgrade);

  wss.on('connection', (ws) => {
    const conn = { send: (text) => { if (ws.readyState === ws.OPEN) ws.send(text); } };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data, isBinary) => { if (!isBinary) core.message(conn, data.toString()); });
    ws.on('close', () => core.close(conn));
    ws.on('error', () => core.close(conn));
  });

  const ping = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 30000);
  ping.unref?.();

  return {
    core,
    close() {
      clearInterval(ping);
      httpServer.off('upgrade', onUpgrade);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

/** Vite plugin: the relay on /relay of the dev server and of `vite preview`. */
export function relayPlugin() {
  return {
    name: 'td-relay',
    configureServer(server) {
      if (server.httpServer) attachRelay(server.httpServer);
    },
    configurePreviewServer(server) {
      if (server.httpServer) attachRelay(server.httpServer);
    },
  };
}
