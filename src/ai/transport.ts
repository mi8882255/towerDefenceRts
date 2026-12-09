/**
 * HTTP transport for the LLM AI. In Electron the request goes through the main process
 * (window.tdNative.aiChat, no CORS); in the browser it is a plain fetch (the server must allow
 * CORS — in LM Studio: Developer → Server settings → Enable CORS).
 */
export interface HttpRequest {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export interface HttpResponse {
  ok: boolean;
  /** 0 = network error / timeout (body holds the message) */
  status: number;
  body: string;
}

export type HttpTransport = (req: HttpRequest) => Promise<HttpResponse>;

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`timed out after ${Math.round(ms / 1000)} s`);
    this.name = 'TimeoutError';
  }
}

/** Plain fetch with an abort timeout. Network failures reject. */
export function fetchTransport(fetchImpl?: typeof fetch): HttpTransport {
  return async (req) => {
    const f = fetchImpl ?? globalThis.fetch;
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, req.timeoutMs);
    try {
      const r = await f(req.url, { method: req.method, headers: req.headers, body: req.method === 'POST' ? req.body : undefined, signal: ac.signal });
      const body = await r.text();
      return { ok: r.ok, status: r.status, body };
    } catch (err) {
      if (timedOut) throw new TimeoutError(req.timeoutMs);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Electron bridge if present, else fetch. */
export function defaultTransport(): HttpTransport {
  const native = typeof window !== 'undefined' ? window.tdNative : undefined;
  if (native?.aiChat) {
    return async (req) => {
      const r = await native.aiChat(req);
      if (r.status === 0 && /timed? ?out|abort/i.test(r.body)) throw new TimeoutError(req.timeoutMs);
      if (r.status === 0) throw new Error(r.body || 'network error');
      return r;
    };
  }
  return fetchTransport();
}

/** `{endpoint}/v1/{path}`; accepts endpoints given with or without a trailing /v1. */
export function apiUrl(endpoint: string, path: string): string {
  let base = endpoint.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
  base = base.replace(/\/v1$/i, '');
  return `${base}/v1/${path.replace(/^\/+/, '')}`;
}

export function authHeaders(apiKey: string | undefined): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

/** GET /v1/models -> model ids. */
export async function listModels(endpoint: string, apiKey: string, transport: HttpTransport = defaultTransport(), timeoutMs = 8000): Promise<string[]> {
  const r = await transport({ url: apiUrl(endpoint, 'models'), method: 'GET', headers: authHeaders(apiKey), timeoutMs });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${r.body.slice(0, 200)}`);
  const j = JSON.parse(r.body) as { data?: { id?: unknown }[] };
  return (j.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
}
