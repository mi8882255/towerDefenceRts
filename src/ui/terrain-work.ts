/**
 * Phase 16b: pure helpers (no DOM) — terrain works (placement, line drag), camouflage quality of terrain,
 * per-building rally points, rules-driven artillery notes. Unit-tested in tests/ui-16b.test.ts.
 */
import type { BuildingDef, RulesDef, TerrainTypeDef } from '../core/schema';
import { locName, t } from '../i18n';
import type { DefIndex, Entity, Grid } from '../core/types';

export type TerrainWorkDef = BuildingDef & { terrainWork: NonNullable<BuildingDef['terrainWork']> };

export function isTerrainWork(def: unknown): def is TerrainWorkDef {
  const d = def as Partial<BuildingDef> | undefined;
  return !!d && d.kind === 'terrain' && !!d.terrainWork;
}

/** Every footprint tile is in bounds, free of structures, and its terrain is in terrainWork.from (terrain.buildable is ignored). */
export function terrainWorkValid(grid: Grid, defs: DefIndex, def: TerrainWorkDef, x: number, y: number, w = def.w, h = def.h): boolean {
  if (!Number.isInteger(x) || !Number.isInteger(y)) return false;
  if (x < 0 || y < 0 || x + w > grid.width || y + h > grid.height) return false;
  const from = new Set(def.terrainWork.from);
  for (let ty = y; ty < y + h; ty++) {
    for (let tx = x; tx < x + w; tx++) {
      const i = ty * grid.width + tx;
      if (grid.occupancy[i] !== 0) return false;
      const tt = defs.terrainTypes[grid.terrain[i]];
      if (!tt || !from.has(tt.id)) return false;
    }
  }
  return true;
}

/** Tiles of a straight / L-shaped line from (x0,y0) to (x1,y1): along the longer axis first, then the other. */
export function dragLine(x0: number, y0: number, x1: number, y1: number): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  const horizFirst = Math.abs(x1 - x0) >= Math.abs(y1 - y0);
  const sx = Math.sign(x1 - x0) || 1, sy = Math.sign(y1 - y0) || 1;
  if (horizFirst) {
    for (let x = x0; (x1 - x) * sx >= 0; x += sx) out.push({ x, y: y0 });
    for (let y = y0 + sy; (y1 - y) * sy >= 0; y += sy) out.push({ x: x1, y });
  } else {
    for (let y = y0; (y1 - y) * sy >= 0; y += sy) out.push({ x: x0, y });
    for (let x = x0 + sx; (x1 - x) * sx >= 0; x += sx) out.push({ x, y: y1 });
  }
  return out;
}

export type CamoQuality = 'impossible' | 'good' | 'normal' | 'poor';

/** Camouflage quality of a terrain from camoRevealMul: null = impossible, <1 good, >1 poor, 1 / missing = normal. */
export function camoQuality(tt: Pick<TerrainTypeDef, 'camoRevealMul'>): CamoQuality {
  const m = tt.camoRevealMul;
  if (m === null) return 'impossible';
  if (m === undefined || m === 1) return 'normal';
  return m < 1 ? 'good' : 'poor';
}

/** Terrain works of the side that are not started yet (plans) — for the maxTerrainPlans counter. */
export function terrainPlanCount(entities: Record<number, Entity>, defs: DefIndex, side: string): number {
  let n = 0;
  for (const k in entities) {
    const e = entities[k];
    if (e.side === side && e.planned && e.kind === 'building' && defs.buildings.get(e.defId)?.kind === 'terrain') n++;
  }
  return n;
}

/** Own barracks / airfield def kinds that take a per-building rally point. */
export function hasBuildingRally(defs: DefIndex, e: Entity | undefined, side: string | null): e is Entity {
  if (!e || !side || e.side !== side || e.kind !== 'building' || e.planned || e.buildRemaining > 0 || e.hp <= 0) return false;
  const k = defs.buildings.get(e.defId)?.kind;
  return k === 'barracks' || k === 'airfield';
}

/** Rules-driven artillery notes as i18n keys + params (empty when both rules are at their old defaults). */
export function artilleryRuleNotes(rules: Pick<RulesDef['artillery'], 'friendlyDugInMul' | 'autoTargetClearance'>): { key: string; params: Record<string, number> }[] {
  const out: { key: string; params: Record<string, number> }[] = [];
  if (rules.friendlyDugInMul < 1) out.push({ key: 'art.ffDugIn', params: { pct: Math.round(rules.friendlyDugInMul * 100) } });
  if (rules.autoTargetClearance > 0) out.push({ key: 'art.clearance', params: { r: Math.round(rules.autoTargetClearance * 10) / 10 } });
  return out;
}

/** Tooltip lines of a terrain work: where it may be placed and what the tiles become. */
export function terrainWorkTip(defs: DefIndex, def: TerrainWorkDef): string {
  const name = (id: string) => { const tt = defs.terrainTypes.find((x) => x.id === id); return tt ? locName(tt) : id; };
  return [
    t('build.terrainFrom', { list: def.terrainWork.from.map(name).join(', ') }),
    t('build.terrainTo', { to: name(def.terrainWork.to) }),
    def.w === 1 && def.h === 1 ? t('build.terrainDrag') : '',
  ].filter(Boolean).join('\n');
}

/** Localised rules-driven artillery notes, one per line ('' when the rules are at their defaults). */
export function artilleryNotesText(rules: Pick<RulesDef['artillery'], 'friendlyDugInMul' | 'autoTargetClearance'>): string {
  return artilleryRuleNotes(rules).map((n) => t(n.key, n.params)).join('\n');
}
