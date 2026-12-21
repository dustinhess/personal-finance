/**
 * Visual price-trend indicator for recurring subscriptions & bills.
 *
 * Displays a directional arrow plus percentage change comparing the latest
 * billing cycle against the previous cycle:
 * - Increased (`up`): red/coral upward arrow + `+X.X%`
 * - Decreased (`down`): emerald downward arrow + `-X.X%`
 * - Held steady (`steady`): neutral horizontal arrow + `0%`
 * - Single cycle (`null`): subtle `1 cycle` indicator
 */

import React from 'react';
import { ArrowDown, ArrowRight, ArrowUp } from 'lucide-react';
import type { RecurringBill, RecurringCadence } from '../../server/types.js';

const CADENCE_META: Record<RecurringCadence, { label: string; className: string }> = {
  weekly: { label: 'Weekly', className: 'pf-cadence-weekly' },
  biweekly: { label: 'Biweekly', className: 'pf-cadence-biweekly' },
  semimonthly: { label: 'Twice / mo', className: 'pf-cadence-semimonthly' },
  monthly: { label: 'Monthly', className: 'pf-cadence-monthly' },
  annual: { label: 'Annual', className: 'pf-cadence-annual' },
};

/**
 * Color-coded pill label indicating a subscription's billing frequency.
 */
export const CadenceBadge: React.FC<{ cadence: RecurringCadence }> = ({ cadence }) => {
  const meta = CADENCE_META[cadence] ?? CADENCE_META.monthly;
  return <span className={`pf-badge ${meta.className}`}>{meta.label}</span>;
};

interface PriceTrendBadgeProps {
  bill: Pick<
    RecurringBill,
    'priceTrend' | 'priceChangePct' | 'latestAmount' | 'previousAmount'
  >;
}

// Normalize non-finite values and -0 before formatting so tooltips never show $NaN or -$0.00.
function fmtMoney(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = Math.round(Math.abs(value) * 100) / 100;
  return `$${(rounded === 0 ? 0 : rounded).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export const PriceTrendBadge: React.FC<PriceTrendBadgeProps> = ({ bill }) => {
  if (
    !bill.priceTrend ||
    bill.priceChangePct === null ||
    !Number.isFinite(bill.priceChangePct)
  ) {
    return (
      <span
        className="pf-trend pf-trend-new"
        title="Only 1 billing cycle recorded so far; price trend appears after 2+ cycles"
      >
        1 cycle
      </span>
    );
  }

  const prev = bill.previousAmount;
  const latest = bill.latestAmount;
  const absPct = Math.abs(bill.priceChangePct);
  const formattedPct =
    absPct >= 100
      ? absPct.toFixed(0)
      : absPct > 0 && absPct < 0.05
        ? '<0.1'
        : absPct.toFixed(1).replace(/\.0$/, '');

  if (bill.priceTrend === 'up') {
    const delta = prev != null && Number.isFinite(latest - prev) ? Math.max(0, latest - prev) : null;
    const tooltip =
      prev != null && delta !== null
        ? `Price increased from ${fmtMoney(prev)} to ${fmtMoney(latest)} (+${fmtMoney(delta)})`
        : `Price increased by +${formattedPct}%`;
    return (
      <span className="pf-trend pf-trend-up" title={tooltip}>
        <ArrowUp size={11} strokeWidth={2.6} /> +{formattedPct}%
      </span>
    );
  }

  if (bill.priceTrend === 'down') {
    const delta = prev != null && Number.isFinite(prev - latest) ? Math.max(0, prev - latest) : null;
    const tooltip =
      prev != null && delta !== null
        ? `Price decreased from ${fmtMoney(prev)} to ${fmtMoney(latest)} (-${fmtMoney(delta)})`
        : `Price decreased by -${formattedPct}%`;
    return (
      <span className="pf-trend pf-trend-down" title={tooltip}>
        <ArrowDown size={11} strokeWidth={2.6} /> -{formattedPct}%
      </span>
    );
  }

  const tooltip =
    prev != null ? `Price held steady at ${fmtMoney(latest)}` : 'Price held steady (0% change)';
  return (
    <span className="pf-trend pf-trend-steady" title={tooltip}>
      <ArrowRight size={11} strokeWidth={2.4} /> 0%
    </span>
  );
};
