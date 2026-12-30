// Evaluate an unfiltered Trivy JSON report so accepted findings stay visible.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const expires = '2027-01-29';
const exceptions = new Map([
  // Only unprivileged backup tools use ACLs. No privileged ACL operations.
  ['CVE-2026-54369', ['libacl1', '2.3.2-2+b1']],
  // The runtime omits the affected yi_US locale and conversion modules.
  ['CVE-2026-146838', ['libc6', '2.41-12+deb13u6']],
]);

export function checkImage(report, now = Date.now(), log = console.log) {
  if (report.Metadata?.OS?.Family !== 'debian' || !report.Metadata.OS.Name.startsWith('13.')
      || !report.Results.some(r => r.Class === 'os-pkgs' && r.Type === 'debian')) {
    throw new Error('Expected a Debian 13 OS package scan');
  }
  let blocked = 0;
  for (const result of report.Results) {
    for (const v of result.Vulnerabilities ?? []) {
      if (v.Severity !== 'HIGH' && v.Severity !== 'CRITICAL') continue;
      const allowed = exceptions.get(v.VulnerabilityID);
      const accepted = result.Class === 'os-pkgs' && result.Type === 'debian'
        && v.Severity === 'HIGH' && !v.FixedVersion && now < Date.parse(expires)
        && allowed && allowed[0] === v.PkgName && allowed[1] === v.InstalledVersion;
      const outcome = accepted ? `exception expires ${expires} UTC` : 'BLOCKED';
      log(`${v.Severity} ${v.VulnerabilityID} ${v.PkgName} ${v.InstalledVersion} (${outcome})`);
      if (!accepted) blocked++;
    }
  }
  return blocked;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (checkImage(report)) process.exitCode = 1;
}
