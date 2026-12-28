import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { fetchHistoricalPrices, fetchLiveQuotes } = await load('src/server/providers/quotes.ts');

const chart = (meta, close) => ({
  chart: { result: [{ meta: { currency: 'USD', ...meta }, indicators: { quote: [{ close }] } }] },
});

test('live quote day change compares with the previous session, not the start of the 5-day range', async t => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(chart({ regularMarketPrice: 102, chartPreviousClose: 90 }, [95, 98, 100, 101, 102])));
  const quote = (await fetchLiveQuotes(['VTI'])).get('VTI');
  assert.equal(quote.previousClose, 101);
  assert.equal(quote.dayChange, 1);
  assert.equal(quote.dayChangePct, 0.99);
});

test('live quote ignores empty bars and has no day change without a prior session', async t => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(chart({ regularMarketPrice: 50, chartPreviousClose: 40 }, [null, 50])));
  const quote = (await fetchLiveQuotes(['VTI'])).get('VTI');
  assert.equal(quote.previousClose, null);
  assert.equal(quote.dayChange, null);
  assert.equal(quote.dayChangePct, null);
});

test('only confirmed missing history gets a cooldown, including after trying the fallback host', async t => {
  const misses = [];
  const options = { onNoData: symbol => misses.push(symbol) };
  t.mock.method(globalThis, 'fetch', async input => {
    const { hostname, pathname } = new URL(input);
    const symbol = pathname.split('/').pop();
    if (symbol === 'EMPTY') return Response.json({ chart: { result: [] } });
    if (symbol === 'BUSY') return new Response('', { status: 429 });
    if (symbol === 'BROKEN') return Response.json({});
    if (symbol === 'OFFLINE') throw new Error('timeout');
    if (symbol === 'MIXED' && hostname.startsWith('query2')) return new Response('', { status: 503 });
    if (symbol === 'FOUND' && hostname.startsWith('query2')) {
      const data = chart({}, [25]);
      data.chart.result[0].timestamp = [1700000000];
      return Response.json(data);
    }
    return new Response('', { status: 404 });
  });
  const results = await fetchHistoricalPrices(['NONE', 'EMPTY', 'BUSY', 'BROKEN', 'OFFLINE', 'MIXED', 'FOUND'], options);
  await fetchHistoricalPrices(['SKIPPED'], { ...options, deadlineMs: 0 });
  assert.deepEqual([...results.keys()], ['FOUND']);
  assert.deepEqual(misses.sort(), ['EMPTY', 'NONE']);
});
