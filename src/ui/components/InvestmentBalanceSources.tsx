import type { DashboardPayload, ProviderKind } from '../../server/types.js';

export function investmentAccountSource(provider: ProviderKind): string {
  if (provider === 'simplefin') return 'Synced via SimpleFIN';
  if (provider === 'manual') return 'Manual / CSV';
  return 'Demo';
}

export function InvestmentBalanceSources({ data, formatMoney }: {
  data: DashboardPayload;
  formatMoney: (value: number) => string;
}) {
  if (data.mode === 'demo') return <div className="pf-kpi-sub">Demo investment balances</div>;

  let synced = 0;
  let manual = 0;
  for (const account of data.accounts) {
    if (account.type !== 'investment') continue;
    if (account.provider === 'simplefin') synced += account.currentBalance;
    if (account.provider === 'manual') manual += account.currentBalance;
  }

  return (
    <div className="pf-kpi-sub">
      {synced !== 0 && <div>Synced via SimpleFIN {formatMoney(synced)}</div>}
      {manual !== 0 && <div>Manual / CSV {formatMoney(manual)}</div>}
    </div>
  );
}
