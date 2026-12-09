/**
 * Relay room logic (phase 8b), transport-agnostic and pure so it is unit-tested and shared by
 * the Vite plugin and `npm run serve` (server/relay.mjs wraps it around `ws`).
 * No runtime imports: Node runs this file directly with type stripping.
 *
 * Rooms by short code. The host creates a room with the game setup (world + seed + waves); the
 * guest joins by code, then both get `start` (host = 'player', guest = 'enemy') and every
 * input/hash/chat frame is forwarded to the peer unchanged. A peer leaving closes the room.
 */
import type { ClientMsg, GameSetup, ServerMsg } from './protocol';

export interface RelayConn {
  send(text: string): void;
}

interface Room {
  code: string;
  host: RelayConn;
  guest: RelayConn | null;
  setup: GameSetup;
}

export interface RelayOptions {
  /** random in [0,1) for room codes (default Math.random) */
  random?: () => number;
  /** max simultaneous rooms (default 200) */
  maxRooms?: number;
  log?: (msg: string) => void;
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const CODE_LEN = 4;
const RELAY_VERSION = 1;
const FORWARD = new Set(['input', 'hash', 'chat']);

export class RelayCore {
  private rooms = new Map<string, Room>();
  private roomOf = new Map<RelayConn, Room>();
  private random: () => number;
  private maxRooms: number;
  private log: (msg: string) => void;

  constructor(opts: RelayOptions = {}) {
    this.random = opts.random ?? Math.random;
    this.maxRooms = opts.maxRooms ?? 200;
    this.log = opts.log ?? (() => {});
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  private send(c: RelayConn, m: ServerMsg): void {
    try {
      c.send(JSON.stringify(m));
    } catch { /* socket already gone */ }
  }

  private newCode(): string {
    for (let attempt = 0; attempt < 1000; attempt++) {
      let s = '';
      for (let i = 0; i < CODE_LEN; i++) s += CODE_ALPHABET[Math.floor(this.random() * CODE_ALPHABET.length) % CODE_ALPHABET.length];
      if (!this.rooms.has(s)) return s;
    }
    throw new Error('no free room code');
  }

  /** Handles one text frame from `c`. */
  message(c: RelayConn, text: string): void {
    let m: ClientMsg;
    try {
      m = JSON.parse(text) as ClientMsg;
    } catch {
      this.send(c, { t: 'error', message: 'bad JSON' });
      return;
    }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') {
      this.send(c, { t: 'error', message: 'bad message' });
      return;
    }
    const room = this.roomOf.get(c);
    if (FORWARD.has(m.t)) {
      if (!room || !room.guest) return; // not started yet: nothing to forward to
      const peer = room.host === c ? room.guest : room.host;
      peer.send(text);
      return;
    }
    switch (m.t) {
      case 'host': {
        if (m.v !== RELAY_VERSION) { this.send(c, { t: 'error', message: `protocol version mismatch (server ${RELAY_VERSION}, client ${m.v})` }); return; }
        if (room) { this.send(c, { t: 'error', message: 'already in a room' }); return; }
        if (!m.setup || typeof m.setup !== 'object' || !m.setup.world || typeof m.setup.seed !== 'number') {
          this.send(c, { t: 'error', message: 'bad game setup' });
          return;
        }
        if (this.rooms.size >= this.maxRooms) { this.send(c, { t: 'error', message: 'server is full' }); return; }
        const r: Room = { code: this.newCode(), host: c, guest: null, setup: m.setup };
        this.rooms.set(r.code, r);
        this.roomOf.set(c, r);
        this.log(`room ${r.code} created`);
        this.send(c, { t: 'room', code: r.code });
        return;
      }
      case 'join': {
        if (m.v !== RELAY_VERSION) { this.send(c, { t: 'error', message: `protocol version mismatch (server ${RELAY_VERSION}, client ${m.v})` }); return; }
        if (room) { this.send(c, { t: 'error', message: 'already in a room' }); return; }
        const code = String(m.code ?? '').trim().toUpperCase();
        const r = this.rooms.get(code);
        if (!r) { this.send(c, { t: 'error', message: `no room "${code}"` }); return; }
        if (r.guest) { this.send(c, { t: 'error', message: `room ${code} is full` }); return; }
        r.guest = c;
        this.roomOf.set(c, r);
        this.log(`room ${r.code} started`);
        this.send(r.host, { t: 'start', side: 'player', setup: r.setup, code: r.code });
        this.send(c, { t: 'start', side: 'enemy', setup: r.setup, code: r.code });
        return;
      }
      case 'leave':
        this.close(c);
        return;
      default:
        this.send(c, { t: 'error', message: `unknown message "${(m as { t: string }).t}"` });
    }
  }

  /** The connection closed (or left): the room is closed and the peer told. */
  close(c: RelayConn): void {
    const r = this.roomOf.get(c);
    if (!r) return;
    this.roomOf.delete(r.host);
    if (r.guest) this.roomOf.delete(r.guest);
    this.rooms.delete(r.code);
    const peer = r.host === c ? r.guest : r.host;
    if (peer) this.send(peer, { t: 'peerLeft' });
    this.log(`room ${r.code} closed`);
  }
}
