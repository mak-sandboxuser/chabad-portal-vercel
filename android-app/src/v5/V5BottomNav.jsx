// Android app v5: M3 navigation bar (Figma 06d · "Android / Navigation Bar").
// vite.config.js loads this module wherever the portal imports components/PortalSidebar.jsx, so
// Portal.jsx shows a bottom tab bar instead of the sidebar. Same props as PortalSidebar.
import React, { useEffect } from 'react';
import { Crown, House, User, Users, Wallet } from 'lucide-react';
import { PAYMENT_TAB_IDS } from '@portal/utils/portalData';

// Portal.jsx also imports the page-title helper from the sidebar module.
export { getPortalPageTitle } from '@portal/components/PortalSidebar.jsx';

const TABS = [
  { id: 'dashboard', label: 'Home', icon: House },
  { id: 'membership', label: 'Membership', icon: Crown },
  { id: 'household', label: 'Household', icon: Users, also: ['member-details'] },
  { id: 'payments', label: 'Payments', icon: Wallet, also: ['recurring', 'financial', 'contributions'] },
  { id: 'profile', label: 'Profile', icon: User, also: ['help'] },
];

export default function V5BottomNav({ activeTab, onNavigate, paymentsDisabled = false }) {
  // Lets v5.css style the current tab's page (Home has its own hero instead of the top bar).
  useEffect(() => {
    document.documentElement.dataset.v5Tab = activeTab;
    window.scrollTo(0, 0);
  }, [activeTab]);

  useEffect(() => () => {
    delete document.documentElement.dataset.v5Tab;
  }, []);

  const tabs = paymentsDisabled ? TABS.filter((tab) => !PAYMENT_TAB_IDS.has(tab.id)) : TABS;

  return (
    <nav className="v5-nav" aria-label="Main">
      {tabs.map(({ id, label, icon: Icon, also = [] }) => {
        const current = activeTab === id || also.includes(activeTab);
        return (
          <button
            key={id}
            type="button"
            className="v5-nav__tab"
            aria-current={current ? 'page' : undefined}
            onClick={() => onNavigate(id)}
          >
            <span className="v5-tab-indicator">
              <Icon size={22} strokeWidth={1.75} />
            </span>
            <span>{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
