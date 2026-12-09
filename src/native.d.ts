/** Bridge exposed by electron/preload.cjs. Absent in the plain browser build. */
export interface TdNative {
  readonly isElectron: true;
  /** Shows a native save dialog and writes `json`; resolves false if cancelled. */
  saveWorldFile(suggestedName: string, json: string): Promise<boolean>;
  /** Shows a native open dialog; resolves the file text, or null if cancelled. */
  openWorldFile(): Promise<string | null>;
  /** File-menu commands from the app menu. Returns an unsubscribe fn. */
  onMenuCommand(cb: (cmd: 'import' | 'export') => void): () => void;
}

declare global {
  interface Window {
    tdNative?: TdNative;
  }
}
