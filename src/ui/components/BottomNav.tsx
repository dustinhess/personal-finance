import React from 'react';
import { ArrowUpDown, Bell, Briefcase, CalendarRange, Landmark, MoreHorizontal, PieChart, Receipt, Repeat, Wallet } from 'lucide-react';
import { PopMenu } from './PopMenu.js';
import { BAR_TABS } from './TabArranger.js';

type Section = 'overview' | 'investments' | 'transactions' | 'spending' | 'income' | 'subscriptions' | 'alerts' | 'reports';

export const SECTIONS: Record<Section, [string, typeof Bell]> = {
  overview: ['Overview', Landmark],
  investments: ['Investments', Briefcase],
  transactions: ['Transactions', Receipt],
  spending: ['Spending', PieChart],
  income: ['Income', Wallet],
  subscriptions: ['Bills', Repeat],
  alerts: ['Alerts', Bell],
  reports: ['Reports', CalendarRange],
};

/** The bar's order until someone arranges the tabs: the four most used first. */
export const PHONE_ORDER: Section[] = [
  'overview', 'transactions', 'spending', 'subscriptions', 'investments', 'income', 'alerts', 'reports',
];

/** Phone navigation: the first four sections in the bar, and the rest under More. */
export function BottomNav({
  order,
  active,
  unread,
  onSelect,
  onArrange,
}: {
  order: Section[];
  active: string;
  unread: number;
  onSelect: (section: Section) => void;
  /** Absent for view-only visitors, who cannot save an order. */
  onArrange?: () => void;
}) {
  const main = order.slice(0, BAR_TABS);
  const more = order.slice(BAR_TABS);
  const badge = unread > 0 ? <span className="pf-tab-badge">{unread}</span> : null;
  return (
    <nav className="pf-bottom-nav" aria-label="Finance Sections">
      {main.map((id) => {
        const [label, Icon] = SECTIONS[id];
        return (
        <button
          key={id}
          type="button"
          className={`pf-bottom-tab ${active === id ? 'active' : ''}`}
          aria-current={active === id ? 'page' : undefined}
          onClick={() => onSelect(id)}
        >
          <span className="pf-bottom-icon">
            <Icon size={18} />
            {id === 'alerts' && badge}
          </span>
          {label}
        </button>
        );
      })}
      <PopMenu
        up
        label="More sections"
        buttonClass={`pf-bottom-tab ${more.some((id) => id === active) ? 'active' : ''}`}
        button={
          <>
            <span className="pf-bottom-icon">
              <MoreHorizontal size={18} />
              {more.includes('alerts') && badge}
            </span>
            More
          </>
        }
        items={[
          ...more.map((id) => {
            const [label, Icon] = SECTIONS[id];
            return {
              key: id,
              current: active === id,
              label: (
                <>
                  <Icon size={15} /> {label} {id === 'alerts' && badge}
                </>
              ),
              onSelect: () => onSelect(id),
            };
          }),
          ...(onArrange
            ? [{ key: 'arrange', label: <><ArrowUpDown size={15} /> Arrange tabs</>, onSelect: onArrange }]
            : []),
        ]}
      />
    </nav>
  );
}
