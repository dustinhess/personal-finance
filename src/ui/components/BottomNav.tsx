import React from 'react';
import { Bell, Briefcase, CalendarRange, Landmark, MoreHorizontal, PieChart, Receipt, Repeat, Wallet } from 'lucide-react';
import { PopMenu } from './PopMenu.js';

type Section = 'overview' | 'investments' | 'transactions' | 'spending' | 'income' | 'subscriptions' | 'alerts' | 'reports';

const MAIN: Array<[Section, string, typeof Bell]> = [
  ['overview', 'Overview', Landmark],
  ['transactions', 'Transactions', Receipt],
  ['spending', 'Spending', PieChart],
  ['subscriptions', 'Bills', Repeat],
];

const MORE: Array<[Section, string, typeof Bell]> = [
  ['investments', 'Investments', Briefcase],
  ['income', 'Income', Wallet],
  ['alerts', 'Alerts', Bell],
  ['reports', 'Reports', CalendarRange],
];

/** Phone navigation: the four most used sections, and the rest under More. */
export function BottomNav({
  active,
  unread,
  onSelect,
}: {
  active: string;
  unread: number;
  onSelect: (section: Section) => void;
}) {
  const badge = unread > 0 ? <span className="pf-tab-badge">{unread}</span> : null;
  return (
    <nav className="pf-bottom-nav" aria-label="Finance Sections">
      {MAIN.map(([id, label, Icon]) => (
        <button
          key={id}
          type="button"
          className={`pf-bottom-tab ${active === id ? 'active' : ''}`}
          aria-current={active === id ? 'page' : undefined}
          onClick={() => onSelect(id)}
        >
          <Icon size={18} />
          {label}
        </button>
      ))}
      <PopMenu
        up
        label="More sections"
        buttonClass={`pf-bottom-tab ${MORE.some(([id]) => id === active) ? 'active' : ''}`}
        button={
          <>
            <span className="pf-bottom-icon">
              <MoreHorizontal size={18} />
              {badge}
            </span>
            More
          </>
        }
        items={MORE.map(([id, label, Icon]) => ({
          key: id,
          current: active === id,
          label: (
            <>
              <Icon size={15} /> {label} {id === 'alerts' && badge}
            </>
          ),
          onSelect: () => onSelect(id),
        }))}
      />
    </nav>
  );
}
