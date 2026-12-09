/**
 * Editor shell: top bar (file ops, undo/redo, play test), tabs (Map | Definitions | Waves & rules),
 * live validation panel. The map tab is map-editor.ts; the other two are rendered by defs-editor.ts.
 */
import './editor.css';
import type { World, WorldInput } from '../core/schema';
import { EditorStore } from './store';
import { t } from '../i18n';
import { langSwitcher } from '../ui/lang-switch';
import { loadMapgenOptions, mapgenForm, mapgenPreview, saveMapgenOptions } from '../ui/mapgen-form';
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
  /** Reuse an existing store (re-mount, e.g. after a language change): history and world are kept. */
  store?: EditorStore;
  /** Tab shown after mounting (default 'map'). */
  initialTab?: EditorTab;
}

export interface EditorHandle {
  readonly store: EditorStore;
  /** hide/show the whole editor (e.g. while a play test runs on top) */
  setHidden(hidden: boolean): void;
  /** Tab currently shown (pass it as `initialTab` when re-mounting). */
  currentTab(): EditorTab;
  /** Unmounts the editor and unsubscribes everything from the store (the store itself stays usable). */
  destroy(): void;
}

export type EditorTab = 'map' | 'defs' | 'waves';
type Tab = EditorTab;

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
function fmtDate(ms: number): string {
  const d = new Date(ms);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

export function mountEditor(root: HTMLElement, initialWorld: WorldInput, opts: EditorOptions): EditorHandle {
  const store = opts.store ?? new EditorStore(initialWorld);
  const el = h('div', 'ed-root');
  root.append(el);

  // ---------------------------------------------------------------- toasts & modal
  const toasts = h('div', 'ed-toasts');
  function toast(text: string, kind: 'info' | 'warn' | 'good' = 'info'): void {
    const node = h('div', `toast ${kind === 'info' ? '' : kind}`, text);
    toasts.append(node);
    setTimeout(() => node.classList.add('fade'), 3200);
    setTimeout(() => node.remove(), 3800);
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
    if (errors.length > max) ul.append(h('li', 'muted', t('ed.more', { n: errors.length - max })));
    return ul;
  }

  // ---------------------------------------------------------------- IO actions
  function loadImported(r: ImportResult, source: string, close: () => void, body: HTMLElement): void {
    const box = body.querySelector('.ed-import-result') ?? body.appendChild(h('div', 'ed-import-result'));
    box.replaceChildren();
    if (r.fatal || !r.raw) {
      box.append(h('div', 'menu-error', `${source}: ${r.fatal ?? t('ed.io.cannotLoad')}`));
      return;
    }
    if (r.validation.ok) {
      store.replace(r.raw);
      close();
      toast(t('ed.toast.loaded', { source }), 'good');
      return;
    }
    const warn = h('div', 'menu-error');
    warn.append(h('div', '', t('ed.import.hasErrors', { source, n: r.validation.errors.length })), errorList(r.validation.errors, 8));
    const row = h('div', 'row end');
    row.append(btn(t('ed.import.loadAnyway'), () => { store.replace(r.raw!); close(); toast(t('ed.toast.loadedWithErrors', { source }), 'warn'); }, 'primary'));
    box.append(warn, row);
  }

  function openImport(): void {
    modal(t('ed.import.title'), (body, close) => {
      const fileRow = h('div', 'row');
      fileRow.append(btn(t('ed.import.fromFile'), async () => {
        const f = await pickFile();
        if (f) loadImported(parseImport(f.text), f.name, close, body);
      }, 'primary'), h('span', 'muted small-text', t('ed.import.orPaste')));
      const ta = h('textarea', 'ed-textarea');
      ta.placeholder = '{ "formatVersion": 1, ... }';
      ta.spellcheck = false;
      const row = h('div', 'row end');
      row.append(btn(t('ed.import.loadPasted'), () => loadImported(parseImport(ta.value), t('ed.import.pastedSource'), close, body)));
      body.append(fileRow, ta, row);
    });
  }

  function openExport(): void {
    modal(t('ed.export.title'), (body, close) => {
      const v = store.validate();
      if (!v.ok) body.append(h('div', 'menu-error', t('ed.export.invalidNote', { n: v.errors.length })));
      const row = h('div', 'row');
      row.append(
        btn(t('ed.export.download', { file: fileNameFor(store.world) }), () => { downloadWorld(store.world); close(); toast(t('ed.toast.exported'), 'good'); }, 'primary'),
        btn(t('ed.export.copy'), async () => {
          try { await copyWorld(store.world); toast(t('ed.toast.copied'), 'good'); close(); } catch (e) { toast(t('ed.toast.clipboardFailed', { msg: (e as Error).message }), 'warn'); }
        }),
      );
      body.append(row);
    });
  }

  function openSlots(): void {
    modal(t('ed.open.title'), (body, close) => {
      const render = () => {
        body.replaceChildren();
        const slots = listSlots();
        if (!slots.length) body.append(h('div', 'muted', t('ed.open.empty')));
        for (const s of slots) {
          const row = h('div', 'row ed-slot');
          const name = h('span', 'grow', s.name);
          if (s.slot === AUTOSAVE_SLOT) name.append(h('span', 'tag warn', ` ${t('ed.open.autosave')}`));
          else if (s.slot !== s.name) name.title = t('ed.open.slot', { slot: s.slot });
          row.append(name, h('span', 'muted small-text', fmtDate(s.savedAt)),
            btn(t('ed.open.load'), () => {
              const r = loadSlot(s.slot);
              if (!r || !r.world || typeof r.world !== 'object') { toast(t('ed.toast.slotCorrupted'), 'warn'); return; }
              store.replace(r.world);
              close();
              const v = store.validate();
              toast(v.ok ? t('ed.toast.loadedSlot', { name: s.name }) : t('ed.toast.loadedSlotErrors', { name: s.name, n: v.errors.length }), v.ok ? 'good' : 'warn');
            }, 'small primary'),
            btn(t('ed.open.delete'), () => { if (confirm(t('ed.open.confirmDelete', { name: s.name }))) { deleteSlot(s.slot); render(); } }, 'small danger'));
          body.append(row);
        }
      };
      render();
    });
  }

  function openSave(): void {
    modal(t('ed.save.title'), (body, close) => {
      const input = h('input', 'me-input ed-wide');
      input.value = String(store.world?.meta?.name ?? 'world');
      const doSave = () => {
        const slot = input.value.trim();
        if (!slot) return;
        if (slot === AUTOSAVE_SLOT) { toast(t('ed.save.reserved', { slot: AUTOSAVE_SLOT }), 'warn'); return; }
        if (listSlots().some((s) => s.slot === slot) && !confirm(t('ed.save.confirmOverwrite', { slot }))) return;
        try { saveSlot(slot, store.world); toast(t('ed.toast.saved', { slot }), 'good'); close(); } catch (e) { toast(t('ed.toast.saveFailed', { msg: (e as Error).message }), 'warn'); }
      };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSave(); });
      const row = h('div', 'row');
      row.append(h('span', 'muted', t('ed.save.slotName')), input, btn(t('ed.save.save'), doSave, 'primary'));
      body.append(row);
      setTimeout(() => input.select(), 0);
    });
  }

  function newWorld(): void {
    if (!confirm(t('ed.new.confirm'))) return;
    store.replace(template(t('ed.new.worldName')));
    toast(t('ed.toast.newWorld'), 'good');
  }

  /** Phase 11b: replace map / rules / waves / ai with a generated symmetric map; the defs of this world are kept. Undoable. */
  function openGenerate(): void {
    const v = store.validate();
    modal(t('ed.gen.title'), (body, close) => {
      if (!v.ok || !v.world) { body.append(h('div', 'menu-error', t('ed.gen.invalidBase')), errorList(v.errors, 6)); return; }
      const base = v.world;
      let opts = loadMapgenOptions();
      let generated: World | null = null;
      const preview = mapgenPreview();
      const actions = h('div', 'row end');
      const showActions = () => {
        actions.replaceChildren(btn(t('ed.gen.replace'), askConfirm, 'primary'));
        (actions.firstChild as HTMLButtonElement).disabled = !generated;
      };
      const askConfirm = () => {
        actions.replaceChildren(
          h('span', 'grow', t('ed.gen.confirm')),
          btn(t('ed.gen.yes'), () => {
            if (!generated) return;
            const next = JSON.parse(JSON.stringify(generated)) as WorldInput;
            store.update('generate', (w) => {
              for (const k of Object.keys(w)) delete (w as Record<string, unknown>)[k];
              Object.assign(w, next);
            });
            close();
            toast(t('ed.toast.generated', { name: String(next.meta?.name ?? '') }), 'good');
          }, 'primary'),
          btn(t('ed.gen.no'), showActions, 'ghost'),
        );
      };
      const refresh = () => { saveMapgenOptions(opts); generated = preview.update(base, opts); showActions(); };
      const form = mapgenForm(opts, (n) => { opts = n; refresh(); });
      const row = h('div', 'mg-row');
      row.append(form, preview.el);
      body.append(h('div', 'muted small-text', t('ed.gen.note')), row, actions);
      refresh();
    });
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
      h('span', r.ok ? 'ed-ok' : 'ed-bad', r.ok ? t('ed.valid.ok') : t('ed.valid.bad', { n: r.errors.length })),
      h('span', 'spacer'),
      h('span', 'muted small-text', validOpen ? t('ed.valid.collapse') : t('ed.valid.expand')),
    );
    validList.replaceChildren();
    for (const e of r.errors.slice(0, 200)) {
      const li = h('li', '', e);
      const path = errorPath(e);
      if (path && path !== '(root)') {
        li.classList.add('ed-err-link');
        li.title = t('ed.valid.show');
        li.addEventListener('click', () => store.focus(path));
      }
      validList.append(li);
    }
    if (r.errors.length > 200) validList.append(h('li', 'muted', t('ed.more', { n: r.errors.length - 200 })));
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
    toast(t('ed.toast.fixBeforePlay', { n: r.errors.length }), 'warn');
  }

  // ---------------------------------------------------------------- top bar
  const top = h('div', 'ed-top panel');
  const undoBtn = btn(t('ed.top.undo'), () => store.undo(), 'ghost', 'Ctrl/Cmd+Z');
  const redoBtn = btn(t('ed.top.redo'), () => store.redo(), 'ghost', 'Shift+Ctrl/Cmd+Z');
  const syncUndo = () => { undoBtn.disabled = !store.canUndo; redoBtn.disabled = !store.canRedo; };
  syncUndo();
  const nameIn = h('input', 'me-input ed-name');
  nameIn.title = t('ed.top.nameTitle');
  nameIn.addEventListener('input', () => { const v = nameIn.value; store.update('shell', (w) => { (w.meta ??= { name: '' }).name = v; }, 'meta.name'); });
  nameIn.addEventListener('blur', () => store.endCoalesce('meta.name'));
  const syncName = () => { if (document.activeElement !== nameIn) nameIn.value = String(store.world?.meta?.name ?? ''); };
  syncName();
  top.append(
    h('span', 'ed-title', t('ed.top.title')), nameIn,
    btn(t('ed.top.new'), newWorld, 'ghost'),
    btn(t('ed.top.open'), openSlots, 'ghost', t('ed.top.openHint')),
    btn(t('ed.top.save'), openSave, 'ghost', t('ed.top.saveHint')),
    btn(t('ed.top.import'), openImport, 'ghost', t('ed.top.importHint')),
    btn(t('ed.top.export'), openExport, 'ghost', t('ed.top.exportHint')),
    btn(t('ed.top.generate'), openGenerate, 'ghost', t('ed.top.generateHint')),
    h('span', 'ed-sep'),
    undoBtn,
    redoBtn,
    h('span', 'spacer'),
    langSwitcher('lang-switch ed-lang'),
    btn(t('ed.top.play'), playTest, 'primary'),
    btn(t('ed.top.back'), () => opts.onExit(), 'ghost'),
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
  for (const id of ['map', 'defs', 'waves'] as Tab[]) {
    const b = btn(t(`ed.tab.${id}`), () => setTab(id), 'ed-tab');
    tabButtons.set(id, b);
    tabs.append(b);
  }
  // Focus requests (e.g. a click on a validation error): switch to the tab that shows the path.
  // Registered before the panels mount, so the tab is visible when their own focus listeners run
  // (a lazily mounted panel subscribes during this dispatch and still receives the request).
  const unsubFocus = store.onFocus((path) => setTab(tabForPath(path)));
  const unmountMap = mountMapEditor(mapPanel, store, { notify: (text, k) => toast(text, k === 'warn' ? 'warn' : 'info') });
  const unmountSide: Partial<Record<'defs' | 'waves', () => void>> = {};
  let tab: Tab = 'map';
  function setTab(next: Tab): void {
    tab = next;
    for (const [id, b] of tabButtons) b.classList.toggle('active', id === next);
    mapPanel.classList.toggle('hidden', next !== 'map');
    for (const k of ['defs', 'waves'] as const) sidePanels[k].classList.toggle('hidden', next !== k);
    if (next !== 'map' && !unmountSide[next]) {
      const side = next;
      // Mounted lazily on first visit, kept mounted afterwards (they subscribe to the store themselves).
      try { unmountSide[side] = mountDefsEditor(sidePanels[side], store, {
        section: side,
        notify: (text, kind) => toast(text, kind === 'warn' ? 'warn' : 'info'),
      }); } catch (e) {
        console.error(e);
        sidePanels[side].replaceChildren(h('div', 'menu-error', t('ed.panelFailed', { msg: (e as Error).message })));
      }
    }
  }

  function tabForPath(path: string): Tab {
    if (/^map\b/.test(path)) return 'map';
    if (/^(waves|meta|rules|formatVersion)\b/.test(path)) return 'waves';
    return 'defs';
  }

  el.append(top, tabs, body, valid, toasts);
  setTab(opts.initialTab ?? 'map');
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
    currentTab: () => tab,
    destroy() {
      clearTimeout(vTimer);
      closeModal?.();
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
