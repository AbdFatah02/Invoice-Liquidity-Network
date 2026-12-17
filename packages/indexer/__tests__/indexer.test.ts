import { ILNEventIndexer } from '../src/indexer';
import { HorizonClient } from '../src/horizon-client';
import { TimeoutError } from '../src/errors';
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

    it('joins multiline SSE data fields across frame boundaries and skips comments/heartbeats', async () => {
      const event1 = makeRawEvent({ tx_hash: 'multi-1' });
      const event2 = makeRawEvent({ tx_hash: 'multi-2' });
      const json1 = JSON.stringify(event1);
      const mid1 = json1.indexOf(',') + 1;

      const ssePayload = [
        ': keepalive comment',
        'event: message',
        'retry: 3000',
        'data: "hello"',
        '',
        `data: ${json1.slice(0, mid1)}`,
        `data: ${json1.slice(mid1)}`,
        '',
        'data: {not-valid',
        'data: json}',
        '',
        `data: ${JSON.stringify(event2)}`,
        '',
      ].join('\n');

      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(ssePayload));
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

      await new Promise((resolve) => setTimeout(resolve, 50));
      sub.close();

      expect(received).toHaveLength(2);
      expect(received.map((e) => e.txHash)).toEqual(['multi-1', 'multi-2']);
    });

    it('flushes a complete final SSE data line at EOF without trailing newline and handles split chunks', async () => {
      const eofEvent = makeRawEvent({ tx_hash: 'eof-final' });
      const splitEvent = makeRawEvent({ tx_hash: 'split-1' });
      const splitJson = JSON.stringify(splitEvent);
      const splitAt = Math.floor(splitJson.length / 2);

      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${splitJson.slice(0, splitAt)}`));
          controller.enqueue(encoder.encode(`${splitJson.slice(splitAt)}\n\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(eofEvent)}`));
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

      await new Promise((resolve) => setTimeout(resolve, 50));
      sub.close();

      expect(received).toHaveLength(2);
      expect(received.map((e) => e.txHash)).toEqual(['split-1', 'eof-final']);
    });

    it('ignores incomplete invalid JSON at stream EOF', async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"tx_hash": "truncated'));
          controller.close();
        },
      });

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: stream,
      });

      const received: ParsedHorizonEvent[] = [];
      const errors: Error[] = [];
      const indexer = new ILNEventIndexer(CONTRACT_ID, {}, fetchMock);
      const sub = indexer.subscribe(
        (event) => {
          received.push(event);
        },
        (err) => errors.push(err),
      );

      await new Promise((resolve) => setTimeout(resolve, 50));
      sub.close();

      expect(received).toHaveLength(0);
      expect(errors).toHaveLength(0);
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
