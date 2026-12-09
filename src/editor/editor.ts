/**
 * Editor shell: top bar (file ops, undo/redo, play test), tabs (Map | Definitions | Waves & rules),
 * live validation panel. The map tab is map-editor.ts; the other two are rendered by defs-editor.ts.
 */
import './editor.css';
import type { World, WorldInput } from '../core/schema';
import { EditorStore } from './store';
import { mountMapEditor } from './map-editor';
import { mountDefsEditor } from './defs-editor';
import { errorPath } from './json-schema';
import {
  AUTOSAVE_SLOT, copyWorld, deleteSlot, downloadWorld, fileNameFor, listSlots, loadSlot,
  parseImport, pickFile, saveSlot, startAutosave, template, type ImportResult,
} from './io';

export interface EditorOptions {
  onPlay(world: World): void;
  onExit(): void;
}

export interface EditorHandle {
  readonly store: EditorStore;
  /** hide/show the whole editor (e.g. while a play test runs on top) */
  setHidden(hidden: boolean): void;
  destroy(): void;
}

type Tab = 'map' | 'defs' | 'waves';

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function btn(text: string, onClick: () => void, cls = '', title = ''): HTMLButtonElement {
  const b = h('button', cls, text);
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}
function fmtDate(t: number): string {
  const d = new Date(t);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

export function mountEditor(root: HTMLElement, initialWorld: WorldInput, opts: EditorOptions): EditorHandle {
  const store = new EditorStore(initialWorld);
  const el = h('div', 'ed-root');
  root.append(el);

  // ---------------------------------------------------------------- toasts & modal
  const toasts = h('div', 'ed-toasts');
  function toast(text: string, kind: 'info' | 'warn' | 'good' = 'info'): void {
    const t = h('div', `toast ${kind === 'info' ? '' : kind}`, text);
    toasts.append(t);
    setTimeout(() => t.classList.add('fade'), 3200);
    setTimeout(() => t.remove(), 3800);
  }

  let closeModal: (() => void) | null = null;
  function modal(title: string, build: (body: HTMLElement, close: () => void) => void): void {
    closeModal?.();
    const overlay = h('div', 'ed-overlay');
    const box = h('div', 'ed-modal panel');
    const head = h('div', 'row');
    head.append(h('h2', 'grow', title), btn('×', () => close(), 'ghost small'));
    const body = h('div', 'ed-modal-body');
    box.append(head, body);
    overlay.append(box);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    const close = () => { overlay.remove(); if (closeModal === close) closeModal = null; };
    closeModal = close;
    build(body, close);
    el.append(overlay);
  }
  function errorList(errors: string[], max = 12): HTMLElement {
    const ul = h('ul', 'ed-errlist');
    for (const e of errors.slice(0, max)) ul.append(h('li', '', e));
    if (errors.length > max) ul.append(h('li', 'muted', `…and ${errors.length - max} more`));
    return ul;
  }

  // ---------------------------------------------------------------- IO actions
  function loadImported(r: ImportResult, source: string, close: () => void, body: HTMLElement): void {
    const box = body.querySelector('.ed-import-result') ?? body.appendChild(h('div', 'ed-import-result'));
    box.replaceChildren();
    if (r.fatal || !r.raw) {
      box.append(h('div', 'menu-error', `${source}: ${r.fatal ?? 'cannot load'}`));
      return;
    }
    if (r.validation.ok) {
      store.replace(r.raw);
      close();
      toast(`Loaded ${source}`, 'good');
      return;
    }
    const warn = h('div', 'menu-error');
    warn.append(h('div', '', `${source}: ${r.validation.errors.length} validation error(s). You can still load it and fix it in the editor.`), errorList(r.validation.errors, 8));
    const row = h('div', 'row end');
    row.append(btn('Load anyway', () => { store.replace(r.raw!); close(); toast(`Loaded ${source} with errors`, 'warn'); }, 'primary'));
    box.append(warn, row);
  }

  function openImport(): void {
    modal('Import world', (body, close) => {
      const fileRow = h('div', 'row');
      fileRow.append(btn('From file…', async () => {
        const f = await pickFile();
        if (f) loadImported(parseImport(f.text), f.name, close, body);
      }, 'primary'), h('span', 'muted small-text', 'or paste JSON below'));
      const ta = h('textarea', 'ed-textarea');
      ta.placeholder = '{ "formatVersion": 1, ... }';
      ta.spellcheck = false;
      const row = h('div', 'row end');
      row.append(btn('Load pasted text', () => loadImported(parseImport(ta.value), 'pasted JSON', close, body)));
      body.append(fileRow, ta, row);
    });
  }

  function openExport(): void {
    modal('Export world', (body, close) => {
      const v = store.validate();
      if (!v.ok) body.append(h('div', 'menu-error', `Note: the world currently has ${v.errors.length} validation error(s); it will be exported as-is.`));
      const row = h('div', 'row');
      row.append(
        btn(`Download ${fileNameFor(store.world)}`, () => { downloadWorld(store.world); close(); toast('Exported', 'good'); }, 'primary'),
        btn('Copy JSON to clipboard', async () => {
          try { await copyWorld(store.world); toast('Copied to clipboard', 'good'); close(); } catch (e) { toast(`Clipboard failed: ${(e as Error).message}`, 'warn'); }
        }),
      );
      body.append(row);
    });
  }

  function openSlots(): void {
    modal('Open saved world', (body, close) => {
      const render = () => {
        body.replaceChildren();
        const slots = listSlots();
        if (!slots.length) body.append(h('div', 'muted', 'No saved worlds in this browser yet.'));
        for (const s of slots) {
          const row = h('div', 'row ed-slot');
          const name = h('span', 'grow', s.name);
          if (s.slot === AUTOSAVE_SLOT) name.append(h('span', 'tag warn', ' autosave'));
          else if (s.slot !== s.name) name.title = `slot: ${s.slot}`;
          row.append(name, h('span', 'muted small-text', fmtDate(s.savedAt)),
            btn('Load', () => {
              const r = loadSlot(s.slot);
              if (!r || !r.world || typeof r.world !== 'object') { toast('Slot is corrupted', 'warn'); return; }
              store.replace(r.world);
              close();
              const v = store.validate();
              toast(`Loaded '${s.name}'${v.ok ? '' : ` (${v.errors.length} errors)`}`, v.ok ? 'good' : 'warn');
            }, 'small primary'),
            btn('Delete', () => { if (confirm(`Delete saved world '${s.name}'?`)) { deleteSlot(s.slot); render(); } }, 'small danger'));
          body.append(row);
        }
      };
      render();
    });
  }

  function openSave(): void {
    modal('Save to browser storage', (body, close) => {
      const input = h('input', 'me-input ed-wide');
      input.value = String(store.world?.meta?.name ?? 'world');
      const doSave = () => {
        const slot = input.value.trim();
        if (!slot) return;
        if (slot === AUTOSAVE_SLOT) { toast(`'${AUTOSAVE_SLOT}' is reserved`, 'warn'); return; }
        if (listSlots().some((s) => s.slot === slot) && !confirm(`Overwrite '${slot}'?`)) return;
        try { saveSlot(slot, store.world); toast(`Saved '${slot}'`, 'good'); close(); } catch (e) { toast(`Save failed: ${(e as Error).message}`, 'warn'); }
      };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSave(); });
      const row = h('div', 'row');
      row.append(h('span', 'muted', 'Slot name'), input, btn('Save', doSave, 'primary'));
      body.append(row);
      setTimeout(() => input.select(), 0);
    });
  }

  function newWorld(): void {
    if (!confirm('Start a new empty world? Unsaved changes stay only in the autosave slot.')) return;
    store.replace(template());
    toast('New world', 'good');
  }

  // ---------------------------------------------------------------- validation panel
  const valid = h('div', 'ed-valid panel');
  const validHead = h('div', 'ed-valid-head');
  const validList = h('ul', 'ed-errlist ed-valid-list');
  let validOpen = true;
  validHead.addEventListener('click', () => { validOpen = !validOpen; valid.classList.toggle('collapsed', !validOpen); });
  valid.append(validHead, validList);
  function runValidation(): ReturnType<EditorStore['validate']> {
    const r = store.validate();
    validHead.replaceChildren();
    validHead.append(
      h('span', r.ok ? 'ed-ok' : 'ed-bad', r.ok ? '✓ World is valid' : `✗ ${r.errors.length} validation error${r.errors.length === 1 ? '' : 's'}`),
      h('span', 'spacer'),
      h('span', 'muted small-text', validOpen ? 'click to collapse' : 'click to expand'),
    );
    validList.replaceChildren();
    for (const e of r.errors.slice(0, 200)) {
      const li = h('li', '', e);
      const path = errorPath(e);
      if (path && path !== '(root)') {
        li.classList.add('ed-err-link');
        li.title = 'Show in the editor';
        li.addEventListener('click', () => store.focus(path));
      }
      validList.append(li);
    }
    if (r.errors.length > 200) validList.append(h('li', 'muted', `…and ${r.errors.length - 200} more`));
    valid.classList.toggle('has-errors', !r.ok);
    return r;
  }
  let vTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleValidation = () => { clearTimeout(vTimer); vTimer = setTimeout(runValidation, 300); };

  function playTest(): void {
    clearTimeout(vTimer);
    const r = runValidation();
    if (r.ok && r.world) { opts.onPlay(r.world); return; }
    validOpen = true;
    valid.classList.remove('collapsed', 'flash');
    void valid.offsetWidth; // restart animation
    valid.classList.add('flash');
    toast(`Fix ${r.errors.length} error(s) before play testing`, 'warn');
  }

  // ---------------------------------------------------------------- top bar
  const top = h('div', 'ed-top panel');
  const undoBtn = btn('Undo', () => store.undo(), 'ghost', 'Ctrl/Cmd+Z');
  const redoBtn = btn('Redo', () => store.redo(), 'ghost', 'Shift+Ctrl/Cmd+Z');
  const syncUndo = () => { undoBtn.disabled = !store.canUndo; redoBtn.disabled = !store.canRedo; };
  syncUndo();
  const nameIn = h('input', 'me-input ed-name');
  nameIn.title = 'World name (meta.name)';
  nameIn.addEventListener('input', () => { const v = nameIn.value; store.update('shell', (w) => { (w.meta ??= { name: '' }).name = v; }, 'meta.name'); });
  nameIn.addEventListener('blur', () => store.endCoalesce('meta.name'));
  const syncName = () => { if (document.activeElement !== nameIn) nameIn.value = String(store.world?.meta?.name ?? ''); };
  syncName();
  top.append(
    h('span', 'ed-title', 'Editor'), nameIn,
    btn('New', newWorld, 'ghost'),
    btn('Open', openSlots, 'ghost', 'Open a world saved in this browser'),
    btn('Save', openSave, 'ghost', 'Save to browser storage'),
    btn('Import', openImport, 'ghost', 'Import from a file or pasted JSON'),
    btn('Export', openExport, 'ghost', 'Download .world.json or copy to clipboard'),
    h('span', 'ed-sep'),
    undoBtn,
    redoBtn,
    h('span', 'spacer'),
    btn('▶ Play test', playTest, 'primary'),
    btn('Back', () => opts.onExit(), 'ghost'),
  );

  // ---------------------------------------------------------------- tabs & panels
  const tabs = h('div', 'ed-tabs');
  const body = h('div', 'ed-body');
  const mapPanel = h('div', 'ed-panel');
  const sidePanels: Record<'defs' | 'waves', HTMLDivElement> = {
    defs: h('div', 'ed-panel ed-defs'),
    waves: h('div', 'ed-panel ed-defs'),
  };
  body.append(mapPanel, sidePanels.defs, sidePanels.waves);
  const tabButtons = new Map<Tab, HTMLButtonElement>();
  for (const [id, label] of [['map', 'Map'], ['defs', 'Definitions'], ['waves', 'Waves & rules']] as [Tab, string][]) {
    const b = btn(label, () => setTab(id), 'ed-tab');
    tabButtons.set(id, b);
    tabs.append(b);
  }
  // Focus requests (e.g. a click on a validation error): switch to the tab that shows the path.
  // Registered before the panels mount, so the tab is visible when their own focus listeners run
  // (a lazily mounted panel subscribes during this dispatch and still receives the request).
  const unsubFocus = store.onFocus((path) => setTab(tabForPath(path)));
  const unmountMap = mountMapEditor(mapPanel, store, { notify: (t, k) => toast(t, k === 'warn' ? 'warn' : 'info') });
  const unmountSide: Partial<Record<'defs' | 'waves', () => void>> = {};
  function setTab(t: Tab): void {
    for (const [id, b] of tabButtons) b.classList.toggle('active', id === t);
    mapPanel.classList.toggle('hidden', t !== 'map');
    for (const k of ['defs', 'waves'] as const) sidePanels[k].classList.toggle('hidden', t !== k);
    if (t !== 'map' && !unmountSide[t]) {
      // Mounted lazily on first visit, kept mounted afterwards (they subscribe to the store themselves).
      try { unmountSide[t] = mountDefsEditor(sidePanels[t], store, {
        section: t,
        notify: (text, kind) => toast(text, kind === 'warn' ? 'warn' : 'info'),
      }); } catch (e) {
        console.error(e);
        sidePanels[t].replaceChildren(h('div', 'menu-error', `Editor panel failed to load: ${(e as Error).message}`));
      }
    }
  }

  function tabForPath(path: string): Tab {
    if (/^map\b/.test(path)) return 'map';
    if (/^(waves|meta|rules|formatVersion)\b/.test(path)) return 'waves';
    return 'defs';
  }

  el.append(top, tabs, body, valid, toasts);
  setTab('map');
  runValidation();

  // ---------------------------------------------------------------- store, keys, autosave
  const unsub = store.subscribe((_w, origin) => {
    scheduleValidation();
    syncUndo();
    if (origin !== 'shell') syncName();
  });
  const stopAutosave = startAutosave(store);

  const onKey = (e: KeyboardEvent) => {
    if (el.getClientRects().length === 0) return;
    if (e.key === 'Escape' && closeModal) { closeModal(); return; }
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k !== 'z' && k !== 'y') return;
    const tgt = e.target as HTMLElement | null;
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)) return; // native text undo
    e.preventDefault();
    if (k === 'y' || e.shiftKey) store.redo();
    else store.undo();
  };
  window.addEventListener('keydown', onKey);

  return {
    store,
    setHidden(hidden: boolean) { el.classList.toggle('hidden', hidden); },
    destroy() {
      clearTimeout(vTimer);
      window.removeEventListener('keydown', onKey);
      unsub();
      unsubFocus();
      stopAutosave();
      unmountMap();
      unmountSide.defs?.();
      unmountSide.waves?.();
      el.remove();
    },
  };
}
