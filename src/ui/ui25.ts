/** Phase 25b: pure UI helpers for formations and operation triggers (names, texts, drafts -> commands, map overlay data, toasts). No DOM. */
import type { RulesDef as Rules, Side } from '../core/schema';
import type { Command, Formation, FormationTask, GameEvent, GameState, Trigger, TriggerCondition } from '../core/types';
import { getLang, t } from '../i18n';
import { centroid } from './ui17';
import { formationCentre } from '../core/formations';

export const NAME_MAX = 24;
export const TASK_TYPES = ['none', 'move', 'escort', 'supply', 'support', 'bombard', 'hold'] as const;
export type TaskKind = (typeof TASK_TYPES)[number];
export const COND_TYPES = ['arrived', 'ready', 'supplyLow', 'contact', 'losses', 'time', 'enemyNear'] as const;
export type CondKind = (typeof COND_TYPES)[number];

const NATO: Record<'en' | 'ru' | 'uk', readonly string[]> = {
  en: ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliet', 'Kilo', 'Lima', 'Mike', 'November', 'Oscar', 'Papa', 'Quebec', 'Romeo', 'Sierra', 'Tango', 'Uniform', 'Victor', 'Whiskey', 'X-ray', 'Yankee', 'Zulu'],
  ru: ['Альфа', 'Браво', 'Чарли', 'Дельта', 'Эхо', 'Фокстрот', 'Гольф', 'Отель', 'Индия', 'Джульетта', 'Кило', 'Лима', 'Майк', 'Ноябрь', 'Оскар', 'Папа', 'Квебек', 'Ромео', 'Сьерра', 'Танго', 'Униформ', 'Виктор', 'Виски', 'Рентген', 'Янки', 'Зулу'],
  uk: ['Альфа', 'Браво', 'Чарлі', 'Дельта', 'Ехо', 'Фокстрот', 'Гольф', 'Готель', 'Індія', 'Джульєта', 'Кіло', 'Ліма', 'Майк', 'Новембер', 'Оскар', 'Папа', 'Квебек', 'Ромео', "Сьєрра", 'Танго', 'Уніформ', 'Віктор', 'Віскі', 'Рентген', 'Янкі', 'Зулу'],
};

/** rules.formations.enabled */
export function formationsOn(rules: Pick<Rules, 'formations'> | undefined): boolean {
  return !!rules?.formations?.enabled;
}

/** First unused NATO-style name ("Alpha", "Bravo", ...) in the language; after the alphabet "Group N". */
export function defaultName(existing: readonly string[], lang: 'en' | 'ru' | 'uk' = getLang()): string {
  const used = new Set(existing.map((s) => s.trim().toLowerCase()));
  for (const n of NATO[lang]) if (!used.has(n.toLowerCase())) return n;
  const word = lang === 'en' ? 'Group' : lang === 'ru' ? 'Группа' : 'Група';
  for (let i = NATO[lang].length + 1; ; i++) if (!used.has(`${word} ${i}`.toLowerCase())) return `${word} ${i}`;
}

export function cleanName(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

export const formationsOf = (state: Pick<GameState, 'formations'>, side: Side | null): Formation[] => (side ? state.formations?.[side] ?? [] : []);
export const triggersOf = (state: Pick<GameState, 'triggers'>, side: Side | null): Trigger[] => (side ? state.triggers?.[side] ?? [] : []);

/** m:ss / mm:ss / h:mm:ss / plain seconds -> seconds, null when invalid */
export function parseClock(s: string): number | null {
  const m = /^\s*(?:(\d+):)?(\d+):(\d{1,2})\s*$/.exec(s);
  if (m) {
    const sec = Number(m[3]);
    if (sec > 59) return null;
    return (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + sec;
  }
  const p = /^\s*(\d+(?:\.\d+)?)\s*$/.exec(s);
  return p ? Number(p[1]) : null;
}

export type NameOf = (formationId: number) => string;
export const nameLookup = (list: readonly Formation[]): NameOf => (id) => list.find((f) => f.id === id)?.name ?? `#${id}`;

const pt = (x: number, y: number) => `${Math.round(x)},${Math.round(y)}`;

/** Short text of a task for the list ("Move to 40,12 · attack · entrench"). */
export function taskSummary(task: FormationTask | null | undefined, nameOf: NameOf): string {
  if (!task) return t('fm25.task.none');
  switch (task.type) {
    case 'move': {
      const parts = [t('fm25.sum.move', { p: pt(task.x, task.y) }), task.attack ? t('fm25.sum.attack') : t('fm25.sum.avoid'), t(`fm25.arr.${task.onArrival}`)];
      if (task.onArrival === 'clear' && task.radius) parts.push(t('fm25.sum.radius', { r: Math.round(task.radius) }));
      return parts.join(' · ');
    }
    case 'escort': return t('fm25.sum.escort', { f: nameOf(task.formationId) });
    case 'supply': return t('fm25.sum.supply', { f: nameOf(task.formationId) });
    case 'support': return t('fm25.sum.support', { f: nameOf(task.formationId) }) + (task.followDist ? t('fm25.sum.follow', { d: Math.round(task.followDist) }) : '');
    case 'bombard': return t('fm25.sum.bombard', { p: pt(task.x, task.y) });
    case 'hold': return t('fm25.sum.hold');
  }
}

/** Text of a trigger condition ("Alpha: contact"). */
export function conditionText(c: TriggerCondition, nameOf: NameOf): string {
  switch (c.type) {
    case 'arrived': {
      const base = c.x !== undefined && c.y !== undefined ? t('fm25.cond.arrivedAtT', { f: nameOf(c.formationId), p: pt(c.x, c.y) }) : t('fm25.cond.arrivedT', { f: nameOf(c.formationId) });
      return c.minFraction ? base + t('fm25.cond.minFrac', { p: Math.round(c.minFraction * 100) }) : base;
    }
    case 'ready': return t('fm25.cond.readyT', { f: nameOf(c.formationId), p: Math.round(c.fraction * 100) });
    case 'supplyLow': return t('fm25.cond.supplyLowT', { f: nameOf(c.formationId), p: Math.round(c.fraction * 100) });
    case 'contact': return t('fm25.cond.contactT', { f: nameOf(c.formationId) });
    case 'losses': return t('fm25.cond.lossesT', { f: nameOf(c.formationId), p: Math.round(c.fraction * 100) });
    case 'time': return t('fm25.cond.timeT', { t: clockText(c.at) });
    case 'enemyNear': return t('fm25.cond.enemyNearT', { p: pt(c.x, c.y), r: Math.round(c.radius) });
  }
}

function clockText(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

/** "Alpha: move to ..., Bravo: escort Alpha" */
export function thenText(then: Trigger['then'], nameOf: NameOf): string {
  return then.map((e) => `${nameOf(e.formationId)}: ${taskSummary(e.task, nameOf)}`).join('; ');
}

export function triggerText(tr: Trigger, nameOf: NameOf): string {
  return t('fm25.trig.line', { when: conditionText(tr.when, nameOf), then: thenText(tr.then, nameOf) });
}

export type StatusTone = 'muted' | 'info' | 'good' | 'warn';
export const STATUS_TONE: Record<Formation['status'], StatusTone> = { idle: 'muted', moving: 'info', arrived: 'good', engaged: 'warn', empty: 'muted' };

/** Members of a formation that are alive. */
export function aliveMembers(state: Pick<GameState, 'entities'>, f: Formation): number[] {
  return f.unitIds.filter((id) => { const e = state.entities[id]; return !!e && e.hp > 0; });
}

// ------------------------------------------------------------------ drafts -> commands

export type Valid<T> = { ok: true; value: T } | { ok: false; err: string };
const bad = (err: string): { ok: false; err: string } => ({ ok: false, err });

/** Editor state of one task. Numbers kept as typed values; validated in taskFromDraft. */
export interface TaskDraft {
  type: TaskKind;
  x?: number; y?: number;
  attack: boolean;
  onArrival: 'hold' | 'entrench' | 'clear';
  radius: number;
  formationId?: number;
  /** support: tiles behind the target formation (0 / undefined = core default) */
  followDist?: number;
}
export const newTaskDraft = (type: TaskKind = 'move'): TaskDraft => ({ type, attack: true, onArrival: 'hold', radius: 8 });

export interface DraftCtx {
  /** formations of the side (ids that exist) */
  formations: readonly Formation[];
  /** formation the task is being given to (cannot target itself) */
  self?: number;
  width?: number; height?: number;
}

/** Draft -> task (null = "no task"), or the i18n key of the error. */
export function taskFromDraft(d: TaskDraft, ctx: DraftCtx): Valid<FormationTask | null> {
  switch (d.type) {
    case 'none': return { ok: true, value: null };
    case 'hold': return { ok: true, value: { type: 'hold' } };
    case 'move': {
      if (d.x === undefined || d.y === undefined || !Number.isFinite(d.x) || !Number.isFinite(d.y)) return bad('fm25.err.noPoint');
      if (ctx.width && (d.x < 0 || d.x >= ctx.width)) return bad('fm25.err.outside');
      if (ctx.height && (d.y < 0 || d.y >= ctx.height)) return bad('fm25.err.outside');
      const task: FormationTask = { type: 'move', x: d.x, y: d.y, attack: d.attack, onArrival: d.onArrival };
      if (d.onArrival === 'clear') {
        if (!(d.radius >= 1 && d.radius <= 100)) return bad('fm25.err.radius');
        task.radius = d.radius;
      }
      return { ok: true, value: task };
    }
    case 'bombard': {
      if (d.x === undefined || d.y === undefined || !Number.isFinite(d.x) || !Number.isFinite(d.y)) return bad('fm25.err.noPoint');
      if ((ctx.width && (d.x < 0 || d.x >= ctx.width)) || (ctx.height && (d.y < 0 || d.y >= ctx.height))) return bad('fm25.err.outside');
      return { ok: true, value: { type: 'bombard', x: d.x, y: d.y } };
    }
    case 'escort': case 'supply': case 'support': {
      if (d.formationId === undefined) return bad('fm25.err.noTarget');
      if (d.formationId === ctx.self) return bad('fm25.err.self');
      if (!ctx.formations.some((f) => f.id === d.formationId)) return bad('fm25.err.noTarget');
      if (d.type === 'support' && d.followDist) {
        if (!(d.followDist >= 1 && d.followDist <= 100)) return bad('fm25.err.follow');
        return { ok: true, value: { type: 'support', formationId: d.formationId, followDist: Math.round(d.followDist) } };
      }
      return { ok: true, value: { type: d.type, formationId: d.formationId } };
    }
  }
}

export function draftOfTask(task: FormationTask | null): TaskDraft {
  if (!task) return newTaskDraft('none');
  const d = newTaskDraft(task.type);
  if (task.type === 'move') { d.x = task.x; d.y = task.y; d.attack = task.attack; d.onArrival = task.onArrival; if (task.radius) d.radius = task.radius; }
  else if (task.type === 'escort' || task.type === 'supply' || task.type === 'support') { d.formationId = task.formationId; if (task.type === 'support' && task.followDist) d.followDist = task.followDist; }
  else if (task.type === 'bombard') { d.x = task.x; d.y = task.y; }
  return d;
}

/** createFormation command from the selection. */
export function createCommand(side: Side, name: string, selection: readonly number[], state: GameState, rules: Pick<Rules, 'formations'>): Valid<Command> {
  const nm = cleanName(name);
  if (!nm) return bad('fm25.err.noName');
  const own = selection.filter((id) => { const e = state.entities[id]; return !!e && e.hp > 0 && e.side === side && e.kind === 'unit'; });
  if (!own.length) return bad('fm25.err.noUnits');
  const list = formationsOf(state, side);
  if (list.length >= (rules.formations?.maxFormations ?? 20)) return bad('fm25.err.maxFormations');
  if (list.some((f) => f.name.toLowerCase() === nm.toLowerCase())) return bad('fm25.err.dupName');
  return { ok: true, value: { type: 'createFormation', side, name: nm, unitIds: own } };
}

export function renameCommand(side: Side, f: Formation, name: string, state: GameState): Valid<Command> {
  const nm = cleanName(name);
  if (!nm) return bad('fm25.err.noName');
  if (formationsOf(state, side).some((o) => o.id !== f.id && o.name.toLowerCase() === nm.toLowerCase())) return bad('fm25.err.dupName');
  return { ok: true, value: { type: 'editFormation', side, formationId: f.id, name: nm } };
}

/** Selected own units as members (editFormation). */
export function membersCommand(side: Side, f: Formation, selection: readonly number[], state: GameState): Valid<Command> {
  const own = selection.filter((id) => { const e = state.entities[id]; return !!e && e.hp > 0 && e.side === side && e.kind === 'unit'; });
  if (!own.length) return bad('fm25.err.noUnits');
  return { ok: true, value: { type: 'editFormation', side, formationId: f.id, unitIds: own } };
}

const ownUnits = (side: Side, selection: readonly number[], state: GameState): number[] =>
  selection.filter((id) => { const e = state.entities[id]; return !!e && e.hp > 0 && e.side === side && e.kind === 'unit'; });

/** 25e: add the selected own units to the formation (they leave other formations). */
export function addMembersCommand(side: Side, f: Formation, selection: readonly number[], state: GameState): Valid<Command> {
  const own = ownUnits(side, selection, state).filter((id) => !f.unitIds.includes(id));
  if (!own.length) return bad('fm25.err.noUnits');
  return { ok: true, value: { type: 'editFormation', side, formationId: f.id, addIds: own } };
}

/** 25e: remove the selected units from the formation. */
export function removeMembersCommand(side: Side, f: Formation, selection: readonly number[]): Valid<Command> {
  const ids = selection.filter((id) => f.unitIds.includes(id));
  if (!ids.length) return bad('fm25.err.noMembersSel');
  return { ok: true, value: { type: 'editFormation', side, formationId: f.id, removeIds: ids } };
}

/** 25e: barracks / airfield: new units join the formation (null = none). */
export function joinCommand(side: Side, buildingId: number, formationId: number | null): Command {
  return { type: 'setJoinFormation', side, buildingId, formationId };
}

/** 25e: pending triggers always; fired ones only with showDone. */
export function visibleTriggers(list: readonly Trigger[], showDone: boolean): Trigger[] {
  return showDone ? [...list] : list.filter((x) => x.firedAt === undefined);
}

/** 25e: the name is cut at NAME_MAX; true = the typed name is longer. */
export function nameTooLong(s: string): boolean {
  return s.replace(/\s+/g, ' ').trim().length > NAME_MAX;
}

/** 25e: goal of the formation's move task (what an `arrived` trigger is tied to), or null. */
export function moveGoalOf(list: readonly Formation[], formationId: number | undefined): { x: number; y: number } | null {
  const tk = list.find((f) => f.id === formationId)?.task;
  return tk?.type === 'move' ? { x: tk.x, y: tk.y } : null;
}

export interface TriggerDraft {
  name: string;
  cond: CondKind;
  formationId?: number;
  /** losses, percent */
  percent: number;
  /** ready / supplyLow, percent of fuel and ammo */
  fracPct: number;
  /** arrived: optional share of members in percent (0 = core default) */
  minPercent: number;
  /** time, "m:ss" */
  time: string;
  x?: number; y?: number; radius: number;
  then: { formationId?: number; task: TaskDraft }[];
}
export const newTriggerDraft = (): TriggerDraft => ({ name: '', cond: 'arrived', percent: 50, fracPct: 70, minPercent: 0, time: '5:00', radius: 10, then: [{ task: newTaskDraft('move') }] });

/** Draft -> addTrigger command, or the i18n key of the error. */
export function triggerFromDraft(side: Side, d: TriggerDraft, state: GameState, rules: Pick<Rules, 'formations'>): Valid<Command> {
  const list = formationsOf(state, side);
  if (triggersOf(state, side).length >= (rules.formations?.maxTriggers ?? 40)) return bad('fm25.err.maxTriggers');
  let when: TriggerCondition;
  const known = (id: number | undefined): id is number => id !== undefined && list.some((f) => f.id === id);
  switch (d.cond) {
    case 'contact':
      if (!known(d.formationId)) return bad('fm25.err.noCondFormation');
      when = { type: 'contact', formationId: d.formationId };
      break;
    case 'arrived': {
      if (!known(d.formationId)) return bad('fm25.err.noCondFormation');
      const g = moveGoalOf(list, d.formationId);
      when = { type: 'arrived', formationId: d.formationId, ...(g ?? {}) };
      if (d.minPercent) {
        if (!(d.minPercent >= 1 && d.minPercent <= 100)) return bad('fm25.err.percent');
        when.minFraction = Math.round(d.minPercent) / 100;
      }
      break;
    }
    case 'ready': case 'supplyLow':
      if (!known(d.formationId)) return bad('fm25.err.noCondFormation');
      if (!(d.fracPct >= 1 && d.fracPct <= 100)) return bad('fm25.err.percent');
      when = { type: d.cond, formationId: d.formationId, fraction: Math.round(d.fracPct) / 100 };
      break;
    case 'losses':
      if (!known(d.formationId)) return bad('fm25.err.noCondFormation');
      if (!(d.percent >= 1 && d.percent <= 100)) return bad('fm25.err.percent');
      when = { type: 'losses', formationId: d.formationId, fraction: Math.round(d.percent) / 100 };
      break;
    case 'time': {
      const at = parseClock(d.time);
      if (at === null) return bad('fm25.err.time');
      when = { type: 'time', at };
      break;
    }
    case 'enemyNear':
      if (d.x === undefined || d.y === undefined) return bad('fm25.err.noPoint');
      if (!(d.radius >= 1 && d.radius <= 100)) return bad('fm25.err.radius');
      when = { type: 'enemyNear', x: d.x, y: d.y, radius: d.radius };
      break;
  }
  if (!d.then.length) return bad('fm25.err.noThen');
  const then: Trigger['then'] = [];
  for (const e of d.then) {
    if (!known(e.formationId)) return bad('fm25.err.noThenFormation');
    const r = taskFromDraft(e.task, { formations: list, self: e.formationId });
    if (!r.ok) return r;
    if (!r.value) return bad('fm25.err.noTask');
    then.push({ formationId: e.formationId, task: r.value });
  }
  const name = cleanName(d.name);
  return { ok: true, value: { type: 'addTrigger', side, trigger: { ...(name ? { name } : {}), when, then } } };
}

// ------------------------------------------------------------------ map overlay

export interface FormationMark {
  id: number; name: string; x: number; y: number; status: Formation['status']; selected: boolean; count: number;
  goal?: { x: number; y: number; attack: boolean; radius?: number; bombard?: boolean };
}
export interface FormationLink { ax: number; ay: number; bx: number; by: number; kind: 'escort' | 'support' | 'supply' | 'trigger' }
export interface FormationOverlay {
  marks: FormationMark[];
  links: FormationLink[];
  /** enemyNear circles of pending triggers */
  circles: { x: number; y: number; radius: number }[];
  /** 25e: points that pending `arrived` triggers wait for */
  triggerGoals: { x: number; y: number }[];
}

/** Map overlay data of the side: formation centroids, goals, task links, pending trigger hints. Own side only. */
export function formationOverlay(state: GameState, side: Side | null, selected: ReadonlySet<number>, opts: { links?: boolean } = {}): FormationOverlay | null {
  const list = formationsOf(state, side);
  if (!side || !list.length) return null;
  const pos = new Map<number, { x: number; y: number }>();
  const marks: FormationMark[] = [];
  for (const f of list) {
    const pts = aliveMembers(state, f).map((id) => state.entities[id]);
    const c = formationCentre(state, f) ?? centroid(pts); // 25h: centre of the core, stragglers ignored
    if (!c) continue;
    pos.set(f.id, c);
    const tk = f.task;
    marks.push({
      id: f.id, name: f.name, x: c.x, y: c.y, status: f.status, count: pts.length,
      selected: f.unitIds.length > 0 && f.unitIds.every((id) => selected.has(id)),
      goal: tk?.type === 'move' ? { x: tk.x, y: tk.y, attack: tk.attack, radius: tk.onArrival === 'clear' ? tk.radius : undefined }
        : tk?.type === 'bombard' ? { x: tk.x, y: tk.y, attack: true, bombard: true } : undefined,
    });
  }
  const links: FormationLink[] = [];
  const circles: FormationOverlay['circles'] = [];
  const triggerGoals: FormationOverlay['triggerGoals'] = [];
  if (opts.links !== false) {
    for (const f of list) {
      const a = pos.get(f.id);
      const tk = f.task;
      if (a && tk && (tk.type === 'escort' || tk.type === 'support' || tk.type === 'supply')) {
        const b = pos.get(tk.formationId);
        if (b) links.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y, kind: tk.type });
      }
    }
    for (const tr of triggersOf(state, side)) {
      if (tr.firedAt !== undefined) continue;
      const w = tr.when;
      if (w.type === 'arrived' && w.x !== undefined && w.y !== undefined) triggerGoals.push({ x: w.x, y: w.y });
      if (w.type === 'enemyNear') circles.push({ x: w.x, y: w.y, radius: w.radius });
      const src = w.type !== 'time' && w.type !== 'enemyNear' ? pos.get(w.formationId) : w.type === 'enemyNear' ? { x: w.x, y: w.y } : undefined;
      if (!src) continue;
      for (const e of tr.then) {
        const b = pos.get(e.formationId);
        if (b) links.push({ ax: src.x, ay: src.y, bx: b.x, by: b.y, kind: 'trigger' });
      }
    }
  }
  return { marks, links, circles, triggerGoals };
}

// ------------------------------------------------------------------ toasts

export interface ToastSpec { key: string; params: Record<string, string | number>; kind: 'info' | 'warn' | 'good' }

/**
 * Toast for a trigger / formation event of the local side, or null. formationStatus is throttled per formation+status
 * (`last` keeps wall-clock ms; `minGap` ms between equal toasts); only arrived / engaged are announced.
 */
export function eventToast(ev: GameEvent, side: Side | null, state: GameState, last: Map<string, number>, now: number, minGap = 8000): ToastSpec | null {
  if (!side) return null;
  const list = formationsOf(state, side);
  const nm = nameLookup(list);
  if (ev.type === 'triggerFired') {
    if (ev.side !== side) return null;
    const tr = triggersOf(state, side).find((x) => x.id === ev.triggerId);
    const label = tr ? (tr.name || conditionText(tr.when, nm)) : `#${ev.triggerId}`;
    if (ev.overrides?.length) {
      const others = ev.overrides.map((id) => { const o = triggersOf(state, side).find((x) => x.id === id); return o ? (o.name || conditionText(o.when, nm)) : `#${id}`; }).join(', ');
      return { key: 'fm25.toast.override', params: { name: label, others }, kind: 'warn' };
    }
    return { key: 'fm25.toast.trigger', params: { name: label }, kind: 'info' };
  }
  if (ev.type === 'formationStatus') {
    if (ev.side !== side || (ev.status !== 'arrived' && ev.status !== 'engaged')) return null;
    const k = `${ev.formationId}:${ev.status}`;
    const prev = last.get(k);
    if (prev !== undefined && now - prev < minGap) return null;
    last.set(k, now);
    return { key: ev.status === 'arrived' ? 'fm25.toast.arrived' : 'fm25.toast.engaged', params: { f: nm(ev.formationId) }, kind: ev.status === 'arrived' ? 'good' : 'warn' };
  }
  return null;
}

/** Formation selected by Shift+Alt+digit (1-based index in the list). */
export function formationByIndex(list: readonly Formation[], n: number): Formation | null {
  return list[n - 1] ?? null;
}
