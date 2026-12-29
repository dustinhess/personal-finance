/**
 * Realistic, self-contained Demo Mode dataset generator.
 *
 * Seeds sample checking, savings, credit card, investment (with ETF holdings),
 * and loan accounts plus ~90 days of categorized transactions anchored to the
 * current date so users can preview the full SimpleFIN experience immediately.
 */

import type { AccountType } from './types.js';

/** Bump when the dataset changes so existing installs reseed Demo Mode. */
export const DEMO_DATA_VERSION = '2';

export interface DemoConnectionSeed {
  itemId: string;
  label: string;
  accentColor: string;
}

export interface DemoAccountSeed {
  accountId: string;
  itemId: string;
  institutionName: string;
  accentColor: string;
  name: string;
  officialName: string;
  mask: string;
  type: AccountType;
  subtype: string;
  currentBalance: number;
  availableBalance: number | null;
  creditLimit: number | null;
}

export interface DemoHoldingSeed {
  holdingId: string;
  accountId: string;
  symbol: string;
  description: string;
  shares: number;
  marketValue: number;
  costBasis: number;
  purchasePrice: number;
}

export interface DemoSnapshotSeed {
  accountId: string;
  snapshotDate: string; // YYYY-MM-DD
  balance: number;
  type: AccountType;
}

export interface DemoPriceHistorySeed {
  symbol: string;
  priceDate: string; // YYYY-MM-DD
  closePrice: number;
  currency: string;
}

export interface DemoTransactionSeed {
  transactionId: string;
  accountId: string;
  itemId: string;
  date: string;
  name: string;
  merchantName: string;
  amount: number;
  category: string;
  pending: boolean;
  paymentChannel: string;
}

// ---------------------------------------------------------------------------
// Date Helpers (Local Calendar YYYY-MM-DD — immune to UTC evening rollover)
// ---------------------------------------------------------------------------

function formatLocalIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function daysAgo(anchor: Date, days: number): string {
  // Construct directly at local noon so DST spring-forward/fall-back transitions
  // around midnight never shift the resulting calendar date by ±1 day.
  const d = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - days, 12, 0, 0, 0);
  return formatLocalIsoDate(d);
}

function monthDayOffset(anchor: Date, monthsBack: number, dayOfMonth: number): string {
  // If `dayOfMonth` hasn't occurred yet in the current month, shift the whole series
  // back by 1 month so `monthsBack = 0, 1, 2` always land on distinct consecutive months.
  const currentMonthLastDay = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate();
  const clampedCurrentDay = Math.min(dayOfMonth, currentMonthLastDay);
  const shift = clampedCurrentDay > anchor.getDate() ? 1 : 0;

  const target = new Date(anchor.getFullYear(), anchor.getMonth() - monthsBack - shift, 1, 12, 0, 0, 0);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(dayOfMonth, lastDay));
  return formatLocalIsoDate(target);
}

// ---------------------------------------------------------------------------
// Seed Builder
// ---------------------------------------------------------------------------

export function buildDemoDataset(referenceDate: Date = new Date()): {
  connections: DemoConnectionSeed[];
  accounts: DemoAccountSeed[];
  holdings: DemoHoldingSeed[];
  transactions: DemoTransactionSeed[];
  snapshots: DemoSnapshotSeed[];
  priceHistory: DemoPriceHistorySeed[];
} {
  // Capture a single local-noon anchor so midnight rollover mid-build cannot split dates.
  const anchor = new Date(
    referenceDate.getFullYear(),
    referenceDate.getMonth(),
    referenceDate.getDate(),
    12,
    0,
    0,
    0,
  );
  const connections: DemoConnectionSeed[] = [
    {
      itemId: 'demo_simplefin_bridge',
      label: 'Demo SimpleFIN Bridge (Sample Data)',
      accentColor: '#0ea5e9',
    },
  ];

  const accounts: DemoAccountSeed[] = [
    {
      accountId: 'demo_acc_checking',
      itemId: 'demo_simplefin_bridge',
      institutionName: 'Pacific Coast Bank',
      accentColor: '#0ea5e9',
      name: 'Everyday Checking',
      officialName: 'Pacific Coast Total Checking',
      mask: '4821',
      type: 'depository',
      subtype: 'checking',
      currentBalance: 8420.65,
      availableBalance: 8195.4,
      creditLimit: null,
    },
    {
      accountId: 'demo_acc_savings',
      itemId: 'demo_simplefin_bridge',
      institutionName: 'Pacific Coast Bank',
      accentColor: '#0ea5e9',
      name: 'High-Yield Savings',
      officialName: 'Pacific Coast Reserve Savings',
      mask: '9014',
      type: 'depository',
      subtype: 'savings',
      currentBalance: 24650.0,
      availableBalance: 24650.0,
      creditLimit: null,
    },
    {
      accountId: 'demo_acc_credit_cash',
      itemId: 'demo_simplefin_bridge',
      institutionName: 'Summit Card Services',
      accentColor: '#6366f1',
      name: 'Sapphire Everyday Card',
      officialName: 'Summit Cash Rewards Visa',
      mask: '3318',
      type: 'credit',
      subtype: 'credit card',
      currentBalance: 1842.38,
      availableBalance: 13157.62,
      creditLimit: 15000.0,
    },
    {
      accountId: 'demo_acc_credit_travel',
      itemId: 'demo_simplefin_bridge',
      institutionName: 'Summit Card Services',
      accentColor: '#6366f1',
      name: 'Altitude Travel Card',
      officialName: 'Summit Travel World Elite',
      mask: '7742',
      type: 'credit',
      subtype: 'credit card',
      currentBalance: 615.9,
      availableBalance: 9384.1,
      creditLimit: 10000.0,
    },
    {
      accountId: 'demo_acc_brokerage',
      itemId: 'demo_simplefin_bridge',
      institutionName: 'Horizon Investments',
      accentColor: '#10b981',
      name: 'Index Brokerage',
      officialName: 'Horizon Individual Brokerage',
      mask: '6102',
      type: 'investment',
      subtype: 'brokerage',
      currentBalance: 62480.25,
      availableBalance: null,
      creditLimit: null,
    },
    {
      accountId: 'demo_acc_auto_loan',
      itemId: 'demo_simplefin_bridge',
      institutionName: 'Pacific Coast Bank',
      accentColor: '#0ea5e9',
      name: 'EV Auto Loan',
      officialName: 'Pacific Coast Auto Financing',
      mask: '1190',
      type: 'loan',
      subtype: 'auto',
      currentBalance: 14210.0,
      availableBalance: null,
      creditLimit: null,
    },
  ];

  const holdings: DemoHoldingSeed[] = [
    {
      holdingId: 'demo_hold_vti',
      accountId: 'demo_acc_brokerage',
      symbol: 'VTI',
      description: 'Vanguard Total Stock Market ETF',
      shares: 135.5,
      marketValue: 39295.0,
      costBasis: 31840.0,
      purchasePrice: 234.98,
    },
    {
      holdingId: 'demo_hold_vxus',
      accountId: 'demo_acc_brokerage',
      symbol: 'VXUS',
      description: 'Vanguard Total International Stock ETF',
      shares: 210.0,
      marketValue: 13440.0,
      costBasis: 11970.0,
      purchasePrice: 57.0,
    },
    {
      holdingId: 'demo_hold_bnd',
      accountId: 'demo_acc_brokerage',
      symbol: 'BND',
      description: 'Vanguard Total Bond Market ETF',
      shares: 90.0,
      marketValue: 6615.0,
      costBasis: 6750.0,
      purchasePrice: 75.0,
    },
    {
      holdingId: 'demo_hold_vmfxx',
      accountId: 'demo_acc_brokerage',
      symbol: 'VMFXX',
      description: 'Vanguard Federal Money Market Fund',
      shares: 3130.25,
      marketValue: 3130.25,
      costBasis: 3130.25,
      purchasePrice: 1.0,
    },
  ];

  const transactions: DemoTransactionSeed[] = [];
  let seq = 1;
  const push = (
    accountId: string,
    date: string,
    merchantName: string,
    name: string,
    amount: number,
    category: string,
    pending = false,
    paymentChannel = 'in store',
  ) => {
    transactions.push({
      transactionId: `demo_txn_${seq++}`,
      accountId,
      itemId: 'demo_simplefin_bridge',
      date,
      name,
      merchantName,
      amount: Number(amount.toFixed(2)),
      category,
      pending,
      paymentChannel,
    });
  };

  for (let m = 0; m < 3; m++) {
    push('demo_acc_checking', monthDayOffset(anchor, m, 1), 'Northstar Labs Payroll', 'DIRECT DEPOSIT NORTHSTAR LABS', 3850.0, 'Income', false, 'other');
    push('demo_acc_checking', monthDayOffset(anchor, m, 15), 'Northstar Labs Payroll', 'DIRECT DEPOSIT NORTHSTAR LABS', 3850.0, 'Income', false, 'other');
    push('demo_acc_checking', monthDayOffset(anchor, m, 2), 'Oakridge Properties', 'ACH DEBIT OAKRIDGE RENT', -2250.0, 'Housing', false, 'other');
    push('demo_acc_checking', monthDayOffset(anchor, m, 10), 'Pacific Coast Auto', 'AUTO LOAN PAYMENT', -485.0, 'Loan Payment', false, 'other');
    push('demo_acc_checking', monthDayOffset(anchor, m, 6), 'Metro Electric & Gas', 'METRO ELECTRIC AUTOPAY', -(128.4 + m * 9.5), 'Utilities', false, 'online');
    push('demo_acc_credit_cash', monthDayOffset(anchor, m, 8), 'Sonic Fiber Internet', 'SONIC FIBER MONTHLY', -69.99, 'Telecom', false, 'online');
    push('demo_acc_credit_cash', monthDayOffset(anchor, m, 5), 'Spotify', 'SPOTIFY USA PREMIUM', -11.99, 'Subscriptions', false, 'online');
    push('demo_acc_credit_cash', monthDayOffset(anchor, m, 12), 'Netflix', 'NETFLIX.COM', -17.99, 'Subscriptions', false, 'online');
    push('demo_acc_credit_cash', monthDayOffset(anchor, m, 18), 'Apple iCloud+', 'APPLE.COM/BILL ICLOUD', -9.99, 'Subscriptions', false, 'online');
    push('demo_acc_credit_cash', monthDayOffset(anchor, m, 21), 'Equinox Fitness', 'EQUINOX MONTHLY DUES', -115.0, 'Health & Fitness', false, 'online');
    push('demo_acc_credit_travel', monthDayOffset(anchor, m, 14), 'NYTimes Digital', 'NYTIMES SUBSCRIPTION', -17.0, 'Subscriptions', false, 'online');
    push('demo_acc_savings', monthDayOffset(anchor, m, 28), 'Pacific Coast Savings', 'MONTHLY INTEREST CREDIT', 86.45 + m * 1.1, 'Income', false, 'other');
    push('demo_acc_checking', monthDayOffset(anchor, m, 4), 'Horizon Investments', 'ACH TRANSFER HORIZON BROKERAGE', -1200.0, 'Transfer', false, 'other');
    push('demo_acc_brokerage', monthDayOffset(anchor, m, 4), 'Cash', 'CASH CONTRIBUTION', 1200.0, 'Transfer', false, 'other');
  }

  const variablePurchases: Array<[number, string, string, number, string, boolean?]> = [
    [0, 'demo_acc_credit_cash', "Trader Joe's", -94.62, 'Groceries', true],
    [1, 'demo_acc_credit_cash', 'Blue Bottle Coffee', -7.85, 'Dining', true],
    [1, 'demo_acc_checking', 'Shell EV Charging', -24.18, 'Gas & Fuel', false],
    [2, 'demo_acc_credit_cash', 'Whole Foods Market', -136.44, 'Groceries', false],
    [3, 'demo_acc_credit_travel', 'Marugame Udon', -38.5, 'Dining', false],
    [4, 'demo_acc_credit_cash', 'Amazon', -64.29, 'Shopping', false],
    [5, 'demo_acc_credit_cash', 'CVS Pharmacy', -29.15, 'Health & Fitness', false],
    [7, 'demo_acc_credit_cash', 'Costco Wholesale', -218.73, 'Groceries', false],
    [8, 'demo_acc_credit_travel', 'Sweetgreen', -19.45, 'Dining', false],
    [10, 'demo_acc_credit_cash', 'Target', -82.19, 'Shopping', false],
    [11, 'demo_acc_credit_travel', 'Uber', -31.8, 'Transportation', false],
    [13, 'demo_acc_credit_cash', "Trader Joe's", -108.35, 'Groceries', false],
    [15, 'demo_acc_credit_travel', 'Osteria Bella', -124.6, 'Dining', false],
    [17, 'demo_acc_credit_cash', 'Home Depot', -96.42, 'Shopping', false],
    [19, 'demo_acc_credit_cash', 'Whole Foods Market', -142.1, 'Groceries', false],
    [21, 'demo_acc_credit_travel', 'Delta Air Lines', -348.2, 'Travel', false],
    [23, 'demo_acc_credit_cash', 'Amazon', -47.99, 'Shopping', false],
    [25, 'demo_acc_credit_cash', 'Philz Coffee', -12.4, 'Dining', false],
    [27, 'demo_acc_credit_cash', "Trader Joe's", -89.55, 'Groceries', false],
    [32, 'demo_acc_credit_cash', 'Costco Wholesale', -241.18, 'Groceries', false],
    [35, 'demo_acc_credit_travel', 'Bistro Verde', -92.3, 'Dining', false],
    [38, 'demo_acc_credit_cash', 'REI Co-op', -134.0, 'Shopping', false],
    [41, 'demo_acc_credit_cash', 'Whole Foods Market', -151.24, 'Groceries', false],
    [45, 'demo_acc_credit_travel', 'Uber', -28.45, 'Transportation', false],
    [49, 'demo_acc_credit_cash', 'Amazon', -112.88, 'Shopping', false],
    [53, 'demo_acc_credit_cash', "Trader Joe's", -104.76, 'Groceries', false],
    [58, 'demo_acc_credit_travel', 'Sushi Ran', -146.5, 'Dining', false],
    [63, 'demo_acc_credit_cash', 'Costco Wholesale', -198.4, 'Groceries', false],
    [68, 'demo_acc_credit_cash', 'Target', -74.65, 'Shopping', false],
    [72, 'demo_acc_credit_travel', 'Hilton Hotels', -289.0, 'Travel', false],
  ];

  for (const [offset, accId, merchant, amt, cat, pending] of variablePurchases) {
    push(
      accId,
      daysAgo(anchor, offset),
      merchant,
      merchant.toUpperCase(),
      amt,
      cat,
      Boolean(pending),
      cat === 'Shopping' ? 'online' : 'in store',
    );
  }

  // Sample investment dividends so Dividends & Distributions renders in Demo Mode.
  push('demo_acc_brokerage', daysAgo(anchor, 18), 'Vanguard VTI Dividend', 'VTI QUARTERLY DIVIDEND', 142.5, 'Income', false, 'other');
  push('demo_acc_brokerage', daysAgo(anchor, 48), 'Vanguard VXUS Dividend', 'VXUS QUARTERLY DIVIDEND', 68.4, 'Income', false, 'other');

  // A second set of monthly bills, so the Bills list is long enough to scroll.
  for (let m = 0; m < 3; m++) {
    push('demo_acc_checking', monthDayOffset(anchor, m, 16), 'Riverside Water Utility', 'RIVERSIDE WATER AUTOPAY', -42.3, 'Utilities', false, 'online');
    push('demo_acc_checking', monthDayOffset(anchor, m, 19), 'Harborline Insurance', 'HARBORLINE AUTO INSURANCE', -132.5, 'Insurance', false, 'other');
    push('demo_acc_credit_cash', monthDayOffset(anchor, m, 24), 'Cedar Mobile Wireless', 'CEDAR MOBILE WIRELESS AUTOPAY', -55.0, 'Telecom', false, 'online');
    push('demo_acc_credit_cash', monthDayOffset(anchor, m, 9), 'Amazon Prime', 'AMAZON PRIME MEMBERSHIP', -14.99, 'Subscriptions', false, 'online');
    push('demo_acc_credit_cash', monthDayOffset(anchor, m, 23), 'Dropbox', 'DROPBOX PLUS', -11.99, 'Subscriptions', false, 'online');
  }

  // A weekly meal kit cancelled a month ago, so Inactive Bills has an example.
  for (const weeksBack of [0, 1, 2, 3]) {
    push('demo_acc_credit_travel', daysAgo(anchor, 33 + weeksBack * 7), 'Green Table Kitchen', 'GREEN TABLE KITCHEN MEAL KIT', -68.94, 'Dining', false, 'online');
  }

  // Other income: a roommate's utility share, side work and one-off deposits.
  // Side work stays under $500 so it is not mistaken for a second paycheck.
  for (let m = 0; m < 3; m++) {
    push('demo_acc_checking', monthDayOffset(anchor, m, 7), 'Zelle from Alex Doe', 'ZELLE PAYMENT FROM ALEX DOE', 85.0, 'Transfer', false, 'online');
  }
  push('demo_acc_checking', daysAgo(anchor, 9), 'Maple Studio', 'MAPLE STUDIO INVOICE PAYMENT', 425.0, 'Income', false, 'other');
  push('demo_acc_checking', daysAgo(anchor, 44), 'Maple Studio', 'MAPLE STUDIO INVOICE PAYMENT', 380.0, 'Income', false, 'other');
  push('demo_acc_checking', daysAgo(anchor, 13), 'Venmo', 'VENMO CASHOUT', 62.5, 'Transfer', false, 'online');
  push('demo_acc_checking', daysAgo(anchor, 26), 'Mobile Check Deposit', 'MOBILE CHECK DEPOSIT', 120.0, 'Income', false, 'other');
  push('demo_acc_checking', daysAgo(anchor, 57), 'State Tax Refund', 'STATE TREASURY TAX REFUND', 214.0, 'Income', false, 'other');

  // Build ~90 days of weekly balance snapshots ending at today's current balances
  // so Demo Mode previews the Net Worth History chart right away.
  const snapshots: DemoSnapshotSeed[] = [];
  const offsets = [84, 70, 56, 42, 28, 14, 7, 0];
  const multipliers: Record<string, number[]> = {
    demo_acc_checking: [0.84, 0.91, 0.87, 0.94, 0.92, 0.97, 0.95, 1.0],
    demo_acc_savings: [0.92, 0.935, 0.95, 0.96, 0.975, 0.985, 0.992, 1.0],
    demo_acc_credit_cash: [1.12, 0.88, 1.04, 0.95, 1.08, 0.91, 0.97, 1.0],
    demo_acc_credit_travel: [0.72, 1.18, 0.85, 0.92, 1.26, 0.81, 0.94, 1.0],
    demo_acc_brokerage: [0.91, 0.925, 0.948, 0.935, 0.962, 0.981, 0.99, 1.0],
    demo_acc_auto_loan: [1.095, 1.081, 1.066, 1.052, 1.038, 1.024, 1.01, 1.0],
  };

  for (let idx = 0; idx < offsets.length; idx++) {
    const snapshotDate = daysAgo(anchor, offsets[idx]);
    for (const acc of accounts) {
      const factor = multipliers[acc.accountId]?.[idx] ?? 1.0;
      snapshots.push({
        accountId: acc.accountId,
        snapshotDate,
        balance: Number((acc.currentBalance * factor).toFixed(2)),
        type: acc.type,
      });
    }
  }

  // Build deterministic 5-year price history for demo holdings so every period
  // (30D, 60D, 90D, 6M, YTD, 1Y, 3Y, 5Y) renders a realistic chart immediately.
  const priceHistory: DemoPriceHistorySeed[] = [];
  const demoDayOffsets: number[] = [];
  for (let d = 0; d <= 95; d++) demoDayOffsets.push(d);
  for (let d = 102; d <= 1834; d += 7) demoDayOffsets.push(d);

  const curveParams: Record<string, { annualDrift: number; amp1: number; amp2: number; phase: number }> = {
    VTI: { annualDrift: 0.115, amp1: 0.055, amp2: 0.024, phase: 0.4 },
    VXUS: { annualDrift: 0.068, amp1: 0.048, amp2: 0.022, phase: 1.3 },
    BND: { annualDrift: -0.012, amp1: 0.028, amp2: 0.012, phase: 2.1 },
    VMFXX: { annualDrift: 0.0, amp1: 0.0, amp2: 0.0, phase: 0.0 },
  };

  for (const h of holdings) {
    const endPrice = h.shares > 0 ? h.marketValue / h.shares : 1;
    const params = curveParams[h.symbol] ?? { annualDrift: 0.07, amp1: 0.04, amp2: 0.015, phase: 0 };
    for (const offset of demoDayOffsets) {
      let price = endPrice;
      if (offset > 0 && params.annualDrift !== 0) {
        const yearsBack = offset / 365;
        const base = endPrice / Math.pow(1 + params.annualDrift, yearsBack);
        const wave =
          1 +
          params.amp1 * Math.sin(yearsBack * 2.4 + params.phase) +
          params.amp2 * Math.cos(yearsBack * 6.8 + params.phase * 1.7);
        // Smoothly taper wave to 0 near offset = 0 so the series lands on exact endPrice.
        const taper = Math.min(1, offset / 14);
        price = base * (1 + (wave - 1) * taper);
      }
      priceHistory.push({
        symbol: h.symbol,
        priceDate: daysAgo(anchor, offset),
        closePrice: Number(Math.max(0.01, price).toFixed(4)),
        currency: 'USD',
      });
    }
  }

  // Seed SPY benchmark 5-year history for Demo Mode comparison overlay.
  const spyEndPrice = 585.0;
  const spyParams = { annualDrift: 0.122, amp1: 0.052, amp2: 0.021, phase: 0.35 };
  for (const offset of demoDayOffsets) {
    let price = spyEndPrice;
    if (offset > 0) {
      const yearsBack = offset / 365;
      const base = spyEndPrice / Math.pow(1 + spyParams.annualDrift, yearsBack);
      const wave =
        1 +
        spyParams.amp1 * Math.sin(yearsBack * 2.4 + spyParams.phase) +
        spyParams.amp2 * Math.cos(yearsBack * 6.8 + spyParams.phase * 1.7);
      const taper = Math.min(1, offset / 14);
      price = base * (1 + (wave - 1) * taper);
    }
    priceHistory.push({
      symbol: 'SPY',
      priceDate: daysAgo(anchor, offset),
      closePrice: Number(Math.max(0.01, price).toFixed(4)),
      currency: 'USD',
    });
  }

  return { connections, accounts, holdings, transactions, snapshots, priceHistory };
}
