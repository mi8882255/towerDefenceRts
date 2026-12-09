/**
 * Map editor: terrain painting, roads, pre-placed structures, spawn points, build zones, resize.
 * Works on the raw `store.world` (WorldInput, possibly invalid) — every access is defensive.
 */
import type { Side, WorldInput } from '../core/schema';
import { Camera } from '../render/camera';
import { SIDE_COLOR, drawDepositTile } from '../render/renderer';
import type { EditorStore } from './store';
import { parsePath } from './json-schema';
import { t as tr, tOr } from '../i18n';

type RawMap = WorldInput['map'];
type RawTerrain = WorldInput['terrainTypes'][number];
type Tool = 'brush' | 'fill' | 'rect' | 'road' | 'structure' | 'spawn' | 'zone' | 'erase';
interface Tile { x: number; y: number }

export interface MapEditorOptions {
  /** user-facing notice (e.g. structures dropped on resize) */
  notify?: (text: string, kind?: 'info' | 'warn') => void;
}

/** Tools and their hotkeys; labels / hints are `ed.map.tool.<id>` / `ed.map.tool.<id>Hint`. */
const TOOLS: { id: Tool; key: string }[] = [
  { id: 'brush', key: 'b' },
  { id: 'fill', key: 'f' },
  { id: 'rect', key: 'r' },
  { id: 'road', key: 'l' },
  { id: 'structure', key: 's' },
  { id: 'spawn', key: 'p' },
  { id: 'zone', key: 'z' },
  { id: 'erase', key: 'e' },
];
const toolLabel = (id: Tool) => tr(`ed.map.tool.${id}`);
const toolHint = (id: Tool) => tr(`ed.map.tool.${id}Hint`);
/** Display label of a side value ('player' / 'enemy'); unknown values are shown as-is. */
const sideLabel = (s: unknown) => tOr(`ed.side.${String(s)}`, String(s));

/** Tool settings kept across re-mounts (e.g. the editor is re-mounted on a language change). */
const toolState: { tool: Tool; brushSize: number; side: Side } = { tool: 'brush', brushSize: 1, side: 'player' };

const KIND_LABEL: Record<string, string> = { hq: 'HQ', factory: 'F', depot: 'D', barracks: 'B', airfield: 'A', lab: 'L' };
const ZONE_FILL: Record<Side, string> = { player: 'rgba(79,155,255,0.16)', enemy: 'rgba(255,90,79,0.16)' };
const ZONE_LINE: Record<Side, string> = { player: 'rgba(120,180,255,0.85)', enemy: 'rgba(255,120,100,0.85)' };
const SIDE_TINT: Record<Side, string> = { player: 'rgba(79,155,255,0.28)', enemy: 'rgba(255,90,79,0.28)' };

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Axis-aligned L path: horizontal along a.y, then vertical along b.x. */
export function lPath(a: Tile, b: Tile): Tile[] {
  const out: Tile[] = [];
  const sx = Math.sign(b.x - a.x), sy = Math.sign(b.y - a.y);
  for (let x = a.x; ; x += sx) { out.push({ x, y: a.y }); if (x === b.x) break; }
  for (let y = a.y + sy; sy !== 0; y += sy) { out.push({ x: b.x, y }); if (y === b.y) break; }
  return out;
}

/** Resize rows (crop / pad with `fill`) and drop/crop map objects that end up out of bounds. Mutates `m`. */
export function resizeMap(m: RawMap, w: number, hgt: number, fill: string, fp: (defId: string) => { w: number; h: number }): string[] {
  const notes: string[] = [];
  const rows: string[] = [];
  for (let y = 0; y < hgt; y++) {
    const r = (m.rows[y] ?? '').slice(0, w);
    rows.push(r + fill.repeat(Math.max(0, w - r.length)));
  }
  m.rows = rows;
  m.width = w;
  m.height = hgt;
  const sBefore = (m.structures ?? []).length;
  m.structures = (m.structures ?? []).filter((s) => { const f = fp(s.defId); return s.x + f.w <= w && s.y + f.h <= hgt; });
  if (m.structures.length < sBefore) notes.push(tr('ed.map.drop.structures', { n: sBefore - m.structures.length }));
  const pBefore = m.spawns.length;
  m.spawns = m.spawns.filter((s) => s.x < w && s.y < hgt);
  if (m.spawns.length < pBefore) notes.push(tr('ed.map.drop.spawns', { n: pBefore - m.spawns.length }));
  const zBefore = (m.buildZones ?? []).length;
  m.buildZones = (m.buildZones ?? []).filter((z) => z.rect.x < w && z.rect.y < hgt);
  for (const z of m.buildZones) {
    z.rect.w = Math.min(z.rect.w, w - z.rect.x);
    z.rect.h = Math.min(z.rect.h, hgt - z.rect.y);
  }
  if (m.buildZones.length < zBefore) notes.push(tr('ed.map.drop.zones', { n: zBefore - m.buildZones.length }));
  return notes;
}

export function mountMapEditor(root: HTMLElement, store: EditorStore, opts: MapEditorOptions = {}): () => void {
  // ---------------------------------------------------------------- state
  let tool: Tool = toolState.tool;
  let terrainChar = '';
  let roadChar = '';
  let brushSize = toolState.brushSize;
  let structDef = '';
  let side: Side = toolState.side;
  let selectedSpawn: number | null = null;
  let selectedZone: number | null = null;
  let hover: Tile | null = null;
  let roadStart: Tile | null = null;
  let strokeSeq = 0;
  type Drag =
    | { kind: 'pan'; sx: number; sy: number; moved: boolean; button: number }
    | { kind: 'paint'; key: string; last: Tile }
    | { kind: 'rect' | 'zone'; start: Tile }
    | { kind: 'moveSpawn'; index: number; key: string };
  let drag: Drag | null = null;
  let dirty = true;
  /** temporary highlight of a focused object (validation error click), tiles */
  let flash: { x: number; y: number; w: number; h: number; until: number } | null = null;

  const cam = new Camera();
  let fitted = false;

  // ---------------------------------------------------------------- raw accessors
  const W = () => store.world as WorldInput;
  function getMap(): RawMap | null {
    const m = W()?.map as RawMap | undefined;
    if (!m || typeof m !== 'object' || !Array.isArray(m.rows) || typeof m.width !== 'number' || typeof m.height !== 'number') return null;
    return m;
  }
  const terrains = (): RawTerrain[] => (Array.isArray(W()?.terrainTypes) ? W().terrainTypes.filter((t) => t && typeof t.char === 'string') : []);
  const towers = () => (Array.isArray(W()?.towers) ? W().towers : []);
  const buildings = () => (Array.isArray(W()?.buildings) ? W().buildings : []);
  const terrainByChar = () => { const m = new Map<string, RawTerrain>(); for (const t of terrains()) m.set(t.char, t); return m; };
  function fp(defId: string): { w: number; h: number } {
    if (towers().some((t) => t.id === defId)) return { w: 1, h: 1 };
    const b = buildings().find((d) => d.id === defId);
    return { w: b?.w ?? 2, h: b?.h ?? 2 };
  }
  const defColor = (defId: string) => (towers().find((t) => t.id === defId) ?? buildings().find((t) => t.id === defId))?.color ?? '#888888';
  const inMap = (m: RawMap, x: number, y: number) => x >= 0 && y >= 0 && x < m.width && y < m.height;

  function ensureSelections(): void {
    const ts = terrains();
    if (!ts.some((t) => t.char === terrainChar)) terrainChar = ts[0]?.char ?? '';
    const roads = ts.filter((t) => t.isRoad);
    if (!roads.some((t) => t.char === roadChar)) roadChar = roads[0]?.char ?? '';
    const defs = [...towers().map((t) => t.id), ...buildings().map((b) => b.id)];
    if (!defs.includes(structDef)) structDef = defs[0] ?? '';
    const m = getMap();
    if (selectedSpawn !== null && (!m || selectedSpawn >= m.spawns.length)) selectedSpawn = null;
    if (selectedZone !== null && (!m || selectedZone >= (m.buildZones ?? []).length)) selectedZone = null;
  }

  // ---------------------------------------------------------------- object queries
  function structureAt(x: number, y: number): number {
    const ss = getMap()?.structures ?? [];
    for (let i = ss.length - 1; i >= 0; i--) {
      const s = ss[i], f = fp(s.defId);
      if (x >= s.x && y >= s.y && x < s.x + f.w && y < s.y + f.h) return i;
    }
    return -1;
  }
  function spawnAt(wx: number, wy: number): number {
    const sp = getMap()?.spawns ?? [];
    let best = -1, bd = 0.7;
    sp.forEach((s, i) => { const d = Math.hypot(s.x - wx, s.y - wy); if (d < bd) { bd = d; best = i; } });
    return best;
  }
  function zoneAt(x: number, y: number): number {
    const zs = getMap()?.buildZones ?? [];
    for (let i = zs.length - 1; i >= 0; i--) {
      const r = zs[i].rect;
      if (x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h) return i;
    }
    return -1;
  }
  function placement(t: Tile): { x: number; y: number; w: number; h: number; valid: boolean } | null {
    const m = getMap();
    if (!m || !structDef) return null;
    const f = fp(structDef);
    const x = t.x - Math.floor((f.w - 1) / 2), y = t.y - Math.floor((f.h - 1) / 2);
    let valid = x >= 0 && y >= 0 && x + f.w <= m.width && y + f.h <= m.height;
    for (let yy = y; valid && yy < y + f.h; yy++) for (let xx = x; xx < x + f.w; xx++) if (structureAt(xx, yy) >= 0) { valid = false; break; }
    return { x, y, ...f, valid };
  }

  // ---------------------------------------------------------------- mutations
  function paint(cells: Tile[], ch: string, key?: string): void {
    const m = getMap();
    if (!m || !ch) return;
    const byRow = new Map<number, number[]>();
    for (const c of cells) {
      if (!inMap(m, c.x, c.y)) continue;
      const row = m.rows[c.y] ?? '';
      if (c.x >= row.length || row[c.x] === ch) continue;
      let a = byRow.get(c.y);
      if (!a) byRow.set(c.y, (a = []));
      a.push(c.x);
    }
    if (byRow.size === 0) return;
    store.update('map', (w) => {
      const rows = w.map.rows;
      for (const [y, xs] of byRow) {
        const arr = rows[y].split('');
        for (const x of xs) arr[x] = ch;
        rows[y] = arr.join('');
      }
    }, key);
  }
  function brushCells(t: Tile): Tile[] {
    const out: Tile[] = [];
    const o = Math.floor(brushSize / 2);
    for (let y = t.y - o; y < t.y - o + brushSize; y++) for (let x = t.x - o; x < t.x - o + brushSize; x++) out.push({ x, y });
    return out;
  }
  function lineCells(a: Tile, b: Tile): Tile[] {
    const out: Tile[] = [];
    let x = a.x, y = a.y;
    const dx = Math.abs(b.x - x), dy = -Math.abs(b.y - y), sx = x < b.x ? 1 : -1, sy = y < b.y ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      out.push({ x, y });
      if (x === b.x && y === b.y) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x += sx; }
      if (e2 <= dx) { err += dx; y += sy; }
    }
    return out;
  }
  function floodFill(t: Tile, ch: string): void {
    const m = getMap();
    if (!m || !inMap(m, t.x, t.y)) return;
    const from = m.rows[t.y]?.[t.x];
    if (from === undefined || from === ch) return;
    const seen = new Uint8Array(m.width * m.height);
    const cells: Tile[] = [];
    const stack: Tile[] = [t];
    while (stack.length) {
      const c = stack.pop()!;
      if (!inMap(m, c.x, c.y)) continue;
      const k = c.y * m.width + c.x;
      if (seen[k] || m.rows[c.y]?.[c.x] !== from) continue;
      seen[k] = 1;
      cells.push(c);
      stack.push({ x: c.x + 1, y: c.y }, { x: c.x - 1, y: c.y }, { x: c.x, y: c.y + 1 }, { x: c.x, y: c.y - 1 });
    }
    paint(cells, ch);
  }
  function rectCells(a: Tile, b: Tile): Tile[] {
    const out: Tile[] = [];
    for (let y = Math.min(a.y, b.y); y <= Math.max(a.y, b.y); y++) for (let x = Math.min(a.x, b.x); x <= Math.max(a.x, b.x); x++) out.push({ x, y });
    return out;
  }
  function removeStructure(i: number): void {
    store.update('map', (w) => { w.map.structures?.splice(i, 1); });
  }
  function removeSpawn(i: number): void {
    store.update('map', (w) => { w.map.spawns.splice(i, 1); });
    selectedSpawn = null;
  }
  function removeZone(i: number): void {
    store.update('map', (w) => { w.map.buildZones?.splice(i, 1); });
    selectedZone = null;
  }
  function eraseAt(wx: number, wy: number, what: 'any' | 'structure' | 'spawn' | 'zone'): void {
    const tx = Math.floor(wx), ty = Math.floor(wy);
    if (what === 'any' || what === 'structure') { const i = structureAt(tx, ty); if (i >= 0) return removeStructure(i); }
    if (what === 'any' || what === 'spawn') { const i = spawnAt(wx, wy); if (i >= 0) return removeSpawn(i); }
    if (what === 'any' || what === 'zone') { const i = zoneAt(tx, ty); if (i >= 0) return removeZone(i); }
  }
  function uniqueSpawnId(): string {
    const ids = new Set((getMap()?.spawns ?? []).map((s) => s.id));
    for (let n = 1; ; n++) { const id = `${side}_spawn${n}`; if (!ids.has(id)) return id; }
  }
  function renameSpawn(i: number, id: string): void {
    const m = getMap();
    if (!m || !m.spawns[i]) return;
    const old = m.spawns[i].id;
    if (!id || id === old) return;
    store.update('map', (w) => {
      w.map.spawns[i].id = id;
      for (const wv of w.waves ?? []) if (wv.spawnId === old) wv.spawnId = id; // keep wave references intact
    });
  }
  function doResize(nw: number, nh: number, fill: string): void {
    const m = getMap();
    if (!m) return;
    nw = Math.max(8, Math.min(512, Math.round(nw)));
    nh = Math.max(8, Math.min(512, Math.round(nh)));
    if (nw === m.width && nh === m.height && m.rows.length === nh) return;
    let notes: string[] = [];
    store.update('map', (w) => { notes = resizeMap(w.map, nw, nh, fill, fp); });
    if (notes.length) opts.notify?.(tr('ed.map.resizeDropped', { list: notes.join(', ') }), 'warn');
    fitted = false;
  }

  // ---------------------------------------------------------------- DOM
  root.classList.add('me-root');
  const toolbar = h('div', 'me-tools');
  const toolGrid = h('div', 'me-toolgrid');
  const optsEl = h('div', 'me-opts');
  const sizeEl = h('div', 'me-opts me-size');
  toolbar.append(toolGrid, optsEl, sizeEl);
  const wrap = h('div', 'me-canvas-wrap');
  const canvas = h('canvas', 'me-canvas');
  const status = h('div', 'me-status');
  const fitBtn = h('button', 'small me-fit', tr('ed.map.fit'));
  fitBtn.addEventListener('click', () => { fitted = false; dirty = true; });
  wrap.append(canvas, status, fitBtn);
  root.append(toolbar, wrap);
  const ctx = canvas.getContext('2d')!;

  const toolButtons = new Map<Tool, HTMLButtonElement>();
  for (const t of TOOLS) {
    const b = h('button', '', toolLabel(t.id));
    b.title = `${toolLabel(t.id)} (${t.key.toUpperCase()}) — ${toolHint(t.id)}`;
    b.addEventListener('click', () => setTool(t.id));
    toolButtons.set(t.id, b);
    toolGrid.append(b);
  }
  function setTool(t: Tool): void {
    tool = t;
    toolState.tool = t;
    roadStart = null;
    drag = null;
    for (const [id, b] of toolButtons) b.classList.toggle('active', id === t);
    renderOptions();
    dirty = true;
  }

  function section(title: string): HTMLDivElement {
    const s = h('div', 'me-section');
    s.append(h('h3', '', title));
    optsEl.append(s);
    return s;
  }
  function sidePicker(parent: HTMLElement): void {
    const row = h('div', 'row');
    for (const s of ['player', 'enemy'] as Side[]) {
      const b = h('button', `small ${side === s ? 'active' : ''}`);
      b.append(h('span', `side-dot ${s}`), document.createTextNode(` ${sideLabel(s)}`));
      b.addEventListener('click', () => { side = s; toolState.side = s; renderOptions(); dirty = true; });
      row.append(b);
    }
    parent.append(h('div', 'muted small-text', tr('ed.map.side')), row);
  }
  function terrainPalette(parent: HTMLElement, list: RawTerrain[], current: string, pick: (c: string) => void): void {
    const pal = h('div', 'me-palette');
    for (const t of list) {
      const b = h('button', `me-swatch-btn ${t.char === current ? 'active' : ''}`);
      const sw = h('span', 'swatch');
      sw.style.background = t.color;
      b.append(sw, h('span', 'grow', t.name || t.id), h('span', 'muted small-text', t.char));
      b.title = `${t.id}${t.isRoad ? ` · ${tr('ed.map.tagRoad')}` : ''}${t.buildable === false ? ` · ${tr('ed.map.tagNotBuildable')}` : ''}${t.groundCost === null ? ` · ${tr('ed.map.tagImpassable')}` : ''}`;
      b.addEventListener('click', () => pick(t.char));
      pal.append(b);
    }
    if (!list.length) pal.append(h('div', 'muted small-text', tr('ed.map.noTerrain')));
    parent.append(pal);
  }

  function renderOptions(): void {
    ensureSelections();
    optsEl.replaceChildren();
    const m = getMap();
    const hint = toolHint(tool);
    if (!m) {
      optsEl.append(h('div', 'menu-error', tr('ed.map.noMap')));
      renderSize();
      return;
    }
    if (tool === 'brush' || tool === 'fill' || tool === 'rect') {
      const s = section(tr('ed.map.sec.terrain'));
      terrainPalette(s, terrains(), terrainChar, (c) => { terrainChar = c; renderOptions(); });
      if (tool === 'brush') {
        const row = h('div', 'row');
        row.append(h('span', 'muted small-text', tr('ed.map.brushSize')));
        for (const n of [1, 3, 5]) {
          const b = h('button', `small ${brushSize === n ? 'active' : ''}`, String(n));
          b.addEventListener('click', () => { brushSize = n; toolState.brushSize = n; renderOptions(); dirty = true; });
          row.append(b);
        }
        s.append(row);
      }
    } else if (tool === 'road') {
      const s = section(tr('ed.map.sec.road'));
      const roads = terrains().filter((t) => t.isRoad);
      terrainPalette(s, roads, roadChar, (c) => { roadChar = c; renderOptions(); });
      if (!roads.length) s.append(h('div', 'muted small-text', tr('ed.map.needRoad')));
      if (roadStart) s.append(h('div', 'muted small-text', tr('ed.map.roadStart', { x: roadStart.x, y: roadStart.y })));
    } else if (tool === 'structure') {
      const s = section(tr('ed.map.sec.structure'));
      const list = h('div', 'me-palette');
      const add = (id: string, name: string, color: string | undefined, size: string, group: string) => {
        const b = h('button', `me-swatch-btn ${id === structDef ? 'active' : ''}`);
        const sw = h('span', 'swatch');
        sw.style.background = color ?? '#888';
        b.append(sw, h('span', 'grow', name || id), h('span', 'muted small-text', size));
        b.title = `${group}: ${id}`;
        b.addEventListener('click', () => { structDef = id; renderOptions(); dirty = true; });
        list.append(b);
      };
      for (const t of towers()) add(t.id, t.name, t.color, '1×1', tr('ed.map.groupTower'));
      for (const b of buildings()) add(b.id, b.name, b.color, `${b.w ?? 2}×${b.h ?? 2}`, tr('ed.map.groupBuilding', { kind: String(b.kind) }));
      if (!towers().length && !buildings().length) list.append(h('div', 'muted small-text', tr('ed.map.noStructDefs')));
      s.append(list);
      sidePicker(s);
      const ss = m.structures ?? [];
      s.append(h('div', 'muted small-text', tr('ed.map.placed', { n: ss.length })));
    } else if (tool === 'spawn') {
      const s = section(tr('ed.map.sec.spawns'));
      sidePicker(s);
      const list = h('div', 'me-list');
      m.spawns.forEach((sp, i) => {
        const row = h('div', `row me-item ${i === selectedSpawn ? 'sel' : ''}`);
        row.append(h('span', `side-dot ${sp.side}`), h('span', 'grow', sp.id), h('span', 'num', `${sp.x.toFixed(1)}, ${sp.y.toFixed(1)}`));
        row.addEventListener('click', () => { selectedSpawn = i; renderOptions(); dirty = true; });
        list.append(row);
      });
      if (!m.spawns.length) list.append(h('div', 'muted small-text', tr('ed.map.noSpawns')));
      s.append(list);
      const sp = selectedSpawn !== null ? m.spawns[selectedSpawn] : undefined;
      if (sp) {
        const ed = h('div', 'me-section');
        ed.append(h('h3', '', tr('ed.map.sec.selSpawn')));
        const idRow = h('div', 'row');
        const idIn = h('input', 'me-input');
        idIn.value = sp.id;
        idIn.addEventListener('change', () => renameSpawn(selectedSpawn!, idIn.value.trim()));
        idRow.append(h('span', 'lbl', 'id'), idIn);
        const sideRow = h('div', 'row');
        const sel = h('select');
        for (const v of ['player', 'enemy']) { const o = h('option', '', sideLabel(v)); o.value = v; sel.append(o); }
        sel.value = sp.side;
        sel.addEventListener('change', () => { const i = selectedSpawn!; store.update('map', (w) => { w.map.spawns[i].side = sel.value as Side; }); });
        sideRow.append(h('span', 'lbl', tr('ed.map.lblSide')), sel);
        const del = h('button', 'small danger', tr('ed.map.deleteSpawn'));
        del.addEventListener('click', () => removeSpawn(selectedSpawn!));
        ed.append(idRow, sideRow, del);
        s.append(ed);
      }
    } else if (tool === 'zone') {
      const s = section(tr('ed.map.sec.zones'));
      sidePicker(s);
      s.append(h('div', 'muted small-text', tr('ed.map.zonesHint')));
      const list = h('div', 'me-list');
      (m.buildZones ?? []).forEach((z, i) => {
        const row = h('div', `row me-item ${i === selectedZone ? 'sel' : ''}`);
        const del = h('button', 'small danger', '×');
        del.addEventListener('click', (e) => { e.stopPropagation(); removeZone(i); });
        row.append(h('span', `side-dot ${z.side}`), h('span', 'grow', `${z.rect.x},${z.rect.y}  ${z.rect.w}×${z.rect.h}`), del);
        row.addEventListener('click', () => { selectedZone = i; renderOptions(); dirty = true; });
        list.append(row);
      });
      s.append(list);
    } else if (tool === 'erase') {
      section(toolLabel('erase')).append(h('div', 'muted small-text', tr('ed.map.eraserHint')));
    }
    optsEl.append(h('div', 'muted small-text me-hint', hint));
    renderSize();
  }

  function renderSize(): void {
    sizeEl.replaceChildren();
    const m = getMap();
    sizeEl.append(h('h3', '', tr('ed.map.sec.size')));
    const wIn = h('input', 'me-input me-num');
    const hIn = h('input', 'me-input me-num');
    for (const i of [wIn, hIn]) { i.type = 'number'; i.min = '8'; i.max = '512'; }
    wIn.value = String(m?.width ?? 40);
    hIn.value = String(m?.height ?? 24);
    const fill = h('select');
    for (const t of terrains()) { const o = h('option', '', t.name || t.id); o.value = t.char; fill.append(o); }
    const apply = h('button', 'small', tr('ed.map.apply'));
    apply.addEventListener('click', () => doResize(+wIn.value, +hIn.value, fill.value || '.'));
    const r1 = h('div', 'row');
    r1.append(wIn, h('span', 'muted', '×'), hIn, apply);
    const r2 = h('div', 'row');
    r2.append(h('span', 'muted small-text', tr('ed.map.padWith')), fill);
    sizeEl.append(r1, r2);
    apply.disabled = !m;
  }

  // ---------------------------------------------------------------- input
  function toWorld(e: PointerEvent | WheelEvent | MouseEvent): { x: number; y: number } {
    const r = canvas.getBoundingClientRect();
    return cam.screenToWorld(e.clientX - r.left, e.clientY - r.top);
  }
  const tileOf = (p: { x: number; y: number }): Tile => ({ x: Math.floor(p.x), y: Math.floor(p.y) });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    cam.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
    dirty = true;
  }, { passive: false });

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    const p = toWorld(e), t = tileOf(p);
    if (e.button === 1 || e.button === 2) {
      drag = { kind: 'pan', sx: e.clientX, sy: e.clientY, moved: false, button: e.button };
      return;
    }
    if (e.button !== 0) return;
    const m = getMap();
    if (!m) return;
    switch (tool) {
      case 'brush': {
        const key = `stroke:${++strokeSeq}`;
        paint(brushCells(t), terrainChar, key);
        drag = { kind: 'paint', key, last: t };
        break;
      }
      case 'fill': floodFill(t, terrainChar); break;
      case 'rect': drag = { kind: 'rect', start: t }; break;
      case 'road':
        if (!roadChar) break;
        if (!roadStart) roadStart = t;
        else { paint(lPath(roadStart, t), roadChar); roadStart = null; }
        renderOptions();
        break;
      case 'structure': {
        const pl = placement(t);
        if (pl?.valid) {
          const s = { defId: structDef, side, x: pl.x, y: pl.y };
          store.update('map', (w) => { (w.map.structures ??= []).push(s); });
        } else if (pl) opts.notify?.(tr('ed.map.cannotPlace'), 'warn');
        break;
      }
      case 'spawn': {
        const i = spawnAt(p.x, p.y);
        if (i >= 0) {
          selectedSpawn = i;
          drag = { kind: 'moveSpawn', index: i, key: `spawn:${++strokeSeq}` };
          renderOptions();
        } else if (inMap(m, t.x, t.y)) {
          const sp = { id: uniqueSpawnId(), side, x: t.x + 0.5, y: t.y + 0.5 };
          store.update('map', (w) => { w.map.spawns.push(sp); });
          selectedSpawn = getMap()!.spawns.length - 1;
          renderOptions();
        }
        break;
      }
      case 'zone': drag = { kind: 'zone', start: t }; break;
      case 'erase': eraseAt(p.x, p.y, 'any'); break;
    }
    dirty = true;
  });

  canvas.addEventListener('pointermove', (e) => {
    const p = toWorld(e), t = tileOf(p);
    if (!hover || hover.x !== t.x || hover.y !== t.y) { hover = t; updateStatus(); }
    dirty = true;
    if (!drag) return;
    if (drag.kind === 'pan') {
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      if (drag.moved) { cam.panScreen(dx, dy); drag.sx = e.clientX; drag.sy = e.clientY; }
    } else if (drag.kind === 'paint') {
      if (t.x !== drag.last.x || t.y !== drag.last.y) {
        const cells = lineCells(drag.last, t).flatMap(brushCells);
        paint(cells, terrainChar, drag.key);
        drag.last = t;
      }
    } else if (drag.kind === 'moveSpawn') {
      const m = getMap();
      if (m && inMap(m, t.x, t.y)) {
        const sp = m.spawns[drag.index];
        const nx = t.x + 0.5, ny = t.y + 0.5;
        if (sp && (sp.x !== nx || sp.y !== ny)) {
          const i = drag.index;
          store.update('map', (w) => { w.map.spawns[i].x = nx; w.map.spawns[i].y = ny; }, drag.key);
        }
      }
    }
  });

  canvas.addEventListener('pointerup', (e) => {
    const p = toWorld(e), t = tileOf(p);
    const d = drag;
    drag = null;
    dirty = true;
    if (!d) return;
    if (d.kind === 'paint' || d.kind === 'moveSpawn') store.endCoalesce(d.key); // stroke = one undo step
    if (d.kind === 'pan') {
      if (!d.moved && d.button === 2) {
        if (tool === 'structure') eraseAt(p.x, p.y, 'structure');
        else if (tool === 'spawn') eraseAt(p.x, p.y, 'spawn');
        else if (tool === 'zone') eraseAt(p.x, p.y, 'zone');
        else if (tool === 'erase') eraseAt(p.x, p.y, 'any');
        else if (tool === 'road') { roadStart = null; renderOptions(); }
      }
      return;
    }
    if (d.kind === 'rect') paint(rectCells(d.start, t), terrainChar);
    else if (d.kind === 'zone') {
      const m = getMap();
      if (!m) return;
      if (d.start.x === t.x && d.start.y === t.y) {
        const i = zoneAt(t.x, t.y);
        if (i >= 0) { selectedZone = i; renderOptions(); return; }
      }
      const x0 = Math.max(0, Math.min(d.start.x, t.x)), y0 = Math.max(0, Math.min(d.start.y, t.y));
      const x1 = Math.min(m.width - 1, Math.max(d.start.x, t.x)), y1 = Math.min(m.height - 1, Math.max(d.start.y, t.y));
      if (x1 < x0 || y1 < y0) return;
      const z = { side, rect: { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } };
      store.update('map', (w) => { (w.map.buildZones ??= []).push(z); });
      selectedZone = (getMap()!.buildZones ?? []).length - 1;
      renderOptions();
    } else if (d.kind === 'moveSpawn') renderOptions();
  });
  canvas.addEventListener('pointerleave', () => { hover = null; updateStatus(); dirty = true; });

  const visible = () => root.getClientRects().length > 0;
  const onKey = (e: KeyboardEvent) => {
    if (!visible() || e.ctrlKey || e.metaKey || e.altKey) return;
    const tgt = e.target as HTMLElement | null;
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT' || tgt.isContentEditable)) return;
    if (e.key === 'Escape') { roadStart = null; drag = null; selectedSpawn = null; selectedZone = null; renderOptions(); dirty = true; return; }
    if (e.key === '[' || e.key === ']') {
      const sizes = [1, 3, 5];
      const i = Math.max(0, Math.min(2, sizes.indexOf(brushSize) + (e.key === ']' ? 1 : -1)));
      brushSize = sizes[i];
      toolState.brushSize = brushSize;
      renderOptions(); dirty = true;
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace')) {
      if (tool === 'spawn' && selectedSpawn !== null) removeSpawn(selectedSpawn);
      else if (tool === 'zone' && selectedZone !== null) removeZone(selectedZone);
      return;
    }
    const t = TOOLS.find((x) => x.key === e.key.toLowerCase());
    if (t) setTool(t.id);
  };
  window.addEventListener('keydown', onKey);

  function updateStatus(): void {
    const m = getMap();
    if (!hover || !m) { status.textContent = m ? `${m.width}×${m.height}` : tr('ed.map.status.noMap'); return; }
    const parts = [`${hover.x}, ${hover.y}`];
    if (inMap(m, hover.x, hover.y)) {
      const ch = m.rows[hover.y]?.[hover.x];
      const t = ch !== undefined ? terrainByChar().get(ch) : undefined;
      parts.push(t ? `${t.name || t.id} '${ch}'` : tr('ed.map.status.unknownTerrain', { ch: ch ?? '' }));
      const si = structureAt(hover.x, hover.y);
      if (si >= 0) { const s = m.structures![si]; parts.push(`${s.defId} (${sideLabel(s.side)})`); }
      const zi = zoneAt(hover.x, hover.y);
      if (zi >= 0) parts.push(tr('ed.map.status.zone', { side: sideLabel(m.buildZones![zi].side) }));
    } else parts.push(tr('ed.map.status.outside'));
    status.textContent = parts.join(' · ');
  }

  // ---------------------------------------------------------------- terrain cache
  let cache: HTMLCanvasElement | null = null;
  let cacheKey = '';
  let cacheRows: string[] = [];
  let cacheT = 8;
  function syncCache(m: RawMap): void {
    const ts = terrains();
    const key = `${m.width}x${m.height}|${ts.map((t) => t.char + t.color + (t.resource ? '$' : '')).join(',')}`;
    const colors = new Map(ts.map((t) => [t.char, t.color]));
    const deposits = new Set(ts.filter((t) => t.resource).map((t) => t.char));
    let full = false;
    if (!cache || key !== cacheKey) {
      cacheT = Math.max(2, Math.min(16, Math.floor(4096 / Math.max(m.width, m.height, 1))));
      cache = document.createElement('canvas');
      cache.width = Math.max(1, m.width * cacheT);
      cache.height = Math.max(1, m.height * cacheT);
      cacheKey = key;
      full = true;
    }
    const g = cache.getContext('2d')!;
    const T = cacheT;
    for (let y = 0; y < m.height; y++) {
      const row = m.rows[y] ?? '';
      if (!full && cacheRows[y] === row) continue;
      g.clearRect(0, y * T, m.width * T, T);
      for (let x = 0; x < m.width; x++) {
        const ch = row[x];
        g.fillStyle = ch === undefined ? '#000' : colors.get(ch) ?? '#ff00ff';
        g.fillRect(x * T, y * T, T, T);
        if (((x * 73856093) ^ (y * 19349663)) >>> 9 & 1) { g.fillStyle = 'rgba(255,255,255,0.025)'; g.fillRect(x * T, y * T, T, T); }
        if (ch !== undefined && deposits.has(ch)) drawDepositTile(g, x * T, y * T, T);
      }
    }
    cacheRows = m.rows.slice(0, m.height);
  }

  // ---------------------------------------------------------------- drawing
  function resize(): void {
    const r = wrap.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.floor(r.width)), hh = Math.max(1, Math.floor(r.height));
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(hh * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(hh * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${hh}px`;
    }
    cam.setViewport(w, hh);
    dirty = true;
  }
  const ro = new ResizeObserver(resize);
  ro.observe(wrap);

  function rectScreen(x: number, y: number, w: number, hh: number) {
    const p = cam.worldToScreen(x, y);
    return { x: p.x, y: p.y, w: w * cam.scale, h: hh * cam.scale };
  }

  function draw(): void {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0d0f13';
    ctx.fillRect(0, 0, cam.viewW, cam.viewH);
    const m = getMap();
    if (!m) {
      ctx.fillStyle = '#8a93a3';
      ctx.font = '14px system-ui';
      ctx.fillText(tr('ed.map.noValidMap'), 20, 30);
      return;
    }
    if (!fitted && cam.viewW > 1) { cam.fit(m.width, m.height); fitted = true; }
    const s = cam.scale;
    syncCache(m);
    const o = cam.worldToScreen(0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(cache!, o.x, o.y, m.width * s, m.height * s);
    ctx.imageSmoothingEnabled = true;

    if (s >= 14) {
      const v = cam.visibleTiles();
      const x0 = Math.max(0, v.x0), x1 = Math.min(m.width, v.x1), y0 = Math.max(0, v.y0), y1 = Math.min(m.height, v.y1);
      ctx.strokeStyle = 'rgba(0,0,0,0.16)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = x0; x <= x1; x++) { const a = cam.worldToScreen(x, y0), b = cam.worldToScreen(x, y1); ctx.moveTo(Math.round(a.x) + 0.5, a.y); ctx.lineTo(Math.round(b.x) + 0.5, b.y); }
      for (let y = y0; y <= y1; y++) { const a = cam.worldToScreen(x0, y), b = cam.worldToScreen(x1, y); ctx.moveTo(a.x, Math.round(a.y) + 0.5); ctx.lineTo(b.x, Math.round(b.y) + 0.5); }
      ctx.stroke();
    }
    ctx.strokeStyle = '#3a4150';
    ctx.lineWidth = 2;
    ctx.strokeRect(o.x, o.y, m.width * s, m.height * s);

    // build zones
    (m.buildZones ?? []).forEach((z, i) => {
      const r = rectScreen(z.rect.x, z.rect.y, z.rect.w, z.rect.h);
      ctx.fillStyle = ZONE_FILL[z.side] ?? 'rgba(255,255,255,0.1)';
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.setLineDash(i === selectedZone ? [] : [6, 4]);
      ctx.strokeStyle = ZONE_LINE[z.side] ?? '#fff';
      ctx.lineWidth = i === selectedZone ? 2.5 : 1;
      ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
      ctx.setLineDash([]);
    });

    // structures
    for (const st of m.structures ?? []) {
      const f = fp(st.defId);
      const r = rectScreen(st.x, st.y, f.w, f.h);
      const inset = Math.max(1, s * 0.08);
      ctx.fillStyle = defColor(st.defId);
      ctx.fillRect(r.x + inset, r.y + inset, r.w - inset * 2, r.h - inset * 2);
      ctx.fillStyle = SIDE_TINT[st.side] ?? 'rgba(255,255,255,0.2)';
      ctx.fillRect(r.x + inset, r.y + inset, r.w - inset * 2, r.h - inset * 2);
      ctx.strokeStyle = SIDE_COLOR[st.side] ?? '#fff';
      ctx.lineWidth = Math.max(1.5, s * 0.1);
      ctx.strokeRect(r.x + inset, r.y + inset, r.w - inset * 2, r.h - inset * 2);
      const b = buildings().find((d) => d.id === st.defId);
      const label = b ? KIND_LABEL[b.kind] ?? b.id.slice(0, 2) : towers().some((t) => t.id === st.defId) ? '' : '?';
      if (label && s >= 8) {
        ctx.fillStyle = 'rgba(255,255,255,0.9)';
        ctx.font = `bold ${Math.max(8, Math.round(Math.min(r.w, r.h) * 0.32))}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, r.x + r.w / 2, r.y + r.h / 2);
        ctx.textBaseline = 'alphabetic';
      } else if (!b) {
        ctx.fillStyle = '#2a2f38';
        ctx.beginPath();
        ctx.arc(r.x + r.w / 2, r.y + r.h / 2, Math.min(r.w, r.h) * 0.26, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // spawns
    m.spawns.forEach((sp, i) => {
      const p = cam.worldToScreen(sp.x, sp.y);
      const r = s * 0.55;
      ctx.fillStyle = sp.side === 'player' ? 'rgba(79,155,255,0.45)' : 'rgba(255,90,79,0.45)';
      ctx.strokeStyle = i === selectedSpawn ? '#ffffff' : SIDE_COLOR[sp.side] ?? '#fff';
      ctx.lineWidth = i === selectedSpawn ? 3 : 2;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - r); ctx.lineTo(p.x + r, p.y); ctx.lineTo(p.x, p.y + r); ctx.lineTo(p.x - r, p.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = 'rgba(235,240,250,0.95)';
      ctx.font = `${Math.max(10, Math.round(s * 0.42))}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText(sp.id, p.x, p.y - r - 4);
    });

    drawFlash();
    drawPreview();
  }

  function drawFlash(): void {
    if (!flash) return;
    const now = performance.now();
    if (now > flash.until) { flash = null; return; }
    const r = rectScreen(flash.x, flash.y, flash.w, flash.h);
    const pad = 4 + 3 * Math.abs(Math.sin(now / 120));
    ctx.strokeStyle = '#ffd24f';
    ctx.lineWidth = 3;
    ctx.strokeRect(r.x - pad, r.y - pad, r.w + pad * 2, r.h + pad * 2);
    dirty = true; // keep animating
  }

  /** Reveals `map.structures[i]` / `map.spawns[i]` / `map.buildZones[i]` / `map.rows[y]`: select + center camera. */
  function focusPath(fpath: string): void {
    const p = parsePath(fpath);
    if (p[0] !== 'map') return;
    const m = getMap();
    if (!m) return;
    const [, what, idx] = p;
    let rect: { x: number; y: number; w: number; h: number } | null = null;
    if (what === 'structures' && typeof idx === 'number' && m.structures?.[idx]) {
      const st = m.structures[idx], f = fp(st.defId);
      setTool('structure');
      rect = { x: st.x, y: st.y, w: f.w, h: f.h };
    } else if (what === 'spawns' && typeof idx === 'number' && m.spawns[idx]) {
      const sp = m.spawns[idx];
      setTool('spawn');
      selectedSpawn = idx;
      rect = { x: sp.x - 0.5, y: sp.y - 0.5, w: 1, h: 1 };
    } else if (what === 'buildZones' && typeof idx === 'number' && m.buildZones?.[idx]?.rect) {
      setTool('zone');
      selectedZone = idx;
      rect = { ...m.buildZones[idx].rect };
    } else if (what === 'rows' && typeof idx === 'number' && idx < m.height) {
      const row = m.rows[idx] ?? '';
      const known = terrainByChar();
      const bad = [...row].findIndex((c) => !known.has(c));
      rect = bad >= 0 && bad < m.width ? { x: bad, y: idx, w: 1, h: 1 } : { x: 0, y: idx, w: m.width, h: 1 };
    }
    if (!rect) return;
    resize(); // the tab may just have become visible
    if (!fitted) { cam.fit(m.width, m.height); fitted = true; }
    cam.zoom = Math.max(cam.zoom, Math.min(1.5, (Math.min(cam.viewW, cam.viewH) * 0.8) / (Math.max(rect.w, rect.h) * 24)));
    // out-of-bounds objects: show the nearest part of the map instead of empty space
    const clampTo = (v: number, max: number) => Math.max(0, Math.min(max, v));
    cam.centerOn(clampTo(rect.x + rect.w / 2, m.width), clampTo(rect.y + rect.h / 2, m.height));
    flash = { ...rect, until: performance.now() + 2000 };
    renderOptions();
    dirty = true;
  }

  function outlineTiles(cells: Tile[], color: string, fill?: string): void {
    for (const c of cells) {
      const r = rectScreen(c.x, c.y, 1, 1);
      if (fill) { ctx.fillStyle = fill; ctx.fillRect(r.x, r.y, r.w, r.h); }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1);
    }
  }

  function drawPreview(): void {
    const tcolor = terrainByChar().get(terrainChar)?.color;
    if (drag?.kind === 'rect' && hover) {
      const x0 = Math.min(drag.start.x, hover.x), y0 = Math.min(drag.start.y, hover.y);
      const r = rectScreen(x0, y0, Math.abs(hover.x - drag.start.x) + 1, Math.abs(hover.y - drag.start.y) + 1);
      ctx.globalAlpha = 0.6; ctx.fillStyle = tcolor ?? '#fff'; ctx.fillRect(r.x, r.y, r.w, r.h); ctx.globalAlpha = 1;
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.strokeRect(r.x, r.y, r.w, r.h);
      return;
    }
    if (drag?.kind === 'zone' && hover) {
      const x0 = Math.min(drag.start.x, hover.x), y0 = Math.min(drag.start.y, hover.y);
      const r = rectScreen(x0, y0, Math.abs(hover.x - drag.start.x) + 1, Math.abs(hover.y - drag.start.y) + 1);
      ctx.fillStyle = ZONE_FILL[side]; ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.strokeStyle = ZONE_LINE[side]; ctx.lineWidth = 2; ctx.strokeRect(r.x, r.y, r.w, r.h);
      return;
    }
    if (!hover) return;
    switch (tool) {
      case 'brush': {
        const cells = brushCells(hover);
        const x0 = cells[0], r = rectScreen(x0.x, x0.y, brushSize, brushSize);
        ctx.globalAlpha = 0.45; ctx.fillStyle = tcolor ?? '#fff'; ctx.fillRect(r.x, r.y, r.w, r.h); ctx.globalAlpha = 1;
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.strokeRect(r.x, r.y, r.w, r.h);
        break;
      }
      case 'fill': case 'rect': case 'erase': case 'spawn': case 'zone':
        outlineTiles([hover], 'rgba(255,255,255,0.8)');
        break;
      case 'road': {
        const rc = terrainByChar().get(roadChar)?.color ?? '#fff';
        const cells = roadStart ? lPath(roadStart, hover) : [hover];
        ctx.globalAlpha = 0.6;
        outlineTiles(cells, 'rgba(255,255,255,0.7)', rc);
        ctx.globalAlpha = 1;
        break;
      }
      case 'structure': {
        const pl = placement(hover);
        if (!pl) break;
        const r = rectScreen(pl.x, pl.y, pl.w, pl.h);
        ctx.fillStyle = pl.valid ? 'rgba(95,211,95,0.35)' : 'rgba(229,83,61,0.45)';
        ctx.fillRect(r.x, r.y, r.w, r.h);
        ctx.strokeStyle = pl.valid ? '#5fd35f' : '#e5533d';
        ctx.lineWidth = 2;
        ctx.strokeRect(r.x, r.y, r.w, r.h);
        ctx.fillStyle = SIDE_COLOR[side];
        ctx.fillRect(r.x + 3, r.y + 3, Math.max(4, cam.scale * 0.2), Math.max(4, cam.scale * 0.2));
        break;
      }
    }
  }

  // ---------------------------------------------------------------- loop & store
  let raf = 0;
  const frame = () => {
    raf = requestAnimationFrame(frame);
    if (!dirty || !visible()) return;
    dirty = false;
    draw();
  };
  raf = requestAnimationFrame(frame);

  const unsub = store.subscribe((_w, origin) => {
    dirty = true;
    if (origin === 'io') { fitted = false; cache = null; selectedSpawn = null; selectedZone = null; }
    if (!drag) renderOptions();
    updateStatus();
  });

  const unsubFocus = store.onFocus(focusPath);

  setTool(tool);
  resize();
  updateStatus();

  return () => {
    cancelAnimationFrame(raf);
    ro.disconnect();
    unsub();
    unsubFocus();
    window.removeEventListener('keydown', onKey);
    root.replaceChildren();
    root.classList.remove('me-root');
  };
}
