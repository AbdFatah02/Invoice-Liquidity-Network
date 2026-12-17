import { RawHorizonEvent } from './parse';
import { HorizonHttpError, HorizonPageValidationError, TimeoutError } from './errors';

export interface HorizonPage {
  _embedded: {
    records: RawHorizonEvent[];
  };
  _links: {
    next?: { href: string };
    self: { href: string };
  };
}

export interface FetchFn {
  (url: string, init?: RequestInit): Promise<Response>;
}

/**
 * Minimal Horizon HTTP client that handles cursor-based pagination.
 * Accepts an optional custom fetch function for easy testing / mocking.
 */
export class HorizonClient {
  private baseUrl: string;
  private pageSize: number;
  private timeoutMs: number;
  private fetchFn: FetchFn;

  constructor(baseUrl: string, pageSize: number, timeoutMs: number, fetchFn?: FetchFn) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.pageSize = pageSize;
    this.timeoutMs = timeoutMs;
    this.fetchFn = fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  /** Build a Horizon /contracts/{contractId}/events URL */
  contractEventsUrl(contractId: string, cursor?: string): string {
    const params = new URLSearchParams({
      limit: String(this.pageSize),
      order: 'asc',
    });
    if (cursor) params.set('cursor', cursor);
    return `${this.baseUrl}/contracts/${contractId}/events?${params}`;
  }

  /** Build a Horizon /accounts/{address}/transactions URL */
  accountTransactionsUrl(address: string, cursor?: string): string {
    const params = new URLSearchParams({
      limit: String(this.pageSize),
      order: 'asc',
    });
    if (cursor) params.set('cursor', cursor);
    return `${this.baseUrl}/accounts/${address}/transactions?${params}`;
  }

  private sanitizeEndpointLabel(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl, this.baseUrl);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return rawUrl.split('?')[0] ?? rawUrl;
    }
  }

  private parseRetryAfterHeader(
    headerValue: string | null | undefined,
    nowMs = Date.now()
  ): number | undefined {
    if (!headerValue) return undefined;
    const trimmed = headerValue.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) {
      const seconds = Number(trimmed);
      return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
    }
    const parsedMs = Date.parse(trimmed);
    if (!Number.isFinite(parsedMs)) return undefined;
    return Math.max(0, Math.ceil((parsedMs - nowMs) / 1000));
  }

  private validateHorizonPage(data: unknown): HorizonPage {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new HorizonPageValidationError('root', 'expected a JSON object');
    }

    const page = data as Record<string, unknown>;

    if (page._embedded !== undefined) {
      if (!page._embedded || typeof page._embedded !== 'object' || Array.isArray(page._embedded)) {
        throw new HorizonPageValidationError('_embedded', 'expected an object');
      }
      const embedded = page._embedded as Record<string, unknown>;
      if (embedded.records !== undefined && !Array.isArray(embedded.records)) {
        throw new HorizonPageValidationError('_embedded.records', 'expected an array');
      }
    }

    if (page._links !== undefined) {
      if (!page._links || typeof page._links !== 'object' || Array.isArray(page._links)) {
        throw new HorizonPageValidationError('_links', 'expected an object');
      }
      const links = page._links as Record<string, unknown>;
      if (links.next !== undefined) {
        if (!links.next || typeof links.next !== 'object' || Array.isArray(links.next)) {
          throw new HorizonPageValidationError('_links.next', 'expected an object');
        }
        const nextHref = (links.next as Record<string, unknown>).href;
        if (typeof nextHref !== 'string' || nextHref.length === 0) {
          throw new HorizonPageValidationError('_links.next.href', 'expected a non-empty string');
        }
      }
      if (links.self !== undefined) {
        if (!links.self || typeof links.self !== 'object' || Array.isArray(links.self)) {
          throw new HorizonPageValidationError('_links.self', 'expected an object');
        }
        const selfHref = (links.self as Record<string, unknown>).href;
        if (typeof selfHref !== 'string') {
          throw new HorizonPageValidationError('_links.self.href', 'expected a string');
        }
      }
    }

    return data as HorizonPage;
  }

  /** Fetch a single page from any Horizon URL */
  async fetchPage(url: string): Promise<HorizonPage> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchFn(url, { signal: controller.signal });
      if (!res.ok) {
        const retryAfterSeconds = this.parseRetryAfterHeader(res.headers?.get?.('retry-after'));
        throw new HorizonHttpError(res.status, this.sanitizeEndpointLabel(url), {
          retryAfterSeconds,
        });
      }
      const data: unknown = await res.json();
      return this.validateHorizonPage(data);
    } catch (error) {
      if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError') {
        throw new TimeoutError('Horizon fetchPage', this.timeoutMs);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private canonicalizeUrl(rawUrl: string): string {
    try {
      return new URL(rawUrl, this.baseUrl).toString();
    } catch {
      return rawUrl;
    }
  }

  /**
   * Fetch ALL pages from a starting URL, yielding records page by page.
   * Stops when a page returns 0 records or there is no `next` link.
   * Throws an Error if Horizon repeats a previously visited page URL.
   */
  async *paginateAll(startUrl: string): AsyncGenerator<RawHorizonEvent[]> {
    let url: string | undefined = startUrl;
    const visited = new Set<string>();

    while (url) {
      const canonical = this.canonicalizeUrl(url);
      if (visited.has(canonical)) {
        throw new Error(`Horizon pagination loop detected: repeated next URL "${url}"`);
      }
      visited.add(canonical);

      const page = await this.fetchPage(url);
      const records = page._embedded?.records ?? [];

      if (records.length === 0) break;

      yield records;

      // Follow the `next` cursor link if present
      url = page._links?.next?.href;
    }
  }

  /**
   * Open a Horizon SSE stream and call onEvent for each message.
   * Returns an AbortController so the caller can close the stream.
   */
  openStream(
    url: string,
    onEvent: (raw: RawHorizonEvent) => void,
    onError?: (err: Error) => void
  ): AbortController {
    const controller = new AbortController();
    const sseUrl = url.includes('?')
      ? `${url}&accept=text/event-stream`
      : `${url}?accept=text/event-stream`;

    this.fetchFn(sseUrl, {
      signal: controller.signal,
      headers: { Accept: 'text/event-stream' },
    })
      .then(async (res) => {
        if (!res.ok || !res.body) {
          throw new Error(`SSE stream failed: HTTP ${res.status}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const MAX_FRAME_BYTES = 1024 * 1024;
        let buffer = '';
        let dataLines: string[] = [];
        let frameBytes = 0;

        const flushFrame = () => {
          if (dataLines.length === 0) return;
          const payload = dataLines.join('\n').trim();
          dataLines = [];
          frameBytes = 0;
          if (payload === '' || payload === '"hello"') return;
          try {
            const event = JSON.parse(payload) as RawHorizonEvent;
            onEvent(event);
          } catch {
            // skip malformed SSE frames
          }
        };

        const processLine = (rawLine: string) => {
          const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          if (line === '') {
            flushFrame();
            return;
          }
          if (line.startsWith(':')) {
            return;
          }
          if (line.startsWith('data:')) {
            const rawValue = line.slice(5);
            const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
            frameBytes += value.length;
            if (frameBytes > MAX_FRAME_BYTES) {
              dataLines = [];
              frameBytes = 0;
              throw new Error('SSE frame exceeded maximum buffer size');
            }
            dataLines.push(value);
          }
        };

        // eslint-disable-next-line no-constant-condition -- reads until the stream signals done
        while (true) {
          if (controller.signal.aborted) {
            buffer = '';
            dataLines = [];
            frameBytes = 0;
            break;
          }
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            if (buffer.length > 0) {
              processLine(buffer);
              buffer = '';
            }
            flushFrame();
            break;
          }

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            processLine(line);
          }
        }
      })
      .catch((err: Error) => {
        if (err.name !== 'AbortError') {
          onError?.(err);
        }
      });

    return controller;
  }
}
