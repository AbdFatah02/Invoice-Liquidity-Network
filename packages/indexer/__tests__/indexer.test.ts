import { ILNEventIndexer } from '../src/indexer';
import { HorizonClient } from '../src/horizon-client';
import { HorizonHttpError, HorizonPageValidationError, TimeoutError } from '../src/errors';
import { ParsedHorizonEvent } from '../src/types';
import { RawHorizonEvent } from '../src/parse';

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeRawEvent(overrides: Partial<RawHorizonEvent> = {}): RawHorizonEvent {
  return {
    type: 'InvoiceSubmitted',
    contract_id: 'CTEST_CONTRACT',
    topics: ['invoice-001', 'addr-seller'],
    value: 'dGVzdA==', // base64 "test"
    ledger: 1000,
    ledger_closed_at: '2024-06-01T10:00:00Z',
    tx_hash: 'abc123',
    paging_token: '1000-0',
    ...overrides,
  };
}

/** Build a mock fetch that returns Horizon pages */
function mockFetch(pages: RawHorizonEvent[][]): jest.Mock {
  let callIndex = 0;
  return jest.fn().mockImplementation(() => {
    const records = pages[callIndex] ?? [];
    callIndex++;
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          _embedded: { records },
          _links: {
            self: {
              href: 'https://horizon.stellar.org/contracts/test/events?cursor=&limit=200&order=asc',
            },
            // Only provide `next` if there's a subsequent page with content
            ...(pages[callIndex] !== undefined && pages[callIndex].length > 0
              ? { next: { href: `https://horizon.stellar.org/next?page=${callIndex}` } }
              : {}),
          },
        }),
    });
  });
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('ILNEventIndexer', () => {
  const CONTRACT_ID = 'CTEST_CONTRACT';

  // ── getEventsForInvoice ──────────────────────────────────────────────────

  describe('getEventsForInvoice', () => {
    it('throws TimeoutError when a Horizon query exceeds the configured timeout', async () => {
      jest.useFakeTimers();

      const fetchMock = jest.fn((_url: string, init?: RequestInit): Promise<Response> => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      });
      const indexer = new ILNEventIndexer(CONTRACT_ID, { timeoutMs: 25 }, fetchMock);

      const promise = indexer.getEventsForInvoice('invoice-001');
      const assertion = expect(promise).rejects.toMatchObject({
        name: 'TimeoutError',
        operation: 'Horizon fetchPage',
        timeoutMs: 25,
      });

      jest.advanceTimersByTime(25);

      await assertion;
      await expect(promise).rejects.toBeInstanceOf(TimeoutError);

      jest.useRealTimers();
    });

    it('returns events whose first topic matches the invoice id', async () => {
      const events = [
        makeRawEvent({ topics: ['invoice-001', 'addr-A'], tx_hash: 'tx1' }),
        makeRawEvent({ topics: ['invoice-002', 'addr-B'], tx_hash: 'tx2' }),
        makeRawEvent({ topics: ['invoice-001', 'addr-C'], tx_hash: 'tx3' }),
      ];

      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, mockFetch([events]));
      const result = await indexer.getEventsForInvoice('invoice-001');

      expect(result).toHaveLength(2);
      expect(result.map((e) => e.txHash)).toEqual(['tx1', 'tx3']);
    });

    it('returns empty array when no events match', async () => {
      const events = [makeRawEvent({ topics: ['invoice-999'], tx_hash: 'tx1' })];

      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, mockFetch([events]));
      const result = await indexer.getEventsForInvoice('invoice-001');

      expect(result).toHaveLength(0);
    });

    it('handles empty Horizon response', async () => {
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, mockFetch([[]]));
      const result = await indexer.getEventsForInvoice('invoice-001');
      expect(result).toHaveLength(0);
    });
  });

  // ── pagination ───────────────────────────────────────────────────────────

  describe('pagination', () => {
    it('fetches across multiple pages', async () => {
      const page1 = [
        makeRawEvent({ tx_hash: 'tx1', paging_token: '1', topics: ['invoice-001'] }),
        makeRawEvent({ tx_hash: 'tx2', paging_token: '2', topics: ['invoice-001'] }),
      ];
      const page2 = [makeRawEvent({ tx_hash: 'tx3', paging_token: '3', topics: ['invoice-001'] })];

      const fetchMock = mockFetch([page1, page2]);
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, fetchMock);
      const result = await indexer.getEventsForInvoice('invoice-001');

      expect(result).toHaveLength(3);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('terminates on self-referential next link with bounded fetch count', async () => {
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            _embedded: { records: [makeRawEvent({ tx_hash: 'tx1' })] },
            _links: {
              self: { href: 'https://horizon.stellar.org/contracts/CTEST/events?cursor=1' },
              next: { href: 'https://horizon.stellar.org/contracts/CTEST/events?cursor=1' },
            },
          }),
      });

      const client = new HorizonClient('https://horizon.stellar.org', 200, 5000, fetchMock);
      const yielded: RawHorizonEvent[][] = [];

      await expect(
        (async () => {
          for await (const page of client.paginateAll(
            'https://horizon.stellar.org/contracts/CTEST/events?cursor=1',
          )) {
            yielded.push(page);
          }
        })(),
      ).rejects.toThrow(/pagination loop detected/i);

      expect(yielded).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('terminates on a two-URL cycle (A -> B -> A) and starts fresh on a new invocation', async () => {
      const urlA = 'https://horizon.stellar.org/contracts/CTEST/events?cursor=A';
      const urlB = 'https://horizon.stellar.org/contracts/CTEST/events?cursor=B';

      const fetchMock = jest.fn().mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              _embedded: { records: [makeRawEvent({ tx_hash: url === urlA ? 'txA' : 'txB' })] },
              _links: {
                self: { href: url },
                next: { href: url === urlA ? urlB : urlA },
              },
            }),
        }),
      );

      const client = new HorizonClient('https://horizon.stellar.org', 200, 5000, fetchMock);
      const yielded: RawHorizonEvent[][] = [];

      await expect(
        (async () => {
          for await (const page of client.paginateAll(urlA)) {
            yielded.push(page);
          }
        })(),
      ).rejects.toThrow(/pagination loop detected/i);

      expect(yielded).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // New invocation starts with an empty visited set
      const singlePageFetch = mockFetch([[makeRawEvent({ tx_hash: 'tx-fresh' })]]);
      const freshClient = new HorizonClient(
        'https://horizon.stellar.org',
        200,
        5000,
        singlePageFetch,
      );
      const freshPages: RawHorizonEvent[][] = [];
      for await (const page of freshClient.paginateAll(urlA)) {
        freshPages.push(page);
      }
      expect(freshPages).toHaveLength(1);
      expect(freshPages[0][0].tx_hash).toBe('tx-fresh');
    });
  });

  // ── getEventsForAddress ──────────────────────────────────────────────────

  describe('getEventsForAddress', () => {
    it('queries contract events endpoint and returns only matching address events', async () => {
      const events = [
        makeRawEvent({ type: 'InvoiceCreated', topics: ['inv-1', 'GADDR123'], tx_hash: 'tx1' }),
        makeRawEvent({ type: 'LiquidityAdded', topics: ['inv-2', 'GOTHER'], tx_hash: 'tx2' }),
        makeRawEvent({ type: 'InvoiceRepaid', topics: ['inv-3', 'GADDR123'], tx_hash: 'tx3' }),
      ];

      const fetchMock = mockFetch([events]);
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, fetchMock);
      const result = await indexer.getEventsForAddress('GADDR123');

      expect(fetchMock.mock.calls[0][0]).toContain(`/contracts/${CONTRACT_ID}/events`);
      expect(result).toHaveLength(2);
      expect(result.map((e) => e.txHash)).toEqual(['tx1', 'tx3']);
    });

    it('ignores non-event transaction records instead of fabricating unknown events', async () => {
      const txLikeRecords = [
        { id: 'tx-record-1', source_account: 'GADDR123', successful: true },
      ] as unknown as RawHorizonEvent[];

      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, mockFetch([txLikeRecords]));
      const result = await indexer.getEventsForAddress('GADDR123');

      expect(result).toEqual([]);
    });

    it('filters by event type across multiple pages when types array is provided', async () => {
      const page1 = [
        makeRawEvent({ type: 'InvoiceCreated', topics: ['inv-1', 'GADDR123'], tx_hash: 'tx1' }),
        makeRawEvent({ type: 'LiquidityAdded', topics: ['inv-2', 'GADDR123'], tx_hash: 'tx2' }),
      ];
      const page2 = [
        makeRawEvent({ type: 'InvoiceRepaid', topics: ['inv-3', 'GADDR123'], tx_hash: 'tx3' }),
      ];

      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, mockFetch([page1, page2]));
      const result = await indexer.getEventsForAddress('GADDR123', [
        'InvoiceCreated',
        'InvoiceRepaid',
      ]);

      expect(result).toHaveLength(2);
      expect(result.map((e) => e.type)).toEqual(['InvoiceCreated', 'InvoiceRepaid']);
    });
  });

  // ── getEventsSince ───────────────────────────────────────────────────────

  describe('getEventsSince', () => {
    it('returns only events at or after the given unix timestamp', async () => {
      const events = [
        makeRawEvent({ ledger_closed_at: '2024-01-01T00:00:00Z', tx_hash: 'tx1' }),
        makeRawEvent({ ledger_closed_at: '2024-06-01T10:00:00Z', tx_hash: 'tx2' }),
        makeRawEvent({ ledger_closed_at: '2025-01-01T00:00:00Z', tx_hash: 'tx3' }),
      ];

      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, mockFetch([events]));
      // Unix timestamp for 2024-06-01T00:00:00Z
      const cutoff = new Date('2024-06-01T00:00:00Z').getTime() / 1000;
      const result = await indexer.getEventsSince(cutoff);

      expect(result).toHaveLength(2);
      expect(result.map((e) => e.txHash)).toEqual(['tx2', 'tx3']);
    });

    it('accepts an ISO-8601 string timestamp', async () => {
      const events = [
        makeRawEvent({ ledger_closed_at: '2023-12-31T23:59:59Z', tx_hash: 'old' }),
        makeRawEvent({ ledger_closed_at: '2024-01-02T00:00:00Z', tx_hash: 'new' }),
      ];

      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, mockFetch([events]));
      const result = await indexer.getEventsSince('2024-01-01T00:00:00Z');

      expect(result).toHaveLength(1);
      expect(result[0].txHash).toBe('new');
    });

    it('rejects NaN, Infinity, empty, and malformed strings before fetching Horizon', async () => {
      const fetchMock = jest.fn();
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, fetchMock);

      for (const bad of [NaN, Infinity, -Infinity, '', '   ', 'not-a-date']) {
        await expect(indexer.getEventsSince(bad)).rejects.toThrow(RangeError);
      }

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns an empty array for a valid timestamp with no matching events', async () => {
      const events = [makeRawEvent({ ledger_closed_at: '2024-01-01T00:00:00Z', tx_hash: 'old' })];
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, mockFetch([events]));
      const result = await indexer.getEventsSince('2026-01-01T00:00:00Z');
      expect(result).toEqual([]);
    });
  });

  // ── subscribe (SSE streaming) ────────────────────────────────────────────

  describe('subscribe', () => {
    it('calls callback with parsed events from SSE stream', async () => {
      const rawEvent = makeRawEvent({ tx_hash: 'stream-tx1' });
      const sseData = `data: ${JSON.stringify(rawEvent)}\n\n`;

      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sseData));
          controller.close();
        },
      });

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: stream,
      });

      const received: ParsedHorizonEvent[] = [];
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, fetchMock);

      const sub = indexer.subscribe((event) => {
        received.push(event);
      });

      // Give async stream reading time to complete
      await new Promise((resolve) => setTimeout(resolve, 50));
      sub.close();

      expect(received).toHaveLength(1);
      expect(received[0].txHash).toBe('stream-tx1');
    });

    it('close() stops the stream without throwing', async () => {
      // Stream that never ends
      const stream = new ReadableStream({ start() {} });
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: stream,
      });

      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, fetchMock);
      const sub = indexer.subscribe(jest.fn());

      expect(() => sub.close()).not.toThrow();
    });

    it('calls onError when fetch fails', async () => {
      const fetchMock = jest.fn().mockRejectedValue(new Error('Network error'));

      const errors: Error[] = [];
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, fetchMock);
      const sub = indexer.subscribe(jest.fn(), (err) => errors.push(err));

      await new Promise((resolve) => setTimeout(resolve, 50));
      sub.close();

      expect(errors).toHaveLength(1);
      expect(errors[0].message).toBe('Network error');
    });

    it('routes rejected async callbacks and sync throws to onError without dropping later events', async () => {
      const event1 = makeRawEvent({ tx_hash: 'async-fail' });
      const event2 = makeRawEvent({ tx_hash: 'sync-fail' });
      const event3 = makeRawEvent({ tx_hash: 'async-ok' });

      const sseData =
        `data: ${JSON.stringify(event1)}\n\n` +
        `data: ${JSON.stringify(event2)}\n\n` +
        `data: ${JSON.stringify(event3)}\n\n`;

      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sseData));
          controller.close();
        },
      });

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: stream,
      });

      const errors: Error[] = [];
      const delivered: string[] = [];
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, fetchMock);

      const sub = indexer.subscribe(
        async (event) => {
          if (event.txHash === 'async-fail') {
            throw new Error('async persist failed');
          }
          if (event.txHash === 'sync-fail') {
            return Promise.reject('string rejection');
          }
          delivered.push(event.txHash);
        },
        (err) => errors.push(err)
      );

      await new Promise((resolve) => setTimeout(resolve, 50));
      sub.close();

      expect(errors).toHaveLength(2);
      expect(errors[0].message).toBe('async persist failed');
      expect(errors[1].message).toBe('string rejection');
      expect(delivered).toEqual(['async-ok']);
    });

    it('prevents later callbacks after close() is called', async () => {
      let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          streamController = c;
        },
      });

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: stream,
      });

      const received: ParsedHorizonEvent[] = [];
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, fetchMock);
      const sub = indexer.subscribe((event) => {
        received.push(event);
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      sub.close();

      const encoder = new TextEncoder();
      streamController?.enqueue(
        encoder.encode(`data: ${JSON.stringify(makeRawEvent({ tx_hash: 'after-close' }))}\n\n`)
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(received).toEqual([]);
    });
  });

  // ── HorizonClient HTTP error & envelope validation ───────────────────────

  describe('HorizonClient fetchPage validation and HTTP errors (#1587, #1588)', () => {
    it('preserves HTTP status and Retry-After without leaking query params', async () => {
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: new Headers({ 'Retry-After': '120' }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: new Headers({
            'Retry-After': new Date(Date.now() + 30_000).toUTCString(),
          }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          headers: new Headers({ 'Retry-After': 'not-a-valid-header' }),
        });

      const client = new HorizonClient('https://horizon.stellar.org', 200, 5000, fetchMock);

      await expect(
        client.fetchPage('https://horizon.stellar.org/contracts/CTEST/events?secret=top')
      ).rejects.toMatchObject({
        name: 'HorizonHttpError',
        status: 429,
        retryAfterSeconds: 120,
      });

      try {
        await client.fetchPage('https://horizon.stellar.org/contracts/CTEST/events?secret=top');
      } catch (err) {
        expect(err).toBeInstanceOf(HorizonHttpError);
        const httpErr = err as HorizonHttpError;
        expect(httpErr.status).toBe(429);
        expect(httpErr.retryAfterSeconds).toBeGreaterThanOrEqual(1);
        expect(httpErr.retryAfterSeconds).toBeLessThanOrEqual(31);
        expect(httpErr.message).not.toContain('secret=top');
      }

      try {
        await client.fetchPage('https://horizon.stellar.org/contracts/CTEST/events');
      } catch (err) {
        expect(err).toBeInstanceOf(HorizonHttpError);
        const httpErr = err as HorizonHttpError;
        expect(httpErr.status).toBe(404);
        expect(httpErr.retryAfterSeconds).toBeUndefined();
      }
    });

    it('rejects malformed Horizon page envelopes with HorizonPageValidationError', async () => {
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => Promise.resolve(null),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ _embedded: { records: 'bad-records' } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              _embedded: { records: [] },
              _links: { next: { href: 123 } },
            }),
        });

      const client = new HorizonClient('https://horizon.stellar.org', 200, 5000, fetchMock);

      await expect(client.fetchPage('https://horizon.stellar.org/events')).rejects.toMatchObject({
        name: 'HorizonPageValidationError',
        field: 'root',
      });
      await expect(client.fetchPage('https://horizon.stellar.org/events')).rejects.toMatchObject({
        name: 'HorizonPageValidationError',
        field: '_embedded.records',
      });
      await expect(client.fetchPage('https://horizon.stellar.org/events')).rejects.toBeInstanceOf(
        HorizonPageValidationError
      );
    });
  });

  // ── parseContractEvent ───────────────────────────────────────────────────

  describe('parseContractEvent (unit)', () => {
    it('maps raw Horizon event fields to ParsedHorizonEvent shape', async () => {
      const { parseContractEvent } = await import('../src/parse');
      const raw = makeRawEvent();
      const parsed = parseContractEvent(raw);

      expect(parsed.contractId).toBe('CTEST_CONTRACT');
      expect(parsed.type).toBe('InvoiceSubmitted');
      expect(parsed.txHash).toBe('abc123');
      expect(parsed.ledger).toBe(1000);
      expect(parsed.pagingToken).toBe('1000-0');
    });

    it('handles missing optional fields gracefully', async () => {
      const { parseContractEvent } = await import('../src/parse');
      const raw: RawHorizonEvent = { type: 'Unknown' };
      const parsed = parseContractEvent(raw);

      expect(parsed.contractId).toBe('');
      expect(parsed.txHash).toBe('');
      expect(parsed.topics).toEqual([]);
      expect(parsed.value).toBeNull();
    });
  });
});
