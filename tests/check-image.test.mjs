import assert from 'node:assert/strict';
import test from 'node:test';
import { checkImage } from '../scripts/check-image.mjs';

const acl = { Severity: 'HIGH', VulnerabilityID: 'CVE-2026-54369', PkgName: 'libacl1', InstalledVersion: '2.3.2-2+b1' };
const libc = { Severity: 'HIGH', VulnerabilityID: 'CVE-2026-146838', PkgName: 'libc6', InstalledVersion: '2.41-12+deb13u6' };
const report = (...findings) => ({
  Metadata: { OS: { Family: 'debian', Name: '13.8' } },
  Results: [{ Class: 'os-pkgs', Type: 'debian', Vulnerabilities: findings }],
});

test('image exceptions remain visible and expire at midnight UTC', () => {
  const lines = [];
  const cutoff = Date.parse('2027-01-29T00:00:00Z');
  assert.equal(checkImage(report(acl, libc), cutoff - 1, line => lines.push(line)), 0);
  assert.match(lines[0], /CVE-2026-54369.*exception expires 2027-01-29/);
  assert.match(lines[1], /CVE-2026-146838.*exception expires 2027-01-29/);
  assert.equal(checkImage(report(acl, libc), cutoff, () => {}), 2);
});

test('image checks reject changed versions, fixes, critical findings and missing OS scans', () => {
  const check = data => checkImage(data, Date.parse('2026-12-30'), () => {});
  for (const change of [{ InstalledVersion: 'other' }, { PkgName: 'other' }, { FixedVersion: 'next' },
    { Severity: 'CRITICAL' }, { VulnerabilityID: 'another-advisory' }]) {
    assert.equal(check(report({ ...acl, ...change })), 1);
  }
  const other = report(acl);
  other.Results.unshift({ Class: 'lang-pkgs', Type: 'node-pkg', Vulnerabilities: [acl] });
  assert.equal(check(other), 1);
  assert.throws(() => check({ ...report(), Results: [] }), /OS package scan/);
});
