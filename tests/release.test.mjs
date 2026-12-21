/**
 * Unit tests for `scripts/release.mjs`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  formatDatePrefix,
  isValidDatePrefix,
  nextReleaseVersion,
  parseArgs,
  updateVersionFiles,
} from '../scripts/release.mjs';

test('formatDatePrefix zero-pads month and day', () => {
  assert.equal(formatDatePrefix(new Date(2026, 0, 5)), '2026.01.05');
  assert.equal(formatDatePrefix(new Date(2026, 11, 18)), '2026.12.18');
});

test('isValidDatePrefix validates format and calendar dates', () => {
  assert.equal(isValidDatePrefix('2026.12.18'), true);
  assert.equal(isValidDatePrefix('2026.02.29'), false);
  assert.equal(isValidDatePrefix('2026.13.01'), false);
  assert.equal(isValidDatePrefix('2026-12-18'), false);
});

test('nextReleaseVersion increments daily sequence numerically past .9', () => {
  assert.equal(nextReleaseVersion([], '2026.12.18'), '2026.12.18.1');
  assert.equal(nextReleaseVersion(['2026.12.17.5', 'v1.0.0'], '2026.12.18'), '2026.12.18.1');
  assert.equal(nextReleaseVersion(['2026.12.18.1'], '2026.12.18'), '2026.12.18.2');

  const burstTags = Array.from({ length: 20 }, (_, i) => `2026.12.18.${i + 1}`);
  burstTags.push('2026.12.18.0', '2026.12.18.beta');
  assert.equal(nextReleaseVersion(burstTags, '2026.12.18'), '2026.12.18.21');
});

test('parseArgs parses flags and rejects invalid options', () => {
  const parsed = parseArgs(['-n', '--date', '2026.12.18', '--no-push', '--no-github', '--skip-tests', '--title', 'My Title', '--notes', 'Notes']);
  assert.deepEqual(parsed, {
    dryRun: true,
    date: '2026.12.18',
    skipTests: true,
    noPush: true,
    noGithub: true,
    title: 'My Title',
    notes: 'Notes',
    help: false,
  });

  assert.throws(() => parseArgs(['--date', '2026-12-18']), /Invalid --date/);
  assert.throws(() => parseArgs(['--unknown-flag']), /Unknown option/);
});

test('updateVersionFiles updates package.json, plugin.json, src/version.ts, and package-lock.json', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-release-files-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'package.json'), '{\n  "name": "test",\n  "version": "1.1.0"\n}\n');
  fs.writeFileSync(path.join(tmpDir, 'plugin.json'), '{\n  "name": "test",\n  "version": "1.1.0"\n}\n');
  fs.writeFileSync(path.join(tmpDir, 'src/version.ts'), "export const APP_VERSION = '1.1.0';\n");
  fs.writeFileSync(
    path.join(tmpDir, 'package-lock.json'),
    JSON.stringify({ name: 'test', version: '1.1.0', packages: { '': { name: 'test', version: '1.1.0' } } }, null, 2) + '\n',
  );

  const updated = updateVersionFiles(tmpDir, '2026.12.18.12');
  assert.deepEqual(updated, ['package.json', 'plugin.json', 'src/version.ts', 'package-lock.json']);

  assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).version, '2026.12.18.12');
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'plugin.json'), 'utf8')).version, '2026.12.18.12');
  assert.equal(fs.readFileSync(path.join(tmpDir, 'src/version.ts'), 'utf8'), "export const APP_VERSION = '2026.12.18.12';\n");
  const lock = JSON.parse(fs.readFileSync(path.join(tmpDir, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, '2026.12.18.12');
  assert.equal(lock.packages[''].version, '2026.12.18.12');
});

test('release CLI --dry-run predicts next version without modifying repo', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-release-cli-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'package.json'), '{\n  "name": "test",\n  "version": "1.1.0"\n}\n');
  fs.writeFileSync(path.join(tmpDir, 'plugin.json'), '{\n  "name": "test",\n  "version": "1.1.0"\n}\n');
  fs.writeFileSync(path.join(tmpDir, 'src/version.ts'), "export const APP_VERSION = '1.1.0';\n");

  execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });
  for (let i = 1; i <= 11; i += 1) {
    execFileSync('git', ['tag', `2026.12.18.${i}`], { cwd: tmpDir, stdio: 'ignore' });
  }

  const scriptPath = path.resolve('scripts/release.mjs');
  const output = execFileSync('node', [scriptPath, '--dry-run', '--date', '2026.12.18'], {
    cwd: tmpDir,
    encoding: 'utf8',
  });

  assert.match(output, /Dry run: 1\.1\.0 -> 2026\.12\.18\.12/);
  const skippedSuite = execFileSync('node', [scriptPath, '--dry-run', '--skip-tests', '--date', '2026.12.18'], {
    cwd: tmpDir,
    encoding: 'utf8',
  });
  assert.match(skippedSuite, /node --test tests\/mcp-startup\.test\.mjs/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).version, '1.1.0');
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: tmpDir, encoding: 'utf8' }), '');
});

test('a failing test run restores the version files and leaves the tree clean', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-release-fail-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'package.json'),
    JSON.stringify({
      name: 'test',
      version: '1.1.0',
      scripts: { test: 'node -e "process.exit(1)"', build: 'node -e ""' },
    }) + '\n',
  );
  fs.writeFileSync(path.join(tmpDir, 'plugin.json'), '{\n  "name": "test",\n  "version": "1.1.0"\n}\n');
  fs.writeFileSync(path.join(tmpDir, 'src/version.ts'), "export const APP_VERSION = '1.1.0';\n");
  fs.mkdirSync(path.join(tmpDir, 'tests'));
  fs.writeFileSync(path.join(tmpDir, 'tests/mcp-startup.test.mjs'), "throw new Error('MCP failed to start');\n");
  const git = (...args) => execFileSync('git', args, { cwd: tmpDir, stdio: 'ignore' });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  git('add', '.');
  git('commit', '-m', 'init');

  const scriptPath = path.resolve('scripts/release.mjs');
  assert.throws(() =>
    execFileSync('node', [scriptPath, '--no-push', '--no-github', '--date', '2026.12.18'], { cwd: tmpDir, stdio: 'ignore' }),
  );
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: tmpDir, encoding: 'utf8' }), '');
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')).version, '1.1.0');

  // The release starts its own test runner, independently of this parent test.
  const releaseEnv = { ...process.env };
  delete releaseEnv.NODE_TEST_CONTEXT;
  assert.throws(() =>
    execFileSync('node', [scriptPath, '--no-push', '--skip-tests', '--date', '2026.12.18'], {
      cwd: tmpDir, env: releaseEnv, stdio: 'pipe',
    }),
    (err) => {
      assert.match(err.stdout.toString(), /MCP failed to start/);
      assert.match(err.stderr.toString(), /Release failed: .*mcp-startup\.test\.mjs/);
      return true;
    },
  );
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: tmpDir, encoding: 'utf8' }), '');
  assert.equal(execFileSync('git', ['tag', '--list'], { cwd: tmpDir, encoding: 'utf8' }), '');

  // An invalid version declaration fails after the JSON files have been written.
  fs.writeFileSync(path.join(tmpDir, 'src/version.ts'), '// Missing version constant\n');
  git('add', 'src/version.ts');
  git('commit', '-m', 'Malformed fixture version');
  assert.throws(() =>
    execFileSync('node', [scriptPath, '--no-push', '--date', '2026.12.18'], { cwd: tmpDir, stdio: 'ignore' }),
  );
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: tmpDir, encoding: 'utf8' }), '');
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'plugin.json'), 'utf8')).version, '1.1.0');
});
