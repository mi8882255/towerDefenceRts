/**
 * JSON Schema view of the World zod schema + small pure helpers used by the
 * schema-driven forms (src/editor/form.ts) and by refs.ts (blank items).
 * No DOM here — testable in Node.
 */
import { z } from 'zod';
import { WorldSchema } from '../core/schema';

/** Subset of JSON Schema (draft 2020-12) that z.toJSONSchema emits for our schema. */
export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: JsonSchema | boolean;
  propertyNames?: JsonSchema;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  description?: string;
  title?: string;
  /** Id-reference metadata from `Ref(...)` in src/core/schema.ts (see refs.ts). */
  ref?: string;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
}

export type PathSeg = string | number;
export type Path = readonly PathSeg[];

let cached: JsonSchema | null = null;

/** JSON Schema (input side: defaults are optional) of the whole world. Cached. */
export function worldJsonSchema(): JsonSchema {
  if (!cached) cached = z.toJSONSchema(WorldSchema, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
  return cached;
}

/** Resolves a local `$ref` (#/$defs/x) against the root schema. */
export function deref(s: JsonSchema, root: JsonSchema = worldJsonSchema()): JsonSchema {
  let cur = s;
  for (let guard = 0; cur.$ref && guard < 20; guard++) {
    const parts = cur.$ref.replace(/^#\/?/, '').split('/').filter(Boolean);
    let t: any = root;
    for (const p of parts) t = t?.[decodeURIComponent(p.replace(/~1/g, '/').replace(/~0/g, '~'))];
    if (!t) break;
    // sibling keywords (e.g. default) override the referenced ones
    const { $ref: _r, ...rest } = cur;
    cur = { ...t, ...rest };
  }
  return cur;
}

/** `a.b[2].c` — same format validateWorld uses in its error messages. */
export function fmtPath(path: Path): string {
  let out = '';
  for (const p of path) {
    if (typeof p === 'number') out += `[${p}]`;
    else out += out ? `.${p}` : p;
  }
  return out;
}

/** Inverse of fmtPath: `a.b[2].c` → ['a', 'b', 2, 'c'] (`(root)` / '' → []). */
export function parsePath(fp: string): Path {
  const out: PathSeg[] = [];
  if (!fp || fp === '(root)') return out;
  for (const part of fp.split('.')) {
    const m = /^([^[]*)((?:\[\d+\])*)$/.exec(part);
    if (!m) { out.push(part); continue; }
    if (m[1]) out.push(m[1]);
    for (const idx of m[2].matchAll(/\[(\d+)\]/g)) out.push(Number(idx[1]));
  }
  return out;
}

/** Path part of a validateWorld error ("weapons[2].ammoTypes[0]: unknown ..." → "weapons[2].ammoTypes[0]"). */
export function errorPath(error: string): string {
  const i = error.indexOf(': ');
  return i >= 0 ? error.slice(0, i) : '';
}

/** `{type: X} | {type: null}` → X */
export function nullableInner(s: JsonSchema): JsonSchema | null {
  const alts = s.anyOf ?? s.oneOf;
  if (!alts || alts.length !== 2) return null;
  const nonNull = alts.filter((a) => a.type !== 'null');
  if (nonNull.length !== 1) return null;
  return nonNull[0];
}

/** For a discriminated union (oneOf of objects sharing a const property) returns the discriminator key. */
export function discriminatorOf(s: JsonSchema): string | null {
  const alts = s.oneOf ?? s.anyOf;
  if (!alts || alts.length < 2) return null;
  const objs = alts.map((a) => deref(a));
  if (!objs.every((o) => o.properties)) return null;
  for (const key of Object.keys(objs[0].properties!)) {
    if (objs.every((o) => o.properties![key]?.const !== undefined)) return key;
  }
  return null;
}

export function unionVariants(s: JsonSchema): JsonSchema[] {
  return (s.oneOf ?? s.anyOf ?? []).map((a) => deref(a));
}

export function schemaType(s: JsonSchema): string | undefined {
  if (Array.isArray(s.type)) return s.type.find((t) => t !== 'null');
  return s.type;
}

/** Schema of the value at `path` (descends objects, arrays, records, nullable; unions by the current value). */
export function schemaAt(root: JsonSchema, path: Path, value?: unknown): JsonSchema | null {
  let s: JsonSchema | null = deref(root);
  let v: any = value;
  for (const seg of path) {
    if (!s) return null;
    s = deref(nullableInner(s) ?? s);
    const disc = discriminatorOf(s);
    if (disc) {
      const cur = v?.[disc];
      s = unionVariants(s).find((alt) => alt.properties![disc].const === cur) ?? null;
      if (!s) return null;
    }
    if (typeof seg === 'number') s = s.items ? deref(s.items) : null;
    else if (s.properties?.[seg]) s = deref(s.properties[seg]);
    else if (s.additionalProperties && typeof s.additionalProperties === 'object') s = deref(s.additionalProperties);
    else return null;
    v = v?.[seg];
  }
  return s;
}

export function getAt(obj: unknown, path: Path): unknown {
  let cur: any = obj;
  for (const seg of path) {
    if (cur == null) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * Sets `value` at `path`, creating missing containers. A missing container is
 * initialised from `initFor(prefixPath)` if given (e.g. the schema default),
 * otherwise `{}` / `[]` depending on the next segment. `value === undefined` deletes the key.
 */
export function setAt(obj: any, path: Path, value: unknown, initFor?: (p: Path) => unknown): void {
  let cur = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (cur[seg] == null || typeof cur[seg] !== 'object') {
      if (value === undefined) return; // nothing to delete
      const init = initFor?.(path.slice(0, i + 1));
      cur[seg] = init !== undefined ? structuredClone(init) : typeof path[i + 1] === 'number' ? [] : {};
    }
    cur = cur[seg];
  }
  const last = path[path.length - 1];
  if (value === undefined) {
    if (Array.isArray(cur) && typeof last === 'number') cur.splice(last, 1);
    else delete cur[last];
  } else {
    cur[last] = value;
  }
}

/**
 * Minimal valid-ish value for a schema: required properties only, defaults omitted
 * (they are applied by zod), arrays filled up to minItems.
 * `pick(path, schema)` may supply a value (used for id references).
 */
export function blankFromSchema(
  schema: JsonSchema,
  path: Path = [],
  pick?: (path: Path, schema: JsonSchema) => unknown,
): unknown {
  const s = deref(schema);
  const picked = pick?.(path, s);
  if (picked !== undefined) return picked;
  if (s.const !== undefined) return s.const;
  if (s.default !== undefined) return structuredClone(s.default);
  const nn = nullableInner(s);
  if (nn) return blankFromSchema(nn, path, pick);
  const disc = discriminatorOf(s);
  if (disc) return blankFromSchema(unionVariants(s)[0], path, pick);
  if (s.enum?.length) return s.enum[0];
  switch (schemaType(s)) {
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const key of s.required ?? []) {
        const ps = s.properties?.[key];
        if (ps) out[key] = blankFromSchema(ps, [...path, key], pick);
      }
      return out;
    }
    case 'array': {
      const n = s.minItems ?? 0;
      const arr: unknown[] = [];
      for (let i = 0; i < n; i++) arr.push(s.items ? blankFromSchema(s.items, [...path, i], pick) : null);
      return arr;
    }
    case 'number':
    case 'integer': {
      if (s.minimum !== undefined) return s.minimum;
      if (s.exclusiveMinimum !== undefined) return s.exclusiveMinimum + 1;
      if (s.maximum !== undefined && s.maximum < 0) return s.maximum;
      return 0;
    }
    case 'boolean':
      return false;
    case 'string': {
      if (s.minLength && s.minLength > 0) return 'x'.repeat(s.minLength);
      return '';
    }
    case 'null':
      return null;
    default:
      return null;
  }
}

/** "detectionAccuracy" → "Detection accuracy" */
export function humanize(key: string): string {
  const s = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}
