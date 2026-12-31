import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './load.mjs';

const { claimSimpleFinSetupToken } = await load('src/server/providers/simplefin.ts');

// Literal reserved addresses are rejected before any network access, so these
// never reach the DNS lookup or the HTTP layer (load.mjs disables real fetches).
const blockedHosts = [
  '192.0.2.1', // TEST-NET-1 documentation range
  '198.51.100.1', // TEST-NET-2
  '203.0.113.1', // TEST-NET-3
  '192.31.196.1', // ARIN anycast
  '192.52.193.1', // AMT anycast
  '192.88.99.1', // 6to4 relay anycast
  '192.175.48.1', // AS112
  '[2001:2::1]', // benchmarking
  '[2001:10::1]', // ORCHID
  '[2001:20::1]', // ORCHIDv2
  '[3fff::1]', // DART
  '[5f00::1]', // SRv6 SID
  '[64:ff9b::192.0.2.1]', // NAT64 embedding of a documentation address
];

test('SimpleFIN claim URLs pointing at documentation or experimental addresses are rejected', async () => {
  for (const host of blockedHosts) {
    await assert.rejects(
      claimSimpleFinSetupToken(`https://user:pass@${host}/access`),
      /local or private|private network/,
      host,
    );
  }
});
