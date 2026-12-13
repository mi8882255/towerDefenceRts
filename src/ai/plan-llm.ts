/**
 * Phase 25d: text -> plan. The player types an order in natural language; a (light) OpenAI-compatible model turns it into
 * a list of formation steps (create / task / trigger / ...). Everything the model returns is untrusted: it is parsed
 * defensively, every step is validated against the live state (own units, formation refs, task shapes, map bounds, limits)
 * and compiled into concrete steps; only after the player confirms them are commands issued.
 *
 * Model-facing language (small models do better with this than with raw ids):
 *  - units are chosen by description: `{"pick": {"type": "tank", "count": 6, "near": [x, y] | "selected" | "<place>"}}` (resolved here,
 *    nearest first, never units already in a formation or already picked by an earlier step), or `{"ids": [...]}`, or `{"selected": true}`;
 *  - formations are referenced by name (an existing one, or one created earlier in the same plan: forward references to the plan);
 *  - map points are `[x, y]` or the name of a place from the PLACES list.
 *
 * Applying is two-step because new formation ids come from the core (`state.nextId`): stage 1 issues disband / edit / removeTrigger / create
 * (creates without a task that needs a not yet existing id), then the caller maps the created names to the new ids (`mapCreated`) and stage 2
 * issues the tasks and triggers (`stage2`). Plan-created formations are addressed inside a compiled plan by negative "virtual" ids.
 */
import type { RulesDef, Side } from '../core/schema';
import type { Command, FormationTask, GameState, Grid, Trigger, TriggerCondition } from '../core/types';
import { firstJson } from './llm';
import type { AiSettings } from './settings';
import { apiUrl, authHeaders, defaultTransport, listModels, TimeoutError, type HttpTransport } from './transport';
import type { AiSimRef } from './types';

export const PLAN_MAX_STEPS = 24;
export const NAME_MAX = 24;
const PLACES_MAX_FORDS = 10;
const CELL = 25;

const r0 = Math.round;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const numOf = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

// ================================================================ places

export interface Place { name: string; x: number; y: number }

function regionOf(x: number, y: number, w: number, h: number): string {
  const ns = y < h / 3 ? 'north' : y > (2 * h) / 3 ? 'south' : '';
  const ew = x < w / 3 ? 'west' : x > (2 * w) / 3 ? 'east' : '';
  return [ns, ew].filter(Boolean).join('-') || 'center';
}

/** Named map places: own HQ / depots / airfields / factories, the enemy HQ (map data), ford and bridge clusters (largest first). */
export function buildPlaces(sim: AiSimRef, side: Side): Place[] {
  const { world, state, grid, defs } = sim;
  const out: Place[] = [];
  const used = new Set<string>();
  const add = (base: string, x: number, y: number) => {
    let name = base, i = 2;
    while (used.has(name.toLowerCase())) name = `${base} ${i++}`;
    used.add(name.toLowerCase());
    out.push({ name, x: r0(x), y: r0(y) });
  };
  const count: Record<string, number> = {};
  for (const e of Object.values(state.entities)) {
    if (e.kind !== 'building' || e.side !== side || e.hp <= 0) continue;
    const kind = defs.buildings.get(e.defId)?.kind ?? '';
    const label = kind === 'hq' ? 'my HQ' : /depot/.test(e.defId) || kind === 'depot' ? 'my depot' : e.defId === 'airfield' || kind === 'airfield' ? 'my airfield' : /factory|barracks|plant/.test(e.defId) ? `my ${e.defId.replace(/_/g, ' ')}` : '';
    if (!label) continue;
    count[label] = (count[label] ?? 0) + 1;
    if (count[label] <= (label === 'my HQ' ? 1 : 4)) add(label, e.x, e.y);
  }
  const opp: Side = side === 'player' ? 'enemy' : 'player';
  for (const s of world.map.structures ?? []) {
    if (s.side === opp && defs.buildings.get(s.defId)?.kind === 'hq') add('enemy HQ', s.x, s.y);
  }
  const idx = (id: string) => world.terrainTypes.findIndex((tt) => tt.id === id);
  for (const [tid, label, max] of [['ford', 'ford', PLACES_MAX_FORDS], ['bridge', 'bridge', 4]] as const) {
    const ti = idx(tid);
    if (ti < 0) continue;
    for (const c of terrainClusters(grid, ti).slice(0, max)) add(`${label} ${regionOf(c.x, c.y, grid.width, grid.height)}`, c.x, c.y);
  }
  return out;
}

/** 8-connected clusters of one terrain index: centre (the tile nearest the mean, so it is on the feature) and size, largest first. */
export function terrainClusters(grid: Grid, ti: number): { x: number; y: number; size: number }[] {
  const { width: w, height: h, terrain } = grid;
  const seen = new Uint8Array(w * h);
  const res: { x: number; y: number; size: number }[] = [];
  for (let i0 = 0; i0 < w * h; i0++) {
    if (terrain[i0] !== ti || seen[i0]) continue;
    const stack = [i0];
    seen[i0] = 1;
    const tiles: number[] = [];
    while (stack.length) {
      const i = stack.pop()!;
      tiles.push(i);
      const x = i % w, y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (terrain[j] === ti && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    let mx = 0, my = 0;
    for (const i of tiles) { mx += i % w; my += Math.floor(i / w); }
    mx /= tiles.length; my /= tiles.length;
    let best = tiles[0], bd = Infinity;
    for (const i of tiles) { const d = ((i % w) - mx) ** 2 + (Math.floor(i / w) - my) ** 2; if (d < bd) { bd = d; best = i; } }
    res.push({ x: (best % w) + 0.5, y: Math.floor(best / w) + 0.5, size: tiles.length });
  }
  return res.sort((a, b) => b.size - a.size || a.y - b.y || a.x - b.x);
}

// ================================================================ prompt

export interface PlanCtx {
  sim: AiSimRef;
  side: Side;
  /** currently selected unit ids (they are listed first and `near: "selected"` means their centre) */
  selection: readonly number[];
  /** names of unit types in the player's language, optional (id -> label) */
  unitLabel?: (defId: string) => string;
  places?: Place[];
}

const SCHEMA_TEXT = `Reply with ONE JSON object, nothing else: {"commands": [ ... ], "notes": "short remark or empty"}.
Each command is one of:
 {"op":"create","name":"Alpha","units":[UNITS...],"task":TASK}      make a new formation (task optional)
 {"op":"task","formation":REF,"task":TASK}                          give an existing / just created formation a task (TASK null = drop it)
 {"op":"trigger","name":"optional","when":WHEN,"then":[{"formation":REF,"task":TASK}, ...]}   a one-time operation step: when WHEN becomes true, give those tasks
 {"op":"edit","formation":REF,"name":"New name","units":[UNITS...]} rename / replace members of an existing formation
 {"op":"disband","formation":REF}   {"op":"removeTrigger","id":N}
UNITS (members of a formation; mix freely):
 {"pick":{"type":"tank","count":6,"near":[x,y]}}   count units of that type id; near = [x,y] | "selected" | a place name (nearest first; omit near = the selected ones first); count "all" = every free one
 {"selected":true}   the currently selected units     {"ids":[12,13]}   exact unit ids (only if you really know them)
REF: the name of a formation (existing or created EARLIER in this same list) or its numeric id.
TASK:
 {"type":"move","to":[x,y] or "place name","attack":true|false,"onArrival":"hold"|"entrench"|"clear","radius":N}
     attack false = avoid contact (return fire only, keep going); onArrival: hold = stand, entrench = dig in, clear = sweep the radius (default 8) around the point, then dig in
 {"type":"escort","formation":REF}   stay near that formation and fight its attackers
 {"type":"supply","formation":REF}   (for supply trucks) serve that formation first
 {"type":"support","formation":REF,"followDist":8}  (artillery / aircraft) hit what that formation is in contact with; artillery otherwise waits followDist tiles behind it
 {"type":"bombard","at":[x,y] or "place name"}  (artillery) shell that point, others in the formation hold
 {"type":"hold"}
WHEN:
 {"type":"arrived","formation":REF}  (= reached the goal of its move task given earlier in this list; or add "at":[x,y]; "minFraction":0.7 = share of members there)
 {"type":"contact","formation":REF}  {"type":"losses","formation":REF,"fraction":0.3}
 {"type":"ready","formation":REF,"fraction":0.8} (all members have ≥ 80% fuel and ammo)  {"type":"supplyLow","formation":REF,"fraction":0.3} (average fuel or ammo below 30%)
 {"type":"time","at":absolute game seconds (see "Game time" below: "in 5 minutes" = now + 300)}  {"type":"enemyNear","at":[x,y] or "place name","radius":N}
Rules: coordinates are map tiles, x grows to the east, y grows to the south (north = small y). Use only unit types, formation names and place names from the data below. Keep the user's names for formations (their language); with no name given use NATO names (Alpha, Bravo...) in the user's language. Do not invent units. Artillery/aircraft/trucks that must act "when X happens" usually need their own formation plus a trigger (or a task of type support / supply / escort). A formation's task can never refer to the formation itself: trucks that supply Alpha, artillery that supports Alpha, an escort of Alpha are always a SEPARATE formation (create it, then give it the task). To create a new formation you must "create" it (do not "edit" a name that does not exist yet). Do only what was asked.`;

const EXAMPLES = `Example 1
ORDER: make Alpha of 6 tanks and 4 infantry, go to the ford, avoid contact, then dig in. Artillery (3 howitzers) as Fire: when Alpha arrived they escort Alpha.
{"commands":[{"op":"create","name":"Alpha","units":[{"pick":{"type":"tank","count":6,"near":"selected"}},{"pick":{"type":"infantry","count":4,"near":"selected"}}],"task":{"type":"move","to":"ford center","attack":false,"onArrival":"entrench"}},{"op":"create","name":"Fire","units":[{"pick":{"type":"howitzer","count":3}}]},{"op":"trigger","name":"Fire follows Alpha","when":{"type":"arrived","formation":"Alpha"},"then":[{"formation":"Fire","task":{"type":"escort","formation":"Alpha"}}]}],"notes":""}
Example 2
ORDER: Bravo: 5 tanks go to my depot; 2 trucks supply Bravo.
{"commands":[{"op":"create","name":"Bravo","units":[{"pick":{"type":"tank","count":5}}],"task":{"type":"move","to":"my depot","attack":true,"onArrival":"hold"}},{"op":"create","name":"Bravo trucks","units":[{"pick":{"type":"supply_truck","count":2}}],"task":{"type":"supply","formation":"Bravo"}}],"notes":""}
Example 3
ORDER: selected units attack the enemy HQ area and sweep radius 12; if they lose a third, the bombers support them
{"commands":[{"op":"create","name":"Assault","units":[{"selected":true}],"task":{"type":"move","to":"enemy HQ","attack":true,"onArrival":"clear","radius":12}},{"op":"create","name":"Air","units":[{"pick":{"type":"bomber","count":"all"}}]},{"op":"trigger","when":{"type":"losses","formation":"Assault","fraction":0.33},"then":[{"formation":"Air","task":{"type":"support","formation":"Assault"}}]}],"notes":""}`;

export function planSystemPrompt(): string {
  return `You turn a player's order for a real-time strategy game into a structured plan of formation commands. The order may be in Russian, English or Ukrainian.\n${SCHEMA_TEXT}\n\n${EXAMPLES}`;
}

const clusterText = (pts: { x: number; y: number }[]): string => {
  const cells = new Map<string, { n: number; sx: number; sy: number }>();
  for (const p of pts) {
    const k = `${Math.floor(p.x / CELL)},${Math.floor(p.y / CELL)}`;
    const c = cells.get(k) ?? { n: 0, sx: 0, sy: 0 };
    c.n++; c.sx += p.x; c.sy += p.y;
    cells.set(k, c);
  }
  return [...cells.values()].sort((a, b) => b.n - a.n).slice(0, 3).map((c) => `${c.n} near (${r0(c.sx / c.n)},${r0(c.sy / c.n)})`).join('; ');
};

/** Own live units (kind unit). */
export function ownUnits(state: GameState, side: Side): GameState['entities'][number][] {
  return Object.values(state.entities).filter((e) => e.kind === 'unit' && e.side === side && e.hp > 0).sort((a, b) => a.id - b.id);
}

/** Compact data block: map, own units by type, selection, formations, triggers, places. */
export function buildPlanData(ctx: PlanCtx, fmt: { taskText?: (t: FormationTask, nameOf: (id: number) => string) => string } = {}): string {
  const { sim, side, selection } = ctx;
  const { state, grid } = sim;
  const places = ctx.places ?? buildPlaces(sim, side);
  const units = ownUnits(state, side);
  const forms = state.formations?.[side] ?? [];
  const lines: string[] = [];
  lines.push(`MAP: ${grid.width} x ${grid.height} tiles. You are side "${side}". Game time ${r0(state.time)} s.`);
  const byType = new Map<string, typeof units>();
  for (const u of units) { if (!byType.has(u.defId)) byType.set(u.defId, []); byType.get(u.defId)!.push(u); }
  lines.push('MY UNITS (type: total, free = not in a formation):');
  for (const [type, list] of [...byType].sort((a, b) => b[1].length - a[1].length)) {
    const free = list.filter((u) => u.formation === undefined);
    const label = ctx.unitLabel?.(type);
    lines.push(` ${type}${label && label.toLowerCase() !== type ? ` (${label})` : ''}: ${list.length}, free ${free.length}${free.length ? `: ${clusterText(free)}` : ''}`);
  }
  if (!units.length) lines.push(' (none)');
  const sel = selection.map((id) => state.entities[id]).filter((e) => e && e.kind === 'unit' && e.side === side && e.hp > 0);
  if (sel.length) {
    const cnt = new Map<string, number>();
    for (const e of sel) cnt.set(e.defId, (cnt.get(e.defId) ?? 0) + 1);
    lines.push(`SELECTED (${sel.length}): ${[...cnt].map(([k, n]) => `${k} x${n}`).join(', ')} near ${clusterText(sel).split('; ')[0].replace(/^\d+ near /, '')}`);
  } else lines.push('SELECTED: none');
  lines.push('FORMATIONS:');
  const nameOf = (id: number) => forms.find((f) => f.id === id)?.name ?? `#${id}`;
  for (const f of forms) {
    const alive = f.unitIds.filter((id) => state.entities[id]?.hp > 0);
    const cnt = new Map<string, number>();
    for (const id of alive) { const d = state.entities[id].defId; cnt.set(d, (cnt.get(d) ?? 0) + 1); }
    lines.push(` "${f.name}" id ${f.id}: ${[...cnt].map(([k, n]) => `${k} x${n}`).join(', ') || 'empty'}; status ${f.status}; task ${f.task ? (fmt.taskText ? fmt.taskText(f.task, nameOf) : JSON.stringify(f.task)) : 'none'}`);
  }
  if (!forms.length) lines.push(' (none)');
  const trigs = state.triggers?.[side] ?? [];
  if (trigs.length) {
    lines.push('OPERATIONS (triggers):');
    for (const tr of trigs) lines.push(` id ${tr.id}${tr.name ? ` "${tr.name}"` : ''}: when ${JSON.stringify(tr.when)} then ${JSON.stringify(tr.then)} ${tr.firedAt !== undefined ? '[fired]' : '[waiting]'}`);
  }
  lines.push('PLACES:');
  for (const p of places) lines.push(` ${p.name}: (${p.x},${p.y})`);
  if (!places.length) lines.push(' (none)');
  return lines.join('\n');
}

export function buildPlanMessages(ctx: PlanCtx, order: string, fmt?: Parameters<typeof buildPlanData>[1]): { role: 'system' | 'user'; content: string }[] {
  return [
    { role: 'system', content: planSystemPrompt() },
    { role: 'user', content: `${buildPlanData(ctx, fmt)}\n\nORDER: ${order.trim().slice(0, 1500)}\n\nJSON only:` },
  ];
}

// ================================================================ parse

/** Extracts `{commands, notes}` from the model's reply (fences, <think> blocks, prose around, bare array). Throws if unusable. */
export function parsePlanReply(text: string): { commands: unknown[]; notes: string } {
  let t = text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ');
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(t);
  if (fence && firstJson(fence[1]) !== undefined) t = fence[1];
  const j = firstJson(t);
  if (j === undefined) throw new Error(`no JSON in reply: ${text.trim().slice(0, 80) || '(empty)'}`);
  if (Array.isArray(j)) return { commands: j, notes: '' };
  if (!isObj(j)) throw new Error('reply JSON is not an object');
  const cmds = Array.isArray(j.commands) ? j.commands : Array.isArray(j.plan) ? j.plan : null;
  if (!cmds) throw new Error('reply JSON has no commands');
  return { commands: cmds, notes: typeof j.notes === 'string' ? j.notes.trim().slice(0, 300) : '' };
}

// ================================================================ compile / validate

export type PlanStep =
  | { op: 'create'; vid: number; name: string; unitIds: number[]; task: FormationTask | null; warn?: string }
  | { op: 'edit'; formationId: number; name?: string; unitIds?: number[]; warn?: string }
  | { op: 'disband'; formationId: number }
  | { op: 'task'; formationId: number; task: FormationTask | null }
  | { op: 'trigger'; name?: string; when: TriggerCondition; then: { formationId: number; task: FormationTask }[] }
  | { op: 'removeTrigger'; triggerId: number };

export interface CompiledPlan {
  steps: PlanStep[];
  /** why items were rejected, one line each (shown to the player) */
  dropped: string[];
  notes: string;
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** unit def id for a model-supplied type string: exact id, singular, or a localised / English name */
export function resolveUnitType(raw: string, sim: AiSimRef, label?: (defId: string) => string): string | null {
  const want = norm(raw).replace(/\s+/g, '_');
  const ids = sim.world.units.map((u) => u.id);
  const hit = (cands: string[]) => ids.find((id) => cands.includes(id.toLowerCase()));
  const base = hit([want, want.replace(/(e?s)$/, ''), want.replace(/s$/, '')]);
  if (base) return base;
  const wl = norm(raw);
  for (const u of sim.world.units) {
    const names = [u.name, label?.(u.id)].filter((x): x is string => !!x).map(norm);
    if (names.includes(wl)) return u.id;
  }
  return null;
}

class Compiler {
  steps: PlanStep[] = [];
  dropped: string[] = [];
  private vid = 0;
  /** lower-case name -> formation id (real or virtual); plan changes (create / disband) update it */
  private names = new Map<string, number>();
  private realIds = new Set<number>();
  private taken = new Set<number>();
  private placeMap = new Map<string, Place>();
  private formCount: number;
  private trigCount: number;
  private maxF: number;
  private maxT: number;
  private selected: number[];
  private virtualNames = new Map<number, string>();
  private places: Place[];
  /** 25e: formation id (real / virtual) -> goal of its move task as of this point in the plan (an `arrived` trigger is tied to it) */
  private moveGoal = new Map<number, { x: number; y: number }>();

  constructor(private ctx: PlanCtx, rules: Pick<RulesDef, 'formations'>) {
    const { state } = ctx.sim;
    const forms = state.formations?.[ctx.side] ?? [];
    for (const f of forms) {
      this.names.set(norm(f.name), f.id); this.realIds.add(f.id);
      if (f.task?.type === 'move') this.moveGoal.set(f.id, { x: f.task.x, y: f.task.y });
    }
    for (const u of ownUnits(state, ctx.side)) if (u.formation !== undefined) this.taken.add(u.id);
    this.places = ctx.places ?? buildPlaces(ctx.sim, ctx.side);
    for (const p of this.places) this.placeMap.set(norm(p.name), p);
    this.formCount = forms.length;
    this.trigCount = (state.triggers?.[ctx.side] ?? []).filter((t) => t.firedAt === undefined).length; // 25e: fired ones don't count
    this.maxF = rules.formations?.maxFormations ?? 20;
    this.maxT = rules.formations?.maxTriggers ?? 40;
    this.selected = ctx.selection.filter((id) => { const e = state.entities[id]; return !!e && e.kind === 'unit' && e.side === ctx.side && e.hp > 0; });
  }

  nameOfVirtual(id: number): string | undefined { return this.virtualNames.get(id); }

  private drop(i: number, why: string) { this.dropped.push(`#${i + 1}: ${why}`); }

  private point(v: unknown, grid: Grid): { x: number; y: number } | string {
    let x: number | null = null, y: number | null = null;
    if (Array.isArray(v) && v.length >= 2) { x = numOf(v[0]); y = numOf(v[1]); }
    else if (isObj(v)) { x = numOf(v.x); y = numOf(v.y); }
    else if (typeof v === 'string') {
      const p = this.placeMap.get(norm(v));
      if (!p) return `unknown place "${v.slice(0, 40)}"`;
      return { x: p.x, y: p.y };
    }
    if (x === null || y === null) return 'bad point';
    if (x < 0 || y < 0 || x >= grid.width || y >= grid.height) return `point (${r0(x)},${r0(y)}) outside the map`;
    return { x: r0(x * 10) / 10, y: r0(y * 10) / 10 };
  }

  private ref(v: unknown): number | string {
    if (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v.trim()))) {
      const id = Number(v);
      return this.realIds.has(id) ? id : `no formation #${id}`;
    }
    if (typeof v === 'string' && v.trim()) {
      const id = this.names.get(norm(v));
      return id === undefined ? `unknown formation "${v.slice(0, 30)}"` : id;
    }
    return 'missing formation';
  }

  private task(v: unknown, self?: number): FormationTask | null | string {
    if (v === null) return null;
    if (!isObj(v)) return 'bad task';
    const { grid } = this.ctx.sim;
    switch (v.type) {
      case 'hold': return { type: 'hold' };
      case 'move': {
        const p = this.point(v.to ?? v.at ?? (v.x !== undefined ? { x: v.x, y: v.y } : undefined), grid);
        if (typeof p === 'string') return p;
        const on = v.onArrival ?? v.on_arrival ?? 'hold';
        if (on !== 'hold' && on !== 'entrench' && on !== 'clear') return `bad onArrival "${String(on).slice(0, 20)}"`;
        const task: FormationTask = { type: 'move', x: p.x, y: p.y, attack: v.attack === undefined ? true : v.attack === true || v.attack === 'true', onArrival: on };
        if (on === 'clear') { const r = numOf(v.radius); task.radius = Math.min(30, Math.max(1, r ?? 8)); }
        return task;
      }
      case 'escort': case 'supply': case 'support': {
        const f = this.ref(v.formation ?? v.formationId ?? v.target);
        if (typeof f === 'string') return f;
        if (f === self) return 'a formation cannot target itself';
        const fd = v.type === 'support' ? numOf(v.followDist ?? v.follow) : null;
        return fd !== null && fd > 0 ? { type: 'support', formationId: f, followDist: Math.min(40, fd) } : { type: v.type, formationId: f };
      }
      case 'bombard': { // 25e
        const p = this.point(v.at ?? v.to ?? (v.x !== undefined ? { x: v.x, y: v.y } : undefined), grid);
        return typeof p === 'string' ? p : { type: 'bombard', x: p.x, y: p.y };
      }
      default: return `unknown task type "${String(v.type).slice(0, 20)}"`;
    }
  }

  private cond(v: unknown): TriggerCondition | string {
    if (!isObj(v)) return 'bad condition';
    switch (v.type) {
      case 'contact': {
        const f = this.ref(v.formation ?? v.formationId);
        return typeof f === 'string' ? f : { type: v.type, formationId: f };
      }
      case 'arrived': {
        // 25e: tied to a goal — an explicit "at", else the formation's move task as of this step of the plan
        const f = this.ref(v.formation ?? v.formationId);
        if (typeof f === 'string') return f;
        const out: TriggerCondition = { type: 'arrived', formationId: f };
        const at = v.at ?? v.to ?? (v.x !== undefined ? { x: v.x, y: v.y } : undefined);
        const p = at !== undefined ? this.point(at, this.ctx.sim.grid) : this.moveGoal.get(f);
        if (typeof p === 'string') return p;
        if (p) { out.x = p.x; out.y = p.y; }
        let mf = numOf(v.minFraction ?? v.fraction);
        if (mf !== null) { if (mf > 1) mf /= 100; out.minFraction = Math.min(1, Math.max(0.1, mf)); }
        return out;
      }
      case 'ready': case 'supplyLow': { // 25e
        const f = this.ref(v.formation ?? v.formationId);
        if (typeof f === 'string') return f;
        let fr = numOf(v.fraction ?? v.percent) ?? (v.type === 'ready' ? 0.8 : 0.3);
        if (fr > 1) fr /= 100;
        return { type: v.type, formationId: f, fraction: Math.min(1, Math.max(0.01, fr)) };
      }
      case 'losses': {
        const f = this.ref(v.formation ?? v.formationId);
        if (typeof f === 'string') return f;
        let fr = numOf(v.fraction ?? v.percent);
        if (fr === null) return 'losses needs a fraction';
        if (fr > 1) fr /= 100;
        return { type: 'losses', formationId: f, fraction: Math.min(1, Math.max(0.01, fr)) };
      }
      case 'time': {
        let at: number | null = numOf(v.at ?? v.seconds);
        if (at === null && typeof v.at === 'string') { const m = /^(\d+):(\d{1,2})$/.exec(v.at.trim()); if (m) at = Number(m[1]) * 60 + Number(m[2]); }
        return at === null || at < 0 ? 'bad time' : { type: 'time', at: r0(at) };
      }
      case 'enemyNear': {
        const p = this.point(v.at ?? v.to ?? v.center ?? (v.x !== undefined ? { x: v.x, y: v.y } : undefined), this.ctx.sim.grid);
        if (typeof p === 'string') return p;
        const r = numOf(v.radius) ?? 10;
        return { type: 'enemyNear', x: p.x, y: p.y, radius: Math.min(100, Math.max(1, r)) };
      }
      default: return `unknown condition "${String(v.type).slice(0, 20)}"`;
    }
  }

  /** Resolves unit specs into unit ids (deterministic: nearest first, then id), marking them taken. */
  private units(v: unknown, warns: string[]): number[] | string {
    if (!Array.isArray(v)) return 'units must be a list';
    const { state } = this.ctx.sim;
    const out: number[] = [];
    const add = (id: number) => { if (!out.includes(id)) { out.push(id); this.taken.add(id); } };
    for (const spec of v) {
      if (!isObj(spec)) return 'bad unit spec';
      if (spec.selected === true) {
        const free = this.selected.filter((id) => !out.includes(id));
        if (!free.length) warns.push('nothing selected');
        for (const id of free) add(id);
      } else if (Array.isArray(spec.ids)) {
        for (const x of spec.ids) {
          const id = numOf(x);
          const e = id === null ? undefined : state.entities[id];
          if (!e || e.kind !== 'unit' || e.side !== this.ctx.side || e.hp <= 0) { warns.push(`unit ${String(x).slice(0, 12)} is not yours`); continue; }
          add(e.id);
        }
      } else if (isObj(spec.pick)) {
        const pk = spec.pick;
        const type = typeof pk.type === 'string' ? resolveUnitType(pk.type, this.ctx.sim, this.ctx.unitLabel) : null;
        if (!type) return `unknown unit type "${String(pk.type).slice(0, 30)}"`;
        let near: { x: number; y: number } | null = null;
        if (pk.near === 'selected' || pk.near === undefined || pk.near === null) {
          const sel = this.selected.map((id) => state.entities[id]);
          if (sel.length) near = { x: sel.reduce((a, e) => a + e.x, 0) / sel.length, y: sel.reduce((a, e) => a + e.y, 0) / sel.length };
        } else {
          const p = this.point(pk.near, this.ctx.sim.grid);
          if (typeof p === 'string') return p;
          near = p;
        }
        const selSet = new Set(this.selected);
        const cands = ownUnits(state, this.ctx.side).filter((u) => u.defId === type && !this.taken.has(u.id) && !out.includes(u.id));
        const d = (u: { x: number; y: number }) => (near ? (u.x - near.x) ** 2 + (u.y - near.y) ** 2 : 0);
        const preferSel = pk.near === undefined || pk.near === null;
        cands.sort((a, b) => (preferSel ? Number(selSet.has(b.id)) - Number(selSet.has(a.id)) : 0) || d(a) - d(b) || a.id - b.id);
        const cnt = pk.count === 'all' || pk.count === undefined || pk.count === null ? cands.length : numOf(pk.count);
        if (cnt === null || cnt < 1) return 'bad count';
        const take = Math.min(r0(cnt), cands.length);
        if (take < r0(cnt)) warns.push(`only ${take} of ${r0(cnt)} ${type} available`);
        for (const u of cands.slice(0, take)) add(u.id);
      } else return 'unit spec needs pick / ids / selected';
    }
    return out;
  }

  add(raw: unknown, i: number): void {
    if (!isObj(raw)) return this.drop(i, 'not an object');
    const op = raw.op ?? raw.type;
    const st = this.ctx.sim.state;
    switch (op) {
      case 'create': case 'createFormation': {
        const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, NAME_MAX) : '';
        if (!name) return this.drop(i, 'create without a name');
        if (this.names.has(norm(name))) return this.drop(i, `formation "${name}" already exists`);
        if (this.formCount >= this.maxF) return this.drop(i, 'too many formations');
        const warns: string[] = [];
        const u = this.units(raw.units ?? [], warns);
        if (typeof u === 'string') return this.drop(i, `${name}: ${u}`);
        if (!u.length) return this.drop(i, `${name}: no units`);
        const vid = -(++this.vid);
        let task: FormationTask | null = null;
        if (raw.task !== undefined && raw.task !== null) {
          const t = this.task(raw.task, vid);
          if (typeof t === 'string') { warns.push(`task dropped: ${t}`); } else task = t;
        }
        this.names.set(norm(name), vid);
        this.virtualNames.set(vid, name);
        if (task?.type === 'move') this.moveGoal.set(vid, { x: task.x, y: task.y });
        this.formCount++;
        this.steps.push({ op: 'create', vid, name, unitIds: u, task, warn: warns.join('; ') || undefined });
        return;
      }
      case 'task': case 'setFormationTask': {
        const f = this.ref(raw.formation ?? raw.formationId);
        if (typeof f === 'string') return this.drop(i, f);
        const t = this.task(raw.task === undefined ? null : raw.task, f);
        if (typeof t === 'string') return this.drop(i, t);
        if (t?.type === 'move') this.moveGoal.set(f, { x: t.x, y: t.y }); else this.moveGoal.delete(f);
        this.steps.push({ op: 'task', formationId: f, task: t });
        return;
      }
      case 'trigger': case 'addTrigger': {
        const src = isObj(raw.trigger) ? raw.trigger : raw;
        const when = this.cond(src.when);
        if (typeof when === 'string') return this.drop(i, when);
        if (this.trigCount >= this.maxT) return this.drop(i, 'too many operations');
        if (!Array.isArray(src.then) || !src.then.length) return this.drop(i, 'trigger without "then"');
        const then: { formationId: number; task: FormationTask }[] = [];
        for (const e of src.then.slice(0, 8)) {
          if (!isObj(e)) return this.drop(i, 'bad "then" entry');
          const f = this.ref(e.formation ?? e.formationId);
          if (typeof f === 'string') return this.drop(i, f);
          const t = this.task(e.task, f);
          if (typeof t === 'string') return this.drop(i, t);
          if (t === null) return this.drop(i, 'a trigger task cannot be null');
          then.push({ formationId: f, task: t });
        }
        this.trigCount++;
        this.steps.push({ op: 'trigger', name: typeof src.name === 'string' && src.name.trim() ? src.name.trim().slice(0, NAME_MAX) : undefined, when, then });
        return;
      }
      case 'edit': case 'editFormation': {
        const f = this.ref(raw.formation ?? raw.formationId);
        if (typeof f === 'string') return this.drop(i, f);
        if (f < 0) return this.drop(i, 'cannot edit a formation made in this plan');
        const step: PlanStep = { op: 'edit', formationId: f };
        const warns: string[] = [];
        if (typeof raw.name === 'string' && raw.name.trim()) {
          const nm = raw.name.trim().slice(0, NAME_MAX);
          const other = this.names.get(norm(nm));
          if (other !== undefined && other !== f) return this.drop(i, `formation "${nm}" already exists`);
          for (const [k, v] of this.names) if (v === f) this.names.delete(k);
          this.names.set(norm(nm), f);
          step.name = nm;
        }
        if (raw.units !== undefined) {
          const u = this.units(raw.units, warns);
          if (typeof u === 'string') return this.drop(i, u);
          step.unitIds = u;
        }
        if (step.name === undefined && step.unitIds === undefined) return this.drop(i, 'edit changes nothing');
        step.warn = warns.join('; ') || undefined;
        this.steps.push(step);
        return;
      }
      case 'disband': case 'disbandFormation': {
        const f = this.ref(raw.formation ?? raw.formationId);
        if (typeof f === 'string') return this.drop(i, f);
        if (f < 0) return this.drop(i, 'cannot disband a formation made in this plan');
        for (const [k, v] of this.names) if (v === f) this.names.delete(k);
        this.realIds.delete(f);
        this.formCount--;
        this.steps.push({ op: 'disband', formationId: f });
        return;
      }
      case 'removeTrigger': {
        const id = numOf(raw.id ?? raw.triggerId);
        if (id === null || !(st.triggers?.[this.ctx.side] ?? []).some((x: Trigger) => x.id === id)) return this.drop(i, `no operation #${String(raw.id ?? raw.triggerId).slice(0, 10)}`);
        this.steps.push({ op: 'removeTrigger', triggerId: id });
        return;
      }
      default: return this.drop(i, `unknown op "${String(op).slice(0, 20)}"`);
    }
  }
}

/** Validates the model's raw commands against the live state and compiles them into concrete steps. Never throws. */
export function compilePlan(raw: unknown[], ctx: PlanCtx, rules: Pick<RulesDef, 'formations'>, notes = ''): CompiledPlan & { nameOfVirtual: (id: number) => string | undefined } {
  const c = new Compiler(ctx, rules);
  raw.slice(0, PLAN_MAX_STEPS).forEach((r, i) => { try { c.add(r, i); } catch (e) { c.dropped.push(`#${i + 1}: ${e instanceof Error ? e.message : String(e)}`); } });
  if (raw.length > PLAN_MAX_STEPS) c.dropped.push(`only the first ${PLAN_MAX_STEPS} steps are used`);
  return { steps: c.steps, dropped: c.dropped, notes, nameOfVirtual: (id) => c.nameOfVirtual(id) };
}

// ================================================================ apply (two stages)

const hasVirtual = (t: FormationTask | null): boolean => !!t && 'formationId' in t && t.formationId < 0;

/** step index selection: `chosen` = indexes (in `steps`) the player ticked */
export function stage1(steps: readonly PlanStep[], chosen: ReadonlySet<number>, side: Side, state: GameState): Command[] {
  const out: Command[] = [];
  const alive = (ids: readonly number[]) => ids.filter((id) => { const e = state.entities[id]; return !!e && e.hp > 0 && e.side === side && e.kind === 'unit'; });
  steps.forEach((s, i) => {
    if (!chosen.has(i)) return;
    switch (s.op) {
      case 'create': out.push({ type: 'createFormation', side, name: s.name, unitIds: alive(s.unitIds), ...(s.task && !hasVirtual(s.task) ? { task: s.task } : {}) }); break;
      case 'edit': out.push({ type: 'editFormation', side, formationId: s.formationId, ...(s.name ? { name: s.name } : {}), ...(s.unitIds ? { unitIds: alive(s.unitIds) } : {}) }); break;
      case 'disband': out.push({ type: 'disbandFormation', side, formationId: s.formationId }); break;
      case 'removeTrigger': out.push({ type: 'removeTrigger', side, triggerId: s.triggerId }); break;
      default: break;
    }
  });
  return out;
}

/** virtual id -> real id of the formations that appeared after stage 1 (by name, among ids not in `before`); missing = not (yet) there */
export function mapCreated(steps: readonly PlanStep[], chosen: ReadonlySet<number>, before: ReadonlySet<number>, state: GameState, side: Side): { map: Map<number, number>; missing: string[] } {
  const map = new Map<number, number>();
  const missing: string[] = [];
  const fresh = (state.formations?.[side] ?? []).filter((f) => !before.has(f.id));
  steps.forEach((s, i) => {
    if (s.op !== 'create' || !chosen.has(i)) return;
    const f = fresh.find((x) => norm(x.name) === norm(s.name));
    if (f) map.set(s.vid, f.id); else missing.push(s.name);
  });
  return { map, missing };
}

/** Stage 2: tasks and triggers (virtual ids replaced). Steps that need a formation that was not created are skipped (listed). */
export function stage2(steps: readonly PlanStep[], chosen: ReadonlySet<number>, side: Side, map: ReadonlyMap<number, number>): { commands: Command[]; skipped: string[] } {
  const commands: Command[] = [];
  const skipped: string[] = [];
  const fid = (id: number): number | null => (id >= 0 ? id : map.get(id) ?? null);
  const task = (t: FormationTask | null): FormationTask | null | undefined => {
    if (!t || !('formationId' in t)) return t;
    const f = fid(t.formationId);
    return f === null ? undefined : { ...t, formationId: f };
  };
  steps.forEach((s, i) => {
    if (!chosen.has(i)) return;
    if (s.op === 'create') {
      if (!hasVirtual(s.task)) return;
      const id = map.get(s.vid), t = task(s.task);
      if (id === undefined || !t) { skipped.push(`${s.name}: task`); return; }
      commands.push({ type: 'setFormationTask', side, formationId: id, task: t });
    } else if (s.op === 'task') {
      const id = fid(s.formationId), t = task(s.task);
      if (id === null || t === undefined) { skipped.push(`#${i + 1} task`); return; }
      commands.push({ type: 'setFormationTask', side, formationId: id, task: t });
    } else if (s.op === 'trigger') {
      const w = s.when;
      let when: TriggerCondition | undefined = w;
      if ('formationId' in w) { const f = fid(w.formationId); when = f === null ? undefined : { ...w, formationId: f }; }
      const then: { formationId: number; task: FormationTask }[] = [];
      let ok = !!when;
      for (const e of s.then) {
        const f = fid(e.formationId), t = task(e.task);
        if (f === null || !t) { ok = false; break; }
        then.push({ formationId: f, task: t });
      }
      if (!ok || !when) { skipped.push(`#${i + 1} operation`); return; }
      commands.push({ type: 'addTrigger', side, trigger: { ...(s.name ? { name: s.name } : {}), when, then } });
    }
  });
  return { commands, skipped };
}

// ================================================================ request

export interface PlanRequestOptions {
  settings: Pick<AiSettings, 'endpoint' | 'model' | 'apiKey' | 'timeoutMs'>;
  transport?: HttpTransport;
  extraBody?: Record<string, unknown>;
  temperature?: number;
}

/** Sends the order to the model; returns the raw reply text. Errors are readable (HTTP status, timeout, empty reply). */
export async function requestPlanText(messages: { role: string; content: string }[], o: PlanRequestOptions): Promise<string> {
  const transport = o.transport ?? defaultTransport();
  const timeoutMs = Math.min(120000, Math.max(30000, o.settings.timeoutMs * 3));
  let model = o.settings.model;
  try {
    if (!model) {
      const ids = await listModels(o.settings.endpoint, o.settings.apiKey, transport, 8000);
      model = ids.find((id) => !/embed/i.test(id)) ?? '';
      if (!model) throw new Error('no model configured and the server lists none');
    }
    const body = { model, messages, temperature: o.temperature ?? 0.2, max_tokens: 2500, stream: false, ...(o.extraBody ?? {}) };
    const r = await transport({ url: apiUrl(o.settings.endpoint, 'chat/completions'), method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders(o.settings.apiKey) }, body: JSON.stringify(body), timeoutMs });
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${r.body.slice(0, 160)}`);
    let j: { choices?: { message?: { content?: unknown; reasoning_content?: unknown }; finish_reason?: unknown }[]; error?: unknown };
    try { j = JSON.parse(r.body); } catch { throw new Error('server reply is not JSON'); }
    const ch = j.choices?.[0];
    if (typeof ch?.message?.content === 'string' && ch.message.content.trim()) return ch.message.content;
    if (typeof ch?.message?.reasoning_content === 'string' && ch.message.reasoning_content.trim()) return ch.message.reasoning_content;
    if (j.error) throw new Error(`server error: ${JSON.stringify(j.error).slice(0, 160)}`);
    throw new Error(`empty reply${ch?.finish_reason ? ` (finish_reason: ${String(ch.finish_reason)})` : ''}`);
  } catch (err) {
    if (err instanceof TimeoutError) throw new Error(`the model did not answer in time (${err.message})`);
    throw err;
  }
}

/** order text -> compiled plan (network + parse + validate). */
export async function planFromText(order: string, ctx: PlanCtx, rules: Pick<RulesDef, 'formations'>, o: PlanRequestOptions, fmt?: Parameters<typeof buildPlanData>[1]): Promise<CompiledPlan & { reply: string; nameOfVirtual: (id: number) => string | undefined }> {
  const text = await requestPlanText(buildPlanMessages(ctx, order, fmt), o);
  const { commands, notes } = parsePlanReply(text);
  return { ...compilePlan(commands, ctx, rules, notes), reply: text };
}
