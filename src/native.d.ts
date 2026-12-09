/** Bridge exposed by electron/preload.cjs. Absent in the plain browser build. */
export interface TdNative {
  readonly isElectron: true;
  /** Shows a native save dialog and writes `json`; resolves false if cancelled. */
  saveWorldFile(suggestedName: string, json: string): Promise<boolean>;
  /** Shows a native open dialog; resolves the file text, or null if cancelled. */
  openWorldFile(): Promise<string | null>;
  /** File-menu commands from the app menu. Returns an unsubscribe fn. */
  onMenuCommand(cb: (cmd: 'import' | 'export') => void): () => void;
  /**
   * HTTP request to an LLM server performed by the main process (no CORS). Only http/https URLs,
   * GET/POST, Content-Type/Authorization/Accept headers, body <= 1 MB, timeout 1..120 s.
   * Never rejects for HTTP/network errors: status 0 + message in body means network error/timeout.
   */
  aiChat(req: AiChatRequest): Promise<AiChatResponse>;
}

export interface AiChatRequest {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface AiChatResponse {
  ok: boolean;
  status: number;
  body: string;
}

declare global {
  interface Window {
    tdNative?: TdNative;
  }
}
