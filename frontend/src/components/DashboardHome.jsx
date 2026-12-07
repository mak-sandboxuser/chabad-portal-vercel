import React, { useEffect, useState } from 'react';
import {
  DollarSign,
  Calendar,
  TrendingUp,
  ArrowUpRight,
  // ShieldCheck, // was used for Auto-pay on Next Payment
  Handshake,
  Star,
  Heart,
} from 'lucide-react';
import PaymentActionButton from './shared/PaymentActionButton';
import BuildingSketch from './shared/BuildingSketch';
import MembershipRenewalBanner from './shared/MembershipRenewalBanner';
import {
  formatDisplayDate,
  formatMoney,
  formatPaymentDescription,
  getPaymentHistoryDescription,
  parseMoney,
  getContacts,
  getFinancialSummary,
  getMembership,
  getPaymentScheduleSummary,
  buildMembershipMakePaymentPreset,
  getPayments,
  getMembershipCatalogListPrice,
  isPaymentWindowOpen,
  isAcceleratedMembershipRenewalDue,
  syncAcceleratedScheduleClock,
  needsSalesforceMembershipScheduleSetup,
  getSalesforceAssignedGroup,
  hasRealMembershipGroup,
  getPaymentCrmStatus,
  getPaymentStatusBadgeClass,
  getPledgeCommitmentAmount,
  getPledgePaidTotal,
  getMembershipDueNow,
} from '../utils/portalData';
import {
  // markPostLoginStepperPending,
  // getPostLoginStepperEntryPath,
  startChooseMembershipStepper,
  startSalesforceMembershipSchedulePayment,
  startPortalMembershipRenewal,
} from '../onboard/utils/postLoginStepper';
import {
  getProratedMembershipCommitment,
  isMembershipRenewalWindowOpen,
  getMembershipYearAction,
  isMembershipSelectionOpen,
  formatMembershipSelectionOpenDate,
} from '../utils/portalFiscalYear';
// import { isMembershipRenewalWindowOpen } from '../utils/portalFiscalYear';
import { showToast } from '../utils/toast';

function GuestMembershipInviteBanner({ firstName, onBecomeMember }) {
  return (
    <div className="renewed-membership-banner guest-membership-invite-banner">
      <div className="renewed-banner-left">
        <div className="renewed-banner-icon-wrapper">
          <span className="renewed-banner-sparkle sp-top-left">✦</span>
          <span className="renewed-banner-sparkle sp-top-right">✦</span>
          <span className="renewed-banner-sparkle sp-bottom-left">✦</span>
          <span className="renewed-banner-sparkle sp-bottom-right">✦</span>
          <div className="renewed-banner-shield-circle">
            <Handshake size={38} strokeWidth={2.2} />
          </div>
        </div>

        <div className="renewed-banner-body">
          <h2 className="renewed-banner-title">Join Our Community, {firstName}!</h2>
          <p className="renewed-banner-sub">
            You haven&apos;t selected a membership yet. Choose a plan to unlock payments,
            household benefits, and full access to Chabad of Bedford.
          </p>
          <div className="renewed-banner-pill">
            <div className="renewed-pill-icon">
              <Heart size={18} />
            </div>
            <div className="renewed-pill-text">
              <strong>Membership unlocks payments and community benefits</strong>
              <span>Select your tier in a few quick steps to get started.</span>
            </div>
          </div>
          <div className="expired-banner-actions">
            <button
              type="button"
              className="dash-btn-primary expired-renew-btn"
              onClick={onBecomeMember}
            >
              Become a Member
              <ArrowUpRight size={16} style={{ marginLeft: 6 }} />
            </button>
          </div>
        </div>
      </div>

      <div className="renewed-banner-right">
        <div className="renewed-right-divider" aria-hidden="true" />
        <div className="renewed-right-content">
          <div className="renewed-right-badge">
            <Star size={16} />
          </div>
          <p className="renewed-right-text">
            Your support helps us strengthen our community and make a lasting impact.
          </p>
          <span className="renewed-script-note">We can&apos;t wait to welcome you! ♡</span>
        </div>
      </div>
    </div>
  );
}

/** 1 June – 31 August: registered, but membership selection opens 1 September. */
function MembershipOpensSoonBanner({ firstName, openDateLabel }) {
  return (
    <div className="renewed-membership-banner guest-membership-invite-banner">
      <div className="renewed-banner-left">
        <div className="renewed-banner-icon-wrapper">
          <span className="renewed-banner-sparkle sp-top-left">✦</span>
          <span className="renewed-banner-sparkle sp-top-right">✦</span>
          <span className="renewed-banner-sparkle sp-bottom-left">✦</span>
          <span className="renewed-banner-sparkle sp-bottom-right">✦</span>
          <div className="renewed-banner-shield-circle">
            <Calendar size={38} strokeWidth={2.2} />
          </div>
        </div>

        <div className="renewed-banner-body">
          <h2 className="renewed-banner-title">Thank You for Registering, {firstName}!</h2>
          <p className="renewed-banner-sub">
            Your household details are saved. Membership for the new year opens on {openDateLabel} —
            you&apos;ll be able to choose your membership here from that date.
          </p>
          <div className="renewed-banner-pill">
            <div className="renewed-pill-icon">
              <Heart size={18} />
            </div>
            <div className="renewed-pill-text">
              <strong>Membership opens on {openDateLabel}</strong>
              <span>We&apos;ll be ready to welcome you as a member then.</span>
            </div>
          </div>
        </div>
      </div>

      <div className="renewed-banner-right">
        <div className="renewed-right-divider" aria-hidden="true" />
        <div className="renewed-right-content">
          <div className="renewed-right-badge">
            <Star size={16} />
          </div>
          <p className="renewed-right-text">
            Your support helps us strengthen our community and make a lasting impact.
          </p>
          <span className="renewed-script-note">See you in September! ♡</span>
        </div>
      </div>
    </div>
  );
}

export default function DashboardHome({
  theme,
  user,
  sfData,
  paymentsDisabled = false,
  onNavigate,
  onDonate,
}) {
  const firstName =
    sfData?.name?.split(' ')[0] ||
    user?.name?.split(' ')[0] ||
    user?.email?.split('@')[0] ||
    'Member';

  const contacts = getContacts(sfData);
  const membership = getMembership(sfData);
  const summary = getFinancialSummary(sfData);
  const payments = getPayments(sfData);
  const recentPayments = payments.slice(0, 4);
  const totalContributed = formatMoney(summary.totalContributed || summary.contributed);
  const schedule = getPaymentScheduleSummary(sfData);

  // Total Contributed: pledge Paid total from MAKE_PAYMENTS_WEBHOOK_URL, not the payment rows.
  const contributedYtd = formatMoney(getPledgePaidTotal(sfData));
  // Previous (commented out): sum of payment rows
  // const contributedYtd = summary.contributedYtd || totalContributed || '$2824.00';
  const needsSfMembershipPay = needsSalesforceMembershipScheduleSetup(sfData);
  const [, setScheduleTick] = useState(0);
  useEffect(() => {
    syncAcceleratedScheduleClock(sfData);
    // Poll so 1/5/10 min windows refresh Make Payment / renewal promptly.
    const id = window.setInterval(() => {
      syncAcceleratedScheduleClock(sfData);
      setScheduleTick((n) => n + 1);
    }, 2000);
    return () => window.clearInterval(id);
  }, [sfData]);
  const acceleratedRenewalDue = isAcceleratedMembershipRenewalDue(sfData);
  const canPayNow = isPaymentWindowOpen(sfData) || needsSfMembershipPay || acceleratedRenewalDue;
  // Full membership payment complete → hide Upcoming/Next Payment card (code kept below).
  const isFullPaymentComplete = Boolean(schedule.paidInFull) && !needsSfMembershipPay && !acceleratedRenewalDue;
  const hideUpcomingPaymentCard = !needsSfMembershipPay
    && parseMoney(summary.outstanding) <= 0
    && parseMoney(membership.annualCommitment) > 0
    && !acceleratedRenewalDue;
  const membershipYearAction = getMembershipYearAction(sfData);
  const showMembershipRenewal = isMembershipRenewalWindowOpen(sfData) || acceleratedRenewalDue;
  const hideCompletePaymentBox = showMembershipRenewal;
  // Salesforce OneCRM__Amount_Outstanding__c when Make returns pledges.
  // Fallback when that field is missing: remaining-months catalog calc
  // (same as Contribution Schedule), not Family $2244. See getPledges.
  const catalogListPrice = getMembershipCatalogListPrice(sfData);
  const crmCommitment = parseMoney(membership.annualCommitment);
  const remainingMonthsFallback = getProratedMembershipCommitment(catalogListPrice || crmCommitment);
  const sfOutstanding = parseMoney(summary.outstanding);
  const outstandingAmount = sfOutstanding > 0
    ? sfOutstanding
    : (needsSfMembershipPay ? remainingMonthsFallback : 0);
  const hasOutstandingBalance = outstandingAmount > 0;
  const outstandingDisplay = formatMoney(outstandingAmount);
  // Commitment badge: Salesforce pledge OneCRM__Amount__c (total), not the outstanding balance.
  const pledgeCommitment = getPledgeCommitmentAmount(sfData);
  // Previous (commented out): calculated outstanding (prorated commitment − paid)
  // const catalogListPrice = getMembershipCatalogListPrice(sfData);
  // const paidTowardMembership = parseMoney(summary.totalContributed)
  //   || parseMoney(summary.contributed)
  //   || 0;
  // const crmCommitment = parseMoney(membership.annualCommitment);
  // const proratedFromCatalog = getProratedMembershipCommitment(catalogListPrice || crmCommitment);
  // const periodCommitment = crmCommitment > 0 && Math.abs(crmCommitment - proratedFromCatalog) < 1
  //   ? crmCommitment
  //   : proratedFromCatalog;
  // const outstandingDisplay = formatMoney(Math.max(periodCommitment - paidTowardMembership, 0));
  // Previous (commented out): prorated CRM commitment a second time (935/12*5 = 389.58)
  // const renewalAnnual = parseMoney(membership.annualCommitment) || parseMoney(summary.outstanding) || 0;
  // const renewalProratedAmount = getProratedMembershipCommitment(renewalAnnual);
  // const outstandingDisplay = formatMoney(renewalProratedAmount);
  // Previous (commented out): outstanding card always showed the full CRM balance
  // const outstandingDisplay = formatMoney(summary.outstanding);

  const handleBecomeMember = () => {
    // Previous (commented out): always opened full stepper (Spouse first)
    // markPostLoginStepperPending();
    // window.location.assign(getPostLoginStepperEntryPath());
    startChooseMembershipStepper(sfData);
  };

  const handleSfMembershipPay = () => {
    try {
      startSalesforceMembershipSchedulePayment(sfData);
    } catch (err) {
      showToast({ message: err.message || 'Unable to start membership payment.', type: 'error' });
    }
  };

  // Membership Balance banner: pay the amount due now on the existing pledge
  // (payment only, applied to that pledge; no new pledge, no new schedule).
  const handlePayMembershipDue = () => {
    const dueNow = getMembershipDueNow(sfData);
    const amount = dueNow.due > 0 ? dueNow.due : Math.min(dueNow.monthly, dueNow.outstanding);
    if (!(amount > 0) || !dueNow.pledgeId) {
      showToast({ message: 'No membership payment is due right now.', type: 'info' });
      return;
    }
    onDonate?.({
      amount: amount.toFixed(2),
      type: 'Campaign',
      subType: 'Membership',
      billingMode: 'one-time',
      frequency: 'Annual',
      existingPledgeId: dueNow.pledgeId,
      readOnly: true,
      memo: `Membership payment toward ${sfData?.membershipYear?.subType || 'membership'} pledge`,
    });
  };

  const handlePayClick = () => {
    if (needsSfMembershipPay) {
      handleSfMembershipPay();
      return;
    }
    // Monthly / half-yearly: open Recurring at the Upcoming Payment amount ($187),
    // not One-Time full-year ($2244).
    onDonate?.(buildMembershipMakePaymentPreset(sfData));
  };

  if (paymentsDisabled) {
    // Previous (commented out): special $0 + group badge layout for non-portal SF groups.
    // Now those users use the same paid-tier dashboard (via isGuestUser=false) with $0 amounts.
    // const sfGroup = getSalesforceAssignedGroup(sfData);
    // const isUndefinedPortalGroup = Boolean(sfGroup && !hasRealMembershipGroup(sfGroup));
    // if (isUndefinedPortalGroup) { return ( ... $0 cards ... ); }

    return (
      <div className="member-dashboard" style={{ width: '100%' }}>
        <div className="member-dashboard-main" style={{ width: '100%' }}>
          <div className="dash-welcome-card glass-panel" style={{ width: '100%' }}>
            <div className="dash-welcome-text">
              <h2>Welcome, {firstName}!</h2>
              <p>Explore membership benefits and join our Chabad Bedford community.</p>
            </div>
            <BuildingSketch theme={theme} className="dash-welcome-sketch" />
          </div>

          {isMembershipSelectionOpen() ? (
            <GuestMembershipInviteBanner
              firstName={firstName}
              onBecomeMember={handleBecomeMember}
            />
          ) : (
            <MembershipOpensSoonBanner
              firstName={firstName}
              openDateLabel={formatMembershipSelectionOpenDate()}
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="member-dashboard" style={{ width: '100%' }}>
      <div className="member-dashboard-main" style={{ width: '100%' }}>
        {/* Welcome Header */}
        <div className="dash-welcome-card glass-panel" style={{ width: '100%' }}>
          <div className="dash-welcome-text">
            <h2>Welcome back, {firstName}!</h2>
            <p>Here&apos;s an overview of your membership and financial activity.</p>
          </div>
          <BuildingSketch theme={theme} className="dash-welcome-sketch" />
        </div>

        {/* Renew (no pledge for this year) or Pay (this year's pledge has a balance) — from sfData.membershipYear. */}
        {/* Pay only once the next installment is due (e.g. on Dec 1), same as the Make Payment button. */}
        {membershipYearAction === 'pay' && canPayNow && !acceleratedRenewalDue && (
          <MembershipRenewalBanner
            sfData={sfData}
            mode="pay"
            actionLabel="Pay Membership"
            onRenew={handlePayMembershipDue}
            // Previous (commented out): opened Contribution Schedule, which created a new pledge
            // onRenew={handleSfMembershipPay}
          />
        )}
        {showMembershipRenewal && (
          <MembershipRenewalBanner
            sfData={sfData}
            actionLabel="Renew Membership"
            onRenew={() => startPortalMembershipRenewal(sfData)}
            // Previous (commented out): outstanding balance changed this banner to Pay Membership
            // actionLabel={hasOutstandingBalance ? 'Pay Membership' : 'Renew Membership'}
            // onRenew={hasOutstandingBalance
            //   ? handleSfMembershipPay
            //   : () => startPortalMembershipRenewal(sfData)}
          />
        )}

        {needsSfMembershipPay && !hideCompletePaymentBox && (
          <div
            className="glass-panel"
            style={{
              width: '100%',
              marginTop: '18px',
              padding: '18px 22px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
              flexWrap: 'wrap',
              border: '1px solid rgba(196, 149, 74, 0.35)',
              background: 'linear-gradient(135deg, rgba(196, 149, 74, 0.08), rgba(255,255,255,0.4))',
            }}
          >
            <div>
              <strong style={{ display: 'block', fontSize: '16px', marginBottom: '4px' }}>
                Complete your membership payment
              </strong>
              <span style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Your membership is ready. Choose the payment option that works best for you.
                {/* Previous (commented out):
                Your membership was set in Salesforce. Choose monthly, half-yearly, or pay in full to continue.
                */}
              </span>
            </div>
            <PaymentActionButton className="dash-btn-gold" onClick={handleSfMembershipPay}>
              Pay Membership
              <ArrowUpRight size={14} style={{ marginLeft: '4px' }} />
            </PaymentActionButton>
          </div>
        )}

        {/* 3 Executive Summary Cards (2 when Upcoming Payment is hidden after full pay) */}
        <div className="dash-balance-row" style={{ display: 'grid', gridTemplateColumns: hideUpcomingPaymentCard ? 'repeat(2, 1fr)' : 'repeat(3, 1fr)', gap: '22px', width: '100%' }}>
          
          {/* Card 1: Total Contributed YTD */}
          <div className="dash-balance-card glass-panel dash-card-fancy" style={{ padding: '28px 30px', minHeight: '195px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', position: 'relative', overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div className="dash-icon-wrapper gold-glow">
                  <TrendingUp size={18} />
                </div>
                <span className="dash-card-title">Total Contributed (YTD)</span>
              </div>
              {/* Previous (commented out): payments count badge, hidden
              <span className="dash-pill-badge gold">
                {summary.paymentCount ? `${summary.paymentCount} Payments` : 'CRM Synced'}
              </span> */}
            </div>

            <div style={{ margin: '14px 0 6px 0' }}>
              <div style={{ fontSize: '32px', fontWeight: 800, fontFamily: 'var(--font-heading)', color: '#10b981', letterSpacing: '-0.5px' }}>
                {contributedYtd}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '8px', borderTop: '1px solid var(--border-color)' }}>
              <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>Since 2026 To Till Date</span>
            </div>
          </div>

          {/* Card 2: Outstanding Balance */}
          <div className="dash-balance-card glass-panel dash-card-fancy" style={{ padding: '28px 30px', minHeight: '195px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', position: 'relative', overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div className="dash-icon-wrapper red-glow">
                  <DollarSign size={18} />
                </div>
                <span className="dash-card-title">Outstanding Balance</span>
              </div>
              <span className="dash-pill-badge red">
                {pledgeCommitment > 0 ? `Commitment ${formatMoney(pledgeCommitment)}` : 'Due Balance'}
                {/* Previous (commented out): badge repeated the outstanding amount
                {outstandingAmount > 0 ? `Commitment ${outstandingDisplay}` : 'Due Balance'}
                */}
                {/* Previous (commented out): catalog annual (Family $2244) in the Outstanding card
                {membership.annualCommitment ? `Commitment ${membership.annualCommitment}` : 'Due Balance'}
                */}
              </span>
            </div>

            <div style={{ margin: '14px 0 6px 0' }}>
              <div style={{ fontSize: '32px', fontWeight: 800, fontFamily: 'var(--font-heading)', color: '#ef4444', letterSpacing: '-0.5px' }}>
                {outstandingDisplay}
                {/* Previous (commented out): always showed the full CRM outstanding
                {formatMoney(summary.outstanding)}
                */}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', paddingTop: '4px' }}>
              {needsSfMembershipPay && hasOutstandingBalance ? (
                <PaymentActionButton
                  className="dash-btn-gold-action"
                  onClick={handleSfMembershipPay}
                >
                  Pay Membership
                  <ArrowUpRight size={14} style={{ marginLeft: '4px' }} />
                </PaymentActionButton>
              ) : showMembershipRenewal ? (
                <PaymentActionButton
                  className="dash-btn-gold-action"
                  onClick={() => startPortalMembershipRenewal(sfData)}
                >
                  Renew Membership
                  <ArrowUpRight size={14} style={{ marginLeft: '4px' }} />
                </PaymentActionButton>
              ) : canPayNow ? (
                <PaymentActionButton
                  className="dash-btn-gold-action"
                  onClick={handlePayClick}
                >
                  Make Payment
                  <ArrowUpRight size={14} style={{ marginLeft: '4px' }} />
                </PaymentActionButton>
              ) : null}
              {/* Previous (commented out): any leftover balance kept showing Pay Membership
                  after the member already paid / set a monthly schedule
              {hasOutstandingBalance ? (
                <PaymentActionButton
                  className="dash-btn-gold-action"
                  onClick={handleSfMembershipPay}
                >
                  Pay Membership
                  <ArrowUpRight size={14} style={{ marginLeft: '4px' }} />
                </PaymentActionButton>
              ) : showMembershipRenewal ? (
                <PaymentActionButton
                  className="dash-btn-gold-action"
                  onClick={() => startPortalMembershipRenewal(sfData)}
                >
                  Renew Membership
                  <ArrowUpRight size={14} style={{ marginLeft: '4px' }} />
                </PaymentActionButton>
              ) : canPayNow && (
                <PaymentActionButton
                  className="dash-btn-gold-action"
                  onClick={handlePayClick}
                >
                  {needsSfMembershipPay ? 'Pay Membership' : 'Make Payment'}
                  <ArrowUpRight size={14} style={{ marginLeft: '4px' }} />
                </PaymentActionButton>
              )}
              */}
              {/* Previous (commented out): renewal season always used Renew Membership
              {showMembershipRenewal ? (
                <PaymentActionButton
                  className="dash-btn-gold-action"
                  onClick={() => startPortalMembershipRenewal(sfData)}
                >
                  Renew Membership
                  <ArrowUpRight size={14} style={{ marginLeft: '4px' }} />
                </PaymentActionButton>
              ) : canPayNow && (
                ...
              )}
              */}
            </div>
          </div>

          {/* Card 3: Next / Upcoming Payment — hidden when paid in full (do not delete) */}
          {!hideUpcomingPaymentCard && (
          <div className="dash-balance-card glass-panel dash-card-fancy" style={{ padding: '28px 30px', minHeight: '195px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', position: 'relative', overflow: 'hidden' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div className="dash-icon-wrapper blue-glow">
                  <Calendar size={18} />
                </div>
                <span className="dash-card-title">
                  Upcoming Payment
                  {/* Previous (commented out): Next Payment, or Upcoming only when paid in full
                  {isFullPaymentComplete ? 'Upcoming Payment' : 'Next Payment'}
                  Next Payment
                  */}
                </span>
              </div>
              {/* SF membership set but schedule not chosen yet — no Annual/frequency badge */}
              {!needsSfMembershipPay && schedule.frequencyLabel && schedule.frequencyLabel !== '—' && (
                <span className="dash-pill-badge blue">
                  {schedule.frequencyLabel}
                </span>
              )}
              {/* Previous (commented out): always showed frequency even before Pay Membership schedule setup
              {schedule.frequencyLabel && schedule.frequencyLabel !== '—' && (
                <span className="dash-pill-badge blue">
                  {schedule.frequencyLabel}
                </span>
              )}
              */}
            </div>

            <div style={{ margin: '14px 0 6px 0' }}>
              <div style={{ fontSize: '32px', fontWeight: 800, fontFamily: 'var(--font-heading)', color: 'var(--text-primary)', letterSpacing: '-0.5px' }}>
                {/* Awaiting SF schedule setup OR paid in full → show $0.00 */}
                {needsSfMembershipPay || isFullPaymentComplete
                  ? formatMoney(0)
                  : schedule.nextPaymentAmountDisplay}
                {/* Previous (commented out):
                {needsSfMembershipPay ? formatMoney(0) : schedule.nextPaymentAmountDisplay}
                {schedule.nextPaymentAmountDisplay}
                */}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: '8px', borderTop: '1px solid var(--border-color)' }}>
              <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                {needsSfMembershipPay
                  ? 'No scheduled billing'
                  : (schedule.nextPaymentDate
                    ? `Scheduled: ${schedule.nextPaymentDateDisplay}`
                    : 'No scheduled billing')}
                {/* Previous (commented out): invented Scheduled date before contribution schedule was chosen
                {schedule.nextPaymentDate ? `Scheduled: ${schedule.nextPaymentDateDisplay}` : 'No scheduled billing'}
                */}
              </span>
              {/* Auto-pay removed from Next Payment card
              {!needsSfMembershipPay && (
                <span style={{ fontSize: '12px', color: '#10b981', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <ShieldCheck size={14} /> Auto-pay
                </span>
              )}
              <span style={{ fontSize: '12px', color: '#10b981', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '4px' }}>
                <ShieldCheck size={14} /> Auto-pay
              </span>
              */}
            </div>
          </div>
          )}
          {/* Previous (commented out): always showed Upcoming/Next Payment after full pay
          <div className="dash-balance-card ... Upcoming Payment ... />
          */}

        </div>

        {/* Recent Payments & Household Summary */}
        <div className="dash-split-row" style={{ width: '100%' }}>
          <div className="dash-panel glass-panel">
            <div className="dash-panel-header">
              <h3>Recent Payments</h3>
            </div>
            <div className="table-wrapper">
              <table className="members-table dash-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Description</th>
                    <th>Amount</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {recentPayments.length ? recentPayments.map((row, i) => (
                    <tr key={row.id || i}>
                      <td>{formatDisplayDate(row.date)}</td>
                      <td>{getPaymentHistoryDescription(row)}</td>
                      {/* Previous (commented out): showed Stripe when method was the processor
                      <td>{formatPaymentDescription(row.method || row.type)}</td>
                      <td>{row.method || row.type || '—'}</td>
                      */}
                      <td>{row.amount || '—'}</td>
                      {/* Salesforce OneCRM__Status__c, colored by status */}
                      <td>
                        <span className={`badge ${getPaymentStatusBadgeClass(getPaymentCrmStatus(row))}`}>
                          {getPaymentCrmStatus(row) || '—'}
                        </span>
                      </td>
                      {/* Previous (commented out): always green, simplified Paid/Pending
                      <td><span className="badge badge-active">{row.status || '—'}</span></td>
                      */}
                    </tr>
                  )) : (
                    <tr>
                      <td colSpan={4} className="portal-empty-table">No payments on file.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <button type="button" className="dash-view-all" onClick={() => onNavigate('payments')}>
              View all payments
            </button>
          </div>

          <div className="dash-panel glass-panel">
            <div className="dash-panel-header">
              <h3>Household Summary</h3>
            </div>
            {contacts.length ? (
              <ul className="dash-household-list">
                {contacts.map((person) => {
                  const initials = person.name?.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase() || '?';
                  const tag = person.isPrimary ? 'Owner' : 'Member';
                  const tagClass = person.isPrimary ? 'owner' : 'member';
                  return (
                    <li key={person.id || person.contactId || person.name} className="dash-household-item">
                      <div className="dash-household-avatar">{initials}</div>
                      <div className="dash-household-info">
                        <strong>{person.name}</strong>
                        <span>{person.role}</span>
                      </div>
                      <span className={`dash-role-tag ${tagClass}`}>{tag}</span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="portal-empty-table">No household members on file.</div>
            )}
            <button type="button" className="dash-view-all" onClick={() => onNavigate('household')}>
              View all members
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
