/**
 * Definitions editor (section 'defs') and waves & rules editor (section 'waves').
 * Forms are generated from the World JSON Schema (see form.ts); id references
 * come from refs.ts. All edits go through EditorStore.update('defs', ...).
 */
import './defs-editor.css';
import type { EditorStore } from './store';
import { applyErrors, btn, captureView, el, errorMap, renderForm, renderNode, type EditOpts, type FormHost } from './form';
import { fmtPath, getAt, parsePath, schemaAt, setAt, worldJsonSchema, type Path } from './json-schema';
import {
  blankAt, blankItem, collectionItems, collectionLabel, COLLECTION_PATH, describePath, duplicateItem,
  findReferences, refOptions, type Collection,
} from './refs';
import { t as tr, tOr } from '../i18n';

/** Display label of a side value ('player' / 'enemy'); unknown values are shown as-is. */
const sideLabel = (s: unknown) => tOr(`ed.side.${String(s)}`, String(s));

export interface DefsEditorOpts {
  section?: 'defs' | 'waves';
  /** user-facing notice (e.g. a rejected edit) */
  notify?: (text: string, kind?: 'info' | 'warn') => void;
}

const DEF_COLLECTIONS: Collection[] = [
  'armorClasses', 'ammoTypes', 'weapons', 'towers', 'units', 'buildings', 'upgrades', 'terrainTypes',
];

const SPAWN_COLORS = ['#4f9bff', '#ff5a4f', '#e6a23c', '#5fd35f', '#c77dff', '#3cc9c9', '#ff8ad8', '#b0b84a'];

/** Shared UI state across re-mounts (selection survives tab switches). */
const uiState = {
  coll: 'weapons' as Collection,
  selected: new Map<Collection, { id: string; index: number }>(),
  filter: '',
  renameRefs: true,
};

export function mountDefsEditor(root: HTMLElement, store: EditorStore, opts: DefsEditorOpts = {}): () => void {
  const section = opts.section ?? 'defs';
  const container = el('div', `de-root de-${section}`);
  root.append(container);

  let structuralPending = false;
  let selfEditing = false;
  let hiddenTimer: number | undefined;
  let softTimer: number | undefined;
  let errors = new Map<string, string[]>();
  let errorList: string[] = [];

  const revalidate = () => {
    errorList = store.validate().errors;
    errors = errorMap(errorList);
  };

  const host: FormHost = {
    root: worldJsonSchema(),
    world: () => store.world,
    set(path, value, o: EditOpts = {}) {
      if (terrainCharEdit(path, value, o)) return;
      this.mutate((w) => setAt(w, path, value, (p) => schemaAt(host.root, p, w)?.default), o);
    },
    mutate(fn, o: EditOpts = {}) {
      structuralPending = Boolean(o.structural);
      selfEditing = true;
      try { store.update('defs', fn, o.coalesce); } finally { selfEditing = false; }
    },
    endCoalesce(key: string) { store.endCoalesce(key); },
    get renameRefs() { return uiState.renameRefs; },
    set renameRefs(v: boolean) { uiState.renameRefs = v; },
  };

  /**
   * terrainTypes[i].char edits rewrite map.rows in the same undo step; a char already used by
   * another terrain type is rejected. Clearing the field first (backspace, then type) is
   * supported: the char before clearing is remembered per terrain index.
   */
  const charBeforeClear = new Map<number, string>();
  function terrainCharEdit(path: Path, value: unknown, o: EditOpts): boolean {
    if (path.length !== 3 || path[0] !== 'terrainTypes' || typeof path[1] !== 'number' || path[2] !== 'char') return false;
    const i = path[1];
    const list = (Array.isArray(store.world.terrainTypes) ? store.world.terrainTypes : []) as any[];
    const taken = (c: string) => list.findIndex((t, j) => j !== i && t?.char === c);
    const cur = list[i]?.char;
    const remembered = charBeforeClear.get(i);
    const from = typeof cur === 'string' && cur.length === 1 ? cur
      : remembered !== undefined && taken(remembered) < 0 ? remembered : undefined;
    if (typeof value !== 'string' || value.length !== 1) {
      if (from !== undefined) charBeforeClear.set(i, from);
      return false; // intermediate / invalid value: plain set, validation shows it
    }
    const clash = taken(value);
    if (clash >= 0) {
      opts.notify?.(tr('ed.defs.charTaken', { ch: value, id: String(list[clash]?.id) }), 'warn');
      fullRender(); // put the old value back into the input
      return true;
    }
    charBeforeClear.delete(i);
    host.mutate((w: any) => {
      w.terrainTypes[i].char = value;
      if (from !== undefined && from !== value && Array.isArray(w.map?.rows)) {
        w.map.rows = w.map.rows.map((r: unknown) => (typeof r === 'string' ? r.split(from).join(value) : r));
      }
    }, o);
    return true;
  }

  // ---------------------------------------------------------------- rendering
  const view = section === 'defs' ? defsView(container, store, host, () => errorList, () => errors)
    : wavesView(container, store, host, () => errorList, () => errors);

  const fullRender = () => {
    revalidate();
    const restore = captureView(container);
    view.render();
    applyErrors(container, errors);
    restore();
  };

  const softRefresh = () => {
    window.clearTimeout(softTimer);
    softTimer = window.setTimeout(() => {
      revalidate();
      view.soft();
      applyErrors(container, errors);
    }, 120);
  };

  const unsub = store.subscribe((_w, origin) => {
    // Both panels (defs + waves) write with origin 'defs'; only our own edits may skip the full render.
    if (selfEditing && origin === 'defs' && !structuralPending) softRefresh();
    else if (!selfEditing && container.getClientRects().length === 0) {
      // hidden tab: coalesce bursts of external edits (e.g. typing in the other panel)
      window.clearTimeout(hiddenTimer);
      hiddenTimer = window.setTimeout(fullRender, 250);
    } else fullRender();
    structuralPending = false;
  });

  // Focus requests (clicked validation errors). The shell has already switched to our tab.
  const mine = (fp: string) => (section === 'waves'
    ? /^(waves|meta|rules|formatVersion)\b/.test(fp)
    : !/^(map|waves|meta|rules|formatVersion)\b/.test(fp));
  const unsubFocus = store.onFocus((fp) => {
    if (!mine(fp)) return;
    window.clearTimeout(hiddenTimer);
    view.reveal?.(parsePath(fp));
    fullRender();
    revealField(container, parsePath(fp));
  });

  fullRender();

  return () => {
    unsub();
    unsubFocus();
    window.clearTimeout(softTimer);
    window.clearTimeout(hiddenTimer);
    container.remove();
  };
}

interface View {
  render(): void;
  soft(): void;
  /** Prepare UI state (selection) so that `path` is rendered. */
  reveal?(path: Path): void;
}

/**
 * Scrolls to and highlights the control for `path` (or its closest rendered ancestor).
 * Controls carry `data-fp`; item containers use role 'row'.
 */
function revealField(container: HTMLElement, path: Path): void {
  for (let n = path.length; n > 0; n--) {
    const fp = fmtPath(path.slice(0, n));
    const cands = [...container.querySelectorAll<HTMLElement>(`[data-fp="${CSS.escape(fp)}"]`)]
      .filter((e) => e.getClientRects().length > 0);
    if (!cands.length) continue;
    const order = ['v', 'key', 'list', 'null', 'row', 'add', 'slider', 'color'];
    cands.sort((a, b) => order.indexOf(a.dataset.role ?? 'v') - order.indexOf(b.dataset.role ?? 'v'));
    const e = cands[0];
    e.scrollIntoView({ block: 'center' });
    // highlight the whole field row when there is one
    const hl = e.closest<HTMLElement>('.de-field, .de-rec-row, .de-chip, .de-card') ?? e;
    hl.classList.remove('de-focus-flash');
    void hl.offsetWidth; // restart the animation
    hl.classList.add('de-focus-flash');
    window.setTimeout(() => hl.classList.remove('de-focus-flash'), 2000);
    if (e.matches('input, select, textarea')) e.focus({ preventScroll: true });
    return;
  }
}

/** Errors under an item path such as `units[3]` (exact or followed by `.` / `[`). */
function errorsUnder(errs: string[], prefix: string): string[] {
  return errs.filter((e) => {
    if (!e.startsWith(prefix)) return false;
    const c = e.charAt(prefix.length);
    return c === '.' || c === '[' || c === ':';
  });
}

// ===================================================================== defs

function defsView(root: HTMLElement, store: EditorStore, host: FormHost, errList: () => string[], _errs: () => Map<string, string[]>): View {
  const colsPane = el('div', 'de-pane de-colls');
  const itemsPane = el('div', 'de-pane de-items');
  const formPane = el('div', 'de-pane de-formpane');
  formPane.dataset.scroll = 'form';
  root.append(colsPane, itemsPane, formPane);

  // items pane: toolbar (persistent, so the filter box keeps focus) + list
  const toolbar = el('div', 'de-toolbar');
  const filter = el('input', 'de-input de-filter');
  filter.type = 'search';
  filter.placeholder = tr('ed.defs.filter');
  filter.value = uiState.filter;
  filter.addEventListener('input', () => { uiState.filter = filter.value; renderItems(); });
  const addBtn = btn(tr('ed.defs.new'), tr('ed.defs.newHint'), () => addItem(), 'small primary');
  toolbar.append(filter, addBtn);
  const itemList = el('div', 'de-itemlist');
  itemList.dataset.scroll = 'items';
  itemsPane.append(toolbar, itemList);

  let confirmDelete: number | null = null;

  const items = () => collectionItems(store.world, uiState.coll);
  const arr = (): any[] => (getAt(store.world, COLLECTION_PATH[uiState.coll]) as any[]) ?? [];

  /** Index of the selected item: by id first, else the remembered index (clamped). */
  const selectedIndex = (): number => {
    const list = items();
    if (!list.length) return -1;
    const sel = uiState.selected.get(uiState.coll);
    if (!sel) return 0;
    const byId = list.findIndex((i) => i.id === sel.id);
    if (byId >= 0 && (list[sel.index]?.id !== sel.id)) return byId;
    return Math.min(sel.index, list.length - 1);
  };
  const select = (index: number) => {
    const it = items()[index];
    if (it) uiState.selected.set(uiState.coll, { id: it.id, index });
    confirmDelete = null;
  };

  const itemErrCount = (coll: Collection, i: number) =>
    errorsUnder(errList(), `${fmtPath([...COLLECTION_PATH[coll], i])}`).length;

  function renderColls() {
    colsPane.replaceChildren(el('div', 'de-pane-title', tr('ed.defs.collections')));
    for (const c of DEF_COLLECTIONS) {
      const n = collectionItems(store.world, c).length;
      const errs = errorsUnder(errList(), fmtPath(COLLECTION_PATH[c])).length;
      const b = el('button', 'de-coll' + (c === uiState.coll ? ' active' : ''));
      b.type = 'button';
      b.append(el('span', 'de-coll-name', collectionLabel(c)), el('span', 'de-count', String(n)));
      if (errs) b.append(el('span', 'de-errbadge', String(errs)));
      b.addEventListener('click', () => {
        uiState.coll = c;
        confirmDelete = null;
        renderAll();
      });
      colsPane.append(b);
    }
  }

  function renderItems() {
    const q = uiState.filter.trim().toLowerCase();
    const sel = selectedIndex();
    itemList.replaceChildren();
    const list = items();
    for (const it of list) {
      if (q && !it.id.toLowerCase().includes(q) && !it.name.toLowerCase().includes(q)) continue;
      const row = el('button', 'de-item' + (it.index === sel ? ' active' : ''));
      row.type = 'button';
      const color = arr()[it.index]?.color;
      if (typeof color === 'string') {
        const sw = el('span', 'de-swatch');
        sw.style.background = color;
        row.append(sw);
      }
      row.append(el('span', 'de-item-name', it.name || it.id), el('span', 'de-item-id', it.id));
      const ne = itemErrCount(uiState.coll, it.index);
      if (ne) row.append(el('span', 'de-errbadge', String(ne)));
      row.addEventListener('click', () => { select(it.index); renderItems(); renderFormPane(); });
      itemList.append(row);
    }
    if (!list.length) itemList.append(el('div', 'muted de-empty', tr('ed.defs.noItems')));
  }

  function renderFormPane() {
    formPane.replaceChildren();
    const i = selectedIndex();
    if (i < 0) {
      formPane.append(el('div', 'muted de-empty', tr('ed.defs.emptyColl', { coll: collectionLabel(uiState.coll) })));
      return;
    }
    const it = items()[i];
    const path: Path = [...COLLECTION_PATH[uiState.coll], i];

    const head = el('div', 'de-formhead');
    head.append(el('div', 'de-formtitle', it.name || it.id), el('span', 'de-item-id', `${fmtPath(path)}`));
    const tools = el('span', 'de-card-tools');
    tools.append(
      btn(tr('ed.defs.duplicate'), tr('ed.defs.duplicateHint'), () => duplicate(i)),
      btn(tr('ed.defs.delete'), tr('ed.defs.deleteHint'), () => { confirmDelete = i; renderFormPane(); }, 'small danger'),
    );
    head.append(tools);
    formPane.append(head);

    if (confirmDelete === i) formPane.append(deleteConfirm(i, it.id));

    const errs = errorsUnder(errList(), fmtPath(path));
    const errBox = el('div', 'de-errors');
    errBox.dataset.errbox = '1';
    errBox.dataset.fp = fmtPath(path);
    errBox.dataset.role = 'row';
    fillErrors(errBox, errs, fmtPath(path));
    formPane.append(errBox);

    const usage = findReferences(store.world, uiState.coll, it.id);
    const tiles = terrainTiles(i);
    const used = el('div', 'de-usage muted small-text', (usage.length ? tr('ed.defs.usedIn', { n: usage.length }) : tr('ed.defs.notReferenced'))
      + (tiles !== null ? ` · ${tr('ed.defs.tiles', { n: tiles })}` : ''));
    if (usage.length) used.title = usage.map((h) => describePath(store.world, h.path)).join('\n');
    formPane.append(used);

    formPane.append(renderForm(host, path));
  }

  function fillErrors(box: HTMLElement, errs: string[], prefix: string) {
    box.replaceChildren();
    box.classList.toggle('hidden', !errs.length);
    for (const e of errs) box.append(el('div', '', e.startsWith(prefix) ? e.slice(prefix.length).replace(/^\./, '') || e : e));
  }

  function deleteConfirm(i: number, id: string): HTMLElement {
    const box = el('div', 'de-confirm');
    const usage = findReferences(store.world, uiState.coll, id);
    if (usage.length) {
      box.append(el('div', '', tr('ed.defs.referencedIn', { id, n: usage.length })));
      const ul = el('ul');
      for (const h of usage.slice(0, 20)) ul.append(el('li', '', describePath(store.world, h.path)));
      if (usage.length > 20) ul.append(el('li', '', tr('ed.more', { n: usage.length - 20 })));
      box.append(ul, el('div', 'small-text muted', tr('ed.defs.dangling')));
    } else {
      box.append(el('div', '', tr('ed.defs.deleteUnreferenced', { id })));
    }
    const tiles = terrainTiles(i);
    if (tiles) box.append(el('div', 'de-hint-warn', tr('ed.defs.tilesInvalid', { n: tiles })));
    const row = el('div', 'de-confirm-btns');
    row.append(
      btn(tr('ed.defs.confirmDelete'), tr('ed.defs.confirmDelete'), () => {
        confirmDelete = null;
        host.mutate((w) => { (getAt(w, COLLECTION_PATH[uiState.coll]) as unknown[]).splice(i, 1); }, { structural: true });
      }, 'small danger'),
      btn(tr('ed.defs.cancel'), tr('ed.defs.cancel'), () => { confirmDelete = null; renderFormPane(); }),
    );
    box.append(row);
    return box;
  }

  /** For terrain types: number of map tiles using the item's char (null for other collections). */
  function terrainTiles(i: number): number | null {
    if (uiState.coll !== 'terrainTypes') return null;
    const ch = arr()[i]?.char;
    if (typeof ch !== 'string' || !ch) return 0;
    let n = 0;
    for (const row of (store.world.map?.rows ?? []) as string[]) for (const c of row) if (c === ch) n++;
    return n;
  }

  function addItem() {
    const coll = uiState.coll;
    const item = blankItem(store.world, coll);
    const n = arr().length;
    uiState.selected.set(coll, { id: String(item.id), index: n });
    uiState.filter = '';
    filter.value = '';
    host.mutate((w) => {
      const p = COLLECTION_PATH[coll];
      if (!Array.isArray(getAt(w, p))) setAt(w, p, []);
      (getAt(w, p) as unknown[]).push(item);
    }, { structural: true });
    formPane.scrollTop = 0;
  }

  function duplicate(i: number) {
    const coll = uiState.coll;
    const copy = duplicateItem(store.world, coll, i);
    if (!copy) return;
    uiState.selected.set(coll, { id: String(copy.id), index: i + 1 });
    host.mutate((w) => { (getAt(w, COLLECTION_PATH[coll]) as unknown[]).splice(i + 1, 0, copy); }, { structural: true });
  }

  function renderAll() {
    renderColls();
    renderItems();
    renderFormPane();
  }

  return {
    render: renderAll,
    reveal(path) {
      for (const c of DEF_COLLECTIONS) {
        const cp = COLLECTION_PATH[c];
        if (path.length < cp.length || !cp.every((seg, k) => path[k] === seg)) continue;
        uiState.coll = c;
        confirmDelete = null;
        const idx = path[cp.length];
        if (typeof idx === 'number') {
          const it = collectionItems(store.world, c)[idx];
          if (it) uiState.selected.set(c, { id: it.id, index: idx });
          // make sure the filter does not hide the item
          if (uiState.filter) { uiState.filter = ''; filter.value = ''; }
        }
        return;
      }
    },
    soft() {
      // value edits: refresh list labels/badges and the error box; leave the form DOM alone
      renderColls();
      renderItems();
      const i = selectedIndex();
      const box = formPane.querySelector<HTMLElement>('[data-errbox]');
      if (box && i >= 0) {
        const p = fmtPath([...COLLECTION_PATH[uiState.coll], i]);
        fillErrors(box, errorsUnder(errList(), p), p);
        const title = formPane.querySelector('.de-formtitle');
        const it = items()[i];
        if (title && it) title.textContent = it.name || it.id;
        if (it) uiState.selected.set(uiState.coll, { id: it.id, index: i });
      }
    },
  };
}

// ===================================================================== waves

function wavesView(root: HTMLElement, store: EditorStore, host: FormHost, errList: () => string[], errs: () => Map<string, string[]>): View {
  const scroller = el('div', 'de-waves-scroll');
  scroller.dataset.scroll = 'waves';
  root.append(scroller);
  let timeline: HTMLElement | null = null;
  let globalErr: HTMLElement | null = null;

  const waves = (): any[] => (store.world.waves as any[]) ?? [];
  const writeWaves = (next: unknown[]) => host.set(['waves'], next, { structural: true });

  function section(title: string, ...children: HTMLElement[]): HTMLElement {
    const s = el('section', 'de-section');
    s.append(el('h3', 'de-section-title', title), ...children);
    return s;
  }

  function render() {
    scroller.replaceChildren();
    globalErr = el('div', 'de-errors');
    scroller.append(globalErr);
    fillGlobalErrors();

    const top = el('div', 'de-two');
    top.append(
      section(tr('ed.waves.world'), renderForm(host, ['meta'])),
      section(tr('ed.waves.rules'), renderForm(host, ['rules'])),
    );
    scroller.append(top);

    const tools = el('div', 'de-toolbar');
    tools.append(
      btn(tr('ed.waves.add'), tr('ed.waves.addHint'), addWave, 'small primary'),
      btn(tr('ed.waves.sort'), tr('ed.waves.sortHint'), () => {
        const sorted = waves().map((w, i) => [w, i] as const).sort((a, b) => (a[0].at - b[0].at) || (a[1] - b[1])).map((x) => x[0]);
        writeWaves(sorted);
      }),
      el('span', 'muted small-text', tr('ed.waves.count', { n: waves().length })),
    );
    timeline = el('div', 'de-timeline');
    renderTimeline();
    const list = el('div', 'de-wavelist');
    waves().forEach((w, i) => list.append(waveRow(w, i)));
    scroller.append(section(tr('ed.waves.title'), tools, timeline, list));
  }

  function fillGlobalErrors() {
    if (!globalErr) return;
    const relevant = errList().filter((e) => /^(meta|rules|waves|formatVersion)\b/.test(e));
    globalErr.replaceChildren(...relevant.map((e) => el('div', '', e)));
    globalErr.classList.toggle('hidden', !relevant.length);
  }

  function addWave() {
    const list = waves();
    const last = list[list.length - 1];
    const blank = blankAt(store.world, ['waves', list.length]) as any;
    if (last) {
      blank.at = (Number(last.at) || 0) + 20;
      blank.spawnId = last.spawnId;
      if (last.side) blank.side = last.side;
      blank.groups = structuredClone(last.groups);
    } else {
      const enemySpawn = (store.world.map?.spawns ?? []).find((s: any) => s.side === 'enemy');
      if (enemySpawn) blank.spawnId = enemySpawn.id;
    }
    writeWaves([...list, blank]);
  }

  function spawnColor(id: string): string {
    const idx = (store.world.map?.spawns ?? []).findIndex((s: any) => s.id === id);
    return idx < 0 ? '#666' : SPAWN_COLORS[idx % SPAWN_COLORS.length];
  }

  function waveDuration(w: any): number {
    let d = 0;
    for (const g of w.groups ?? []) d = Math.max(d, Math.max(0, (Number(g.count) || 1) - 1) * (g.interval ?? 1));
    return d;
  }

  function renderTimeline() {
    if (!timeline) return;
    timeline.replaceChildren();
    const ws = waves();
    if (!ws.length) { timeline.append(el('div', 'muted small-text', tr('ed.waves.none'))); return; }
    const end = Math.max(10, ...ws.map((w) => (Number(w.at) || 0) + waveDuration(w))) * 1.05;
    const pct = (t: number) => `${(t / end) * 100}%`;
    // greedy lane assignment so overlapping waves stack
    const order = ws.map((w, i) => i).sort((a, b) => (ws[a].at ?? 0) - (ws[b].at ?? 0));
    const laneEnd: number[] = [];
    const lanes: number[] = [];
    const minSpan = end * 0.035;
    for (const i of order) {
      const s = Number(ws[i].at) || 0;
      const e = s + Math.max(waveDuration(ws[i]), minSpan);
      let l = laneEnd.findIndex((x) => x <= s);
      if (l < 0) { l = laneEnd.length; laneEnd.push(e); } else laneEnd[l] = e;
      lanes[i] = l;
    }
    const track = el('div', 'de-tl-track');
    track.style.height = `${Math.max(1, laneEnd.length) * 22 + 4}px`;
    ws.forEach((w, i) => {
      const b = el('div', 'de-tl-block', `#${i + 1}`);
      const s = Number(w.at) || 0;
      b.style.left = pct(s);
      b.style.width = `max(${pct(waveDuration(w))}, 26px)`;
      b.style.top = `${lanes[i] * 22 + 2}px`;
      b.style.background = spawnColor(w.spawnId);
      if ((w.side ?? 'enemy') === 'player') b.classList.add('de-tl-player');
      const units = (w.groups ?? []).map((g: any) => `${g.count}× ${g.unitId}`).join(', ');
      b.title = `${tr('ed.waves.blockTitle', { n: i + 1, t: s, spawn: String(w.spawnId), side: sideLabel(w.side ?? 'enemy') })}\n${units}`;
      b.addEventListener('click', () => {
        const row = scroller.querySelector<HTMLElement>(`[data-wave="${i}"]`);
        row?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        row?.classList.add('de-flash');
        window.setTimeout(() => row?.classList.remove('de-flash'), 800);
      });
      track.append(b);
    });
    const axis = el('div', 'de-tl-axis');
    const step = niceStep(end / 8);
    for (let t = 0; t <= end; t += step) {
      const tick = el('span', 'de-tl-tick', tr('ed.waves.sec', { n: t }));
      tick.style.left = pct(t);
      axis.append(tick);
    }
    const legend = el('div', 'de-tl-legend');
    for (const sp of store.world.map?.spawns ?? []) {
      const it = el('span', 'de-tl-leg');
      const sw = el('span', 'de-swatch');
      sw.style.background = spawnColor(sp.id);
      it.append(sw, `${sp.id} (${sideLabel(sp.side)})`);
      legend.append(it);
    }
    timeline.append(track, axis, legend);
  }

  function waveRow(w: any, i: number): HTMLElement {
    const p: Path = ['waves', i];
    const row = el('div', 'de-wave');
    row.dataset.wave = String(i);
    row.dataset.fp = fmtPath(p);
    row.dataset.role = 'row';
    row.style.borderLeftColor = spawnColor(w.spawnId);
    const ws = schemaAt(host.root, p, store.world)!;
    const head = el('div', 'de-wave-head');
    const cell = (label: string, node: HTMLElement) => {
      const c = el('label', 'de-cell');
      c.append(el('span', 'de-cell-label', label), node);
      return c;
    };
    head.append(
      el('span', 'de-card-idx', `#${i + 1}`),
      cell(tr('ed.waves.at'), renderNode(host, ws.properties!.at, [...p, 'at'], { compact: true, required: true })),
      cell(tr('ed.waves.side'), renderNode(host, ws.properties!.side, [...p, 'side'], { compact: true })),
      cell(tr('ed.waves.spawn'), renderNode(host, ws.properties!.spawnId, [...p, 'spawnId'], { compact: true, required: true })),
    );
    const list = waves();
    const tools = el('span', 'de-card-tools');
    const up = btn('↑', tr('ed.form.moveUp'), () => { const n = [...list]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; writeWaves(n); }, 'small ghost');
    const down = btn('↓', tr('ed.form.moveDown'), () => { const n = [...list]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; writeWaves(n); }, 'small ghost');
    up.disabled = i === 0;
    down.disabled = i === list.length - 1;
    tools.append(
      up, down,
      btn('⧉', tr('ed.waves.dupWave'), () => { const n = [...list]; n.splice(i + 1, 0, structuredClone(w)); writeWaves(n); }, 'small ghost'),
      btn('✕', tr('ed.waves.delWave'), () => writeWaves(list.filter((_, j) => j !== i)), 'small ghost danger'),
    );
    head.append(tools);
    row.append(head);

    // groups table
    const gSchema = schemaAt(host.root, [...p, 'groups', 0], store.world)!;
    const table = el('table', 'de-groups');
    const thead = el('tr');
    for (const h of [tr('ed.waves.colUnit'), tr('ed.waves.colCount'), tr('ed.waves.colInterval'), '']) thead.append(el('th', '', h));
    table.append(thead);
    const groups: any[] = w.groups ?? [];
    groups.forEach((g, j) => {
      const gp: Path = [...p, 'groups', j];
      const rowEl = el('tr');
      const td = (n: HTMLElement) => { const c = el('td'); c.append(n); return c; };
      rowEl.append(
        td(renderNode(host, gSchema.properties!.unitId, [...gp, 'unitId'], { compact: true, required: true })),
        td(renderNode(host, gSchema.properties!.count, [...gp, 'count'], { compact: true, required: true })),
        td(renderNode(host, gSchema.properties!.interval, [...gp, 'interval'], { compact: true })),
        td(btn('✕', tr('ed.waves.removeGroup'), () => host.set([...p, 'groups'], groups.filter((_, k) => k !== j), { structural: true }), 'small ghost danger')),
      );
      table.append(rowEl);
    });
    row.append(table);
    row.append(btn(tr('ed.waves.addGroup'), tr('ed.waves.addGroupHint'), () => {
      const blank = blankAt(store.world, [...p, 'groups', groups.length]) as any;
      const last = groups[groups.length - 1];
      if (last) blank.unitId = last.unitId;
      host.set([...p, 'groups'], [...groups, blank], { structural: true });
    }, 'small ghost'));
    // warn about unknown spawn (refOptions marks the select; also show side mismatch)
    const spawn = (store.world.map?.spawns ?? []).find((s: any) => s.id === w.spawnId);
    if (spawn && spawn.side !== (w.side ?? 'enemy')) {
      row.append(el('div', 'de-hint-warn small-text', tr('ed.waves.sideMismatch', { id: String(spawn.id), owner: sideLabel(spawn.side), side: sideLabel(w.side ?? 'enemy') })));
    }
    if (!refOptions(store.world, [...p, 'spawnId'])?.length) {
      row.append(el('div', 'de-hint-warn small-text', tr('ed.waves.noSpawns')));
    }
    return row;
  }

  return {
    render,
    soft() {
      renderTimeline();
      fillGlobalErrors();
      void errs;
    },
  };
}

function niceStep(raw: number): number {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}
