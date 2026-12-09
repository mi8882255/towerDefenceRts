/// <reference types="vite/client" />
/** Entry point: main menu -> game screen / world editor (play tests return to the editor). */
import './ui/style.css';
import type { World, WorldInput } from './core/schema';
import { Game, type NetGameOptions } from './ui/game';
import type { LaunchOptions, WavesOption } from './net/protocol';
import { openNetDialog } from './ui/net-dialog';
import { getDefaultWorld, parseWorld } from './ui/sim-factory';
import { mountEditor, type EditorHandle } from './editor/editor';
import { AUTOSAVE_SLOT, loadSlot, template } from './editor/io';
import { openSettingsDialog } from './ui/settings-dialog';

const app = document.getElementById('app')!;
let game: Game | null = null;
let editor: EditorHandle | null = null;

function clear(): void {
  game?.destroy();
  game = null;
  editor?.destroy();
  editor = null;
  app.replaceChildren();
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(text: string, onClick: () => void, cls = ''): HTMLButtonElement {
  const b = el('button', cls, text);
  b.addEventListener('click', onClick);
  return b;
}

// ---------------------------------------------------------------- launch options (menu, localStorage)

type MenuMode = 'hvc' | 'cvc';
interface MenuChoice { mode: MenuMode; side: 'player' | 'enemy'; waves: WavesOption }
const CHOICE_KEY = 'td.launch.v1';

function loadChoice(): MenuChoice {
  const d: MenuChoice = { mode: 'hvc', side: 'player', waves: 'world' };
  try {
    const o = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? '{}') as Partial<MenuChoice>;
    return {
      mode: o.mode === 'cvc' ? 'cvc' : d.mode,
      side: o.side === 'enemy' ? 'enemy' : d.side,
      waves: o.waves === 'off' ? 'off' : d.waves,
    };
  } catch {
    return d;
  }
}

function saveChoice(c: MenuChoice): void {
  try { localStorage.setItem(CHOICE_KEY, JSON.stringify(c)); } catch { /* no storage */ }
}

function launchOf(c: MenuChoice): LaunchOptions {
  if (c.mode === 'cvc') return { player: 'ai', enemy: 'ai', waves: c.waves };
  return c.side === 'enemy' ? { player: 'ai', enemy: 'human', waves: c.waves } : { player: 'human', enemy: 'ai', waves: c.waves };
}

function select<T extends string>(options: [T, string][], value: T, onChange: (v: T) => void): HTMLSelectElement {
  const s = el('select');
  for (const [v, text] of options) {
    const o = el('option', '', text);
    o.value = v;
    s.append(o);
  }
  s.value = value;
  s.addEventListener('change', () => onChange(s.value as T));
  return s;
}

function menuOptions(choice: MenuChoice): HTMLElement {
  const box = el('div', 'menu-options');
  const sideSel = select<'player' | 'enemy'>([['player', 'Blue (player)'], ['enemy', 'Red (enemy)']], choice.side, (v) => { choice.side = v; saveChoice(choice); });
  const sideLbl = el('span', 'muted', 'Play as');
  const sync = () => { sideSel.disabled = choice.mode === 'cvc'; };
  const modeSel = select<MenuMode>([['hvc', 'Human vs Computer'], ['cvc', 'Computer vs Computer (watch)']], choice.mode, (v) => {
    choice.mode = v;
    saveChoice(choice);
    sync();
  });
  const waves = el('input');
  waves.type = 'checkbox';
  waves.checked = choice.waves !== 'off';
  waves.addEventListener('change', () => { choice.waves = waves.checked ? 'world' : 'off'; saveChoice(choice); });
  const wavesLbl = el('label', 'check');
  wavesLbl.append(waves, el('span', '', 'Waves from the world'));
  sync();
  box.append(el('span', 'muted', 'Mode'), modeSel, sideLbl, sideSel, el('span', 'muted', 'Waves'), wavesLbl);
  return box;
}

function showMenu(message?: { text: string; details?: string[] }): void {
  clear();
  const { source, errors } = getDefaultWorld();
  const choice = loadChoice();
  const menu = el('div', 'menu');
  menu.append(
    el('h1', '', 'Tower Defense RTS'),
    el('div', 'muted', 'Hold the line. Keep the ammo flowing.'),
    menuOptions(choice),
  );
  const buttons = el('div', 'menu-buttons');
  buttons.append(
    button('Play demo', () => startGame(getDefaultWorld().world, launchOf(choice)), 'primary'),
    button('Network game…', () => openNetDialog({
      world: getDefaultWorld().world,
      worldLabel: 'demo world',
      waves: choice.waves,
      onStart: startNetGame,
    })),
    button('Editor', showEditorChooser),
    button('Import world JSON…', () => importWorld(launchOf(choice))),
    button('Settings', () => openSettingsDialog()),
  );
  menu.append(buttons);
  menu.append(el('div', 'muted small-text', `Demo world: ${source}`));
  const msgs = message ?? (errors.length ? { text: 'default-world.json failed validation:', details: errors } : undefined);
  if (msgs) {
    const box = el('div', 'menu-error');
    box.append(el('div', '', msgs.text));
    if (msgs.details?.length) {
      const ul = el('ul');
      for (const d of msgs.details.slice(0, 12)) ul.append(el('li', '', d));
      if (msgs.details.length > 12) ul.append(el('li', '', `…and ${msgs.details.length - 12} more`));
      box.append(ul);
    }
    menu.append(box);
  }
  app.append(menu);
}

function showEditorChooser(): void {
  clear();
  const menu = el('div', 'menu');
  menu.append(el('h1', '', 'Editor'), el('div', 'muted', 'Start editing from:'));
  const buttons = el('div', 'menu-buttons');
  const auto = loadSlot(AUTOSAVE_SLOT);
  if (auto && auto.world && typeof auto.world === 'object') {
    const when = new Date(auto.info.savedAt).toLocaleString();
    buttons.append(button(`Continue autosave: ${auto.info.name} (${when})`, () => openEditor(auto.world), 'primary'));
  }
  buttons.append(
    button('Demo world', () => openEditor(getDefaultWorld().world), auto ? '' : 'primary'),
    button('New empty world', () => openEditor(template())),
    button('Back', () => showMenu(), 'ghost'),
  );
  menu.append(buttons);
  app.append(menu);
}

function openEditor(world: WorldInput): void {
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  editor = mountEditor(screen, world, {
    onPlay: (w) => playFromEditor(w),
    onExit: () => showMenu(),
  });
}

/** Runs the game on top of the (hidden) editor; the game's Menu button returns to the editor. */
function playFromEditor(world: World): void {
  const ed = editor;
  if (!ed) return;
  ed.setHidden(true);
  const screen = el('div', 'screen');
  app.append(screen);
  game = new Game(screen, world, {
    onExit: () => {
      game?.destroy();
      game = null;
      screen.remove();
      ed.setHidden(false);
    },
  });
}

function importWorld(launch: LaunchOptions): void {
  const input = el('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    if (!f) return;
    let json: unknown;
    try {
      json = JSON.parse(await f.text());
    } catch (err) {
      showMenu({ text: `${f.name}: not valid JSON`, details: [String(err)] });
      return;
    }
    const r = parseWorld(json);
    if (r.world) startGame(r.world, launch);
    else showMenu({ text: `${f.name}: world validation failed`, details: r.errors });
  });
  input.click();
}

function exitToMenu(message?: string): void {
  showMenu(message ? { text: message } : undefined);
}

function startGame(world: World, launch: LaunchOptions): void {
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  game = new Game(screen, world, { onExit: exitToMenu, launch });
}

function startNetGame(world: World, net: NetGameOptions, waves: WavesOption): void {
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  const launch: LaunchOptions = net.side === 'player'
    ? { player: 'human', enemy: 'remote', waves }
    : { player: 'remote', enemy: 'human', waves };
  game = new Game(screen, world, { onExit: exitToMenu, launch, net });
}

showMenu();
