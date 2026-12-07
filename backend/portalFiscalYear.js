/** Portal payment window: Sep 1 through Aug 31 (resets each September). */
const FISCAL_START_MONTH = 9;
const FISCAL_START_DAY = 1;
const FISCAL_END_MONTH = 8;
const FISCAL_END_DAY = 31;

function toYmd(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  const normalized = String(value ?? '').trim();
  if (!normalized) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(normalized)) return normalized.slice(0, 10);

  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) return '';
  return toYmd(new Date(parsed));
}

function getPortalFiscalYearRange(referenceDate = new Date()) {
  const refYmd = toYmd(referenceDate) || toYmd(new Date());
  const [year, month] = refYmd.split('-').map(Number);
  const startYear = month >= FISCAL_START_MONTH ? year : year - 1;
  const endYear = startYear + 1;

  return {
    startDate: `${startYear}-09-01`,
    endDate: `${endYear}-08-31`,
    startYear,
    endYear,
  };
}

function isDateInPortalFiscalYear(date, referenceDate = new Date()) {
  const ymd = toYmd(date);
  if (!ymd) return false;
  const { startDate, endDate } = getPortalFiscalYearRange(referenceDate);
  return ymd >= startDate && ymd <= endDate;
}

function formatPortalFiscalYearLabel(range = getPortalFiscalYearRange()) {
  const format = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  };

  return `${format(range.startDate)} – ${format(range.endDate)}`;
}

/**
 * Membership year Sub Type for a date (Chabad Bedford, New York time):
 * Sep 1 – Dec 31 → "Membership YYYY-(YYYY+1)", Jan 1 – Aug 31 → "Membership (YYYY-1)-YYYY".
 * e.g. Nov 4, 2026 → "Membership 2026-2027"; Jul 10, 2027 → "Membership 2026-2027".
 */
function getMembershipSubType(referenceDate = new Date()) {
  const nyYmd = referenceDate.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const { startYear, endYear } = getPortalFiscalYearRange(nyYmd);
  return `Membership ${startYear}-${endYear}`;
}

/** True when text names this membership year: "2026-2027", "26-27", "2026 - 2027", "2026/2027", "2026-27". */
function namesMembershipYear(text, startYear, endYear) {
  const full = (y) => (String(y).length === 2 ? 2000 + Number(y) : Number(y));
  return [...String(text || '').matchAll(/(\d{4}|\d{2})\s*[-–—/]\s*(\d{4}|\d{2})/g)]
    .some(([, from, to]) => full(from) === startYear && full(to) === endYear);
}

/**
 * The member's status for the current membership year, from the Salesforce pledges
 * returned by MAKE_PAYMENTS_WEBHOOK_URL. The portal shows Renew / Pay from this alone:
 *   pledgeFound false          → Renew Membership
 *   pledgeFound, outstanding>0 → Pay Membership
 *   pledgeFound, outstanding 0 → paid, nothing to show
 */
function getMembershipYearStatus(pledges = [], referenceDate = new Date()) {
  const nyYmd = referenceDate.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const { startYear, endYear } = getPortalFiscalYearRange(nyYmd);
  const money = (value) => parseFloat(String(value ?? '').replace(/[^0-9.-]/g, '')) || 0;
  const pledge = pledges.find((p) => {
    const blob = `${p.subType || ''} ${p.purpose || ''} ${p.name || ''}`;
    return /membership/i.test(blob) && namesMembershipYear(blob, startYear, endYear);
  });
  return {
    subType: `Membership ${startYear}-${endYear}`,
    startYear,
    endYear,
    pledgeFound: Boolean(pledge),
    pledgeId: pledge?.id || '',
    pledgeSubType: pledge?.subType || '',
    total: pledge ? money(pledge.total || pledge.amount) : 0,
    paid: pledge ? money(pledge.paid) : 0,
    outstanding: pledge ? money(pledge.outstanding) : 0,
    // Pledge date (OneCRM__Date__c): first month of the plan, for the amount due now.
    date: pledge ? String(pledge.date || '').slice(0, 10) : '',
  };
}

module.exports = {
  getMembershipSubType,
  getMembershipYearStatus,
  getPortalFiscalYearRange,
  isDateInPortalFiscalYear,
  formatPortalFiscalYearLabel,
  toYmd,
};
