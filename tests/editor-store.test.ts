import { describe, it, expect } from 'vitest';
import defaultWorld from '../src/content/default-world.json';
import { EditorStore } from '../src/editor/store';
import { errorPath, fmtPath, parsePath } from '../src/editor/json-schema';

const store = () => new EditorStore(structuredClone(defaultWorld) as any);

describe('EditorStore', () => {
  it('canUndo / canRedo follow the history', () => {
    const s = store();
    expect(s.canUndo).toBe(false);
    expect(s.canRedo).toBe(false);
    s.update('t', (w) => { w.meta.name = 'a'; });
    expect(s.canUndo).toBe(true);
    s.undo();
    expect(s.canUndo).toBe(false);
    expect(s.canRedo).toBe(true);
    s.redo();
    expect(s.world.meta.name).toBe('a');
    expect(s.canRedo).toBe(false);
  });

  it('coalesces updates with one key until endCoalesce', () => {
    const s = store();
    const name0 = s.world.meta.name;
    s.update('t', (w) => { w.meta.name = 'a'; }, 'k');
    s.update('t', (w) => { w.meta.name = 'ab'; }, 'k');
    s.endCoalesce('other'); // not the open key: no effect
    s.update('t', (w) => { w.meta.name = 'abc'; }, 'k');
    s.endCoalesce('k');
    s.update('t', (w) => { w.meta.name = 'abcd'; }, 'k');
    s.undo();
    expect(s.world.meta.name).toBe('abc');
    s.undo();
    expect(s.world.meta.name).toBe(name0);
    expect(s.canUndo).toBe(false);
  });

  it('endCoalesce() without a key always closes the step', () => {
    const s = store();
    s.update('t', (w) => { w.meta.name = 'a'; }, 'k');
    s.endCoalesce();
    s.update('t', (w) => { w.meta.name = 'b'; }, 'k');
    s.undo();
    expect(s.world.meta.name).toBe('a');
  });

  it('focus notifies listeners, including ones subscribed during dispatch', () => {
    const s = store();
    const got: string[] = [];
    let late: (() => void) | null = null;
    const off = s.onFocus((p) => {
      got.push('a:' + p);
      late ??= s.onFocus((q) => got.push('b:' + q));
    });
    s.focus('weapons[0].ammoTypes[0]');
    expect(got).toEqual(['a:weapons[0].ammoTypes[0]', 'b:weapons[0].ammoTypes[0]']);
    off();
    late!();
    s.focus('x');
    expect(got.length).toBe(2);
  });
});

describe('paths', () => {
  it('parsePath inverts fmtPath', () => {
    for (const p of [['weapons', 2, 'ammoTypes', 0], ['map', 'rows', 3], ['ammoTypes', 0, 'vsArmor', 'heavy'], ['a', 0, 1]]) {
      expect(parsePath(fmtPath(p))).toEqual(p);
    }
    expect(parsePath('(root)')).toEqual([]);
    expect(errorPath("weapons[0].ammoTypes[1]: unknown ammo type 'x'")).toBe('weapons[0].ammoTypes[1]');
  });
});
