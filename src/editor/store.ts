/**
 * Editor state shared by the map editor and the defs editor.
 * Holds the raw (unparsed) world JSON being edited; validation is run on demand.
 * Contract between editor parts — change only via the architect.
 */
import type { WorldInput } from '../core/schema';
import { validateWorld, type ValidationResult } from '../core/validate';

export type Listener = (world: WorldInput, origin: string) => void;
/**
 * Focus request: a formatted world path (`a.b[2].c`, same format as validateWorld errors),
 * e.g. from a click on a validation error. The shell switches tabs, panels select/scroll.
 */
export type FocusListener = (path: string) => void;

export class EditorStore {
  private _world: WorldInput;
  private listeners = new Set<Listener>();
  private focusListeners = new Set<FocusListener>();
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private static readonly MAX_UNDO = 100;

  constructor(world: WorldInput) {
    this._world = structuredClone(world);
  }

  get world(): WorldInput { return this._world; }

  /**
   * Mutate the world in place inside `mutator`, then listeners are notified.
   * `origin` identifies the caller (e.g. 'map', 'defs') so a panel can skip re-rendering its own change.
   * Pass `coalesceKey` for continuous edits (brush strokes, typing) so they form one undo step;
   * consecutive updates with the same key merge until `endCoalesce()` or a different key.
   */
  update(origin: string, mutator: (w: WorldInput) => void, coalesceKey?: string): void {
    if (!coalesceKey || coalesceKey !== this.lastCoalesce) {
      this.undoStack.push(JSON.stringify(this._world));
      if (this.undoStack.length > EditorStore.MAX_UNDO) this.undoStack.shift();
      this.redoStack = [];
    }
    this.lastCoalesce = coalesceKey;
    mutator(this._world);
    this.emit(origin);
  }
  private lastCoalesce: string | undefined;

  /**
   * Closes the current coalesced edit: the next update starts a new undo step even with the same key.
   * With `key`, only if that key is the open one (so a late blur can't split someone else's stroke).
   */
  endCoalesce(key?: string): void {
    if (key === undefined || key === this.lastCoalesce) this.lastCoalesce = undefined;
  }

  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }

  /** Replace the whole world (import, load). Clears history. */
  replace(world: WorldInput, origin = 'io'): void {
    this._world = structuredClone(world);
    this.undoStack = [];
    this.redoStack = [];
    this.lastCoalesce = undefined;
    this.emit(origin);
  }

  undo(): void {
    const prev = this.undoStack.pop();
    if (prev === undefined) return;
    this.redoStack.push(JSON.stringify(this._world));
    this._world = JSON.parse(prev);
    this.lastCoalesce = undefined;
    this.emit('undo');
  }

  redo(): void {
    const next = this.redoStack.pop();
    if (next === undefined) return;
    this.undoStack.push(JSON.stringify(this._world));
    this._world = JSON.parse(next);
    this.lastCoalesce = undefined;
    this.emit('undo');
  }

  validate(): ValidationResult { return validateWorld(this._world); }

  /** Asks the UI to reveal the value at `path` (formatted path). Does not touch the world. */
  focus(path: string): void {
    // live iteration: a listener subscribed during dispatch (lazily mounted panel) is called too
    for (const fn of this.focusListeners) fn(path);
  }

  onFocus(fn: FocusListener): () => void {
    this.focusListeners.add(fn);
    return () => this.focusListeners.delete(fn);
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(origin: string): void {
    for (const fn of this.listeners) fn(this._world, origin);
  }
}
