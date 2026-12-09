/**
 * WebSocket client for the relay (phase 8b). Uses the standard WebSocket API (browser, Electron
 * renderer, Node >= 22), so the same code drives tests/tools.
 */
import { PROTOCOL_VERSION, type ClientMsg, type GameSetup, type ServerMsg } from './protocol';

export type StartMsg = Extract<ServerMsg, { t: 'start' }>;

const LAST_SERVER_KEY = 'td.net.server';

export function loadLastServer(): string {
  try { return localStorage.getItem(LAST_SERVER_KEY) ?? ''; } catch { return ''; }
}

export function saveLastServer(url: string): void {
  try { localStorage.setItem(LAST_SERVER_KEY, url); } catch { /* no storage */ }
}

export class RelayClient {
  /** set by the game; messages arriving earlier are buffered */
  private handler: ((m: ServerMsg) => void) | null = null;
  private backlog: ServerMsg[] = [];
  private waiters: ((m: ServerMsg) => boolean)[] = [];
  onClose: (() => void) | null = null;
  private closedByUs = false;

  private constructor(private ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      let m: ServerMsg;
      try {
        m = JSON.parse(String(ev.data)) as ServerMsg;
      } catch {
        return;
      }
      for (let i = 0; i < this.waiters.length; i++) {
        if (this.waiters[i](m)) {
          this.waiters.splice(i, 1);
          return;
        }
      }
      if (this.handler) this.handler(m);
      else this.backlog.push(m);
    });
    ws.addEventListener('close', () => {
      if (!this.closedByUs) this.onClose?.();
      for (const w of this.waiters.splice(0)) w({ t: 'error', message: 'connection closed' });
    });
  }

  static connect(url: string, timeoutMs = 8000): Promise<RelayClient> {
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch (err) {
        reject(new Error(`bad server address: ${err instanceof Error ? err.message : String(err)}`));
        return;
      }
      const timer = setTimeout(() => { ws.close(); reject(new Error(`no answer from ${url}`)); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(new RelayClient(ws)); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`cannot connect to ${url}`)); }, { once: true });
    });
  }

  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  send(m: ClientMsg): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  /** Installs the game's message handler and replays anything that arrived before. */
  setHandler(fn: ((m: ServerMsg) => void) | null): void {
    this.handler = fn;
    if (fn) for (const m of this.backlog.splice(0)) fn(m);
  }

  /** Resolves with the next message accepted by `pick` (an 'error' message rejects). */
  private next<T extends ServerMsg>(pick: (m: ServerMsg) => m is T): Promise<T> {
    return new Promise((resolve, reject) => {
      this.waiters.push((m) => {
        if (m.t === 'error') { reject(new Error(m.message)); return true; }
        if (pick(m)) { resolve(m); return true; }
        return false;
      });
    });
  }

  /** Creates a room; resolves with its code. Then await waitStart(). */
  async host(setup: GameSetup): Promise<string> {
    const p = this.next((m): m is Extract<ServerMsg, { t: 'room' }> => m.t === 'room');
    this.send({ t: 'host', v: PROTOCOL_VERSION, setup });
    return (await p).code;
  }

  waitStart(): Promise<StartMsg> {
    return this.next((m): m is StartMsg => m.t === 'start');
  }

  async join(code: string): Promise<StartMsg> {
    const p = this.waitStart();
    this.send({ t: 'join', v: PROTOCOL_VERSION, code: code.trim().toUpperCase() });
    return p;
  }

  close(): void {
    this.closedByUs = true;
    this.handler = null;
    try {
      this.send({ t: 'leave' });
      this.ws.close();
    } catch { /* ignore */ }
  }
}
