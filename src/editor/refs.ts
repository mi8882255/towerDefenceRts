/**
 * Id-reference map for the World JSON. The rules are derived from the `ref` metadata
 * that `Ref(...)` in src/core/schema.ts puts on id fields (it survives z.toJSONSchema as
 * a `ref` keyword); a few context-dependent cases are refined here in code.
 *
 * Pure functions (no DOM): reference resolution, reference finder, id rename,
 * unique ids and blank items. Tested in tests/editor-refs.test.ts.
 */
import type { RefTarget, WorldInput } from '../core/schema';
import {
  blankFromSchema, deref, fmtPath, getAt, humanize, schemaAt, schemaType, worldJsonSchema,
  type JsonSchema, type Path,
} from './json-schema';
import { t } from '../i18n';

export type Collection =
  | 'armorClasses' | 'ammoTypes' | 'weapons' | 'towers' | 'units' | 'buildings'
  | 'upgrades' | 'terrainTypes' | 'spawns';

/** Where each collection lives in the world. */
export const COLLECTION_PATH: Record<Collection, Path> = {
  armorClasses: ['armorClasses'],
  ammoTypes: ['ammoTypes'],
  weapons: ['weapons'],
  towers: ['towers'],
  units: ['units'],
  buildings: ['buildings'],
  upgrades: ['upgrades'],
  terrainTypes: ['terrainTypes'],
  spawns: ['map', 'spawns'],
};

/** English collection labels (kept for reference / tests); the UI uses `collectionLabel(c)`. */
export const COLLECTION_LABEL: Record<Collection, string> = {
  armorClasses: 'Armor classes',
  ammoTypes: 'Ammo types',
  weapons: 'Weapons',
  towers: 'Towers',
  units: 'Units',
  buildings: 'Buildings',
  upgrades: 'Upgrades',
  terrainTypes: 'Terrain types',
  spawns: 'Spawn points',
};

/** Localised display label of a collection (current UI language). */
export function collectionLabel(c: Collection): string {
  return t(`ed.coll.${c}`);
}

/** Collections whose ids share one namespace (structure defIds, unlock effects). */
const DEF_NAMESPACE: Collection[] = ['towers', 'units', 'buildings'];

/** `Ref(target)` in the schema → collections the id may come from. */
export const REF_TARGET_COLLECTIONS: Record<RefTarget, Collection[]> = {
  armorClasses: ['armorClasses'],
  ammoTypes: ['ammoTypes'],
  weapons: ['weapons'],
  towers: ['towers'],
  units: ['units'],
  buildings: ['buildings'],
  structures: ['towers', 'buildings'],
  anyDef: DEF_NAMESPACE,
  upgrades: ['upgrades'],
  spawns: ['spawns'],
  terrainTypes: ['terrainTypes'],
};

type Target = Collection[] | ((world: any, path: Path) => Collection[]);

export interface RefRule {
  /**
   * Dot-separated segments; `[]` = any array index, `*` = any key or index,
   * trailing `{}` = the rule is about the *keys* of a record at that path.
   */
  pattern: string;
  to: Target;
}

const APPLIES_TO: Record<string, Collection[]> = {
  tower: ['towers'], unit: ['units'], building: ['buildings'], any: DEF_NAMESPACE,
};

/**
 * Context-dependent refinements of schema-derived rules (same pattern → this target wins).
 * appliesTo.ids is `Ref('anyDef')` in the schema; the editor narrows it by appliesTo.kind.
 */
const REF_OVERRIDES: RefRule[] = [
  {
    pattern: 'upgrades[].appliesTo.ids[]',
    to: (w, p) => APPLIES_TO[String(getAt(w, [...p.slice(0, -2), 'kind']) ?? 'any')] ?? DEF_NAMESPACE,
  },
];

/**
 * Walks the JSON Schema and calls `cb` for every string schema, with the pattern tokens
 * of where it sits (`[]` = array item, `{}` = record key, `*` = record value).
 */
export function walkSchemaStrings(
  root: JsonSchema,
  cb: (tokens: string[], s: JsonSchema) => void,
): void {
  const seen = new Set<JsonSchema>();
  const visit = (raw: JsonSchema, tokens: string[]) => {
    const s = deref(raw, root);
    if (seen.has(raw)) return; // recursion guard (schema is a tree today)
    seen.add(raw);
    for (const alt of [...(s.anyOf ?? []), ...(s.oneOf ?? [])]) visit(alt, tokens);
    if (schemaType(s) === 'string' || (s.type === undefined && s.ref)) cb(tokens, s);
    for (const [k, ps] of Object.entries(s.properties ?? {})) visit(ps, [...tokens, k]);
    if (s.items) visit(s.items, [...tokens, '[]']);
    if (s.propertyNames) visit(s.propertyNames, [...tokens, '{}']);
    if (s.additionalProperties && typeof s.additionalProperties === 'object') visit(s.additionalProperties, [...tokens, '*']);
    seen.delete(raw);
  };
  visit(root, []);
}

function tokensToPattern(tokens: string[]): string {
  let out = '';
  for (const t of tokens) out += t === '[]' ? '[]' : out ? `.${t}` : t;
  return out;
}

/** Rules derived from the `ref` metadata of the world schema (plus REF_OVERRIDES). */
function deriveRules(): RefRule[] {
  const rules: RefRule[] = [];
  walkSchemaStrings(worldJsonSchema(), (tokens, s) => {
    if (!s.ref) return;
    const to = REF_TARGET_COLLECTIONS[s.ref as RefTarget];
    if (!to) throw new Error(`schema: unknown ref target '${s.ref}' at ${tokensToPattern(tokens)}`);
    const pattern = tokensToPattern(tokens);
    rules.push({ pattern, to: REF_OVERRIDES.find((o) => o.pattern === pattern)?.to ?? to });
  });
  return rules;
}

let rulesCache: { rules: RefRule[]; compiled: CompiledRule[] } | null = null;
function rules() {
  if (!rulesCache) {
    const r = deriveRules();
    rulesCache = { rules: r, compiled: r.map((x) => ({ ...compile(x.pattern), to: x.to })) };
  }
  return rulesCache;
}

/** All reference rules (derived from the schema). */
export function refRules(): readonly RefRule[] { return rules().rules; }

interface CompiledRule { tokens: string[]; key: boolean; to: Target }

function compile(pattern: string): { tokens: string[]; key: boolean } {
  const tokens: string[] = [];
  for (const part of pattern.split('.')) {
    const m = /^([^[]*)((?:\[\])*)$/.exec(part)!;
    if (m[1]) tokens.push(m[1]);
    for (let i = 0; i < m[2].length / 2; i++) tokens.push('[]');
  }
  const key = tokens[tokens.length - 1] === '{}';
  return { tokens, key };
}

function matches(tokens: string[], path: Path): boolean {
  if (tokens.length !== path.length) return false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const seg = path[i];
    if (t === '*') continue;
    if (t === '[]') { if (typeof seg !== 'number') return false; continue; }
    if (t === '{}') { if (typeof seg !== 'string') return false; continue; }
    if (t !== seg) return false;
  }
  return true;
}

/**
 * Which collection(s) the string at `path` refers to (null = not a reference).
 * With `isKey`, `path` is `[...recordPath, someKey]` and the question is about the record's keys.
 */
export function refTargets(world: unknown, path: Path, isKey = false): Collection[] | null {
  for (const r of rules().compiled) {
    if (r.key !== isKey) continue;
    if (matches(r.tokens, path)) return typeof r.to === 'function' ? r.to(world, path) : r.to;
  }
  return null;
}

export interface CollectionItem { id: string; name: string; index: number; collection: Collection }

export function collectionItems(world: unknown, coll: Collection): CollectionItem[] {
  const arr = getAt(world, COLLECTION_PATH[coll]);
  if (!Array.isArray(arr)) return [];
  return arr.map((it: any, index) => ({
    id: String(it?.id ?? ''),
    name: String(it?.name ?? (coll === 'spawns' ? `${it?.side ?? ''} (${it?.x}, ${it?.y})` : '')),
    index,
    collection: coll,
  }));
}

/** Options for a reference select at `path` (null = not a reference field). */
export function refOptions(world: unknown, path: Path, isKey = false): CollectionItem[] | null {
  const t = refTargets(world, path, isKey);
  if (!t) return null;
  return t.flatMap((c) => collectionItems(world, c));
}

export interface RefHit {
  /** Path of the referencing string (for key refs: record path + key). */
  path: Path;
  value: string;
  key: boolean;
  targets: Collection[];
}

/** Visits every id reference present in the world. */
export function forEachRef(world: unknown, cb: (hit: RefHit) => void): void {
  const walk = (v: unknown, path: PathSegs) => {
    if (typeof v === 'string') {
      const t = refTargets(world, path);
      if (t) cb({ path: [...path], value: v, key: false, targets: t });
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((x, i) => { path.push(i); walk(x, path); path.pop(); });
      return;
    }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        path.push(k);
        const t = refTargets(world, path, true);
        if (t) cb({ path: [...path], value: k, key: true, targets: t });
        walk(x, path);
        path.pop();
      }
    }
  };
  walk(world, []);
}
type PathSegs = (string | number)[];

/** Item path → "towers[2] 'mg_tower'" style owner prefix for human-readable usage lists. */
export function describePath(world: unknown, path: Path): string {
  const full = fmtPath(path);
  // find the deepest collection item that owns the path
  for (const [coll, cp] of Object.entries(COLLECTION_PATH) as [Collection, Path][]) {
    if (path.length > cp.length && cp.every((s, i) => path[i] === s) && typeof path[cp.length] === 'number') {
      const item: any = getAt(world, path.slice(0, cp.length + 1));
      const rest = fmtPath(['', ...path.slice(cp.length + 1)]).replace(/^\./, '');
      return `${collectionLabel(coll)} › ${item?.id ?? '#' + path[cp.length]}${rest ? ' › ' + rest : ''}`;
    }
  }
  if (path[0] === 'waves' && typeof path[1] === 'number') {
    return `${t('ed.refs.wave', { n: (path[1] as number) + 1 })} › ${fmtPath(path.slice(2)).replace(/^\./, '')}`;
  }
  return full;
}

/** All places that refer to `id` of `coll`. */
export function findReferences(world: unknown, coll: Collection, id: string): RefHit[] {
  const out: RefHit[] = [];
  forEachRef(world, (h) => { if (h.value === id && h.targets.includes(coll)) out.push(h); });
  return out;
}

/** Renames a record key in place, preserving key order. */
function renameKey(obj: Record<string, unknown>, from: string, to: string): void {
  if (from === to || !(from in obj)) return;
  const entries = Object.entries(obj);
  for (const k of Object.keys(obj)) delete obj[k];
  for (const [k, v] of entries) obj[k === from ? to : k] = v;
}

/**
 * Renames `oldId` → `newId` in collection `coll`: the item(s) themselves and,
 * if `updateRefs`, every reference to it across the world. Mutates in place.
 * Returns the number of references updated.
 */
export function renameId(world: unknown, coll: Collection, oldId: string, newId: string, updateRefs = true): number {
  if (oldId === newId) return 0;
  const n = updateRefs ? renameRefs(world, coll, oldId, newId) : 0;
  const arr = getAt(world, COLLECTION_PATH[coll]);
  if (Array.isArray(arr)) for (const it of arr) if (it && it.id === oldId) it.id = newId;
  return n;
}

/** Rewrites every reference to `oldId` of `coll` into `newId` (items themselves untouched). Returns count. */
export function renameRefs(world: unknown, coll: Collection, oldId: string, newId: string): number {
  if (oldId === newId) return 0;
  const hits = findReferences(world, coll, oldId);
  for (const h of hits) {
    if (h.key) {
      const rec = getAt(world, h.path.slice(0, -1)) as Record<string, unknown>;
      renameKey(rec, oldId, newId);
    } else {
      const parent: any = getAt(world, h.path.slice(0, -1));
      parent[h.path[h.path.length - 1]] = newId;
    }
  }
  return hits.length;
}

/** Ids that a new item of `coll` must not collide with. */
export function takenIds(world: unknown, coll: Collection): Set<string> {
  const colls = DEF_NAMESPACE.includes(coll) ? DEF_NAMESPACE : [coll];
  return new Set(colls.flatMap((c) => collectionItems(world, c).map((i) => i.id)));
}

/** `base`, or `base_2`, `base_3`... — first id not taken in the collection's namespace. */
export function uniqueId(world: unknown, coll: Collection, base: string): string {
  const taken = takenIds(world, coll);
  const clean = (base || 'item').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!taken.has(clean)) return clean;
  const stem = clean.replace(/_\d+$/, '');
  for (let n = 2; ; n++) {
    const c = `${stem}_${n}`;
    if (!taken.has(c)) return c;
  }
}

const SINGULAR: Record<Collection, string> = {
  armorClasses: 'armor', ammoTypes: 'ammo', weapons: 'weapon', towers: 'tower', units: 'unit',
  buildings: 'building', upgrades: 'upgrade', terrainTypes: 'terrain', spawns: 'spawn',
};

/**
 * Minimal value for whatever lives at `path` (e.g. ['weapons', 3] or ['upgrades', 0, 'effects', 1]):
 * required fields only, references filled with the first existing id, colors with a grey.
 */
export function blankAt(world: unknown, path: Path, schema?: JsonSchema): unknown {
  const root = worldJsonSchema();
  const s = schema ?? schemaAt(root, path, world);
  if (!s) return undefined;
  const out = blankValue(world, path, s);
  // validate.ts: a wave needs at least one unit group or build — give a blank wave one group.
  if (path.length === 2 && path[0] === 'waves' && out && typeof out === 'object') {
    const wv = out as { groups?: unknown[]; builds?: unknown[] };
    if (!wv.groups?.length && !wv.builds?.length) {
      const g = blankAt(world, [...path, 'groups', 0]);
      if (g !== undefined) wv.groups = [g];
    }
  }
  return out;
}

function blankValue(world: unknown, path: Path, s: JsonSchema): unknown {
  return blankFromSchema(s, path, (p, ps) => {
    if (schemaType(ps) !== 'string' || ps.enum || ps.const !== undefined) return undefined;
    const t = refTargets(world, p);
    if (t) {
      const first = t.flatMap((c) => collectionItems(world, c))[0];
      return first?.id ?? '';
    }
    if (p[p.length - 1] === 'color') return '#888888';
    return undefined;
  });
}

/** A new item for `coll` that validates whenever the world's other collections allow it. */
export function blankItem(world: unknown, coll: Collection, opts: { base?: string } = {}): Record<string, unknown> {
  const arr = getAt(world, COLLECTION_PATH[coll]);
  const idx = Array.isArray(arr) ? arr.length : 0;
  const item = (blankAt(world, [...COLLECTION_PATH[coll], idx]) ?? {}) as Record<string, unknown>;
  const id = uniqueId(world, coll, opts.base ?? `new_${SINGULAR[coll]}`);
  item.id = id;
  if ('name' in item) item.name = humanize(id);
  if (coll === 'terrainTypes') {
    const used = new Set(collectionItems(world, coll).map((_, i) => (arr as any[])[i]?.char));
    const pool = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@$%&*+=?';
    item.char = [...pool].find((c) => !used.has(c)) ?? '~';
  }
  return item;
}

/** Deep copy of item `index` of `coll` with a fresh unique id. */
export function duplicateItem(world: unknown, coll: Collection, index: number): Record<string, unknown> | null {
  const arr = getAt(world, COLLECTION_PATH[coll]);
  if (!Array.isArray(arr) || !arr[index]) return null;
  const copy = structuredClone(arr[index]) as Record<string, unknown>;
  copy.id = uniqueId(world, coll, `${copy.id ?? SINGULAR[coll]}_copy`);
  if (coll === 'terrainTypes') copy.char = (blankItem(world, coll) as any).char;
  return copy;
}

/** Which collection an `id` field at `path` belongs to (['weapons', 3, 'id'] → 'weapons'). */
export function idFieldCollection(path: Path): Collection | null {
  if (path[path.length - 1] !== 'id') return null;
  const itemPath = path.slice(0, -1);
  for (const [coll, cp] of Object.entries(COLLECTION_PATH) as [Collection, Path][]) {
    if (itemPath.length === cp.length + 1 && typeof itemPath[cp.length] === 'number' && cp.every((s, i) => itemPath[i] === s)) {
      return coll;
    }
  }
  return null;
}

export type { WorldInput };
