/// <reference types="vite/client" />
/** Entry point: main menu -> game screen (editor is a placeholder for now). */
import './ui/style.css';
import type { World } from './core/schema';
import { Game } from './ui/game';
import { getDefaultWorld, parseWorld } from './ui/sim-factory';

const app = document.getElementById('app')!;
let game: Game | null = null;

function clear(): void {
  game?.destroy();
  game = null;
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

function showMenu(message?: { text: string; details?: string[] }): void {
  clear();
  const { source, errors } = getDefaultWorld();
  const menu = el('div', 'menu');
  menu.append(
    el('h1', '', 'Tower Defense RTS'),
    el('div', 'muted', 'Hold the line. Keep the ammo flowing.'),
  );
  const buttons = el('div', 'menu-buttons');
  buttons.append(
    button('Play demo', () => startGame(getDefaultWorld().world), 'primary'),
    button('Editor', showEditorPlaceholder),
    button('Import world JSON…', importWorld),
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

function showEditorPlaceholder(): void {
  clear();
  const menu = el('div', 'menu');
  menu.append(el('h1', '', 'Editor'), el('div', 'muted', 'The world editor is not implemented yet.'), button('Back', () => showMenu()));
  app.append(menu);
}

function importWorld(): void {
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
    if (r.world) startGame(r.world);
    else showMenu({ text: `${f.name}: world validation failed`, details: r.errors });
  });
  input.click();
}

function startGame(world: World): void {
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  game = new Game(screen, world, { onExit: () => showMenu() });
}

showMenu();
