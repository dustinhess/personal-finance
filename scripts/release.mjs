#!/usr/bin/env node

/**
 * Release automation for personal-finance.
 *
 * Uses calendar-based `YYYY.MM.DD.N` versions (local date + 1-based unpadded
 * daily sequence number) so bursting to 10-20+ releases per day works cleanly.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Date & Version Helpers
// ---------------------------------------------------------------------------

/** Formats a Date as local `YYYY.MM.DD`. */
export function formatDatePrefix(date = new Date()) {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}.${month}.${day}`;
}

/** Returns true if `value` is a valid `YYYY.MM.DD` calendar date string. */
export function isValidDatePrefix(value) {
  if (typeof value !== 'string' || !/^\d{4}\.\d{2}\.\d{2}$/.test(value)) {
    return false;
  }
  const [y, m, d] = value.split('.').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/**
 * Computes the next `YYYY.MM.DD.N` version given existing git tags and a date
 * prefix. Uses numeric max so `.10`+ always sorts after `.9`.
 */
export function nextReleaseVersion(existingTags, datePrefix) {
  if (!isValidDatePrefix(datePrefix)) throw new Error('Invalid release date');
  const prefix = `${datePrefix}.`;
  let maxSeq = 0;

  for (const tag of existingTags) {
    const name = String(tag).trim();
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(suffix)) continue;
    const seq = Number(suffix);
    if (seq > maxSeq) maxSeq = seq;
  }

  return `${datePrefix}.${maxSeq + 1}`;
}

// ---------------------------------------------------------------------------
// CLI Argument Parsing
// ---------------------------------------------------------------------------

/** Parses CLI flags for `scripts/release.mjs`. */
export function parseArgs(argv) {
  const opts = {
    dryRun: false,
    date: null,
    skipTests: false,
    noPush: false,
    noGithub: false,
    title: null,
    notes: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '-n') {
      opts.dryRun = true;
    } else if (arg === '--skip-tests') {
      opts.skipTests = true;
    } else if (arg === '--no-push') {
      opts.noPush = true;
    } else if (arg === '--no-github') {
      opts.noGithub = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--date') {
      const val = argv[++i];
      if (!val || !isValidDatePrefix(val)) {
        throw new Error(`Invalid --date value "${val ?? ''}". Expected YYYY.MM.DD.`);
      }
      opts.date = val;
    } else if (arg === '--title') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --title.');
      opts.title = val;
    } else if (arg === '--notes') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --notes.');
      opts.notes = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function usageText() {
  return [
    'Usage: npm run release -- [options]',
    '',
    'Options:',
    '  -n, --dry-run       Show next version, files, and commands without modifying anything',
    '  --date YYYY.MM.DD   Override local date prefix',
    '  --skip-tests        Build and run only the MCP startup and reload check',
    '  --no-push           Commit and tag locally without pushing or creating a GitHub release',
    '  --no-github         Push commit and tag without creating a GitHub release',
    '  --title <text>      Custom GitHub release title (defaults to version)',
    '  --notes <text>      Custom GitHub release notes (defaults to --generate-notes)',
    '  -h, --help          Show this help message',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Version File Updates
// ---------------------------------------------------------------------------

const VERSION_FILES = ['package.json', 'src/version.ts', 'package-lock.json'];
const BUILD_FILES = ['dist/app.html', 'dist/server.mjs'];

/**
 * Writes `version` into `package.json`, `src/version.ts`, and
 * `package-lock.json` (if present). Returns updated relative file paths.
 */
export function updateVersionFiles(rootDir, version) {
  const updated = [];

  for (const rel of ['package.json']) {
    const filePath = path.join(rootDir, rel);
    const json = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    json.version = version;
    fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
    updated.push(rel);
  }

  const versionTsPath = path.join(rootDir, 'src/version.ts');
  const versionTs = fs.readFileSync(versionTsPath, 'utf8');
  const nextVersionTs = versionTs.replace(
    /export const APP_VERSION = '[^']*';/,
    `export const APP_VERSION = '${version}';`,
  );
  if (nextVersionTs === versionTs && !versionTs.includes(`'${version}'`)) {
    throw new Error('Could not locate APP_VERSION in src/version.ts');
  }
  fs.writeFileSync(versionTsPath, nextVersionTs, 'utf8');
  updated.push('src/version.ts');

  const lockPath = path.join(rootDir, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lock.version = version;
    if (lock.packages && lock.packages['']) {
      lock.packages[''].version = version;
    }
    fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
    updated.push('package-lock.json');
  }

  return updated;
}

// ---------------------------------------------------------------------------
// Subprocess & Release Execution
// ---------------------------------------------------------------------------

function run(cmd, args, cwd, { capture = false } = {}) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
}

function getLocalTags(rootDir) {
  const out = run('git', ['tag', '-l'], rootDir, { capture: true });
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Executes the release workflow (or dry-run preview) in `rootDir`. */
export function runRelease(argv = process.argv.slice(2), { rootDir = process.cwd() } = {}) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(usageText());
    return { help: true };
  }

  const datePrefix = opts.date ?? formatDatePrefix();
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const currentVersion = pkg.version;
  const dirty = run('git', ['status', '--porcelain'], rootDir, { capture: true }).trim();

  if (opts.dryRun) {
    const tags = getLocalTags(rootDir);
    const nextVersion = nextReleaseVersion(tags, datePrefix);
    const ghArgs = ['release', 'create', nextVersion, '--title', opts.title ?? nextVersion];
    if (opts.notes) {
      ghArgs.push('--notes', opts.notes);
    } else {
      ghArgs.push('--generate-notes');
    }

    console.log(`Dry run: ${currentVersion} -> ${nextVersion}`);
    console.log(`Working tree: ${dirty ? 'dirty (must be clean for real release)' : 'clean'}`);
    console.log('Files that would be updated:');
    for (const rel of [...VERSION_FILES, ...BUILD_FILES]) {
      console.log(`  - ${rel}`);
    }
    console.log('Commands that would run:');
    console.log(`  - ${opts.skipTests ? 'npm run build' : 'npm test'}`);
    if (opts.skipTests) console.log('  - node --test tests/mcp-startup.test.mjs');
    console.log('  - git add -- package.json src/version.ts [package-lock.json] dist/app.html dist/server.mjs');
    console.log(`  - git commit -m "Release ${nextVersion}"`);
    console.log(`  - git tag -a ${nextVersion} -m "Release ${nextVersion}"`);
    if (!opts.noPush) {
      console.log('  - git push origin HEAD');
      console.log(`  - git push origin ${nextVersion}`);
      if (!opts.noGithub) {
        console.log(`  - gh ${ghArgs.join(' ')}`);
      }
    }
    return { dryRun: true, currentVersion, nextVersion };
  }

  // Preflight checks before modifying any files
  if (dirty) {
    throw new Error('Git working tree is not clean. Commit or stash changes before releasing.');
  }
  const branch = run('git', ['symbolic-ref', '--short', 'HEAD'], rootDir, { capture: true }).trim();
  if (!branch) {
    throw new Error('HEAD is detached. Checkout a branch before releasing.');
  }
  if (!opts.noPush) {
    run('git', ['fetch', '--tags', 'origin'], rootDir);
    if (!opts.noGithub) {
      run('gh', ['auth', 'status'], rootDir);
    }
  }

  const nextVersion = nextReleaseVersion(getLocalTags(rootDir), datePrefix);
  const trackedFiles = run('git', ['ls-files', '-z', '--', ...VERSION_FILES, ...BUILD_FILES], rootDir, { capture: true })
    .split('\0').filter(Boolean);
  let updatedFiles;

  try {
    updatedFiles = updateVersionFiles(rootDir, nextVersion);
    run('npm', ['run', opts.skipTests ? 'build' : 'test'], rootDir);
    if (opts.skipTests) {
      run(process.execPath, ['--test', 'tests/mcp-startup.test.mjs'], rootDir);
    }
  } catch (err) {
    // The tree was clean before the version bump. An untracked build output must not
    // cause Git to reject the entire restore, and the version bump itself may fail.
    try {
      if (trackedFiles.length > 0) run('git', ['checkout', '--', ...trackedFiles], rootDir);
    } catch {
      // Best effort: surface the original failure below.
    }
    throw err;
  }

  const stageFiles = [...updatedFiles, ...BUILD_FILES].filter((rel) =>
    fs.existsSync(path.join(rootDir, rel)),
  );
  run('git', ['add', '--', ...stageFiles], rootDir);
  run('git', ['commit', '-m', `Release ${nextVersion}`], rootDir);
  run('git', ['tag', '-a', nextVersion, '-m', `Release ${nextVersion}`], rootDir);

  if (!opts.noPush) {
    run('git', ['push', 'origin', 'HEAD'], rootDir);
    run('git', ['push', 'origin', nextVersion], rootDir);
    if (!opts.noGithub) {
      const ghArgs = ['release', 'create', nextVersion, '--title', opts.title ?? nextVersion];
      if (opts.notes) {
        ghArgs.push('--notes', opts.notes);
      } else {
        ghArgs.push('--generate-notes');
      }
      run('gh', ghArgs, rootDir);
    }
  }

  console.log(`Released ${nextVersion}`);
  return { dryRun: false, currentVersion, nextVersion };
}

// Run CLI only when executed directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    runRelease();
  } catch (err) {
    console.error(`Release failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
