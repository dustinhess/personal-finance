import assert from 'node:assert/strict';
import test from 'node:test';
import { load } from './load.mjs';

const { fetchLiveQuotes } = await load('src/server/providers/quotes.ts');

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
