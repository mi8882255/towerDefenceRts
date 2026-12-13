/**
 * Network game dialog (phase 8b): server address, host (room code) or join by code.
 * Resolves into a started game: `onStart(world, net)`; the dialog closes itself.
 */
import type { World } from '../core/schema';
import { RelayClient, loadLastServer, saveLastServer, type StartMsg } from '../net/client';
import { asFogOption, asVictoryOption, defaultRelayUrl, normalizeRelayUrl, type FogOption, type GameSetup, type VictoryOption, type WavesOption } from '../net/protocol';
import type { Command, GameState } from '../core/types';
import { parseWorld } from './sim-factory';
import { sanitizeSetupResume } from './save24';
import type { NetGameOptions } from './game';
import { t } from '../i18n';

export interface NetDialogOptions {
  /** world the host offers */
  world: World;
  worldLabel: string;
  waves: WavesOption;
  /** phase 10a: the host's fog / victory choice travels to the guest in the setup */
  fog?: FogOption;
  victory?: VictoryOption;
  /** phase 24b: host a saved game (state + pending commands travel in the setup; the guest sanitises them) */
  resume?: { state: GameState; pending: Command[] };
  onStart: (world: World, net: NetGameOptions, launch: { waves: WavesOption; fog: FogOption; victory: VictoryOption }, resume?: { state: GameState; pending: Command[] }) => void;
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
  server.placeholder = fallback || t('netd.serverPlaceholder');
  const code = el('input', 'net-code-input');
  code.maxLength = 8;
  code.placeholder = t('netd.codePlaceholder');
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
    if (!url) throw new Error(t('netd.enterServer'));
    if (server.value.trim()) saveLastServer(server.value.trim());
    setStatus(t('netd.connecting', { url }));
    const c = await RelayClient.connect(url);
    c.onClose = () => { if (!closed) setStatus(t('netd.closed'), 'bad'); };
    return c;
  };

  const begin = (c: RelayClient, start: StartMsg) => {
    const r = worldFromSetup(start.setup);
    if (!r.world) {
      setStatus(t('netd.invalidWorld', { errors: r.errors.slice(0, 3).join('; ') }), 'bad');
      c.close();
      return;
    }
    const resume = sanitizeSetupResume(start.setup);
    if (resume === 'bad') {
      setStatus(t('netd.badResume'), 'bad');
      c.close();
      return;
    }
    c.onClose = null;
    client = null;
    close();
    opts.onStart(r.world, { client: c, side: start.side, seed: start.setup.seed, code: start.code }, {
      waves: start.setup.waves === 'off' ? 'off' : 'world',
      fog: asFogOption(start.setup.fog),
      victory: asVictoryOption(start.setup.victory),
    }, resume ?? undefined);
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

  const hostBtn = el('button', 'primary', t('netd.host'));
  hostBtn.addEventListener('click', run(async () => {
    const c = client = await connect();
    const setup: GameSetup = {
      world: JSON.parse(JSON.stringify(opts.world)),
      seed: (Math.random() * 0x7fffffff) | 0,
      waves: opts.waves,
      fog: opts.fog ?? 'world',
      victory: opts.victory ?? 'world',
      ...(opts.resume ? { state: opts.resume.state, pending: opts.resume.pending } : {}),
    };
    const started = c.waitStart();
    const room = await c.host(setup);
    codeView.textContent = room;
    codeView.classList.remove('hidden');
    setStatus(t('netd.roomCreated'), 'good');
    const start = await started;
    if (!closed) begin(c, start);
  }));

  const joinBtn = el('button', '', t('netd.join'));
  joinBtn.addEventListener('click', run(async () => {
    if (!code.value.trim()) throw new Error(t('netd.enterCode'));
    const c = client = await connect();
    setStatus(t('netd.joining', { code: code.value.trim().toUpperCase() }));
    const start = await c.join(code.value);
    if (!closed) begin(c, start);
  }));
  code.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinBtn.click(); });

  const cancelBtn = el('button', 'ghost', t('ui.cancel'));
  cancelBtn.addEventListener('click', cancel);

  const hostRow = el('div', 'set-inline');
  hostRow.append(el('span', 'set-hint', opts.resume ? t('netd.resumeInfo', { world: opts.worldLabel }) : t(opts.waves === 'off' ? 'netd.hostInfoNoWaves' : 'netd.hostInfo', { world: opts.worldLabel })), hostBtn);
  const joinRow = el('div', 'set-inline');
  joinRow.append(el('span', 'set-label', t('netd.roomCode')), code, joinBtn);

  const buttons = el('div', 'set-buttons');
  buttons.append(status, cancelBtn);

  box.append(
    el('h2', '', t('netd.title')),
    field(t('netd.server'), server, fallback
      ? t('netd.serverDefault', { url: fallback })
      : t('netd.serverHint')),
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
