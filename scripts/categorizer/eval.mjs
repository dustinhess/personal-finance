#!/usr/bin/env node
// Measures the built-in transaction categorizer against a labeled corpus.
// Usage: node scripts/categorizer/eval.mjs [--verbose]
// Transpiles the categorizer, importer and pdfStatement sources in src/server/providers with the repo's TypeScript into a
// temp dir (no esbuild needed), then scores corpus.tsv and the demo data's own labels.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const require = createRequire(import.meta.url);
const ts = require(path.join(root, 'node_modules/typescript'));
const verbose = process.argv.includes('--verbose');

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-cat-eval-'));
fs.writeFileSync(path.join(out, 'package.json'), '{"type":"module"}');
for (const name of ['importer.ts', 'categorizer.ts', 'pdfStatement.ts']) {
  const src = path.join(root, 'src/server/providers', name);
  if (!fs.existsSync(src)) continue;
  const js = ts.transpileModule(fs.readFileSync(src, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  fs.writeFileSync(path.join(out, name.replace(/\.ts$/, '.js')), js);
}
const { categorizeMerchant } = await import(pathToFileURL(path.join(out, 'importer.js')).href);

function score(label, cases) {
  let ok = 0;
  let other = 0;
  const misses = [];
  const perCat = new Map();
  for (const c of cases) {
    const got = categorizeMerchant(c.text, c.amount, c.accountType);
    const s = perCat.get(c.expected) ?? { n: 0, ok: 0 };
    s.n++;
    if (got === c.expected) {
      ok++;
      s.ok++;
    } else misses.push(`  expected ${c.expected.padEnd(16)} got ${got.padEnd(16)} ${c.text}`);
    if (got === 'Other') other++;
    perCat.set(c.expected, s);
  }
  const pct = (n) => `${((100 * n) / cases.length).toFixed(1)}%`;
  console.log(`\n${label}: ${ok}/${cases.length} correct (${pct(ok)}), ${other} landed in Other (${pct(other)})`);
  for (const [cat, s] of [...perCat].sort()) {
    console.log(`  ${cat.padEnd(18)} ${String(s.ok).padStart(3)}/${String(s.n).padEnd(3)}`);
  }
  if (verbose && misses.length) console.log(misses.join('\n'));
  return ok / cases.length;
}

const readTsv = (file) => fs
  .readFileSync(path.join(here, file), 'utf8')
  .split('\n')
  .filter((l) => l.trim() && !l.startsWith('#'))
  .map((l) => {
    const [expected, raw] = l.split('\t');
    const inflow = raw.startsWith('+ ');
    return { expected, text: inflow ? raw.slice(2) : raw, amount: inflow ? 100 : -25 };
  });
const corpus = readTsv('corpus.tsv');
const holdout = readTsv('holdout.tsv');

// Noisy variants: the same descriptions as they arrive through card rails and bank feeds.
const noise = [
  (t) => `POS DEBIT ${t}`,
  (t) => `DEBIT CARD PURCHASE ${t} 12/03`,
  (t) => `${t} SAN FRANCISCO CA`,
  (t) => `CHECKCARD 1203 ${t} XXXX1234`,
  (t) => t.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()),
];
const noisy = corpus
  .filter((c) => c.amount < 0 && !['Transfer', 'Income', 'Other', 'Housing', 'Loan Payment'].includes(c.expected))
  .flatMap((c, i) => [{ ...c, text: noise[i % noise.length](c.text) }]);

// Demo data labels (merchant + raw description, as the app categorizes them).
const demoSrc = fs.readFileSync(path.join(root, 'src/server/demo.ts'), 'utf8');
const demo = [];
// The app passes each row's account type (brokerage rows are Transfer unless dividends/interest),
// so the eval does too.
const demoAccountTypes = new Map(
  [...demoSrc.matchAll(/accountId: '([^']+)',[\s\S]*?type: '([^']+)'/g)].map((m) => [m[1], m[2]]),
);
for (const m of demoSrc.matchAll(/push\('([^']+)',\s*\w+\([^)]*\),\s*'([^']+)',\s*'([^']+)',\s*(-?\(?[\d.]+)[^,]*,\s*'([^']+)'/g)) {
  demo.push({ expected: m[5], text: `${m[2]} ${m[3]}`, amount: Number(m[4].replace('(', '')), accountType: demoAccountTypes.get(m[1]) });
}
for (const m of demoSrc.matchAll(/\[\d+,\s*'([^']+)',\s*(?:"([^"]+)"|'([^']+)'),\s*(-?[\d.]+),\s*'([^']+)'/g)) {
  const name = m[2] ?? m[3];
  demo.push({ expected: m[5], text: `${name} ${name.toUpperCase()}`, amount: Number(m[4]), accountType: demoAccountTypes.get(m[1]) });
}

const results = [score('Corpus', corpus), score('Held-out', holdout), score('Corpus with bank-feed noise', noisy), score('Demo data', demo)];
fs.rmSync(out, { recursive: true, force: true });
if (process.argv.includes('--min')) {
  const min = Number(process.argv[process.argv.indexOf('--min') + 1]);
  if (results.some((r) => r < min)) process.exit(1);
}
