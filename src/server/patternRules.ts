/**
 * Pattern-based categorization rules.
 *
 * Unlike `merchant_category_rules` (exact merchant-name match), a pattern rule can match on
 * description text (contains or regex), an amount range, flow direction and account, and can
 * set a category, add tags, exclude from spending, and set a display name.
 *
 * Precedence:
 *  - Rules are evaluated in `position` order. For category and display name the first matching
 *    rule that sets the field wins. Tags from every matching rule are added. Any matching rule
 *    with `setExclude` excludes the transaction.
 *  - Categories with `category_overridden = 1` (set by hand, by an exact merchant rule, or from a
 *    CSV Category column) are never changed, and neither is their exclude flag. Tags and display
 *    names still apply to them.
 *  - Rule effects are tracked per transaction (`rule_category_id`, `rule_tags`, `rule_excluded`)
 *    so editing or deleting a rule and re-applying cleanly reverts what the rule had done, while
 *    leaving anything the user set themselves.
 */

import type { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { categorizeMerchant } from './providers/importer.js';

export type PatternMatchMode = 'contains' | 'regex';
export type PatternDirection = 'any' | 'outflow' | 'inflow';

export interface PatternRule {
  ruleId: string;
  position: number;
  enabled: boolean;
  name: string | null;
  /** Text matched against "merchant name + description", case-insensitive. Null = any. */
  matchText: string | null;
  matchMode: PatternMatchMode;
  /** Inclusive bounds on the absolute amount. Null = unbounded. */
  minAmount: number | null;
  maxAmount: number | null;
  direction: PatternDirection;
  accountId: string | null;
  setCategory: string | null;
  addTags: string[];
  setExclude: boolean;
  setDisplayName: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PatternRuleInput = Omit<PatternRule, 'ruleId' | 'position' | 'createdAt' | 'updatedAt'> & {
  ruleId?: string;
};

export interface RuleChange {
  transactionId: string;
  date: string;
  merchantName: string;
  name: string;
  amount: number;
  before: { category: string; tags: string[]; excluded: boolean; displayName: string | null };
  after: { category: string; tags: string[]; excluded: boolean; displayName: string | null };
}

export interface RulePreview {
  scanned: number;
  changed: number;
  categoryChanges: number;
  tagChanges: number;
  excludeChanges: number;
  displayNameChanges: number;
  /** Matches per rule id (all transactions the rule's conditions match, changed or not). */
  matchCounts: Record<string, number>;
  samples: RuleChange[];
}

interface CompiledRule {
  rule: PatternRule;
  test: (text: string) => boolean;
  tooSlow?: () => boolean;
}

interface TxnRow {
  transaction_id: string;
  date: string;
  name: string;
  merchant_name: string;
  amount: number;
  account_id: string;
  account_type: string | null;
  category: string;
  category_overridden: number;
  exclude_from_spending: number;
  tags: string | null;
  display_name: string | null;
  rule_category_id: string | null;
  rule_tags: string | null;
  rule_excluded: number;
  is_demo: number;
}

const MAX_TAGS = 12;
const MAX_REGEX_LENGTH = 300;
const MAX_UNBOUNDED_REPEATS = 3;
const TOO_MANY_REPEATS = 'more than 3 unbounded repeats (*, + or {n,}) can hang on long text';
/** Regex rules only see this much of a transaction's text, bounding polynomial backtracking. */
const MAX_REGEX_INPUT = 512;
/** One match running this long is interrupted, and the rule stops matching. */
const REGEX_TIMEOUT_MS = 250;
/** Matches slower than REGEX_SLOW_MS count towards a total; past REGEX_SLOW_BUDGET_MS the rule stops. */
const REGEX_SLOW_MS = 5;
const REGEX_SLOW_BUDGET_MS = 1000;

const regexSandbox = vm.createContext(Object.create(null)) as { re?: RegExp; text?: string };
const regexScript = new vm.Script('re.test(text)');

/**
 * A matcher that cannot hang the server. The static check below cannot catch every slow pattern
 * (e.g. many optional or bounded repeats, or chained alternations), so matching is time-limited.
 * A pattern with no group and at most one repeat is cheap on capped input and runs directly.
 */
function timedRegex(re: RegExp): { test: (s: string) => boolean; tooSlow: () => boolean } {
  const simple = !re.source.includes('(') && (re.source.match(/[*+?{]/g)?.length ?? 0) <= 1;
  let slowMs = 0;
  const tooSlow = () => slowMs >= REGEX_SLOW_BUDGET_MS;
  const test = (s: string) => {
    if (simple) return re.test(s);
    if (tooSlow()) return false;
    regexSandbox.re = re;
    regexSandbox.text = s;
    const start = performance.now();
    try {
      const matched = regexScript.runInContext(regexSandbox as vm.Context, { timeout: REGEX_TIMEOUT_MS }) as boolean;
      const ms = performance.now() - start;
      if (ms > REGEX_SLOW_MS) slowMs += ms;
      return matched;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw err;
      slowMs = REGEX_SLOW_BUDGET_MS;
      console.warn('[personal-finance] A regex category rule was too slow and is being skipped. Edit or delete it.');
      return false;
    }
  };
  return { test, tooSlow };
}

/**
 * Returns why a regex could backtrack catastrophically (ReDoS), or null if it looks safe.
 * Bank descriptions are attacker-controlled text and rules run synchronously on every sync
 * and at startup, so one bad pattern could hang the server on every launch. Conservative:
 * rejects backreferences and any repeated group that itself contains a quantifier or an
 * alternation, e.g. (a+)+, (\w*x)*, (a|ab)+.
 */
export function unsafeRegexReason(pattern: string): string | null {
  type Frame = { hasQuant: boolean; hasAlt: boolean };
  // Many back-to-back unbounded repeats (\d*\d*\d*...) backtrack polynomially, n^k on text of n characters.
  let unbounded = 0;
  const countUnbounded = (i: number, len: number) => {
    const t = pattern.slice(i, i + len);
    if (/^[*+]/.test(t) || /^\{\d+,\}/.test(t)) unbounded++;
  };
  const stack: Frame[] = [{ hasQuant: false, hasAlt: false }];
  // Reads a quantifier at i; returns its length and whether it repeats (more than once).
  const readQuant = (i: number): { len: number; repeats: boolean } | null => {
    const ch = pattern[i];
    let len = 0;
    let repeats = false;
    if (ch === '*' || ch === '+') {
      len = 1;
      repeats = true;
    } else if (ch === '?') {
      len = 1;
    } else if (ch === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (!m) return null;
      len = m[0].length;
      repeats = m[2] !== undefined ? m[3] === '' || Number(m[3]) > 1 : Number(m[1]) > 1;
    } else {
      return null;
    }
    if (pattern[i + len] === '?') len++; // lazy
    return { len, repeats };
  };
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    const top = stack[stack.length - 1];
    if (ch === '\\') {
      const next = pattern[i + 1] ?? '';
      if (/[1-9]/.test(next) || (next === 'k' && pattern[i + 2] === '<')) return 'backreferences are not allowed';
      i += 2;
    } else if (ch === '[') {
      let j = i + 1;
      if (pattern[j] === '^') j++;
      if (pattern[j] === ']') j++;
      while (j < pattern.length && pattern[j] !== ']') j += pattern[j] === '\\' ? 2 : 1;
      i = j + 1;
    } else if (ch === '(') {
      stack.push({ hasQuant: false, hasAlt: false });
      i++;
      if (pattern[i] === '?') {
        const m = /^\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>)/.exec(pattern.slice(i));
        i += m ? m[0].length : 1;
      }
      continue;
    } else if (ch === ')') {
      if (stack.length === 1) return null; // unbalanced; RegExp() reports it
      const group = stack.pop() as Frame;
      const parent = stack[stack.length - 1];
      i++;
      const q = readQuant(i);
      if (q?.repeats && (group.hasQuant || group.hasAlt)) {
        return 'a repeated group contains another repeat or an alternation (e.g. (a+)+ or (a|b)*), which can hang on long text';
      }
      if (group.hasQuant || q) parent.hasQuant = true;
      if (group.hasAlt) parent.hasAlt = true;
      if (q) {
        countUnbounded(i, q.len);
        i += q.len;
      }
      if (unbounded > MAX_UNBOUNDED_REPEATS) return TOO_MANY_REPEATS;
      continue;
    } else if (ch === '|') {
      top.hasAlt = true;
      i++;
      continue;
    } else {
      i++;
    }
    // After an atom: an optional quantifier.
    const q = readQuant(i);
    if (q) {
      top.hasQuant = true;
      countUnbounded(i, q.len);
      i += q.len;
      if (unbounded > MAX_UNBOUNDED_REPEATS) return TOO_MANY_REPEATS;
    }
  }
  return null;
}

export function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/^#+/, '');
}

function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function sameTags(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sb = new Set(b);
  return a.every((t) => sb.has(t));
}

/** Throws a user-facing error when the rule is invalid. */
export function validatePatternRule(input: PatternRuleInput): void {
  const text = input.matchText?.trim() ?? '';
  if (input.matchMode === 'regex' && text) {
    if (text.length > MAX_REGEX_LENGTH) throw new Error('Regex is too long.');
    try {
      new RegExp(text, 'i');
    } catch (err) {
      throw new Error(`Invalid regex: ${(err as Error).message}`);
    }
    const unsafe = unsafeRegexReason(text);
    if (unsafe) throw new Error(`Regex rejected: ${unsafe}. Simplify it, e.g. use [ab]+ instead of (a|b)+.`);
  }
  if (input.minAmount != null && input.maxAmount != null && input.minAmount > input.maxAmount) {
    throw new Error('Min amount is larger than max amount.');
  }
  const hasCondition =
    !!text || input.minAmount != null || input.maxAmount != null || input.direction !== 'any' || !!input.accountId;
  if (!hasCondition) throw new Error('Add at least one condition (text, amount, direction or account).');
  const hasAction =
    !!input.setCategory?.trim() ||
    input.addTags.some((t) => normalizeTag(t)) ||
    input.setExclude ||
    !!input.setDisplayName?.trim();
  if (!hasAction) throw new Error('Choose at least one action (category, tags, exclude or display name).');
}

function compile(rule: PatternRule): CompiledRule {
  const text = rule.matchText?.trim() ?? '';
  if (!text) return { rule, test: () => true };
  if (rule.matchMode === 'regex') {
    let re: RegExp | null = null;
    // Rules saved before the ReDoS check existed are re-checked here, so an unsafe stored
    // pattern is disabled (never matches) instead of hanging startup re-application.
    if (!unsafeRegexReason(text)) {
      try {
        re = new RegExp(text, 'i');
      } catch {
        re = null;
      }
    }
    if (!re) return { rule, test: () => false };
    const timed = timedRegex(re);
    return { rule, test: (s) => timed.test(s.slice(0, MAX_REGEX_INPUT)), tooSlow: timed.tooSlow };
  }
  const needle = text.toLowerCase();
  return { rule, test: (s) => s.toLowerCase().includes(needle) };
}

function ruleMatches(c: CompiledRule, row: TxnRow, text: string): boolean {
  const r = c.rule;
  if (r.accountId && r.accountId !== row.account_id) return false;
  if (r.direction === 'outflow' && !(row.amount < 0)) return false;
  if (r.direction === 'inflow' && !(row.amount > 0)) return false;
  const abs = Math.abs(row.amount);
  if (r.minAmount != null && abs < r.minAmount - 0.0001) return false;
  if (r.maxAmount != null && abs > r.maxAmount + 0.0001) return false;
  return c.test(text);
}

function matchText(row: { merchant_name: string; name: string }): string {
  return [row.merchant_name, row.name].filter(Boolean).join(' ');
}

const TXN_SELECT = `
  SELECT t.transaction_id, t.date, t.name, t.merchant_name, t.amount, t.account_id,
         a.type AS account_type, t.category, t.category_overridden, t.exclude_from_spending,
         t.tags, t.display_name, t.rule_category_id, t.rule_tags, t.rule_excluded, t.is_demo
  FROM transactions t
  LEFT JOIN accounts a ON a.account_id = t.account_id`;

export class PatternRuleService {
  private cache = new Map<number, CompiledRule[]>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly runInTransaction: <T>(fn: () => T) => T,
    private readonly isDeletedCategory: (category: string, isDemo: number) => boolean,
  ) {}

  public listRules(isDemo: number): PatternRule[] {
    const rows = this.db
      .prepare('SELECT * FROM pattern_category_rules WHERE is_demo = ? ORDER BY position ASC, created_at ASC')
      .all(isDemo) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ruleId: String(r.rule_id),
      position: Number(r.position),
      enabled: Number(r.enabled) === 1,
      name: (r.name as string | null) ?? null,
      matchText: (r.match_text as string | null) ?? null,
      matchMode: r.match_mode === 'regex' ? 'regex' : 'contains',
      minAmount: r.min_amount == null ? null : Number(r.min_amount),
      maxAmount: r.max_amount == null ? null : Number(r.max_amount),
      direction: r.direction === 'outflow' || r.direction === 'inflow' ? r.direction : 'any',
      accountId: (r.account_id as string | null) ?? null,
      setCategory: (r.set_category as string | null) ?? null,
      addTags: parseTags((r.add_tags as string | null) ?? null),
      setExclude: Number(r.set_exclude) === 1,
      setDisplayName: (r.set_display_name as string | null) ?? null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  private compiled(isDemo: number): CompiledRule[] {
    let list = this.cache.get(isDemo);
    if (!list) {
      list = this.listRules(isDemo).filter((r) => r.enabled).map(compile);
      this.cache.set(isDemo, list);
    }
    return list;
  }

  public saveRule(isDemo: number, input: PatternRuleInput): PatternRule {
    validatePatternRule(input);
    const now = new Date().toISOString();
    const tags = [...new Set(input.addTags.map(normalizeTag).filter(Boolean))].slice(0, MAX_TAGS);
    const values = [
      input.enabled ? 1 : 0,
      input.name?.trim() || null,
      input.matchText?.trim() || null,
      input.matchMode === 'regex' ? 'regex' : 'contains',
      input.minAmount ?? null,
      input.maxAmount ?? null,
      input.direction,
      input.accountId || null,
      input.setCategory?.trim() || null,
      tags.length > 0 ? JSON.stringify(tags) : null,
      input.setExclude ? 1 : 0,
      input.setDisplayName?.trim() || null,
    ] as const;
    let ruleId = input.ruleId;
    const existing = ruleId
      ? this.db.prepare('SELECT 1 FROM pattern_category_rules WHERE rule_id = ? AND is_demo = ?').get(ruleId, isDemo)
      : undefined;
    if (ruleId && existing) {
      this.db
        .prepare(
          `UPDATE pattern_category_rules SET enabled = ?, name = ?, match_text = ?, match_mode = ?,
             min_amount = ?, max_amount = ?, direction = ?, account_id = ?, set_category = ?,
             add_tags = ?, set_exclude = ?, set_display_name = ?, updated_at = ?
           WHERE rule_id = ? AND is_demo = ?`,
        )
        .run(...values, now, ruleId, isDemo);
    } else {
      ruleId = `prl_${crypto.randomUUID().slice(0, 12)}`;
      const maxPos = this.db
        .prepare('SELECT COALESCE(MAX(position), -1) AS p FROM pattern_category_rules WHERE is_demo = ?')
        .get(isDemo) as { p: number };
      this.db
        .prepare(
          `INSERT INTO pattern_category_rules (
             rule_id, is_demo, position, enabled, name, match_text, match_mode, min_amount, max_amount,
             direction, account_id, set_category, add_tags, set_exclude, set_display_name, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ruleId, isDemo, maxPos.p + 1, ...values, now, now);
    }
    this.cache.delete(isDemo);
    return this.listRules(isDemo).find((r) => r.ruleId === ruleId)!;
  }

  public reassignCategory(isDemo: number, category: string, replacement: string, now: string): void {
    this.db.prepare(
      'UPDATE pattern_category_rules SET set_category = ?, updated_at = ? WHERE is_demo = ? AND set_category = ?',
    ).run(replacement, now, isDemo, category);
    this.cache.delete(isDemo);
  }

  public deleteRule(isDemo: number, ruleId: string): void {
    this.db.prepare('DELETE FROM pattern_category_rules WHERE rule_id = ? AND is_demo = ?').run(ruleId, isDemo);
    this.cache.delete(isDemo);
  }

  /** Sets rule order to the given id list; ids not listed keep their relative order after it. */
  public reorderRules(isDemo: number, orderedIds: string[]): void {
    const current = this.listRules(isDemo).map((r) => r.ruleId);
    const seen = new Set<string>();
    const next: string[] = [];
    for (const id of [...orderedIds, ...current]) {
      if (current.includes(id) && !seen.has(id)) {
        seen.add(id);
        next.push(id);
      }
    }
    const upd = this.db.prepare('UPDATE pattern_category_rules SET position = ? WHERE rule_id = ? AND is_demo = ?');
    this.runInTransaction(() => next.forEach((id, i) => upd.run(i, id, isDemo)));
    this.cache.delete(isDemo);
  }

  private computeChange(rules: CompiledRule[], row: TxnRow, matchCounts?: Record<string, number>): RuleChange | null {
    const text = matchText(row);
    let category: string | null = null;
    let categoryRuleId: string | null = null;
    let displayName: string | null = null;
    let exclude = false;
    const ruleTags = new Set<string>();
    for (const c of rules) {
      if (!ruleMatches(c, row, text)) continue;
      const r = c.rule;
      if (matchCounts) matchCounts[r.ruleId] = (matchCounts[r.ruleId] ?? 0) + 1;
      if (!category && r.setCategory) {
        category = r.setCategory;
        categoryRuleId = r.ruleId;
      }
      if (!displayName && r.setDisplayName) displayName = r.setDisplayName;
      if (r.setExclude) exclude = true;
      for (const t of r.addTags) ruleTags.add(t);
    }

    const overridden = row.category_overridden === 1;
    const beforeTags = parseTags(row.tags);
    const before = {
      category: row.category,
      tags: beforeTags,
      excluded: row.exclude_from_spending === 1,
      displayName: row.display_name,
    };

    // Category: only for categories nobody set by hand.
    let nextCategory = row.category;
    let nextRuleCategoryId = row.rule_category_id;
    if (overridden) {
      nextRuleCategoryId = null;
    } else if (category) {
      nextCategory = category;
      nextRuleCategoryId = categoryRuleId;
    } else if (row.rule_category_id) {
      nextCategory = categorizeMerchant(text, row.amount, row.account_type ?? undefined);
      nextRuleCategoryId = null;
    }

    // A stale rule or the built-in fallback after removing a rule can point to a deleted category.
    if (!overridden && (category || row.rule_category_id) && this.isDeletedCategory(nextCategory, row.is_demo)) {
      nextCategory = 'Other';
    }

    // Exclude flag: only ever undo an exclusion this feature made.
    let nextExcluded = before.excluded;
    let nextRuleExcluded = row.rule_excluded === 1;
    if (!overridden) {
      if (exclude && !before.excluded) {
        nextExcluded = true;
        nextRuleExcluded = true;
      } else if (!exclude && nextRuleExcluded) {
        nextExcluded = false;
        nextRuleExcluded = false;
      }
    }

    // Tags: keep the user's own tags, replace what rules added before.
    const oldRuleTags = new Set(parseTags(row.rule_tags));
    const userTags = beforeTags.filter((t) => !oldRuleTags.has(t));
    const addedNow = [...ruleTags].filter((t) => !userTags.includes(t));
    const nextTags = [...userTags, ...addedNow].slice(0, MAX_TAGS);
    const nextRuleTags = addedNow.filter((t) => nextTags.includes(t));

    const after = {
      category: nextCategory,
      tags: nextTags,
      excluded: nextExcluded,
      displayName,
    };
    const visibleChange =
      after.category !== before.category ||
      after.excluded !== before.excluded ||
      after.displayName !== before.displayName ||
      !sameTags(after.tags, before.tags);
    const trackingChange =
      nextRuleCategoryId !== row.rule_category_id ||
      nextRuleExcluded !== (row.rule_excluded === 1) ||
      !sameTags(nextRuleTags, [...oldRuleTags]);
    if (!visibleChange && !trackingChange) return null;

    const change: RuleChange & { _track?: unknown } = {
      transactionId: row.transaction_id,
      date: row.date,
      merchantName: row.merchant_name,
      name: row.name,
      amount: row.amount,
      before,
      after,
    };
    Object.defineProperty(change, '_track', {
      enumerable: false,
      value: { visibleChange, nextRuleCategoryId, nextRuleExcluded, nextRuleTags },
    });
    return change;
  }

  private writeChange(change: RuleChange): void {
    const track = (change as RuleChange & {
      _track: { nextRuleCategoryId: string | null; nextRuleExcluded: boolean; nextRuleTags: string[] };
    })._track;
    this.db
      .prepare(
        `UPDATE transactions SET category = ?, exclude_from_spending = ?, tags = ?, display_name = ?,
           rule_category_id = ?, rule_excluded = ?, rule_tags = ?
         WHERE transaction_id = ?`,
      )
      .run(
        change.after.category,
        change.after.excluded ? 1 : 0,
        change.after.tags.length > 0 ? JSON.stringify(change.after.tags) : null,
        change.after.displayName,
        track.nextRuleCategoryId,
        track.nextRuleExcluded ? 1 : 0,
        track.nextRuleTags.length > 0 ? JSON.stringify(track.nextRuleTags) : null,
        change.transactionId,
      );
  }

  /** Applies saved rules to one transaction (used right after a sync/import upsert). */
  public applyToTransaction(transactionId: string): void {
    const row = this.db.prepare(`${TXN_SELECT} WHERE t.transaction_id = ?`).get(transactionId) as
      | TxnRow
      | undefined;
    if (!row) return;
    const rules = this.compiled(row.is_demo);
    // Nothing to apply and nothing to undo: skip the work on every synced row.
    if (rules.length === 0 && !row.rule_category_id && !row.rule_tags && !row.rule_excluded && !row.display_name) return;
    const change = this.computeChange(rules, row);
    if (change) this.writeChange(change);
  }

  /**
   * Evaluates rules over every stored transaction in the mode. With `draft`, the draft rule is
   * evaluated in place of (or appended after) the saved rule with the same id, so the UI can
   * show what a rule would do before saving it. Never writes.
   */
  public preview(isDemo: number, draft?: PatternRuleInput, sampleLimit = 25): RulePreview {
    return this.run(isDemo, false, draft, sampleLimit);
  }

  /** Re-applies saved rules to every stored transaction in the mode. */
  public applyAll(isDemo: number): RulePreview {
    return this.run(isDemo, true, undefined, 25);
  }

  private run(isDemo: number, write: boolean, draft: PatternRuleInput | undefined, sampleLimit: number): RulePreview {
    let rules = this.compiled(isDemo);
    let draftCompiled: CompiledRule | undefined;
    if (draft) {
      validatePatternRule(draft);
      const draftRule: PatternRule = {
        ...draft,
        ruleId: draft.ruleId || '__draft__',
        position: Number.MAX_SAFE_INTEGER,
        addTags: [...new Set(draft.addTags.map(normalizeTag).filter(Boolean))],
        setCategory: draft.setCategory?.trim() || null,
        setDisplayName: draft.setDisplayName?.trim() || null,
        matchText: draft.matchText?.trim() || null,
        createdAt: '',
        updatedAt: '',
      };
      const idx = rules.findIndex((c) => c.rule.ruleId === draftRule.ruleId);
      const compiledDraft = compile(draftRule);
      draftCompiled = compiledDraft;
      rules = idx >= 0 ? rules.map((c, i) => (i === idx ? compiledDraft : c)) : [...rules, compiledDraft];
      if (!draft.enabled) rules = rules.filter((c) => c !== compiledDraft);
    }
    const rows = this.db
      .prepare(`${TXN_SELECT} WHERE t.is_demo = ? ORDER BY t.date DESC`)
      .all(isDemo) as unknown as TxnRow[];
    const result: RulePreview = {
      scanned: rows.length,
      changed: 0,
      categoryChanges: 0,
      tagChanges: 0,
      excludeChanges: 0,
      displayNameChanges: 0,
      matchCounts: {},
      samples: [],
    };
    const changes: RuleChange[] = [];
    for (const row of rows) {
      const change = this.computeChange(rules, row, result.matchCounts);
      if (!change) continue;
      changes.push(change);
      const visible = (change as RuleChange & { _track: { visibleChange: boolean } })._track.visibleChange;
      if (!visible) continue;
      result.changed++;
      if (change.after.category !== change.before.category) result.categoryChanges++;
      if (!sameTags(change.after.tags, change.before.tags)) result.tagChanges++;
      if (change.after.excluded !== change.before.excluded) result.excludeChanges++;
      if (change.after.displayName !== change.before.displayName) result.displayNameChanges++;
      if (result.samples.length < sampleLimit) result.samples.push(change);
    }
    if (draftCompiled?.tooSlow?.()) {
      throw new Error('Regex rejected: it is too slow on your transactions. Simplify it.');
    }
    if (write && changes.length > 0) {
      this.runInTransaction(() => changes.forEach((c) => this.writeChange(c)));
    }
    return result;
  }
}
