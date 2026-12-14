import { APIStatusError } from '@livekit/agents';

export const DEFAULT_BASE_URL = 'https://api.plotweaver.app/v1';
export const API_KEY_ENV = 'PLOTWEAVER_API_KEY';
export const MAX_RETRY_AFTER_MS = 30_000;

export function resolveApiKey(apiKey?: string): string {
  const key = apiKey ?? process.env[API_KEY_ENV];
  if (!key) {
    throw new Error(`Plotweaver API key is required: pass apiKey or set ${API_KEY_ENV}`);
  }
  return key;
}

export function wsUrl(baseUrl: string, path: string): string {
  if (baseUrl.startsWith('https://')) return `wss://${baseUrl.slice('https://'.length)}${path}`;
  if (baseUrl.startsWith('http://')) return `ws://${baseUrl.slice('http://'.length)}${path}`;
  return `${baseUrl}${path}`;
}

export function retryAfterMs(value: string | number | null | undefined): number {
  const seconds = Number(value ?? 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

function describe(body: string): string {
  try {
    const payload = JSON.parse(body) as { detail?: unknown };
    const detail = payload?.detail;
    if (detail && typeof detail === 'object') {
      const { code, message } = detail as { code?: string; message?: string };
      return code ? `${code}: ${message ?? ''}`.trim() : (message ?? JSON.stringify(detail));
    }
    return detail ? String(detail) : body;
  } catch {
    return body || 'request failed';
  }
}

/** Throw an APIStatusError for an error reply; on 429, first wait for Retry-After. */
export async function raiseForStatus(resp: Response, signal?: AbortSignal): Promise<void> {
  if (resp.ok) return;
  const body = await resp.text();
  const retryAfter = resp.headers.get('Retry-After');
  if (resp.status === 429) await sleep(retryAfterMs(retryAfter), signal);
  throw new APIStatusError({
    message: `Plotweaver error ${resp.status}: ${describe(body)}`,
    options: {
      statusCode: resp.status,
      requestId: resp.headers.get('X-Request-ID'),
      body,
      retryAfter,
    },
  });
}
