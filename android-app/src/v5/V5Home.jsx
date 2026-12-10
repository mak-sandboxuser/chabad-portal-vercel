// Android app v5: Home tab (Figma 06d · "Android / Home").
// Markup only. vite.config.js makes the portal's DashboardHome.jsx render this view with the values
// and handlers it already computed (outstanding balance, which payment button to show, renewal, …),
// so the payment rules stay the portal's own and the website is unchanged.
import React from 'react';
import { Calendar, ChevronRight, Crown, Info } from 'lucide-react';
import {
  formatDisplayDate,
  formatMoney,
  getPaymentCrmStatus,
  getPaymentHistoryDescription,
  getPaymentStatusBadgeClass,
  getPledgePaidTotal,
} from '@portal/utils/portalData';
import { startPortalMembershipRenewal } from '@portal/onboard/utils/postLoginStepper';
import { formatMembershipSelectionOpenDate, isMembershipSelectionOpen } from '@portal/utils/portalFiscalYear';
import heroGlow from './assets/hero-glow.svg';

const BADGE_TONES = {
  'badge-active': 'v5-badge--success',
  'badge-pending': 'v5-badge--warning',
  'badge-inactive': 'v5-badge--danger',
};

const wholeDollars = (value) =>
  `$${Math.round(value).toLocaleString('en-US')}`;

/** Salesforce dates are "YYYY-MM-DD"; read them as local dates so the day does not shift. */
function parseLocalDate(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function initialsOf(name = '') {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return ((parts[0][0] || '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

function Banner({ tone = 'info', title, body, action, onAction, className = '' }) {
  return (
    <div className={`v5-banner v5-banner--${tone} ${className}`}>
      <Info className="v5-banner__icon" size={22} strokeWidth={1.75} />
      <div className="v5-banner__content">
        <p className="v5-banner__title">{title}</p>
        {body && <p className="v5-banner__body">{body}</p>}
        {action && (
          <button type="button" className="v5-banner__action" onClick={onAction}>
            {action}
          </button>
        )}
      </div>
    </div>
  );
}

function PaymentRow({ row, onOpen }) {
  const date = parseLocalDate(row.date);
  const status = getPaymentCrmStatus(row);
  const tone = BADGE_TONES[getPaymentStatusBadgeClass(status)] || '';
  const last4 = String(row.last4 || row.OneCRM__Last4__c || '').replace(/\D/g, '').slice(-4);
  const method = getPaymentHistoryDescription(row);
  // Figma: what the payment was for ("Membership 26-27"), with the card or method underneath.
  const purpose = [row.purpose, row.subType, row.name]
    .map((value) => String(value || '').trim())
    .find((value) => value && !/^OneCRM__|__c$/i.test(value)) || method;
  const secondary = last4 ? `Card ending ${last4}` : (method !== '—' && method !== purpose ? method : '');
  return (
    <button type="button" className="v5-row v5-pay-row" onClick={onOpen}>
      <span className="v5-date-tile" aria-label={date ? formatDisplayDate(row.date) : 'No date'}>
        <span className="v5-date-tile__month">
          {date ? date.toLocaleString('en-US', { month: 'short' }).toUpperCase() : '—'}
        </span>
        <span className="v5-date-tile__day">{date ? date.getDate() : ''}</span>
      </span>
      <span className="v5-pay-row__text">
        <span className="v5-pay-row__purpose">{purpose}</span>
        {status && (
          <span className={`v5-badge ${tone}`}>
            <span className="v5-badge__dot" aria-hidden="true" />
            {status}
          </span>
        )}
      </span>
      <span className="v5-pay-row__amounts">
        <span className="v5-pay-row__amount">{row.amount || '—'}</span>
        {secondary && <span className="v5-pay-row__secondary">{secondary}</span>}
      </span>
    </button>
  );
}

export default function V5Home({
  firstName,
  user,
  sfData,
  paymentsDisabled,
  onNavigate,
  membership,
  payments,
  schedule,
  needsSfMembershipPay,
  acceleratedRenewalDue,
  canPayNow,
  isFullPaymentComplete,
  membershipYearAction,
  showMembershipRenewal,
  hideCompletePaymentBox,
  outstandingAmount,
  outstandingDisplay,
  hasOutstandingBalance,
  pledgeCommitment,
  handleBecomeMember,
  handleSfMembershipPay,
  handlePayMembershipDue,
  handlePayClick,
}) {
  const fullName = sfData?.name || user?.name || firstName;

  const hero = (
    <>
      <div className="v5-home__hero" aria-hidden="true">
        <img className="v5-home__glow" src={heroGlow} alt="" />
      </div>
      <div className="v5-home__greeting v5-rise">
        <div>
          <p className="v5-home__hello">Welcome back,</p>
          <h1 className="v5-home__name">{fullName}</h1>
        </div>
        <button type="button" className="v5-avatar" onClick={() => onNavigate('profile')} aria-label="My profile">
          {initialsOf(fullName)}
        </button>
      </div>
    </>
  );

  // Guests (no membership yet): invite to join, or say when membership opens (Jun–Aug).
  if (paymentsDisabled) {
    const selectionOpen = isMembershipSelectionOpen();
    return (
      <div className="v5-home">
        {hero}
        <div className="v5-card v5-rise v5-rise-1">
          <p className="v5-card__label">Membership</p>
          {selectionOpen ? (
            <>
              <p className="v5-card__text">
                You haven’t selected a membership yet. Choose a plan to unlock payments, household
                benefits, and full access to Chabad of Bedford.
              </p>
              <button type="button" className="v5-btn v5-btn--accent" onClick={handleBecomeMember}>
                Become a Member
              </button>
            </>
          ) : (
            <p className="v5-card__text">
              Thank you for registering. Membership for the new year opens on {formatMembershipSelectionOpenDate()}.
              You’ll be able to choose your membership here from that date.
            </p>
          )}
        </div>
      </div>
    );
  }

  // Same button rules as the portal's Outstanding Balance card.
  let action = null;
  if (needsSfMembershipPay && hasOutstandingBalance) {
    action = { label: 'Pay Membership', onClick: handleSfMembershipPay };
  } else if (showMembershipRenewal) {
    action = { label: 'Renew Membership', onClick: () => startPortalMembershipRenewal(sfData) };
  } else if (canPayNow) {
    action = { label: 'Make a Payment', onClick: handlePayClick };
  }

  const paid = getPledgePaidTotal(sfData);
  const total = pledgeCommitment;
  const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((paid / total) * 100))) : 0;

  let nextPayment = 'No scheduled billing';
  if (isFullPaymentComplete) {
    nextPayment = 'Paid in full';
  } else if (!needsSfMembershipPay && schedule?.nextPaymentDate) {
    nextPayment = `Next payment ${schedule.nextPaymentAmountDisplay} · ${schedule.nextPaymentDateDisplay}`;
  }

  const recentPayments = payments.slice(0, 3);
  const membershipSub = [
    membership.status,
    membership.renewalDate ? `valid through ${formatDisplayDate(membership.renewalDate)}` : '',
  ].filter(Boolean).join(' · ');

  return (
    <div className="v5-home">
      {hero}

      <div className="v5-card v5-rise v5-rise-1">
        <p className="v5-card__label">Outstanding balance</p>
        <p className="v5-card__amount">{outstandingAmount > 0 ? outstandingDisplay : formatMoney(0)}</p>
        {total > 0 && (
          <div className="v5-progress">
            <div className="v5-progress__labels">
              <span>{wholeDollars(paid)} of {wholeDollars(total)} paid</span>
              <strong>{percent}%</strong>
            </div>
            <div className="v5-progress__track" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
              <div className="v5-progress__fill" style={{ width: `${percent}%` }} />
            </div>
          </div>
        )}
        <div className="v5-meta">
          <Calendar size={16} strokeWidth={1.75} />
          <span>{nextPayment}</span>
        </div>
        {action && (
          <button type="button" className="v5-btn v5-btn--accent" onClick={action.onClick}>
            {action.label}
          </button>
        )}
      </div>

      {/* Portal's "Membership balance" banner: pays the amount due now on the existing pledge. */}
      {membershipYearAction === 'pay' && canPayNow && !acceleratedRenewalDue && (
        <Banner
          className="v5-rise v5-rise-2"
          tone="warning"
          title="Membership balance due"
          body={`${outstandingDisplay} remaining`}
          action="Pay Membership"
          onAction={handlePayMembershipDue}
        />
      )}
      {needsSfMembershipPay && !hasOutstandingBalance && !hideCompletePaymentBox && (
        <Banner
          className="v5-rise v5-rise-2"
          tone="brand"
          title="Complete your membership payment"
          body="Your membership is ready. Choose the payment option that works best for you."
          action="Pay Membership"
          onAction={handleSfMembershipPay}
        />
      )}

      <h2 className="v5-section-header v5-rise v5-rise-2">Membership</h2>
      <div className="v5-list v5-rise v5-rise-3">
        <button type="button" className="v5-row" onClick={() => onNavigate('membership')}>
          <span className="v5-row__leading">
            <Crown size={20} strokeWidth={1.75} />
          </span>
          <span className="v5-row__text">
            <span className="v5-row__title">{membership.tier || 'No membership yet'}</span>
            {membershipSub && <span className="v5-row__sub">{membershipSub}</span>}
          </span>
          <ChevronRight className="v5-row__chevron" size={18} strokeWidth={1.75} />
        </button>
      </div>

      <div className="v5-section-header v5-rise v5-rise-4">
        <h2 style={{ margin: 0, font: 'inherit' }}>Recent payments</h2>
        <button type="button" className="v5-section-header__link" onClick={() => onNavigate('payments')}>
          See all
        </button>
      </div>
      <div className="v5-list v5-rise v5-rise-5">
        {recentPayments.length ? (
          recentPayments.map((row, i) => (
            <PaymentRow key={row.id || i} row={row} onOpen={() => onNavigate('payments')} />
          ))
        ) : (
          <div className="v5-empty">No payments on file.</div>
        )}
      </div>
    </div>
  );
}
