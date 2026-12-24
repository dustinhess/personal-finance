import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { load } from './load.mjs';

const { writeMacKeychain } = await load('src/server/crypto.ts');

// Uses a throwaway Keychain service so the real master key item is never read, changed or deleted.
test('writeMacKeychain stores the key in the same hex format without overwriting', { skip: process.platform !== 'darwin' }, t => {
  const service = `pf-test-${crypto.randomBytes(6).toString('hex')}`;
  const account = 'throwaway';
  const key = crypto.randomBytes(32).toString('hex');
  t.after(() => {
    try {
      execFileSync('security', ['delete-generic-password', '-s', service, '-a', account], { stdio: 'ignore' });
    } catch {
      // Item was never created.
    }
  });
  if (!writeMacKeychain(key, service, account)) {
    t.skip('login Keychain is not writable here');
    return;
  }
  const stored = execFileSync('security', ['find-generic-password', '-s', service, '-a', account, '-w'])
    .toString('utf8')
    .trim();
  assert.equal(stored, key);
  assert.equal(writeMacKeychain(crypto.randomBytes(32).toString('hex'), service, account), false, 'an existing item is never overwritten');
  const again = execFileSync('security', ['find-generic-password', '-s', service, '-a', account, '-w'])
    .toString('utf8')
    .trim();
  assert.equal(again, key);
});
