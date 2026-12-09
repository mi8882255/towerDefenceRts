/**
 * Editor IO: new-world template, JSON export (file / clipboard), import (file / text),
 * localStorage save slots and autosave. DOM is only touched inside functions, so the
 * module is importable from Node tests.
 */
import type { WorldInput } from '../core/schema';
import { FORMAT_VERSION } from '../core/schema';
import { validateWorld, type ValidationResult } from '../core/validate';
import type { EditorStore } from './store';
import type { TdNative } from '../native';
import { t } from '../i18n';

/** Electron bridge (electron/preload.cjs), or null in the plain browser build. */
export function native(): TdNative | null {
  return (globalThis as { tdNative?: TdNative }).tdNative ?? null;
}

// ------------------------------------------------------------------ template

/** Minimal valid world: one armor/ammo class, grass + road, 40x24 grass map, both HQs, one enemy spawn. */
export function template(name = 'New world'): WorldInput {
  const W = 40, H = 24;
  return {
    formatVersion: FORMAT_VERSION,
    meta: { name, author: '', description: '' },
    rules: {
      tickRate: 20,
      startMoney: { player: 500, enemy: 0 },
      income: { player: 2, enemy: 0 },
      sellRefund: 0.5,
      resupplyThreshold: 0.5,
      winOnWavesCleared: true,
    },
    armorClasses: [{ id: 'light', name: 'Light' }],
    ammoTypes: [{ id: 'bullet', name: 'Bullet', damage: 10 }],
    weapons: [],
    towers: [],
    units: [],
    buildings: [{
      id: 'hq', name: 'HQ', kind: 'hq', cost: 0, hp: 1000, armorClass: 'light',
      detectionRange: 0, w: 2, h: 2, color: '#9aa4b5',
    }],
    upgrades: [],
    terrainTypes: [
      { id: 'grass', char: '.', name: 'Grass', groundCost: 1, color: '#4f7a3a' },
      { id: 'road', char: '=', name: 'Road', groundCost: 1, isRoad: true, buildable: false, color: '#a39a7d' },
    ],
    map: {
      width: W,
      height: H,
      rows: Array.from({ length: H }, () => '.'.repeat(W)),
      spawns: [{ id: 'enemy_spawn', side: 'enemy', x: W - 0.5, y: H / 2 + 0.5 }],
      structures: [
        { defId: 'hq', side: 'player', x: 1, y: H / 2 - 1 },
        { defId: 'hq', side: 'enemy', x: W - 4, y: H / 2 - 1 },
      ],
      buildZones: [],
    },
    waves: [],
  };
}

// ------------------------------------------------------------------ export

export function worldToJson(world: unknown): string {
  return JSON.stringify(world, null, 2);
}

export function fileNameFor(world: WorldInput): string {
  const base = String(world?.meta?.name ?? 'world').trim().replace(/[^\p{L}\p{N}_\- ]+/gu, '').replace(/\s+/g, '_') || 'world';
  return `${base}.world.json`;
}

/** Browser: triggers a download. Electron: native save dialog (fire-and-forget; see saveWorldNative). */
export function downloadWorld(world: WorldInput): void {
  const nat = native();
  if (nat) {
    nat.saveWorldFile(fileNameFor(world), worldToJson(world)).catch((e) => alert(t('ed.io.exportFailed', { msg: (e as Error).message })));
    return;
  }
  const blob = new Blob([worldToJson(world)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileNameFor(world);
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyWorld(world: WorldInput): Promise<void> {
  await navigator.clipboard.writeText(worldToJson(world));
}

// ------------------------------------------------------------------ import

export interface ImportResult {
  /** parsed JSON, present if the text was valid JSON with a plausible world shape */
  raw?: WorldInput;
  validation: ValidationResult;
  /** set when the text could not be loaded at all */
  fatal?: string;
}

/** Parse + validate imported text. Invalid-but-object worlds are still returned as `raw` so the editor can fix them. */
export function parseImport(text: string): ImportResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    const msg = t('ed.io.notJson', { msg: (e as Error).message });
    return { fatal: msg, validation: { ok: false, errors: [msg] } };
  }
  const validation = validateWorld(json);
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { fatal: t('ed.io.notObject'), validation };
  }
  return { raw: json as WorldInput, validation };
}

/** Opens a file picker and resolves with the file name + text (null if cancelled). */
export function pickFile(accept = '.json,application/json'): Promise<{ name: string; text: string } | null> {
  const nat = native();
  if (nat) {
    return nat.openWorldFile().then(
      (text) => (text === null ? null : { name: t('ed.io.selectedFile'), text }),
      (e) => { alert(t('ed.io.importFailed', { msg: (e as Error).message })); return null; },
    );
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.addEventListener('change', async () => {
      const f = input.files?.[0];
      if (!f) return resolve(null);
      resolve({ name: f.name, text: await f.text() });
    });
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

// ------------------------------------------------------------------ localStorage slots

const PREFIX = 'td.world.';
export const AUTOSAVE_SLOT = 'autosave';

export interface SlotInfo { slot: string; name: string; savedAt: number }

interface SlotRecord { name: string; savedAt: number; world: unknown }

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function saveSlot(slot: string, world: WorldInput): void {
  const rec: SlotRecord = { name: String(world?.meta?.name ?? slot), savedAt: Date.now(), world };
  storage()?.setItem(PREFIX + slot, JSON.stringify(rec));
}

export function loadSlot(slot: string): { info: SlotInfo; world: WorldInput } | null {
  const s = storage()?.getItem(PREFIX + slot);
  if (!s) return null;
  try {
    const rec = JSON.parse(s) as SlotRecord;
    return { info: { slot, name: rec.name, savedAt: rec.savedAt }, world: rec.world as WorldInput };
  } catch {
    return null;
  }
}

export function deleteSlot(slot: string): void {
  storage()?.removeItem(PREFIX + slot);
}

/** All slots (autosave included), newest first. */
export function listSlots(): SlotInfo[] {
  const st = storage();
  if (!st) return [];
  const out: SlotInfo[] = [];
  for (let i = 0; i < st.length; i++) {
    const k = st.key(i);
    if (!k?.startsWith(PREFIX)) continue;
    const r = loadSlot(k.slice(PREFIX.length));
    if (r) out.push(r.info);
  }
  return out.sort((a, b) => b.savedAt - a.savedAt);
}

/**
 * Electron File menu (Import world… / Export world…) acting on an editor store.
 * Only active while an editor is mounted (wired from startAutosave); outside the editor the menu items do nothing.
 * Returns an unsubscribe fn.
 */
export function bindNativeMenu(store: EditorStore): () => void {
  const nat = native();
  if (!nat?.onMenuCommand) return () => {};
  return nat.onMenuCommand(async (cmd) => {
    try {
      if (cmd === 'export') {
        await nat.saveWorldFile(fileNameFor(store.world), worldToJson(store.world));
        return;
      }
      const text = await nat.openWorldFile();
      if (text === null) return;
      const r = parseImport(text);
      if (r.fatal || !r.raw) { alert(t('ed.io.importFailed', { msg: r.fatal ?? t('ed.io.cannotLoad') })); return; }
      if (!r.validation.ok) {
        const errs = r.validation.errors;
        const head = errs.slice(0, 8).join('\n') + (errs.length > 8 ? `\n${t('ed.more', { n: errs.length - 8 })}` : '');
        if (!confirm(t('ed.io.confirmErrors', { n: errs.length, list: head }))) return;
      }
      store.replace(r.raw);
    } catch (e) {
      alert(t(cmd === 'export' ? 'ed.io.exportFailed' : 'ed.io.importFailed', { msg: (e as Error).message }));
    }
  });
}

/** Saves the store to the autosave slot every `ms` if it changed. Returns a stop fn. */
export function startAutosave(store: EditorStore, ms = 10_000): () => void {
  const unbindMenu = bindNativeMenu(store);
  let dirty = false;
  const unsub = store.subscribe(() => { dirty = true; });
  const flush = () => {
    if (!dirty) return;
    dirty = false;
    try { saveSlot(AUTOSAVE_SLOT, store.world); } catch (e) { console.warn('autosave failed', e); }
  };
  const t = setInterval(flush, ms);
  return () => { flush(); clearInterval(t); unsub(); unbindMenu(); };
}
