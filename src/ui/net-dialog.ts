/**
 * Network game dialog (phase 8b): server address, host (room code) or join by code.
 * Resolves into a started game: `onStart(world, net)`; the dialog closes itself.
 */
import type { World } from '../core/schema';
import { RelayClient, loadLastServer, saveLastServer, type StartMsg } from '../net/client';
import { defaultRelayUrl, normalizeRelayUrl, type GameSetup, type WavesOption } from '../net/protocol';
import { parseWorld } from './sim-factory';
import type { NetGameOptions } from './game';

export interface NetDialogOptions {
  /** world the host offers */
  world: World;
  worldLabel: string;
  waves: WavesOption;
  onStart: (world: World, net: NetGameOptions, waves: WavesOption) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const row = el('label', 'set-row');
  row.append(el('span', 'set-label', label), control);
  if (hint) row.append(el('span', 'set-hint', hint));
  return row;
}

/** The world exactly as both peers will run it (JSON round-trip + validation on both sides). */
export function worldFromSetup(setup: GameSetup): { world?: World; errors: string[] } {
  return parseWorld(JSON.parse(JSON.stringify(setup.world)));
}

export function openNetDialog(opts: NetDialogOptions): () => void {
  const overlay = el('div', 'modal-overlay');
  const box = el('div', 'modal panel');
  overlay.append(box);

  const fallback = defaultRelayUrl();
  const server = el('input');
  server.value = loadLastServer() || fallback;
  server.placeholder = fallback || 'host:port, e.g. 192.168.1.10:8080';
  const code = el('input', 'net-code-input');
  code.maxLength = 8;
  code.placeholder = 'CODE';
  const status = el('div', 'set-status');
  const codeView = el('div', 'net-code hidden');

  let client: RelayClient | null = null;
  let closed = false;
  let busy = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
  };
  const cancel = () => {
    client?.close();
    client = null;
    close();
  };
  const setStatus = (text: string, kind: '' | 'good' | 'bad' = '') => {
    status.textContent = text;
    status.className = `set-status ${kind}`;
  };

  const connect = async (): Promise<RelayClient> => {
    const url = normalizeRelayUrl(server.value) || fallback;
    if (!url) throw new Error('enter the server address (host:port)');
    if (server.value.trim()) saveLastServer(server.value.trim());
    setStatus(`Connecting to ${url}…`);
    const c = await RelayClient.connect(url);
    c.onClose = () => { if (!closed) setStatus('Connection closed by the server.', 'bad'); };
    return c;
  };

  const begin = (c: RelayClient, start: StartMsg) => {
    const r = worldFromSetup(start.setup);
    if (!r.world) {
      setStatus(`The host's world is invalid: ${r.errors.slice(0, 3).join('; ')}`, 'bad');
      c.close();
      return;
    }
    c.onClose = null;
    client = null;
    close();
    opts.onStart(r.world, { client: c, side: start.side, seed: start.setup.seed, code: start.code }, start.setup.waves === 'off' ? 'off' : 'world');
  };

  const run = (fn: () => Promise<void>) => async () => {
    if (busy) return;
    busy = true;
    hostBtn.disabled = joinBtn.disabled = true;
    try {
      await fn();
    } catch (err) {
      if (!closed) setStatus(err instanceof Error ? err.message : String(err), 'bad');
      client?.close();
      client = null;
      codeView.classList.add('hidden');
    } finally {
      busy = false;
      hostBtn.disabled = joinBtn.disabled = false;
    }
  };

  const hostBtn = el('button', 'primary', 'Host game');
  hostBtn.addEventListener('click', run(async () => {
    const c = client = await connect();
    const setup: GameSetup = {
      world: JSON.parse(JSON.stringify(opts.world)),
      seed: (Math.random() * 0x7fffffff) | 0,
      waves: opts.waves,
    };
    const started = c.waitStart();
    const room = await c.host(setup);
    codeView.textContent = room;
    codeView.classList.remove('hidden');
    setStatus('Room created. Tell your opponent this code; waiting for them to join…', 'good');
    const start = await started;
    if (!closed) begin(c, start);
  }));

  const joinBtn = el('button', '', 'Join');
  joinBtn.addEventListener('click', run(async () => {
    if (!code.value.trim()) throw new Error('enter the room code');
    const c = client = await connect();
    setStatus(`Joining room ${code.value.trim().toUpperCase()}…`);
    const start = await c.join(code.value);
    if (!closed) begin(c, start);
  }));
  code.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinBtn.click(); });

  const cancelBtn = el('button', 'ghost', 'Cancel');
  cancelBtn.addEventListener('click', cancel);

  const hostRow = el('div', 'set-inline');
  hostRow.append(el('span', 'set-hint', `Host plays Blue (player) with: ${opts.worldLabel}, waves ${opts.waves === 'off' ? 'off' : 'on'}.`), hostBtn);
  const joinRow = el('div', 'set-inline');
  joinRow.append(el('span', 'set-label', 'Room code'), code, joinBtn);

  const buttons = el('div', 'set-buttons');
  buttons.append(status, cancelBtn);

  box.append(
    el('h2', '', 'Network game'),
    field('Server', server, fallback
      ? `Default: this page's server (${fallback}). Players on the LAN open the same address.`
      : 'Address of a machine running "npm run serve" or "npm run dev -- --host" (host:port).'),
    hostRow, codeView, joinRow, buttons,
  );
  overlay.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') cancel();
  });
  overlay.addEventListener('keyup', (e) => e.stopPropagation());
  overlay.addEventListener('mousedown', (e) => {
    e.stopPropagation();
    if (e.target === overlay) cancel();
  });
  document.body.append(overlay);
  (fallback && server.value ? code : server).focus();
  return cancel;
}
