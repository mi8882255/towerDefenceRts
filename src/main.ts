/// <reference types="vite/client" />
/** Entry point: main menu -> game screen / world editor (play tests return to the editor). */
import './ui/style.css';
import type { World, WorldInput } from './core/schema';
import { Game, type NetGameOptions } from './ui/game';
import type { Command, GameState } from './core/types';
import { asFogOption, asVictoryOption, type FogOption, type LaunchOptions, type VictoryOption, type WavesOption } from './net/protocol';
import { openNetDialog } from './ui/net-dialog';
import { getDefaultWorld, parseWorld } from './ui/sim-factory';
import { mountEditor, type EditorHandle } from './editor/editor';
import { AUTOSAVE_SLOT, loadSlot, template } from './editor/io';
import { openSettingsDialog } from './ui/settings-dialog';
import { getLang, locMeta, onLangChange, t } from './i18n';
import { langSwitcher } from './ui/lang-switch';
import { openEncyclopedia } from './ui/help-view';
import { buildDefIndex } from './core/defs';
import { arcadeLevels, isLevelOpen, loadProgress, markCompleted } from './ui/arcade';
import { clearStoredSave, loadStoredSave, parseSaveText, type LoadedSave } from './ui/save24';
import { randomMapScreen } from './ui/randommap';
import { markSimpleCompleted, nextInSeries, simpleLevels, simpleScreen } from './ui/simple';

const app = document.getElementById('app')!;
document.documentElement.lang = getLang();
let game: Game | null = null;
let editor: EditorHandle | null = null;
/** editor mount point + options, for re-mounting it in another language */
let editorMount: { screen: HTMLElement; opts: Parameters<typeof mountEditor>[2] } | null = null;
/** re-renders the current menu-like screen (null while a game / the editor is shown) */
let rerender: (() => void) | null = null;
/** the editor is hidden under a play test */
let editorHidden = false;

function clear(): void {
  game?.destroy();
  game = null;
  editor?.destroy();
  editor = null;
  editorMount = null;
  editorHidden = false;
  rerender = null;
  app.replaceChildren();
}

onLangChange(() => {
  document.title = t('menu.title');
  if (rerender) { rerender(); return; }
  // the game re-localises its own HUD; the editor (possibly hidden under a play test) is re-mounted
  if (editor && editorMount) {
    const old = editor;
    const tab = old.currentTab();
    const store = old.store;
    old.destroy();
    editor = mountEditor(editorMount.screen, store.world, { ...editorMount.opts, store, initialTab: tab });
    if (editorHidden) editor.setHidden(true);
  }
});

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
interface MenuChoice { mode: MenuMode; side: 'player' | 'enemy'; waves: WavesOption; fog: FogOption; victory: VictoryOption }
const CHOICE_KEY = 'td.launch.v1';

function loadChoice(): MenuChoice {
  const d: MenuChoice = { mode: 'hvc', side: 'player', waves: 'world', fog: 'world', victory: 'world' };
  try {
    const o = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? '{}') as Partial<MenuChoice>;
    return {
      mode: o.mode === 'cvc' ? 'cvc' : d.mode,
      side: o.side === 'enemy' ? 'enemy' : d.side,
      waves: o.waves === 'off' ? 'off' : d.waves,
      fog: asFogOption(o.fog),
      victory: asVictoryOption(o.victory),
    };
  } catch {
    return d;
  }
}

function saveChoice(c: MenuChoice): void {
  try { localStorage.setItem(CHOICE_KEY, JSON.stringify(c)); } catch { /* no storage */ }
}

function launchOf(c: MenuChoice): LaunchOptions {
  const o = { waves: c.waves, fog: c.fog, victory: c.victory };
  if (c.mode === 'cvc') return { player: 'ai', enemy: 'ai', ...o };
  return c.side === 'enemy' ? { player: 'ai', enemy: 'human', ...o } : { player: 'human', enemy: 'ai', ...o };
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
  const sideSel = select<'player' | 'enemy'>([['player', t('menu.sideBlue')], ['enemy', t('menu.sideRed')]], choice.side, (v) => { choice.side = v; saveChoice(choice); });
  const sideLbl = el('span', 'muted', t('menu.playAs'));
  const sync = () => { sideSel.disabled = choice.mode === 'cvc'; };
  const modeSel = select<MenuMode>([['hvc', t('menu.hvc')], ['cvc', t('menu.cvc')]], choice.mode, (v) => {
    choice.mode = v;
    saveChoice(choice);
    sync();
  });
  const waves = el('input');
  waves.type = 'checkbox';
  waves.checked = choice.waves !== 'off';
  waves.addEventListener('change', () => { choice.waves = waves.checked ? 'world' : 'off'; saveChoice(choice); });
  const wavesLbl = el('label', 'check');
  wavesLbl.append(waves, el('span', '', t('menu.wavesFromWorld')));
  // phase 10a: fog of war and victory condition at launch
  const fogSel = select<FogOption>(
    (['world', 'off', 'territory', 'vision'] as const).map((v) => [v, t(`fog.${v}`)]), choice.fog,
    (v) => { choice.fog = v; saveChoice(choice); });
  fogSel.title = t('menu.fogTip');
  const victorySel = select<VictoryOption>(
    (['world', 'hq', 'survive'] as const).map((v) => [v, t(`victory.${v}`)]), choice.victory,
    (v) => { choice.victory = v; saveChoice(choice); });
  victorySel.title = t('menu.victoryTip');
  sync();
  box.append(el('span', 'muted', t('menu.language')), langSwitcher(), el('span', 'muted', t('menu.mode')), modeSel, sideLbl, sideSel, el('span', 'muted', t('menu.waves')), wavesLbl,
    el('span', 'muted', t('menu.fog')), fogSel, el('span', 'muted', t('menu.victory')), victorySel);
  return box;
}

function errorBox(text: string, details?: string[]): HTMLElement {
  const box = el('div', 'menu-error');
  box.append(el('div', '', text));
  if (details?.length) {
    const ul = el('ul');
    for (const d of details.slice(0, 12)) ul.append(el('li', '', d));
    if (details.length > 12) ul.append(el('li', '', t('menu.andMore', { n: details.length - 12 })));
    box.append(ul);
  }
  return box;
}

function showMenu(message?: { text: string; details?: string[] }): void {
  clear();
  rerender = () => showMenu(message);
  const { world: demo, source, errors } = getDefaultWorld();
  const choice = loadChoice();
  const menu = el('div', 'menu');
  menu.append(
    el('h1', '', t('menu.title')),
    el('div', 'muted', t('menu.tagline')),
    menuOptions(choice),
  );
  const buttons = el('div', 'menu-buttons');
  const levels = arcadeLevels();
  const stored = loadStoredSave();
  if (stored?.save) {
    const sv = stored.save;
    const when = sv.savedAt ? new Date(sv.savedAt).toLocaleString(getLang()) : '';
    buttons.append(button(t('sv24.continue', { when }), () => openContinue(sv), 'primary'));
  }
  buttons.append(
    button(t('menu.playDemo'), () => startGame(getDefaultWorld().world, launchOf(choice)), 'primary'),
    button(levels.length ? t('menu.arcadeN', { n: levels.length }) : t('menu.arcade'), showArcade),
    button(t('menu.simple'), showSimple),
    button(t('menu.randomMap'), showRandomMap),
    button(t('menu.network'), () => openNetDialog({
      world: getDefaultWorld().world,
      worldLabel: t('menu.demoWorldLabel'),
      waves: choice.waves,
      fog: choice.fog,
      victory: choice.victory,
      onStart: startNetGame,
    })),
    button(t('menu.encyclopedia'), () => openEncyclopedia({ world: demo, defs: buildDefIndex(demo), side: null })),
    button(t('menu.editor'), showEditorChooser),
    button(t('menu.import'), () => importWorld(launchOf(choice))),
    button(t('sv24.load'), loadSaveFile),
    button(t('menu.settings'), () => openSettingsDialog()),
  );
  menu.append(buttons);
  menu.append(el('div', 'muted small-text', t('menu.demoSource', { source })));
  const msgs = message ?? (stored && !stored.save ? { text: t('sv24.invalid'), details: stored.errors } : undefined) ?? (errors.length ? { text: t('menu.demoInvalid'), details: errors } : undefined);
  if (msgs) menu.append(errorBox(msgs.text, msgs.details));
  app.append(menu);
}

// ---------------------------------------------------------------- arcade

function showArcade(): void {
  clear();
  rerender = showArcade;
  const levels = arcadeLevels();
  const progress = loadProgress();
  const menu = el('div', 'menu arcade-menu');
  const head = el('div', 'row arcade-head');
  head.append(el('h1', 'grow', t('arcade.title')), langSwitcher());
  menu.append(head);
  if (!levels.length) {
    menu.append(el('div', 'muted', t('arcade.none')));
  } else {
    const done = levels.filter((l) => progress.completed.includes(l.id)).length;
    menu.append(el('div', 'muted', t('arcade.progress', { done, total: levels.length })));
    const list = el('div', 'arcade-list');
    levels.forEach((lv, i) => {
      const open = isLevelOpen(levels, i, progress);
      const completed = progress.completed.includes(lv.id);
      const row = el('div', `arcade-level${open ? '' : ' locked'}${completed ? ' done' : ''}`);
      const info = el('div', 'grow-col');
      const name = lv.world ? locMeta(lv.world.meta, 'name') : lv.id;
      info.append(el('div', 'arcade-name', /^\d/.test(name) ? name : `${i + 1}. ${name}`));
      if (lv.world) {
        const desc = locMeta(lv.world.meta, 'description');
        if (desc) info.append(el('div', 'muted small-text', desc));
      } else {
        info.append(el('div', 'menu-error small-text', t('arcade.invalid', { errors: lv.errors.slice(0, 2).join('; ') })));
      }
      const status = el('span', `tag${completed ? ' good' : ''}`, completed ? t('arcade.completed') : open ? t('arcade.open') : t('arcade.locked'));
      const play = button(completed ? t('arcade.replay') : t('arcade.play'), () => startArcadeLevel(i), completed ? '' : 'primary');
      play.disabled = !open || !lv.world;
      row.append(info, status, play);
      list.append(row);
    });
    menu.append(list);
  }
  const buttons = el('div', 'menu-buttons');
  buttons.append(button(t('ui.back'), () => showMenu(), 'ghost'));
  menu.append(buttons);
  app.append(menu);
}

function startArcadeLevel(i: number): void {
  const levels = arcadeLevels();
  const fog = loadChoice().fog; // the menu's fog option applies to arcade levels too ('world' = the level's own)
  const lv = levels[i];
  if (!lv?.world) return;
  const hasNext = i + 1 < levels.length && !!levels[i + 1].world;
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  game = new Game(screen, lv.world, {
    onExit: (m) => (m ? showMenu({ text: m }) : showArcade()),
    launch: { player: 'human', enemy: 'ai', waves: 'world', fog },
    worldAi: true,
    onOutcome: (won) => { if (won) markCompleted(lv.id); },
    next: hasNext
      ? { label: t('arcade.next'), start: () => startArcadeLevel(i + 1) }
      : { label: t('arcade.backToList'), start: () => showArcade() },
  });
}

// ---------------------------------------------------------------- simple mode (phase 10b, ui/simple.ts)

function showSimple(): void {
  clear();
  rerender = showSimple;
  app.append(simpleScreen({
    onBack: () => showMenu(),
    playLevel: startSimpleLevel,
    // any world in simple mode: the menu's launch options, but always the human player vs the computer
    playCustom: (world) => startGame(world, { ...launchOf(loadChoice()), player: 'human', enemy: 'ai' }),
  }));
}

function startSimpleLevel(id: string): void {
  const lv = simpleLevels().find((l) => l.id === id);
  if (!lv?.world) return;
  const next = nextInSeries(id);
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  game = new Game(screen, lv.world, {
    onExit: (m) => (m ? showMenu({ text: m }) : showSimple()),
    launch: { player: 'human', enemy: 'ai', waves: 'world', fog: loadChoice().fog },
    worldAi: true,
    onOutcome: (won) => { if (won) markSimpleCompleted(lv.id); },
    next: next?.world
      ? { label: t('arcade.next'), start: () => startSimpleLevel(next.id) }
      : { label: t('arcade.backToList'), start: () => showSimple() },
  });
}

// ---------------------------------------------------------------- random map / duel (phase 11b, ui/randommap.ts)

function showRandomMap(): void {
  clear();
  rerender = showRandomMap;
  app.append(randomMapScreen({
    onBack: () => showMenu(),
    play: startGeneratedGame,
    openEditor: (world) => openEditor(world),
  }));
}

/** Human (Blue) vs the world's own computer opponent; the menu's fog / victory options apply. */
function startGeneratedGame(world: World): void {
  const choice = loadChoice();
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  game = new Game(screen, world, {
    onExit: (m) => (m ? showMenu({ text: m }) : showRandomMap()),
    launch: { player: 'human', enemy: 'ai', waves: choice.waves, fog: choice.fog, victory: choice.victory },
    worldAi: true,
  });
}

// ---------------------------------------------------------------- editor

function showEditorChooser(): void {
  clear();
  rerender = showEditorChooser;
  const menu = el('div', 'menu');
  menu.append(el('h1', '', t('menu.editor')), el('div', 'muted', t('edc.startFrom')));
  const buttons = el('div', 'menu-buttons');
  const auto = loadSlot(AUTOSAVE_SLOT);
  if (auto && auto.world && typeof auto.world === 'object') {
    const when = new Date(auto.info.savedAt).toLocaleString(getLang());
    buttons.append(button(t('edc.continue', { name: auto.info.name, when }), () => openEditor(auto.world), 'primary'));
  }
  buttons.append(
    button(t('edc.demo'), () => openEditor(getDefaultWorld().world), auto ? '' : 'primary'),
    button(t('edc.empty'), () => openEditor(template())),
    button(t('ui.back'), () => showMenu(), 'ghost'),
  );
  menu.append(buttons);
  app.append(menu);
}

function openEditor(world: WorldInput): void {
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  const opts = {
    onPlay: (w: World) => playFromEditor(w),
    onExit: () => showMenu(),
  };
  editorMount = { screen, opts };
  editor = mountEditor(screen, world, opts);
}

/** Runs the game on top of the (hidden) editor; the game's Menu button returns to the editor. */
function playFromEditor(world: World): void {
  if (!editor) return;
  editor.setHidden(true);
  editorHidden = true;
  const screen = el('div', 'screen');
  app.append(screen);
  game = new Game(screen, world, {
    onExit: () => {
      game?.destroy();
      game = null;
      screen.remove();
      editorHidden = false;
      editor?.setHidden(false);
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
      showMenu({ text: t('menu.notJson', { file: f.name }), details: [String(err)] });
      return;
    }
    const r = parseWorld(json);
    if (r.world) startGame(r.world, launch);
    else showMenu({ text: t('menu.invalidWorld', { file: f.name }), details: r.errors });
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

// ---------------------------------------------------------------- continue a saved game (phase 24b, ui/save24.ts)

/** Saved launch options for a local game: the remote peer becomes the computer. */
function localLaunchOf(save: LoadedSave): LaunchOptions {
  const c = (v: LaunchOptions['player']) => (v === 'remote' ? 'ai' : v);
  return { ...save.launch, player: c(save.launch.player), enemy: c(save.launch.enemy) };
}

function startSavedGame(save: LoadedSave): void {
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  game = new Game(screen, save.world, {
    onExit: exitToMenu, launch: localLaunchOf(save), seed: save.seed, worldAi: true, resume: { state: save.state, pending: save.pending },
  });
}

/** Chooser: continue here / host online / delete the save. */
function openContinue(save: LoadedSave): void {
  const overlay = el('div', 'modal-overlay');
  const box = el('div', 'modal panel');
  overlay.append(box);
  const close = () => overlay.remove();
  const row = el('div', 'row');
  row.append(
    button(t('sv24.local'), () => { close(); startSavedGame(save); }, 'primary'),
    button(t('sv24.host'), () => {
      close();
      openNetDialog({
        world: save.world, worldLabel: locMeta(save.world.meta, 'name'), waves: save.launch.waves, fog: save.launch.fog, victory: save.launch.victory,
        resume: { state: save.state, pending: save.pending }, onStart: startNetGame,
      });
    }),
    button(t('sv24.delete'), () => { close(); clearStoredSave(); showMenu(); }, 'ghost'),
    button(t('ui.cancel'), close, 'ghost'),
  );
  box.append(el('h2', '', t('sv24.title')), row);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  document.body.append(overlay);
}

function loadSaveFile(): void {
  const input = el('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    if (!f) return;
    const r = parseSaveText(await f.text());
    if (r.save) openContinue(r.save);
    else showMenu({ text: t('sv24.notJson', { file: f.name }), details: r.errors });
  });
  input.click();
}

function startNetGame(world: World, net: NetGameOptions, o: Pick<LaunchOptions, 'waves' | 'fog' | 'victory'>, resume?: { state: GameState; pending: Command[] }): void {
  clear();
  const screen = el('div', 'screen');
  app.append(screen);
  const launch: LaunchOptions = net.side === 'player'
    ? { player: 'human', enemy: 'remote', ...o }
    : { player: 'remote', enemy: 'human', ...o };
  game = new Game(screen, world, { onExit: exitToMenu, launch, net, resume });
}

document.title = t('menu.title');
showMenu();
