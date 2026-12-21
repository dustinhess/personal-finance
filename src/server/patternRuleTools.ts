/**
 * App-only MCP tools for pattern-based categorization rules (see patternRules.ts).
 * Tool names stay <= 26 chars (AGENTS.md namespaced-ID limit).
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { FinanceStore } from './store.js';
import type { PatternRuleInput } from './patternRules.js';

const APP_ONLY_META = { ui: { visibility: ['app'] } };
const OPTIONAL_PERIOD_DAYS = z.number().int().min(1).max(366).optional();

const RULE_INPUT = {
  ruleId: z.string().min(1).max(64).optional(),
  enabled: z.boolean().default(true),
  name: z.string().max(80).nullable().optional(),
  matchText: z.string().max(300).nullable().optional(),
  matchMode: z.enum(['contains', 'regex']).default('contains'),
  minAmount: z.number().finite().min(0).nullable().optional(),
  maxAmount: z.number().finite().min(0).nullable().optional(),
  direction: z.enum(['any', 'outflow', 'inflow']).default('any'),
  accountId: z.string().max(128).nullable().optional(),
  setCategory: z.string().max(60).nullable().optional(),
  addTags: z.array(z.string().max(40)).max(12).default([]),
  setExclude: z.boolean().default(false),
  setDisplayName: z.string().max(80).nullable().optional(),
};
const RULE_SCHEMA = z.object(RULE_INPUT);

function toInput(args: z.infer<typeof RULE_SCHEMA>): PatternRuleInput {
  return {
    ruleId: args.ruleId,
    enabled: args.enabled,
    name: args.name ?? null,
    matchText: args.matchText ?? null,
    matchMode: args.matchMode,
    minAmount: args.minAmount ?? null,
    maxAmount: args.maxAmount ?? null,
    direction: args.direction,
    accountId: args.accountId ?? null,
    setCategory: args.setCategory ?? null,
    addTags: args.addTags,
    setExclude: args.setExclude,
    setDisplayName: args.setDisplayName ?? null,
  };
}

function structured(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

export function registerPatternRuleTools(server: McpServer, store: FinanceStore): void {
  const isDemo = () => (store.getDataMode() === 'demo' ? 1 : 0);
  const listing = () => {
    const mode = isDemo();
    const rules = store.patternRules.listRules(mode);
    const { matchCounts } = store.patternRules.preview(mode, undefined, 0);
    return { rules, matchCounts };
  };

  server.registerTool(
    'app_list_pattern_rules',
    {
      title: 'List Pattern Rules',
      description: 'Lists pattern-based categorization rules with how many transactions each matches.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const result = listing();
      return {
        content: [{ type: 'text', text: `${result.rules.length} pattern rule(s).` }],
        structuredContent: structured({ ok: true, ...result }),
      };
    },
  );

  server.registerTool(
    'app_save_pattern_rule',
    {
      title: 'Save Pattern Rule',
      description: 'Creates or updates a pattern rule. Applies to new transactions; use apply for past ones.',
      inputSchema: RULE_INPUT,
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const rule = store.patternRules.saveRule(isDemo(), toInput(RULE_SCHEMA.parse(args)));
      return {
        content: [{ type: 'text', text: `Saved rule ${rule.ruleId}.` }],
        structuredContent: structured({ ok: true, rule, ...listing() }),
      };
    },
  );

  server.registerTool(
    'app_delete_pattern_rule',
    {
      title: 'Delete Pattern Rule',
      description: 'Deletes a pattern rule. Re-apply rules to undo its effect on past transactions.',
      inputSchema: { ruleId: z.string().min(1).max(64) },
      _meta: APP_ONLY_META,
    },
    async ({ ruleId }) => {
      store.patternRules.deleteRule(isDemo(), ruleId);
      return {
        content: [{ type: 'text', text: `Deleted rule ${ruleId}.` }],
        structuredContent: structured({ ok: true, ...listing() }),
      };
    },
  );

  server.registerTool(
    'app_reorder_pattern_rules',
    {
      title: 'Reorder Pattern Rules',
      description: 'Sets pattern rule priority order (first match wins for category and display name).',
      inputSchema: { ruleIds: z.array(z.string().min(1).max(64)).max(500) },
      _meta: APP_ONLY_META,
    },
    async ({ ruleIds }) => {
      store.patternRules.reorderRules(isDemo(), ruleIds);
      return {
        content: [{ type: 'text', text: 'Reordered rules.' }],
        structuredContent: structured({ ok: true, ...listing() }),
      };
    },
  );

  server.registerTool(
    'app_preview_pattern_rules',
    {
      title: 'Preview Pattern Rules',
      description:
        'Shows what applying the saved rules (optionally with an unsaved draft rule) would change on past transactions. Writes nothing.',
      inputSchema: { draft: RULE_SCHEMA.optional() },
      _meta: APP_ONLY_META,
    },
    async ({ draft }) => {
      const preview = store.patternRules.preview(isDemo(), draft ? toInput(draft) : undefined);
      return {
        content: [{ type: 'text', text: `${preview.changed} of ${preview.scanned} transaction(s) would change.` }],
        structuredContent: structured({ ok: true, preview }),
      };
    },
  );

  server.registerTool(
    'app_apply_pattern_rules',
    {
      title: 'Apply Pattern Rules',
      description:
        'Re-applies saved pattern rules to all stored transactions. Hand-set and CSV categories are kept.',
      inputSchema: { periodDays: OPTIONAL_PERIOD_DAYS },
      _meta: APP_ONLY_META,
    },
    async ({ periodDays }) => {
      const result = store.patternRules.applyAll(isDemo());
      const dashboard = store.getDashboardPayload({ periodDays: periodDays ?? 30 });
      return {
        content: [{ type: 'text', text: `Updated ${result.changed} transaction(s).` }],
        structuredContent: structured({ ok: true, result, dashboard, ...listing() }),
      };
    },
  );

  server.registerTool(
    'app_recategorize',
    {
      title: 'Re-evaluate Categories',
      description:
        'Re-runs the built-in categorizer and pattern rules over all stored transactions. Without apply it only previews. ' +
        'Hand-set, exact merchant rule and CSV categories are kept unless resetManual clears hand-set ones.',
      inputSchema: {
        resetManual: z.boolean().default(false),
        apply: z.boolean().default(false),
        periodDays: OPTIONAL_PERIOD_DAYS,
      },
      _meta: APP_ONLY_META,
    },
    async ({ resetManual, apply, periodDays }) => {
      const result = store.recategorizeTransactions({ isDemo: isDemo(), resetManual, dryRun: !apply });
      const verb = apply ? 'Updated' : 'Would update';
      return {
        content: [{ type: 'text', text: `${verb} ${result.changed} of ${result.scanned} transaction(s).` }],
        structuredContent: structured({
          ok: true,
          result,
          ...(apply ? { dashboard: store.getDashboardPayload({ periodDays: periodDays ?? 30 }), ...listing() } : {}),
        }),
      };
    },
  );
}
