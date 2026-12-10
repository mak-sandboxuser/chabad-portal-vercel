require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { verifyToken, createClerkClient } = require('@clerk/backend');
const db = require('./db');
const {
  parseMakePayload,
  extractPortalDataFromPayload,
  extractSearchContactsFromPayload,
  memberDetailsToSearchContact,
  mergeContactsList,
  mergeHouseholdPortalData,
  mergePaymentsRemoteAndLocal,
  filterNormalizedPayments,
  extractCardsFromPayload,
} = require('./portalDataMapper');
const { getPortalFiscalYearRange, formatPortalFiscalYearLabel, getMembershipSubType, getMembershipYearStatus } = require('./portalFiscalYear');
const { validateAddFamilyMemberRequest } = require('./householdMemberRules');

const clerkClient = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
const stripe = process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null;

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'supersecretkeyformagiclinks';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5174';
const CHECKOUT_SUCCESS_URL = `${FRONTEND_URL}/payment-success?payment=success&session_id={CHECKOUT_SESSION_ID}`;
const CHECKOUT_CANCEL_URL = `${FRONTEND_URL}/?payment=cancel`;
const processedCheckoutSessions = new Set();
const processingCheckoutSessions = new Set();
const SESSION_CLOCK_SKEW_MS = Number.parseInt(process.env.SESSION_CLOCK_SKEW_MS || '300000', 10);
const DEV_LOCALHOST_ORIGIN = /^https?:\/\/localhost(?::\d+)?$/;
const VERCEL_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*vercel\.app$/i;

console.log('[ENV] MAKE_PAYMENTS_WEBHOOK_URL =', process.env.MAKE_PAYMENTS_WEBHOOK_URL || '(missing)');
console.log('[ENV] MAKE_GET_CARD_URL =', process.env.MAKE_GET_CARD_URL || '(missing)');
console.log('[ENV] MAKE_ADD_CREDIT_CARD =', process.env.MAKE_ADD_CREDIT_CARD || '(missing)');
console.log('[ENV] MAKE_MEMBERSHIP_AMOUNT_UPDATE =', process.env.MAKE_MEMBERSHIP_AMOUNT_UPDATE || '(missing)');
console.log('[ENV] MAKE_MASTER_PLEDGE_UPDATE =', process.env.MAKE_MASTER_PLEDGE_UPDATE || '(missing)');
console.log('[ENV] MAKE_UPDATE_PAYMENT_MEETHOD_URL =', process.env.MAKE_UPDATE_PAYMENT_MEETHOD_URL || process.env.MAKE_UPDATE_PAYMENT_METHOD_URL || '(missing)');
console.log('[ENV] MAKE_QUICK_PAYMENT_WEBHOOK_URL =', process.env.MAKE_QUICK_PAYMENT_WEBHOOK_URL || '(missing)');
console.log('[ENV] MAKE_STRIPE_PAYMENT_WEBHOOK_URL =', process.env.MAKE_STRIPE_PAYMENT_WEBHOOK_URL || '(missing)');

function isAllowedCorsOrigin(origin) {
  if (!origin) return true;
  if (origin === FRONTEND_URL) return true;
  if (DEV_LOCALHOST_ORIGIN.test(origin)) return true;
  if (VERCEL_ORIGIN.test(origin)) return true;
  const extras = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return extras.includes(origin);
}

async function verifyClerkSessionToken(token) {
  /* ==========================================================================
     CLERK SESSION VERIFICATION (COMMENTED OUT FOR DIRECT JWT LOGIN)
     ==========================================================================
  return verifyToken(token, {
    secretKey: process.env.CLERK_SECRET_KEY,
    clockSkewInMs: SESSION_CLOCK_SKEW_MS,
  });
  ========================================================================== */
  // Previous (commented out): any JWT signed with JWT_SECRET was a session (incl. emailed link tokens)
  // return jwt.verify(token, JWT_SECRET);
  const decoded = jwt.verify(token, JWT_SECRET);
  if (decoded?.purpose === MAGIC_LINK_PURPOSE) {
    throw new Error('Session expired or invalid. Please sign in again.');
  }
  return decoded;
}

/* --------------------------------------------------------------------------
   Magic-link login + dev tokens
   -------------------------------------------------------------------------- */
const MAGIC_LINK_PURPOSE = 'magic_link';
const MAGIC_LINK_TTL = '15m';
const SESSION_TTL = '30d';
// One-time use: link ids already exchanged for a session (id -> expiry ms).
const usedMagicLinkIds = new Map();

// "dev:<email>" / dev_token_for_testing log in as anyone — only when explicitly
// enabled (ALLOW_DEV_TOKENS=true in local backend/.env). Never on the live server.
function devTokensAllowed() {
  return process.env.ALLOW_DEV_TOKENS === 'true';
}

// Testing switch on the login page: sign in as a member without the emailed link.
// Only when ALLOW_DIRECT_LOGIN=true — otherwise anyone could log in as any member.
function directLoginAllowed() {
  return process.env.ALLOW_DIRECT_LOGIN === 'true';
}

function isDevToken(token) {
  return token === 'dev_token_for_testing' || (typeof token === 'string' && token.startsWith('dev:'));
}

function isAllowedDevToken(token) {
  return isDevToken(token) && devTokensAllowed();
}

function devTokenEmail(token, fallback = '') {
  if (typeof token === 'string' && token.startsWith('dev:')) return token.substring(4).toLowerCase();
  return String(fallback || '').toLowerCase();
}

function signSessionToken(email) {
  return jwt.sign({ sub: email, email }, JWT_SECRET, { expiresIn: SESSION_TTL });
}

function pruneUsedMagicLinks() {
  const now = Date.now();
  for (const [id, exp] of usedMagicLinkIds) {
    if (exp < now) usedMagicLinkIds.delete(id);
  }
}

app.use(cors({
  origin(origin, callback) {
    if (isAllowedCorsOrigin(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error(`CORS blocked for origin: ${origin}`));
  },
}));
app.use(express.json());

// Global variable to hold last sent link for developer helper banner
let devLastLink = '';
let devLastEmailUrl = '';

function cleanEmailForSalesforce(emailStr) {
  if (!emailStr) return '';
  const lower = emailStr.trim().toLowerCase();
  return lower.replace(/\+clerk_test(?=@)/i, '');
}

// Cache Salesforce member profile details in memory
let userSalesforceData = {};

function sanitizeSalesforceId(value) {
  const normalized = (value || '').trim();
  return /^[a-zA-Z0-9]{15,18}$/.test(normalized) ? normalized : '';
}

function sanitizeContactId(value) {
  const normalized = sanitizeSalesforceId(value);
  return normalized.startsWith('003') ? normalized : '';
}

function sanitizeAccountId(value) {
  const normalized = sanitizeSalesforceId(value);
  return normalized.startsWith('001') ? normalized : '';
}

const MEMBER_LOOKUP_CACHE_TTL = 5 * 60 * 1000; // 5 minutes cache
const memberLookupCache = new Map(); // email -> { data, timestamp }

function clearMemberLookupCache(email) {
  if (!email) return;
  const emailLower = email.toLowerCase();
  console.log(`[Cache Invalidation] Clearing cached Salesforce member lookup for ${emailLower}`);
  memberLookupCache.delete(emailLower);
}

async function lookupSalesforceMember(email) {
  const emailLower = email.toLowerCase();

  const cached = memberLookupCache.get(emailLower);
  if (cached && (Date.now() - cached.timestamp < MEMBER_LOOKUP_CACHE_TTL)) {
    console.log(`[Cache Hit] Returning cached Salesforce member lookup for ${emailLower}`);
    return cached.data;
  }

  const webhookUrl = process.env.MAKE_WEBHOOK_URL;

  const sanitizeName = (value) => {
    const normalized = (value || '').trim();
    if (normalized.length < 2) return '';
    const blocked = new Set(['firstname', 'lastname', 'contactid', 'found', 'role', 'null', 'undefined']);
    return blocked.has(normalized.toLowerCase()) ? '' : normalized;
  };

  if (!webhookUrl) {
    console.error('MAKE_WEBHOOK_URL is not configured — cannot verify Salesforce membership.');
    return { found: false, error: 'membership_check_unavailable' };
  }

  try {
    const makeResponse = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailLower }),
    });

    if (!makeResponse.ok) {
      console.error(`Make.com webhook returned ${makeResponse.status} for ${emailLower}`);
      return { found: false, error: 'membership_check_failed' };
    }

    const makeText = await makeResponse.text();
    console.log(`Make.com raw response for ${emailLower}:`, makeText);

    const payload = parseMakePayload(makeText);

    const readField = (field) => {
      if (payload && payload[field] != null && payload[field] !== '') {
        return String(payload[field]).trim();
      }
      const quoted = makeText.match(new RegExp(`"${field}"\\s*:\\s*"([^"]*)"`, 'i'));
      if (quoted) return quoted[1].trim();
      const unquoted = makeText.match(new RegExp(`"${field}"\\s*:\\s*([^\\r\\n,}{]+)`, 'i'));
      return unquoted ? unquoted[1].replace(/['"]/g, '').trim() : '';
    };

    const foundFlag = payload?.found === true
      || (typeof payload?.found === 'string' && payload.found.toLowerCase() === 'true')
      || /"found"\s*:\s*true/i.test(makeText);

    const foundFalse = payload?.found === false
      || (typeof payload?.found === 'string' && payload.found.toLowerCase() === 'false')
      || /"found"\s*:\s*false/i.test(makeText);

    if (!foundFlag && !foundFalse) {
      // Make answered without a result (e.g. "Accepted" while the scenario is busy or timed out).
      console.warn(`Make.com member check gave no result for ${emailLower} — treating as a failed check`);
      return { found: false, error: 'membership_check_failed' };
    }
    if (foundFalse) {
      return { found: false, error: 'unauthorized_member' };
    }

    const contactId = sanitizeContactId(readField('contactId'));
    if (!contactId) {
      console.warn(
        `Membership check rejected for ${emailLower}: Make returned found:true but no Salesforce contactId`
      );
      return { found: false, error: 'unauthorized_member' };
    }

    const firstName = sanitizeName(readField('firstName'));
    const lastName = sanitizeName(readField('lastName'));
    const role = readField('role') || 'Member';
    const name = [firstName, lastName].filter(Boolean).join(' ').trim()
      || emailLower.split('@')[0];

    const phone = readField('mobile') || readField('phone');
    const homePhone = readField('homePhone');
    const street = readField('street') || readField('mailingStreet') || readField('primaryStreet');
    const city = readField('city') || readField('mailingCity') || readField('primaryCity');
    const state = readField('state') || readField('mailingState') || readField('primaryState');
    const postalCode = readField('postalCode') || readField('mailingPostalCode') || readField('primaryPostalCode');
    const country = readField('country') || readField('mailingCountry') || readField('primaryCountry');
    const nickname = readField('nickname');
    const title = readField('title');
    const hebrewName = readField('hebrewName');
    const fathersHebrewName = readField('fathersHebrewName');
    const mothersHebrewName = readField('mothersHebrewName');
    const jewish = readField('jewish');
    const hebrewBirthdate = readField('hebrewBirthdate');
    const nextHebrewBirthday = readField('nextHebrewBirthday');
    const weddingDate = readField('weddingDate');
    const lifecycleStatus = readField('lifecycleStatus') || readField('status');
    const birthdate = readField('birthdate');
    const age = readField('age');
    const gender = readField('gender');
    const groups = readField('groups') || readField('group') || '';

    const lifecycle = {
      hebrewName,
      fathersHebrewName,
      mothersHebrewName,
      jewish,
      hebrewBirthdate,
      nextHebrewBirthday,
      weddingDate,
      lifecycleStatus,
    };

    const additional = { birthdate, age, gender };

    const memberDetails = {
      contactId,
      accountId: sanitizeAccountId(readField('accountId')),
      firstName,
      lastName,
      name,
      role: role || 'Member',
      email: emailLower,
      phone,
      mobile: phone,
      homePhone,
      street,
      city,
      state,
      postalCode,
      country,
      nickname,
      title,
      groups,
      ...lifecycle,
      ...additional,
      profile: {
        phone,
        mobile: phone,
        homePhone,
        street,
        city,
        state,
        postalCode,
        country,
        nickname,
        title,
        groups,
        accountName: readField('accountName') || name,
        lifecycle,
        ...lifecycle,
        additional,
        ...additional,
      },
    };

    memberDetails.portalData = extractPortalDataFromPayload(payload, memberDetails);

    if (!memberDetails.accountId) {
      const portalData = await lookupSalesforcePortalData(emailLower, contactId, memberDetails);
      memberDetails.accountId = sanitizeAccountId(portalData.accountId) || memberDetails.accountId;
      if (portalData.accountName) {
        memberDetails.profile.accountName = portalData.accountName;
      }
    }

    const result = {
      found: true,
      memberDetails,
    };
    memberLookupCache.set(emailLower, { data: result, timestamp: Date.now() });
    return result;
  } catch (err) {
    console.error('Error calling Make.com webhook:', err);
    return { found: false, error: 'membership_check_failed' };
  }
}

function authLog(step, details = {}) {
  const stamp = new Date().toISOString();
  console.log(`[AUTH ${stamp}] ${step}`, details);
}

function pickFirstNonEmpty(...values) {
  for (const value of values) {
    const normalized = (value ?? '').toString().trim();
    if (normalized) return normalized;
  }
  return '';
}

function buildLifecycleFromDetails(details = {}, profile = {}) {
  const lifecycle = profile.lifecycle || {};
  return {
    hebrewName: pickFirstNonEmpty(lifecycle.hebrewName, profile.hebrewName, details.hebrewName),
    fathersHebrewName: pickFirstNonEmpty(lifecycle.fathersHebrewName, profile.fathersHebrewName, details.fathersHebrewName),
    mothersHebrewName: pickFirstNonEmpty(lifecycle.mothersHebrewName, profile.mothersHebrewName, details.mothersHebrewName),
    jewish: pickFirstNonEmpty(lifecycle.jewish, profile.jewish, details.jewish),
    hebrewBirthdate: pickFirstNonEmpty(lifecycle.hebrewBirthdate, profile.hebrewBirthdate, details.hebrewBirthdate),
    nextHebrewBirthday: pickFirstNonEmpty(lifecycle.nextHebrewBirthday, profile.nextHebrewBirthday, details.nextHebrewBirthday),
    weddingDate: pickFirstNonEmpty(lifecycle.weddingDate, profile.weddingDate, details.weddingDate),
    lifecycleStatus: pickFirstNonEmpty(lifecycle.lifecycleStatus, profile.lifecycleStatus, details.lifecycleStatus, details.status),
  };
}

function buildAdditionalFromDetails(details = {}, profile = {}) {
  const additional = profile.additional || {};
  return {
    birthdate: pickFirstNonEmpty(additional.birthdate, profile.birthdate, details.birthdate),
    age: pickFirstNonEmpty(additional.age, profile.age, details.age),
    gender: pickFirstNonEmpty(additional.gender, profile.gender, details.gender),
  };
}

function buildProfileFromDetails(details = {}) {
  const profile = details.profile || {};
  const phone = pickFirstNonEmpty(profile.mobile, profile.phone, details.mobile, details.phone);
  const lifecycle = buildLifecycleFromDetails(details, profile);
  const additional = buildAdditionalFromDetails(details, profile);
  return {
    accountName: pickFirstNonEmpty(profile.accountName, details.name),
    phone,
    mobile: pickFirstNonEmpty(profile.mobile, details.mobile, phone),
    homePhone: pickFirstNonEmpty(profile.homePhone, details.homePhone),
    street: pickFirstNonEmpty(profile.street, details.street, profile.primaryStreet, details.primaryStreet),
    city: pickFirstNonEmpty(profile.city, details.city, profile.primaryCity, details.primaryCity),
    state: pickFirstNonEmpty(profile.state, details.state, profile.primaryState, details.primaryState),
    postalCode: pickFirstNonEmpty(
      profile.postalCode,
      details.postalCode,
      profile.primaryPostalCode,
      details.primaryPostalCode,
    ),
    country: pickFirstNonEmpty(profile.country, details.country, profile.primaryCountry, details.primaryCountry),
    nickname: pickFirstNonEmpty(profile.nickname, details.nickname),
    title: pickFirstNonEmpty(profile.title, details.title),
    lifecycle,
    ...lifecycle,
    additional,
    ...additional,
    householdDonationTotal: profile.householdDonationTotal || '$0.00',
    spiritual: profile.spiritual || {
      kosher: 'No',
      hasPushka: 'No',
      datePushkaLastEmptied: '',
    },
  };
}

function mergeArrayPreferRemote(remote = [], local = []) {
  if (Array.isArray(remote) && remote.length) return remote;
  if (Array.isArray(local) && local.length) return local;
  return [];
}

function parseMoney(value) {
  if (value == null || value === '') return 0;
  const normalized = String(value).replace(/[^0-9.-]/g, '');
  const amount = parseFloat(normalized);
  return Number.isFinite(amount) ? amount : 0;
}

function formatMoney(amount) {
  return `$${amount.toFixed(2)}`;
}

function deriveMembershipSummary(membership, financials, profile) {
  const payments = filterNormalizedPayments(financials?.payments || []);
  const paymentTotal = payments.reduce((sum, item) => sum + parseMoney(item.amount || item.total), 0);
  const pledges = financials?.pledges || [];
  const recurring = financials?.recurring || [];

  const membershipPledge = pledges.find(
    (p) => (p.type || '').toLowerCase() === 'membership'
      || (p.purpose || '').toLowerCase().includes('membership')
      || (p.name || '').toLowerCase().includes('membership')
      || (p.purpose || '').toLowerCase().includes('member')
      || (p.type || '').toLowerCase() === 'member',
  );

  const membershipPledgeAmt = membershipPledge ? parseMoney(membershipPledge.total || membershipPledge.amount) : 0;
  const annualFromPledges = pledges.reduce((sum, item) => sum + parseMoney(item.total || item.amount), 0);
  const activeRecurring = recurring.find((item) => (item.status || '').toLowerCase() === 'active') || recurring[0];

  const derivedAutoRenewal = activeRecurring ? 'Enabled' : 'Disabled';
  const derivedPaymentMethod = activeRecurring?.method || '';
  const derivedPaymentMethodExpiry = activeRecurring?.cardExpiry || '';

  const annual = membershipPledgeAmt > 0
    ? membershipPledgeAmt
    : (annualFromPledges > 0 ? annualFromPledges : parseMoney(membership?.annualCommitment));

  const contributed = paymentTotal || parseMoney(membership?.contributedYtd);
  const formattedAnnual = annual > 0
    ? formatMoney(annual)
    : (membership?.annualCommitment || '$0.00');

  const pledgeOutstanding = membershipPledge
    ? parseMoney(membershipPledge.outstanding)
    : pledges.reduce((sum, item) => sum + parseMoney(item.outstanding), 0);
  // When MAKE_PAYMENTS_WEBHOOK_URL returns empty pledges, do not invent outstanding
  // from annual - paid (e.g. fake $143 after a $1 cash payment).
  const formattedOutstanding = formatMoney(
    pledgeOutstanding > 0
      ? pledgeOutstanding
      : (pledges.length > 0 ? Math.max(annual - contributed, 0) : 0),
  );
  // Previous (commented out):
  // const formattedOutstanding = formatMoney(
  //   pledgeOutstanding > 0 ? pledgeOutstanding : Math.max(annual - contributed, 0),
  // );

  const rawTier = String(membership?.tier || '').trim();
  const isBareTier = !rawTier || /^(member|guest|prospect|contact)$/i.test(rawTier);
  const hasPaidEvidence = annual > 0 || paymentTotal > 0 || Boolean(activeRecurring);
  const resolvedTier = isBareTier ? (hasPaidEvidence ? rawTier : '') : rawTier;
  const resolvedStatus = resolvedTier
    ? (membership?.status || profile?.lifecycleStatus || 'Active')
    : '';

  if (membership && Object.keys(membership).length) {
    return {
      tier: resolvedTier,
      status: resolvedStatus,
      memberSince: membership.memberSince || '',
      renewalDate: membership.renewalDate || activeRecurring?.nextDate || '',
      annualCommitment: formattedAnnual,
      contributedYtd: formatMoney(contributed),
      outstanding: formattedOutstanding,
      autoRenewal: membership.autoRenewal || derivedAutoRenewal,
      paymentMethod: membership.paymentMethod || derivedPaymentMethod || '—',
      paymentMethodExpiry: membership.paymentMethodExpiry || derivedPaymentMethodExpiry,
      notes: membership.notes || '',
    };
  }

  return {
    tier: '',
    status: '',
    memberSince: '',
    renewalDate: activeRecurring?.nextDate || '',
    annualCommitment: annual > 0 ? formatMoney(annual) : '$0.00',
    contributedYtd: formatMoney(contributed),
    outstanding: formattedOutstanding,
    autoRenewal: activeRecurring ? 'Enabled' : 'Disabled',
    paymentMethod: activeRecurring?.method || '—',
    paymentMethodExpiry: activeRecurring?.cardExpiry || '',
    notes: '',
  };
}

async function fetchFinancialsFromWebhook(webhookUrl, email, contactId, memberDetails = null) {
  const body = {
    email: email.toLowerCase(),
    contactId: contactId || '',
    accountId: memberDetails?.accountId || '',
    fetchPayments: true,
    fetchFinancials: true,
    fetchPledges: true,
    fetchRecurring: true,
    pledgesLimit: 100,
    paymentsLimit: 100,
    sortBy: 'date',
    sortDirection: 'DESC',
    // Current membership year: Sep–Dec → "Membership 2026-2027", Jan–Aug → "Membership 2025-2026".
    subType: getMembershipSubType(),
  };
  // Make Custom Webhook scenarios often expose the raw body as Bundle → Collection → value.
  // Send JSON both as top-level fields and as `value` string so either mapping works.
  const valueJson = JSON.stringify(body);
  const makeBody = {
    ...body,
    value: valueJson,
  };
  console.log(`[FINANCIALS] POST ${webhookUrl}`);
  console.log(`[FINANCIALS] body=`, valueJson);

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeBody),
  });

  if (!response.ok) {
    console.error(`Make.com financials webhook returned ${response.status} for ${email} (${webhookUrl})`);
    return null;
  }

  const text = await response.text();
  console.log(`Make.com financials for ${email}:`, text.slice(0, 800));
  const payload = parseMakePayload(text);
  if (!payload) {
    console.warn(
      `Make.com financials JSON parse failed for ${email}. `
      + 'Webhook must return JSON (e.g. Salesforce { totalSize, records }). '
      + `Raw response: ${JSON.stringify(text.slice(0, 200))}`,
    );
    return null;
  }
  const parsed = extractPortalDataFromPayload(payload, memberDetails || {});
  console.log(`Make.com financials recurring raw for ${email}:`, JSON.stringify(payload.recurring).slice(0, 2500));
  console.log(`Make.com financials pledges raw for ${email}:`, JSON.stringify(payload.pledges ?? payload.Pledges ?? null).slice(0, 2500), "| top-level keys:", Object.keys(payload || {}).join(","));
  console.log(`Make.com financials parsed for ${email}:`, {
    payments: parsed.payments?.length || 0,
    pledges: parsed.pledges?.length || 0,
    recurring: parsed.recurring?.length || 0,
    recurringMethods: (parsed.recurring || []).map((item) => ({
      method: item.method,
      paymentType: item.paymentType,
      last4: item.last4,
    })),
  });
  return {
    fromSalesforce: Boolean(
      parsed.fromSalesforce
      || parsed.payments.length
      || parsed.pledges.length
      || parsed.recurring.length
      || (Array.isArray(payload.records) && payload.records.length),
    ),
    payments: parsed.payments || [],
    pledges: parsed.pledges || [],
    allPledges: parsed.allPledges || [],
    recurring: parsed.recurring || [],
  };
}

async function lookupSalesforcePayments(email, contactId, memberDetails = null) {
  const webhookUrl = process.env.MAKE_PAYMENTS_WEBHOOK_URL;
  if (!webhookUrl) {
    return { fromSalesforce: false, payments: [], pledges: [], recurring: [] };
  }

  try {
    let result = await fetchFinancialsFromWebhook(webhookUrl, email, contactId, memberDetails);
    if (!result) return { failed: true, fromSalesforce: false, payments: [], pledges: [], recurring: [] };

    const hasAny = result.payments.length || result.pledges.length || result.recurring.length;
    if (result.fromSalesforce && !hasAny) {
      console.warn(`Make.com financials webhook returned empty for ${email} — retrying in 3s`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const retry = await fetchFinancialsFromWebhook(webhookUrl, email, contactId, memberDetails);
      if (retry && (retry.payments.length || retry.pledges.length || retry.recurring.length)) {
        result = retry;
      }
    }

    return result;
  } catch (err) {
    console.error(`Error calling Make.com financials webhook for ${email}:`, err);
    return { failed: true, fromSalesforce: false, payments: [], pledges: [], recurring: [] };
  }
}

async function fetchCardsFromWebhook(webhookUrl, email, contactId, memberDetails = null) {
  const body = {
    email: (email || '').toLowerCase(),
    contactId: contactId || '',
    accountId: memberDetails?.accountId || '',
    fetchCards: true,
  };
  const valueJson = JSON.stringify(body);
  console.log(`[CARDS] POST ${webhookUrl}`);
  console.log(`[CARDS] body=`, valueJson);

  const postResponse = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...body,
      value: valueJson,
    }),
  });

  let text = '';
  if (postResponse.ok) {
    text = await postResponse.text();
  } else {
    console.warn(`Make.com cards POST returned ${postResponse.status} for ${email} — trying GET`);
    const getResponse = await fetch(webhookUrl, { method: 'GET' });
    if (!getResponse.ok) {
      console.error(`Make.com cards webhook returned ${getResponse.status} for ${email}`);
      return [];
    }
    text = await getResponse.text();
  }

  console.log(`Make.com cards for ${email}:`, text.slice(0, 800));
  const payload = parseMakePayload(text);
  const cards = extractCardsFromPayload(payload);
  if (!cards.length && postResponse.ok) {
    const getResponse = await fetch(webhookUrl, { method: 'GET' });
    if (getResponse.ok) {
      const getText = await getResponse.text();
      console.log(`Make.com cards GET fallback for ${email}:`, getText.slice(0, 800));
      return extractCardsFromPayload(parseMakePayload(getText));
    }
  }
  return cards;
}

async function lookupSalesforceCards(email, contactId, memberDetails = null) {
  const webhookUrl = process.env.MAKE_GET_CARD_URL;
  if (!webhookUrl) {
    return [];
  }

  try {
    const cards = await fetchCardsFromWebhook(webhookUrl, email, contactId, memberDetails);
    console.log(`Make.com cards parsed for ${email}:`, cards.length);
    return cards;
  } catch (err) {
    console.error(`Error calling Make.com cards webhook for ${email}:`, err);
    return [];
  }
}

async function fetchPortalDataFromWebhook(webhookUrl, email, contactId, memberDetails = null, options = {}) {
  const accountId = options.accountId || memberDetails?.accountId || '';
  const body = {
    email: email.toLowerCase(),
    contactId: contactId || '',
    accountId,
    fetchPortal: true,
  };

  if (options.fetchAccountContacts) {
    body.fetchAccountContacts = true;
    body.action = 'fetch_account_contacts';
  }

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    console.error(`Make.com portal webhook returned ${response.status} for ${email} (${webhookUrl})`);
    return null;
  }

  const text = await response.text();
  console.log(`Make.com portal data for ${email}:`, text.slice(0, 800));
  const payload = parseMakePayload(text);
  return extractPortalDataFromPayload(payload, memberDetails || {});
}

async function fetchAccountContactsFromMake(accountId, email, contactId, memberDetails = null) {
  const webhookUrl = process.env.MAKE_PORTAL_DATA_WEBHOOK_URL;
  if (!webhookUrl || !accountId?.startsWith('001')) {
    return null;
  }

  return fetchPortalDataFromWebhook(webhookUrl, email, contactId, memberDetails, {
    accountId,
    fetchAccountContacts: true,
  });
}

async function fetchHouseholdDataFromWebhook(webhookUrl, email, contactId, memberDetails = null) {
  const accountId = memberDetails?.accountId || '';
  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'fetch_household_data',
      email: email.toLowerCase(),
      contactId: contactId || '',
      accountId,
      fetchHousehold: true,
      // Ask Make/SF Search to return personal fields (must also be mapped in Webhook response).
      includePersonalFields: true,
      contactFields: [
        'Id', 'FirstName', 'LastName', 'Name', 'Email', 'MobilePhone', 'HomePhone',
        'Phone', 'Salutation', 'Birthdate', 'Gender', 'Title',
        'MailingStreet', 'MailingCity', 'MailingState', 'MailingPostalCode', 'MailingCountry',
      ],
    }),
  });

  if (!response.ok) {
    console.error(`Make.com household webhook returned ${response.status} for ${email} (${webhookUrl})`);
    return null;
  }

  const text = await response.text();
  console.log(`Make.com household data for ${email}:`, text.slice(0, 1200));
  const payload = parseMakePayload(text);
  return extractPortalDataFromPayload(payload, memberDetails || {});
}

async function lookupHouseholdData(email, contactId, memberDetails = null) {
  const webhookUrl = process.env.MAKE_HOUSEHOLD_DATA_WEBHOOK_URL;
  if (!webhookUrl) {
    return null;
  }

  try {
    return await fetchHouseholdDataFromWebhook(webhookUrl, email, contactId, memberDetails);
  } catch (error) {
    console.error(`Error calling Make.com household webhook for ${email}:`, error);
    return null;
  }
}

function applyHouseholdDataToSfData(sfData = {}, householdData = null) {
  if (!householdData) return sfData;

  // Pass cached contacts only as a fallback for non-Salesforce household payloads.
  // When Make returns fromSalesforce:true, mergeHouseholdPortalData replaces contacts
  // so deleted household members no longer linger in the portal.
  const merged = mergeHouseholdPortalData({
    fromSalesforce: sfData.syncedFromSalesforce,
    accountId: sfData.accountId || sfData.account?.id,
    accountName: sfData.account?.name || sfData.profile?.accountName,
    phone: sfData.account?.phone || sfData.profile?.phone,
    street: sfData.account?.street || sfData.profile?.street,
    city: sfData.account?.city || sfData.profile?.city,
    state: sfData.account?.state || sfData.profile?.state,
    postalCode: sfData.account?.postalCode || sfData.profile?.postalCode,
    country: sfData.account?.country || sfData.profile?.country,
    // contacts: sfData.contacts || [],
    contacts: householdData.fromSalesforce ? [] : (sfData.contacts || []),
    relationships: sfData.relationships || [],
  }, householdData);

  return {
    ...sfData,
    accountId: pickFirstNonEmpty(merged.accountId, sfData.accountId),
    syncedFromSalesforce: Boolean(sfData.syncedFromSalesforce || merged.fromSalesforce),
    account: {
      ...(sfData.account || {}),
      id: pickFirstNonEmpty(merged.accountId, sfData.account?.id),
      name: pickFirstNonEmpty(merged.accountName, sfData.account?.name),
      phone: pickFirstNonEmpty(merged.phone, sfData.account?.phone),
      street: pickFirstNonEmpty(merged.street, sfData.account?.street),
      city: pickFirstNonEmpty(merged.city, sfData.account?.city),
      state: pickFirstNonEmpty(merged.state, sfData.account?.state),
      postalCode: pickFirstNonEmpty(merged.postalCode, sfData.account?.postalCode),
      country: pickFirstNonEmpty(merged.country, sfData.account?.country),
    },
    profile: {
      ...(sfData.profile || {}),
      accountName: pickFirstNonEmpty(merged.accountName, sfData.profile?.accountName),
      phone: pickFirstNonEmpty(merged.phone, sfData.profile?.phone),
      street: pickFirstNonEmpty(merged.street, sfData.profile?.street),
      city: pickFirstNonEmpty(merged.city, sfData.profile?.city),
      state: pickFirstNonEmpty(merged.state, sfData.profile?.state),
      postalCode: pickFirstNonEmpty(merged.postalCode, sfData.profile?.postalCode),
      country: pickFirstNonEmpty(merged.country, sfData.profile?.country),
    },
    contacts: merged.contacts,
    relationships: merged.relationships,
  };
}

async function buildHouseholdMemberDetails(auth, requestedContactId) {
  const contactId = sanitizeContactId(requestedContactId);
  if (!contactId?.startsWith('003')) {
    return { error: 'A valid Salesforce Contact ID is required.' };
  }

  const householdData = await lookupHouseholdData(auth.email, auth.contactId, {
    accountId: auth.accountId,
    email: auth.email,
    name: auth.accountName,
  });

  const cached = userSalesforceData[auth.email] || {};
  const mergedHousehold = householdData
    ? applyHouseholdDataToSfData(cached, householdData)
    : cached;
  const contacts = mergedHousehold.contacts || [];
  const allowedIds = new Set(
    contacts.map((contact) => sanitizeContactId(contact.contactId || contact.id)).filter(Boolean),
  );

  if (!allowedIds.has(contactId) && contactId !== auth.contactId) {
    return { error: 'This contact is not part of your household account.' };
  }

  const contact = contacts.find((item) => item.contactId === contactId) || {
    contactId,
    name: 'Member',
    role: 'Member',
  };

  let profileDetails = null;
  if (contact.email?.includes('@')) {
    const lookup = await lookupSalesforceMember(contact.email.toLowerCase());
    if (lookup.found) {
      profileDetails = lookup.memberDetails;
    }
  } else if (contactId === auth.contactId) {
    const lookup = await lookupSalesforceMember(auth.email);
    if (lookup.found) {
      profileDetails = lookup.memberDetails;
    }
  }

  const profile = profileDetails ? buildProfileFromDetails(profileDetails) : {
    phone: contact.phone || '',
    mobile: contact.phone || '',
    homePhone: contact.homePhone || '',
    street: contact.street || '',
    city: contact.city || '',
    state: contact.state || '',
    postalCode: contact.postalCode || '',
    country: contact.country || '',
    nickname: contact.nickname || '',
    title: contact.title || '',
    hebrewName: contact.hebrewName || '',
    fathersHebrewName: contact.fathersHebrewName || '',
    mothersHebrewName: contact.mothersHebrewName || '',
    jewish: contact.jewish || '',
    hebrewBirthdate: contact.hebrewBirthdate || '',
    nextHebrewBirthday: contact.nextHebrewBirthday || '',
    weddingDate: contact.weddingDate || '',
    lifecycleStatus: contact.lifecycleStatus || '',
    birthdate: contact.birthdate || '',
    age: contact.age || '',
    gender: contact.gender || '',
    lifecycle: contact.profile?.lifecycle || {
      hebrewName: contact.hebrewName || '',
      fathersHebrewName: contact.fathersHebrewName || '',
      mothersHebrewName: contact.mothersHebrewName || '',
      jewish: contact.jewish || '',
      hebrewBirthdate: contact.hebrewBirthdate || '',
      nextHebrewBirthday: contact.nextHebrewBirthday || '',
      weddingDate: contact.weddingDate || '',
      lifecycleStatus: contact.lifecycleStatus || '',
    },
    additional: contact.profile?.additional || {
      birthdate: contact.birthdate || '',
      age: contact.age || '',
      gender: contact.gender || '',
    },
  };

  // Prefer household-webhook contact fields (MAKE_HOUSEHOLD_DATA) when present,
  // especially empty birthdate clears that member-lookup may not carry.
  if (Object.prototype.hasOwnProperty.call(contact, 'birthdate')) {
    profile.birthdate = contact.birthdate || '';
    profile.additional = {
      ...(profile.additional || {}),
      birthdate: contact.birthdate || '',
      age: Object.prototype.hasOwnProperty.call(contact, 'age') ? (contact.age || '') : (profile.additional?.age || ''),
      gender: Object.prototype.hasOwnProperty.call(contact, 'gender') ? (contact.gender || '') : (profile.additional?.gender || profile.gender || ''),
    };
  }

  return {
    member: {
      ...contact,
      contactId,
      firstName: pickFirstNonEmpty(contact.firstName, profileDetails?.firstName, ''),
      lastName: pickFirstNonEmpty(contact.lastName, profileDetails?.lastName, ''),
      email: pickFirstNonEmpty(contact.email, profileDetails?.email, ''),
      phone: pickFirstNonEmpty(contact.phone, profile.mobile, profile.phone, profileDetails?.mobile, ''),
      homePhone: pickFirstNonEmpty(contact.homePhone, profile.homePhone, ''),
      street: pickFirstNonEmpty(contact.street, profile.street, profileDetails?.street, ''),
      city: pickFirstNonEmpty(contact.city, profile.city, profileDetails?.city, ''),
      state: pickFirstNonEmpty(contact.state, profile.state, profileDetails?.state, ''),
      postalCode: pickFirstNonEmpty(contact.postalCode, profile.postalCode, profileDetails?.postalCode, ''),
      country: pickFirstNonEmpty(contact.country, profile.country, profileDetails?.country, ''),
      birthdate: Object.prototype.hasOwnProperty.call(contact, 'birthdate')
        ? (contact.birthdate || '')
        : (profile.birthdate || profile.additional?.birthdate || ''),
      hebrewBirthdate: pickFirstNonEmpty(contact.hebrewBirthdate, profile.hebrewBirthdate, profile.lifecycle?.hebrewBirthdate),
      nextHebrewBirthday: pickFirstNonEmpty(contact.nextHebrewBirthday, profile.nextHebrewBirthday, profile.lifecycle?.nextHebrewBirthday),
      weddingDate: pickFirstNonEmpty(contact.weddingDate, profile.weddingDate, profile.lifecycle?.weddingDate),
      age: Object.prototype.hasOwnProperty.call(contact, 'age') ? (contact.age || '') : (profile.age || profile.additional?.age || ''),
      gender: pickFirstNonEmpty(contact.gender, profile.gender, profile.additional?.gender),
      hebrewName: pickFirstNonEmpty(contact.hebrewName, profile.hebrewName, profile.lifecycle?.hebrewName),
      fathersHebrewName: pickFirstNonEmpty(contact.fathersHebrewName, profile.fathersHebrewName, profile.lifecycle?.fathersHebrewName),
      mothersHebrewName: pickFirstNonEmpty(contact.mothersHebrewName, profile.mothersHebrewName, profile.lifecycle?.mothersHebrewName),
      jewish: pickFirstNonEmpty(contact.jewish, profile.jewish, profile.lifecycle?.jewish),
      lifecycleStatus: pickFirstNonEmpty(contact.lifecycleStatus, profile.lifecycleStatus, profile.lifecycle?.lifecycleStatus),
      nickname: pickFirstNonEmpty(contact.nickname, profile.nickname),
      title: pickFirstNonEmpty(contact.title, profile.title),
      profile,
    },
    sfData: mergedHousehold,
  };
}

async function lookupSalesforcePortalData(email, contactId, memberDetails = null) {
  const webhookUrls = [...new Set([
    process.env.MAKE_PORTAL_DATA_WEBHOOK_URL,
    process.env.MAKE_WEBHOOK_URL,
  ].filter(Boolean))];

  const emailLower = email.toLowerCase();
  const accountId = memberDetails?.accountId || userSalesforceData[emailLower]?.accountId || '';
  const cachedContacts = userSalesforceData[emailLower]?.contacts || [];

  if (!webhookUrls.length) {
    return extractPortalDataFromPayload(null, memberDetails || {});
  }

  for (const webhookUrl of webhookUrls) {
    try {
      let portalData = await fetchPortalDataFromWebhook(
        webhookUrl,
        email,
        contactId,
        memberDetails,
        { accountId },
      );
      if (!portalData) continue;

      if (portalData.fromSalesforce && !portalData.relationships?.length) {
        console.warn(`Make.com portal webhook returned no relationships for ${email} — retrying in 3s`);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const retryData = await fetchPortalDataFromWebhook(
          webhookUrl,
          email,
          contactId,
          memberDetails,
          { accountId },
        );
        if (retryData?.relationships?.length) {
          portalData = retryData;
        }
      }

      if (
        portalData.fromSalesforce
        && accountId?.startsWith('001')
        && portalData.contacts.length <= 1
      ) {
        const accountContactsData = await fetchAccountContactsFromMake(
          accountId,
          email,
          contactId,
          memberDetails,
        );
        if (accountContactsData?.contacts?.length) {
          portalData = {
            ...portalData,
            contacts: mergeContactsList(portalData.contacts, accountContactsData.contacts),
          };
        }
      }

      // Do not re-add members from in-memory cache after Salesforce removed them.
      // portalData = {
      //   ...portalData,
      //   contacts: mergeContactsList(portalData.contacts, cachedContacts),
      // };
      if (!(portalData.fromSalesforce && Array.isArray(portalData.contacts) && portalData.contacts.length)) {
        portalData = {
          ...portalData,
          contacts: mergeContactsList(portalData.contacts, cachedContacts),
        };
      }

      if (
        portalData.fromSalesforce
        || portalData.contacts.length > 1
        || portalData.relationships.length
        || portalData.payments.length
        || portalData.pledges.length
        || portalData.recurring.length
      ) {
        return portalData;
      }
    } catch (err) {
      console.error(`Error calling Make.com portal webhook for ${email}:`, err);
    }
  }

  const fallback = extractPortalDataFromPayload(null, memberDetails || {});
  return {
    ...fallback,
    failed: true,
    contacts: mergeContactsList(fallback.contacts, cachedContacts),
  };
}

function buildFinancialsFromSources(portalData = {}) {
  const payments = filterNormalizedPayments(portalData.payments || []);
  const pledges = portalData.pledges || [];
  const recurring = portalData.recurring || [];
  const totalPayments = payments.reduce((sum, item) => sum + parseMoney(item.amount || item.total), 0);
  const fiscalYear = getPortalFiscalYearRange();

  return {
    fromSalesforce: Boolean(portalData.fromSalesforce),
    totalPayments,
    payments,
    pledges,
    recurring,
    fiscalYear: {
      startDate: fiscalYear.startDate,
      endDate: fiscalYear.endDate,
      label: formatPortalFiscalYearLabel(fiscalYear),
    },
  };
}

function mergeMemberProfile(sfDetails, portalData = null) {
  const effectivePortal = portalData ?? extractPortalDataFromPayload(null, sfDetails);
  const sfProfile = buildProfileFromDetails(sfDetails);
  const firstName = pickFirstNonEmpty(sfDetails.firstName, sfDetails.name?.split(/\s+/)[0]);
  const lastName = pickFirstNonEmpty(
    sfDetails.lastName,
    sfDetails.name?.split(/\s+/).slice(1).join(' '),
  );
  const name = pickFirstNonEmpty(
    [firstName, lastName].filter(Boolean).join(' '),
    sfDetails.name,
    sfDetails.email?.split('@')[0],
  );
  const financials = buildFinancialsFromSources(effectivePortal);
  const primaryContact = effectivePortal.contacts?.find((c) => c.isPrimary) || effectivePortal.contacts?.[0] || {};
  const groups = sfDetails.groups
    || primaryContact.groups
    || effectivePortal.membership?.tier
    || effectivePortal.groups
    || '';

  return {
    contactId: pickFirstNonEmpty(sfDetails.contactId, effectivePortal.contacts?.[0]?.contactId),
    accountId: pickFirstNonEmpty(effectivePortal?.accountId, sfDetails.accountId),
    firstName,
    lastName,
    name,
    email: sfDetails.email,
    role: pickFirstNonEmpty(sfDetails.role, 'Member'),
    groups,
    account: {
      id: pickFirstNonEmpty(effectivePortal?.accountId, sfDetails.accountId),
      name: pickFirstNonEmpty(effectivePortal?.accountName, sfProfile.accountName, name),
      phone: pickFirstNonEmpty(effectivePortal?.phone, sfProfile.phone, sfProfile.mobile),
      email: pickFirstNonEmpty(effectivePortal?.email, sfDetails.email),
      street: pickFirstNonEmpty(effectivePortal?.street, sfProfile.street),
      city: pickFirstNonEmpty(effectivePortal?.city, sfProfile.city),
      state: pickFirstNonEmpty(effectivePortal?.state, sfProfile.state),
      postalCode: pickFirstNonEmpty(effectivePortal?.postalCode, sfProfile.postalCode),
      country: pickFirstNonEmpty(effectivePortal?.country, sfProfile.country),
      groups,
    },
    profile: {
      ...sfProfile,
      groups,
      accountName: pickFirstNonEmpty(effectivePortal?.accountName, sfProfile.accountName, name),
      phone: pickFirstNonEmpty(sfProfile.phone, sfProfile.mobile, effectivePortal?.phone),
      mobile: pickFirstNonEmpty(sfProfile.mobile, sfProfile.phone, effectivePortal?.phone),
      homePhone: pickFirstNonEmpty(sfProfile.homePhone),
      street: pickFirstNonEmpty(sfProfile.street, effectivePortal?.street),
      city: pickFirstNonEmpty(sfProfile.city, effectivePortal?.city),
      state: pickFirstNonEmpty(sfProfile.state, effectivePortal?.state),
      postalCode: pickFirstNonEmpty(sfProfile.postalCode, effectivePortal?.postalCode),
      country: pickFirstNonEmpty(sfProfile.country, effectivePortal?.country),
      nickname: pickFirstNonEmpty(sfProfile.nickname),
      title: pickFirstNonEmpty(sfProfile.title),
      lifecycle: {
        hebrewName: pickFirstNonEmpty(sfProfile.lifecycle?.hebrewName, sfProfile.hebrewName),
        fathersHebrewName: pickFirstNonEmpty(sfProfile.lifecycle?.fathersHebrewName, sfProfile.fathersHebrewName),
        mothersHebrewName: pickFirstNonEmpty(sfProfile.lifecycle?.mothersHebrewName, sfProfile.mothersHebrewName),
        jewish: pickFirstNonEmpty(sfProfile.lifecycle?.jewish, sfProfile.jewish),
        hebrewBirthdate: pickFirstNonEmpty(sfProfile.lifecycle?.hebrewBirthdate, sfProfile.hebrewBirthdate),
        nextHebrewBirthday: pickFirstNonEmpty(sfProfile.lifecycle?.nextHebrewBirthday, sfProfile.nextHebrewBirthday),
        weddingDate: pickFirstNonEmpty(sfProfile.lifecycle?.weddingDate, sfProfile.weddingDate),
        lifecycleStatus: pickFirstNonEmpty(sfProfile.lifecycle?.lifecycleStatus, sfProfile.lifecycleStatus),
      },
      additional: {
        birthdate: pickFirstNonEmpty(sfProfile.additional?.birthdate, sfProfile.birthdate),
        age: pickFirstNonEmpty(sfProfile.additional?.age, sfProfile.age),
        gender: pickFirstNonEmpty(sfProfile.additional?.gender, sfProfile.gender),
      },
      householdDonationTotal: financials.totalPayments ? formatMoney(financials.totalPayments) : '$0.00',
    },
    contacts: effectivePortal.contacts || [],
    relationships: effectivePortal.relationships || [],
    cards: Array.isArray(effectivePortal.cards) ? effectivePortal.cards : [],
    financials,
    membership: deriveMembershipSummary(
      effectivePortal.membership,
      financials,
      {
        lifecycleStatus: pickFirstNonEmpty(sfProfile.lifecycle?.lifecycleStatus, sfProfile.lifecycleStatus),
        householdDonationTotal: financials.totalPayments ? formatMoney(financials.totalPayments) : '$0.00',
      },
    ),
    syncedFromSalesforce: Boolean(effectivePortal.fromSalesforce),
  };
}

/* --------------------------------------------------------------------------
   Update Membership schedule choice (Monthly / Half Yearly / Full).
   Salesforce/Make may keep the old frequency, so the portal remembers the
   member's latest choice and the dashboard uses it for Upcoming Payment.
   Stored outside db.json (git-tracked) in a git-ignored file.
   -------------------------------------------------------------------------- */
const MEMBERSHIP_SCHEDULES_FILE = require('path').join(__dirname, 'membership-schedules.json');

function readMembershipSchedules() {
  try {
    return JSON.parse(require('fs').readFileSync(MEMBERSHIP_SCHEDULES_FILE, 'utf-8')) || {};
  } catch {
    return {};
  }
}

function getSavedMembershipSchedule(email = '') {
  return readMembershipSchedules()[String(email || '').toLowerCase()] || null;
}

function saveMembershipSchedule(email = '', schedule = {}) {
  const key = String(email || '').toLowerCase();
  if (!key) return;
  const all = readMembershipSchedules();
  all[key] = schedule;
  try {
    require('fs').writeFileSync(MEMBERSHIP_SCHEDULES_FILE, JSON.stringify(all, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[MEMBERSHIP-SCHEDULE] save failed:', err.message);
  }
  if (userSalesforceData[key]) userSalesforceData[key].membershipSchedule = schedule;
}

// Last complete dashboard result per email. When a Make.com call fails (busy scenario,
// timeout, "Accepted" instead of JSON), we serve this instead of an empty profile, which
// made members briefly look like non-members ("You're Not a Member Yet") until the next good call.
const lastGoodPortalResult = new Map(); // email -> { sfData, memberDetails, portalData }

async function buildPortalSfData(rawEmail) {
  const email = cleanEmailForSalesforce(rawEmail);
  const lastGood = lastGoodPortalResult.get(email);
  const lookup = await lookupSalesforceMember(email);
  if (!lookup.found) {
    if (lookup.error === 'membership_check_failed') {
      if (lastGood) {
        console.warn(`[PORTAL] member check failed for ${email} — serving last good data`);
        return { ...lastGood, stale: true };
      }
      return { error: 'membership_check_failed', lookup };
    }
    return { error: 'unauthorized_member', lookup };
  }

  const memberDetails = lookup.memberDetails;
  const portalData = await lookupSalesforcePortalData(email, memberDetails.contactId, memberDetails);
  const financialsData = await lookupSalesforcePayments(email, memberDetails.contactId, memberDetails);
  if ((portalData.failed || financialsData.failed) && lastGood) {
    console.warn(`[PORTAL] Make.com ${portalData.failed ? 'portal' : 'financials'} data failed for ${email} — serving last good data`);
    // Drop the cached member lookup too, so the next request fetches everything fresh.
    clearMemberLookupCache(email);
    return { ...lastGood, stale: true };
  }

  const financialsFetched = Array.isArray(financialsData?.payments);
  const mergedPortal = {
    ...portalData,
    // Financials webhook is source of truth — empty means Salesforce has no payments
    // (deleted records). Do not fall back to stale portal-payload payments.
    // Previous (commented out): empty financials reused old portalData.payments
    // payments: financialsData.payments?.length ? financialsData.payments : (portalData.payments || []),
    // pledges: financialsData.pledges?.length ? financialsData.pledges : (portalData.pledges || []),
    // recurring: financialsData.recurring?.length ? financialsData.recurring : (portalData.recurring || []),
    payments: financialsFetched ? (financialsData.payments || []) : (portalData.payments || []),
    pledges: Array.isArray(financialsData?.pledges)
      ? (financialsData.pledges || [])
      : (portalData.pledges || []),
    recurring: Array.isArray(financialsData?.recurring)
      ? (financialsData.recurring || [])
      : (portalData.recurring || []),
    fromSalesforce: Boolean(
      portalData.fromSalesforce
      || financialsData.fromSalesforce
      || financialsData.payments?.length
      || financialsData.pledges?.length
      || financialsData.recurring?.length
    ),
  };

  const [householdData, cards] = await Promise.all([
    lookupHouseholdData(
      email,
      memberDetails.contactId,
      memberDetails,
    ),
    lookupSalesforceCards(email, memberDetails.contactId, memberDetails),
  ]);
  const mergedPortalWithHousehold = mergeHouseholdPortalData(mergedPortal, householdData);
  mergedPortalWithHousehold.cards = cards;

  const sfData = mergeMemberProfile(memberDetails, mergedPortalWithHousehold);

  sfData.membershipSchedule = getSavedMembershipSchedule(email);
  // Renew / Pay decision for the current membership year (see getMembershipYearStatus).
  // allPledges keeps fully paid pledges (e.g. "Campaign:Membership 2026-2027", outstanding $0).
  // Previous (commented out): open pledges only, so a paid membership showed Renew.
  // sfData.membershipYear = getMembershipYearStatus(mergedPortal.pledges || []);
  const membershipPledges = financialsData?.allPledges?.length ? financialsData.allPledges : (mergedPortal.pledges || []);
  sfData.membershipYear = getMembershipYearStatus(membershipPledges);
  console.log(`[MEMBERSHIP-YEAR] ${email} want="${sfData.membershipYear.subType}" found=${sfData.membershipYear.pledgeFound}`
    + ` paid=${sfData.membershipYear.paid} outstanding=${sfData.membershipYear.outstanding}`
    + ` | pledges from Make: ${JSON.stringify(membershipPledges.map((p) => p.name || p.subType || p.purpose || '(none)'))}`);
  userSalesforceData[email] = sfData;
  const result = { sfData, memberDetails, portalData: mergedPortalWithHousehold };
  if (!portalData.failed && !financialsData.failed) {
    lastGoodPortalResult.set(email, result);
  }
  return result;
}

async function resolveAuthedEmail(token) {
  // Previous (commented out): dev tokens always accepted, with a hard-coded fallback email
  // if (token === 'dev_token_for_testing' || (typeof token === 'string' && token.startsWith('dev:'))) {
  //   const email = (typeof token === 'string' && token.startsWith('dev:')) ? token.substring(4).toLowerCase() : 'rohitjainltp59@gmail.com';
  if (isDevToken(token)) {
    if (!devTokensAllowed()) throw new Error('Session expired or invalid. Please sign in again.');
    const email = devTokenEmail(token);
    if (!email) throw new Error('Session expired or invalid. Please sign in again.');
    return {
      userId: email,
      email: email,
    };
  }
  const decoded = await verifyClerkSessionToken(token);
  /* ==========================================================================
     CLERK USER FETCH (COMMENTED OUT FOR DIRECT JWT LOGIN)
     ==========================================================================
  const clerkUser = await clerkClient.users.getUser(decoded.sub);
  return {
    userId: decoded.sub,
    email: clerkUser.emailAddresses[0]?.emailAddress?.toLowerCase() || '',
  };
  ========================================================================== */
  const email = decoded.sub || decoded.email;
  return {
    userId: decoded.sub,
    email: email?.toLowerCase() || '',
  };
}

function deriveClerkNames(memberDetails) {
  const firstName = (memberDetails.firstName || memberDetails.name?.split(/\s+/)[0] || 'Member').trim();
  const lastName = (
    memberDetails.lastName
    || memberDetails.name?.split(/\s+/).slice(1).join(' ')
    || 'User'
  ).trim();

  return { firstName, lastName };
}

async function ensureClerkMemberUser(memberDetails) {
  if (!process.env.CLERK_SECRET_KEY) {
    authLog('CLERK_SKIP', { reason: 'CLERK_SECRET_KEY missing', email: memberDetails.email });
    return null;
  }

  const email = memberDetails.email.toLowerCase();
  const { firstName, lastName } = deriveClerkNames(memberDetails);

  try {
    const existing = await clerkClient.users.getUserList({ emailAddress: [email], limit: 1 });
    if (existing.totalCount > 0) {
      authLog('CLERK_USER_EXISTS', {
        email,
        clerkUserId: existing.data[0].id,
        firstName,
        lastName,
      });
      return existing.data[0];
    }

    const created = await clerkClient.users.createUser({
      emailAddress: [email],
      firstName,
      lastName,
      skipPasswordRequirement: true,
    });

    authLog('CLERK_USER_CREATED', { email, clerkUserId: created.id, firstName, lastName });
    return created;
  } catch (err) {
    const clerkErrors = err.errors || [];
    const alreadyExists = clerkErrors.some((e) => e.code === 'form_identifier_exists');
    if (alreadyExists) {
      const existing = await clerkClient.users.getUserList({ emailAddress: [email], limit: 1 });
      authLog('CLERK_USER_EXISTS_RACE', {
        email,
        clerkUserId: existing.data[0]?.id || null,
      });
      return existing.data[0] || null;
    }

    authLog('CLERK_USER_FAILED', {
      email,
      error: clerkErrors.length ? clerkErrors : err.message,
    });
    return null;
  }
}

// Transporter setup
let transporter;

async function getTransporter() {
  if (transporter) return transporter;

  const hasSmtpConfig = process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS;

  if (hasSmtpConfig) {
    console.log('Using configured SMTP settings for mail delivery.');
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true' || parseInt(process.env.SMTP_PORT) === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS ? process.env.SMTP_PASS.replace(/\s+/g, '') : '',
      },
    });
  } else {
    console.log('No SMTP config found. Generating an Ethereal SMTP test account dynamically...');
    try {
      const testAccount = await nodemailer.createTestAccount();
      console.log(`Ethereal Account Created: User: ${testAccount.user}`);
      transporter = nodemailer.createTransport({
        host: testAccount.smtp.host,
        port: testAccount.smtp.port,
        secure: testAccount.smtp.secure,
        auth: {
          user: testAccount.user,
          pass: testAccount.pass,
        },
      });
    } catch (err) {
      console.error('Failed to create Ethereal test account:', err);
      // Fallback dummy transporter to not crash
      transporter = nodemailer.createTransport({
        jsonTransport: true
      });
    }
  }

  return transporter;
}

// Ensure transporter is set up on boot
getTransporter();

// Helper function to send emails via SendGrid/Nodemailer
async function sendEmail({ to, subject, html, text, replyTo }) {
  try {
    const mailer = await getTransporter();
    const fromAddress = process.env.EMAIL_FROM || '"Chabad Bedford" <info@chabadbedford.com>';
    const info = await mailer.sendMail({
      from: fromAddress,
      to,
      subject,
      text: text || '',
      html: html || '',
      ...(replyTo ? { replyTo } : {}),
    });
    console.log(`[Email Sent] Message ID: ${info.messageId} to ${to}`);
    return { success: true, messageId: info.messageId };
  } catch (err) {
    console.error(`[Email Error] Failed to send email to ${to}:`, err.message);
    return { success: false, error: err.message };
  }
}


// Endpoint to fetch dev helper link
app.get('/api/auth/dev-last-link', (req, res) => {
  // Local testing only — exposes the last emailed sign-in link.
  if (!devTokensAllowed()) return res.status(404).json({ error: 'Not found' });
  res.json({ link: devLastLink, emailUrl: devLastEmailUrl });
});

// Login page asks whether to show the magic-link on/off testing switch.
app.get('/api/auth/login-options', (req, res) => {
  res.json({ directLoginAllowed: directLoginAllowed() });
});

// Contact Support form → email to SUPPORT_EMAIL, or info@chabadbedford.com when empty, over SMTP (Reply-To = the sender).
// Previous: the form posted to a Make.com webhook that had no email module.
const CONTACT_LIMIT_PER_HOUR = 5;
const contactSendsByIp = new Map();

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// SUPPORT_EMAIL (e.g. a test inbox) overrides; empty or unset → info@chabadbedford.com.
function staffEmail() {
  return String(process.env.SUPPORT_EMAIL || '').trim() || 'info@chabadbedford.com';
}

/**
 * Staff alert (new registration, payment received) to staffEmail(). Fire-and-forget:
 * never awaited by the route, so a mail problem never fails the member's action.
 * rows: [label, value] pairs; empty values are skipped.
 */
function notifyStaff({ subject, heading, rows, replyTo }) {
  const filled = rows.filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '');
  sendEmail({
    to: staffEmail(),
    replyTo,
    subject: `[Member Portal] ${subject}`,
    text: `${heading}\n\n${filled.map(([label, value]) => `${label}: ${value}`).join('\n')}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 10px;">
        <h2 style="color: #1e3a8a; margin-top: 0;">${escapeHtml(heading)}</h2>
        <table style="border-collapse: collapse; width: 100%; font-size: 14px;">
          ${filled.map(([label, value]) => `<tr><td style="padding: 6px 12px 6px 0; color: #64748b; white-space: nowrap; vertical-align: top;">${escapeHtml(label)}</td><td style="padding: 6px 0;">${escapeHtml(value)}</td></tr>`).join('')}
        </table>
      </div>
    `,
  }).then((sent) => {
    if (!sent.success) authLog('STAFF_EMAIL_FAIL', { subject, error: sent.error });
  });
}

app.post('/api/support/contact', async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 200);
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 254);
  const subject = String(req.body?.subject || '').trim().slice(0, 200);
  const message = String(req.body?.message || '').trim().slice(0, 5000);

  if (!name || !subject || !message || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
    return res.status(400).json({ error: 'invalid_input', message: 'Please fill in all required fields with a valid email.' });
  }

  const supportEmail = staffEmail();

  // Behind the host's proxy req.ip is the proxy, so prefer the forwarded client address.
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
  const hourAgo = Date.now() - 60 * 60 * 1000;
  const recent = (contactSendsByIp.get(ip) || []).filter((at) => at > hourAgo);
  if (recent.length >= CONTACT_LIMIT_PER_HOUR) {
    return res.status(429).json({ error: 'too_many_requests', message: 'Too many messages. Please try again later.' });
  }

  const sent = await sendEmail({
    to: supportEmail,
    replyTo: `"${name.replace(/["\r\n]/g, '')}" <${email}>`,
    subject: `[Member Portal] ${subject.replace(/[\r\n]/g, ' ')} — ${name.replace(/[\r\n]/g, ' ')}`,
    text: `New Contact Support message from the member portal\n\nName: ${name}\nEmail: ${email}\nSubject: ${subject}\n\nMessage:\n${message}\n\nReply to this email to answer ${name} directly.`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 10px;">
        <h2 style="color: #1e3a8a; margin-top: 0;">New Contact Support message</h2>
        <p><strong>Name:</strong> ${escapeHtml(name)}<br/>
        <strong>Email:</strong> <a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a><br/>
        <strong>Subject:</strong> ${escapeHtml(subject)}</p>
        <p><strong>Message:</strong></p>
        <p style="white-space: pre-wrap; background: #f8fafc; padding: 12px; border-radius: 8px;">${escapeHtml(message)}</p>
        <p style="color: #64748b; font-size: 13px;">Reply to this email to answer ${escapeHtml(name)} directly.</p>
      </div>
    `,
  });

  if (!sent.success) {
    authLog('CONTACT_SUPPORT_FAIL', { email, error: sent.error });
    return res.status(502).json({ error: 'email_send_failed', message: 'We could not send your message. Please try again in a moment.' });
  }

  recent.push(Date.now());
  contactSendsByIp.set(ip, recent);
  authLog('CONTACT_SUPPORT_SENT', { email, subject });
  res.json({ success: true });
});

// Endpoint to test sending a Welcome Email via SendGrid
app.post('/api/test-welcome-email', async (req, res) => {
  const { email, name } = req.body || {};
  const targetEmail = email || 'rohitjainltp59@gmail.com';
  const userName = name || 'Member';

  const result = await sendEmail({
    to: targetEmail,
    subject: 'Welcome to Chabad Bedford Member Portal!',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px;">
        <h2 style="color: #1e3a8a;">Shalom & Welcome, ${userName}!</h2>
        <p>Thank you for connecting with <strong>Chabad Bedford</strong>.</p>
        <p>Your member portal account is active. You can view your membership, manage pledges, and update family details anytime.</p>
        <br/>
        <p>Warm regards,<br/><strong>Chabad Bedford Team</strong></p>
      </div>
    `,
  });

  if (result.success) {
    res.json({ success: true, message: `Welcome email sent successfully to ${targetEmail}` });
  } else {
    res.status(500).json({ success: false, error: result.error });
  }
});


// Frontend auth flow tracing — logs appear in this terminal
app.post('/api/auth/trace', (req, res) => {
  const { step, email, at, url, path, ...rest } = req.body || {};
  authLog(`FRONTEND → ${step || 'unknown'}`, {
    email: email || null,
    path: path || null,
    url: url || null,
    at: at || null,
    ...rest,
  });
  res.json({ ok: true });
});

// Request magic link
// Verification Endpoint for frontend to check if the member exists in Salesforce/Make.com
app.post('/api/auth/check-member', async (req, res) => {
  const { email } = req.body;
  if (!email || !email.includes('@')) {
    authLog('CHECK_MEMBER_REJECT', { reason: 'invalid_email', email });
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const emailLower = email.toLowerCase();
  authLog('CHECK_MEMBER_START', { email: emailLower });

  const lookup = await lookupSalesforceMember(emailLower);

  if (lookup.error === 'membership_check_unavailable') {
    authLog('CHECK_MEMBER_FAIL', { email: emailLower, error: lookup.error });
    return res.status(503).json({
      allowed: false,
      error: 'membership_check_unavailable',
      message: 'Member verification is temporarily unavailable. Please try again later.',
    });
  }

  if (lookup.error === 'membership_check_failed') {
    authLog('CHECK_MEMBER_FAIL', { email: emailLower, error: lookup.error });
    return res.status(503).json({
      allowed: false,
      error: 'membership_check_failed',
      message: 'Unable to verify membership right now. Please try again later.',
    });
  }

  if (!lookup.found) {
    authLog('CHECK_MEMBER_DENIED', { email: emailLower, error: lookup.error || 'unauthorized_member' });
    return res.status(403).json({
      allowed: false,
      error: lookup.error || 'unauthorized_member',
      message: 'Please click "Join the Chabad of Bedford Family" button below',
    });
  }

  authLog('SALESFORCE_OK', {
    email: emailLower,
    name: lookup.memberDetails.name,
    contactId: lookup.memberDetails.contactId || '(empty)',
    firstName: lookup.memberDetails.firstName || '(empty)',
    lastName: lookup.memberDetails.lastName || '(empty)',
  });

  /* ==========================================================================
     CLERK USER PROVISIONING (COMMENTED OUT FOR DIRECT JWT LOGIN)
     ==========================================================================
  const clerkUser = await ensureClerkMemberUser(lookup.memberDetails);
  if (process.env.CLERK_SECRET_KEY && !clerkUser) {
    authLog('CHECK_MEMBER_FAIL', { email: emailLower, error: 'clerk_provisioning_failed' });
    return res.status(503).json({
      allowed: false,
      error: 'clerk_provisioning_failed',
      message: 'Unable to prepare your login account. Please try again later.',
    });
  }
  ========================================================================== */

  // Previous (commented out): returned a 30-day session token straight away — anyone who
  // typed a member's email was logged in as them, no email verification.
  // const token = jwt.sign({ sub: emailLower, email: emailLower }, JWT_SECRET, { expiresIn: '30d' });
  // res.json({ allowed: true, token, member: lookup.memberDetails });

  cacheMemberLookup(emailLower, lookup.memberDetails);
  console.log(`[LOGIN DEBUG] email=${emailLower} | role=${lookup.memberDetails.role} | groups="${lookup.memberDetails.groups}"`);

  // Testing only (magic link switched off on the login page): session straight away.
  if (req.body?.mode === 'direct') {
    if (!directLoginAllowed()) {
      authLog('DIRECT_LOGIN_DENIED', { email: emailLower, reason: 'disabled' });
      return res.status(403).json({
        allowed: false,
        error: 'direct_login_disabled',
        message: 'Direct login is disabled. Please use the emailed sign-in link.',
      });
    }
    authLog('DIRECT_LOGIN_OK', { email: emailLower, contactId: lookup.memberDetails.contactId || null });
    return res.json({
      allowed: true,
      token: signSessionToken(emailLower),
      member: lookup.memberDetails,
      email: emailLower,
    });
  }

  // Existence checks (Join form) only learn "already registered" — no email, no token.
  if (req.body?.mode !== 'login') {
    authLog('CHECK_MEMBER_OK', { email: emailLower, nextStep: 'exists_check_only' });
    return res.json({ allowed: true });
  }

  const linkId = crypto.randomBytes(16).toString('hex');
  const linkToken = jwt.sign(
    { sub: emailLower, email: emailLower, purpose: MAGIC_LINK_PURPOSE, jti: linkId },
    JWT_SECRET,
    { expiresIn: MAGIC_LINK_TTL },
  );
  const frontendBase = String(process.env.FRONTEND_URL || req.headers.origin || '').replace(/\/+$/, '');
  const link = `${frontendBase}/verify-login?token=${encodeURIComponent(linkToken)}`;
  const firstName = lookup.memberDetails.firstName || String(lookup.memberDetails.name || '').split(' ')[0] || 'there';

  const sent = await sendEmail({
    to: emailLower,
    subject: 'Your Chabad Bedford sign-in link',
    text: `Shalom ${firstName},\n\nUse this link to sign in to the Chabad Bedford Member Portal:\n${link}\n\nThis link expires in 15 minutes and can be used once. If you didn't request it, you can ignore this email.`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 10px;">
        <h2 style="color: #1e3a8a; margin-top: 0;">Shalom ${firstName},</h2>
        <p>Click the button below to sign in to the <strong>Chabad Bedford Member Portal</strong>.</p>
        <p style="text-align: center; margin: 28px 0;">
          <a href="${link}" style="background: #c4841f; color: #ffffff; padding: 12px 28px; border-radius: 8px; text-decoration: none; font-weight: bold;">Sign in to the portal</a>
        </p>
        <p style="color: #64748b; font-size: 13px;">This link expires in 15 minutes and can be used once. If you didn't request it, you can ignore this email.</p>
      </div>
    `,
  });

  if (devTokensAllowed()) devLastLink = link;

  if (!sent.success) {
    authLog('MAGIC_LINK_SEND_FAIL', { email: emailLower, error: sent.error });
    // Local testing only (ALLOW_DEV_TOKENS=true): hand the link to the login page so
    // sign-in can be tested while SMTP is broken. Never enabled on the live server.
    if (devTokensAllowed()) {
      return res.json({ allowed: true, linkSent: false, devLink: link, emailError: sent.error });
    }
    return res.status(502).json({
      allowed: true,
      error: 'email_send_failed',
      message: 'We could not send your sign-in email. Please try again in a moment.',
    });
  }

  authLog('MAGIC_LINK_SENT', {
    email: emailLower,
    contactId: lookup.memberDetails.contactId || null,
    expiresIn: MAGIC_LINK_TTL,
  });
  res.json({ allowed: true, linkSent: true });
});

// Emailed sign-in link → one-time exchange for a 30-day portal session.
app.post('/api/auth/verify-link', async (req, res) => {
  const linkToken = String(req.body?.token || '');
  const invalid = (reason) => {
    authLog('MAGIC_LINK_INVALID', { reason });
    return res.status(401).json({
      error: 'invalid_link',
      message: 'This sign-in link is invalid or has expired. Please request a new one.',
    });
  };
  if (!linkToken) return invalid('missing');

  let decoded;
  try {
    decoded = jwt.verify(linkToken, JWT_SECRET);
  } catch (err) {
    return invalid(err.name === 'TokenExpiredError' ? 'expired' : 'bad_signature');
  }
  if (decoded?.purpose !== MAGIC_LINK_PURPOSE || !decoded.jti) return invalid('wrong_purpose');

  pruneUsedMagicLinks();
  if (usedMagicLinkIds.has(decoded.jti)) return invalid('already_used');
  usedMagicLinkIds.set(decoded.jti, (decoded.exp || 0) * 1000);

  const emailLower = String(decoded.email || decoded.sub || '').toLowerCase();
  const lookup = await lookupSalesforceMember(emailLower);
  if (!lookup.found) {
    authLog('MAGIC_LINK_DENIED', { email: emailLower, error: lookup.error || 'unauthorized_member' });
    return res.status(403).json({
      error: lookup.error || 'unauthorized_member',
      message: 'Please click "Join the Chabad of Bedford Family" button below',
    });
  }

  cacheMemberLookup(emailLower, lookup.memberDetails);
  authLog('MAGIC_LINK_OK', { email: emailLower, contactId: lookup.memberDetails.contactId || null });
  res.json({ token: signSessionToken(emailLower), member: lookup.memberDetails, email: emailLower });
});

// Protected portal dashboard data (Salesforce Direct Member Login)
app.get('/api/portal/dashboard', async (req, res) => {
  const authHeader = req.headers.authorization || '';
  const xUserEmail = req.headers['x-user-email'];

  // Extract email from header, token, or default fallback
  // Previous (commented out): trusted x-user-email / ?email= / dev: tokens / raw token text,
  // and fell back to a hard-coded email — anyone could open any member's dashboard.
  // let rawEmail = xUserEmail || req.query.email;
  // if (!rawEmail && authHeader.startsWith('Bearer ')) { ... }
  // if (!rawEmail || ...) rawEmail = 'rohitjainltp59@gmail.com';
  let rawEmail = '';
  if (authHeader.startsWith('Bearer ')) {
    const tokenPart = authHeader.split(' ')[1] || '';
    if (isDevToken(tokenPart)) {
      rawEmail = isAllowedDevToken(tokenPart) ? devTokenEmail(tokenPart) : '';
    } else {
      try {
        const decoded = await verifyClerkSessionToken(tokenPart);
        rawEmail = decoded.sub || decoded.email || '';
      } catch {
        rawEmail = '';
      }
    }
  }
  if (!rawEmail && devTokensAllowed() && (xUserEmail || req.query.email)) {
    rawEmail = xUserEmail || req.query.email;
  }
  if (!rawEmail || rawEmail.includes('null') || rawEmail.includes('undefined')) {
    return res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
  }

  const email = cleanEmailForSalesforce(rawEmail);
  authLog('DASHBOARD_DIRECT_AUTH', { rawEmail, email });

  try {
    const result = await buildPortalSfData(email);
    if (result.error === 'membership_check_failed') {
      authLog('DASHBOARD_UNAVAILABLE', { email, reason: 'membership_check_failed' });
      return res.status(503).json({ error: 'Could not load your membership right now. Please try again in a moment.' });
    }
    if (result.error) {
      authLog('DASHBOARD_DENIED', { email, reason: 'not_in_salesforce' });
      return res.status(403).json({
        error: 'unauthorized_member',
        message: 'Please click "Join the Chabad of Bedford Family" button below',
      });
    }

    return res.json({
      success: true,
      user: {
        id: email,
        email: email,
        role: result.sfData?.role || 'Member',
        name: result.sfData?.name || 'Chabad Bedford Member',
      },
      sfData: result.sfData,
      stats: null,
      members: [],
      events: [],
    });
  } catch (error) {
    authLog('DASHBOARD_FAIL', { error: error.message });
    return res.status(500).json({ error: 'Failed to load member dashboard.' });
  }

  /* ==========================================================================
     ORIGINAL CLERK AUTHENTICATION (COMMENTED OUT FOR DIRECT LOGIN)
     ==========================================================================
     if (!authHeader || !authHeader.startsWith('Bearer ')) {
       return res.status(401).json({ error: 'Authentication required.' });
     }
     const token = authHeader.split(' ')[1];
     try {
       const decoded = await verifyClerkSessionToken(token);
       const userId = decoded.sub;
       const clerkUser = await clerkClient.users.getUser(userId);
       const email = clerkUser.emailAddresses[0]?.emailAddress?.toLowerCase();
       const result = await buildPortalSfData(email);
       return res.json({
         success: true,
         user: { id: userId, email: email, role: result.sfData?.role || 'Member' },
         sfData: result.sfData,
       });
     } catch (error) {
       authLog('DASHBOARD_AUTH_FAIL', { error: error.message });
       return res.status(401).json({ error: 'Session expired. Please log in again.' });
     }
     ========================================================================== */
});

app.post('/api/portal/refresh', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  const token = authHeader.split(' ')[1];
  try {
    const { email } = await resolveAuthedEmail(token);
    if (!email) {
      return res.status(400).json({ error: 'No email address found for this user.' });
    }

    const result = await buildPortalSfData(email);
    if (result.error) {
      return res.status(403).json({ error: result.error });
    }

    res.json({ success: true, sfData: result.sfData, syncedFromSalesforce: Boolean(result.portalData?.fromSalesforce) });
  } catch (error) {
    res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
});

app.get('/api/portal/cards', async (req, res) => {
  const auth = await resolveAuthedPortalMember(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  try {
    const cards = await lookupSalesforceCards(auth.email, auth.contactId, auth.memberDetails);
    const cached = userSalesforceData[auth.email];
    if (cached) {
      cached.cards = cards;
    }
    return res.json({ success: true, cards });
  } catch (error) {
    console.error('Fetch cards error:', error);
    return res.status(500).json({ error: error.message || 'Failed to load saved cards.' });
  }
});

app.post('/api/portal/update-payment-method', async (req, res) => {
  const auth = await resolveAuthedPortalMember(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  const webhookUrl = process.env.MAKE_UPDATE_PAYMENT_MEETHOD_URL
    || process.env.MAKE_UPDATE_PAYMENT_METHOD_URL;
  if (!webhookUrl) {
    return res.status(503).json({
      error: 'MAKE_UPDATE_PAYMENT_MEETHOD_URL is not configured. Add your Make.com webhook to backend/.env',
    });
  }

  const cardId = String(req.body?.cardId || req.body?.id || '').trim();
  const last4 = String(req.body?.last4 || req.body?.OneCRM__Last4__c || '').replace(/\D/g, '').slice(-4);
  const label = String(req.body?.label || req.body?.OneCRM__Label__c || '').trim();
  const expiration = String(req.body?.expiration || req.body?.OneCRM__Expiration_Date__c || '').trim();
  const paymentProgramId = String(req.body?.paymentProgramId || req.body?.recurringId || '').trim();

  if (!cardId && !last4) {
    return res.status(400).json({ error: 'Select a saved card to update this payment method.' });
  }

  const body = {
    action: 'update_payment_method',
    email: auth.email,
    contactId: auth.contactId,
    accountId: auth.accountId,
    accountName: auth.accountName,
    paymentProgramId,
    recurringId: paymentProgramId,
    cardId,
    last4,
    label,
    expiration,
    brand: String(req.body?.brand || '').trim(),
    OneCRM__Next_Charge_Credit_Card__c: cardId,
    OneCRM__Last4__c: last4,
    OneCRM__Label__c: label,
    OneCRM__Expiration_Date__c: expiration,
  };
  const valueJson = JSON.stringify(body);

  try {
    console.log(`[UPDATE-PAYMENT-METHOD] POST ${webhookUrl}`);
    console.log(`[UPDATE-PAYMENT-METHOD] body=`, valueJson);
    const makeRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...body,
        value: valueJson,
      }),
    });
    const text = await makeRes.text();
    console.log(`[UPDATE-PAYMENT-METHOD] Make response for ${auth.email}:`, text.slice(0, 800));

    // Make custom webhooks often return 500 / "Scenario failed to complete"
    // after the scenario already ran. Do not surface that as a portal error.
    if (!makeRes.ok && makeRes.status !== 500) {
      return res.status(502).json({ error: `Make.com update payment method returned ${makeRes.status}` });
    }

    return res.json({
      success: true,
      message: 'Payment method updated.',
      cardId,
      last4,
      paymentProgramId,
    });
  } catch (error) {
    console.error('Update payment method error:', error);
    return res.status(500).json({ error: error.message || 'Failed to update payment method.' });
  }
});

app.post('/api/portal/add-credit-card', async (req, res) => {
  const auth = await resolveAuthedPortalMember(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  const webhookUrl = process.env.MAKE_ADD_CREDIT_CARD;
  if (!webhookUrl) {
    return res.status(503).json({
      error: 'MAKE_ADD_CREDIT_CARD is not configured. Add your Make.com webhook to backend/.env',
    });
  }

  const cardNumber = String(req.body?.cardNumber || '').replace(/\D/g, '');
  const expMonthRaw = String(req.body?.expMonth || '').replace(/\D/g, '');
  const expYearRaw = String(req.body?.expYear || '').replace(/\D/g, '');
  const expMonthNum = Number(expMonthRaw);
  let expYearNum = Number(expYearRaw);
  if (expYearRaw.length === 2 && Number.isFinite(expYearNum)) {
    expYearNum += 2000;
  }

  if (cardNumber.length < 13 || cardNumber.length > 19) {
    return res.status(400).json({ error: 'Enter a valid card number.' });
  }
  if (!expMonthNum || expMonthNum < 1 || expMonthNum > 12) {
    return res.status(400).json({ error: 'Enter a valid expiration month (1–12).' });
  }
  if (!expYearNum || expYearNum < 2000 || expYearNum > 2100) {
    return res.status(400).json({ error: 'Enter a valid expiration year.' });
  }

  const now = new Date();
  const expiresAt = new Date(expYearNum, expMonthNum, 0, 23, 59, 59);
  if (expiresAt.getTime() < now.getTime()) {
    return res.status(400).json({ error: 'This card is expired.' });
  }

  const expMonth = String(expMonthNum).padStart(2, '0');
  const expYear = String(expYearNum);
  const last4 = cardNumber.slice(-4);
  const expiration = `${expMonth}/${expYear}`;

  const body = {
    action: 'add_credit_card',
    email: auth.email,
    contactId: auth.contactId,
    accountId: auth.accountId,
    accountName: auth.accountName,
    cardNumber,
    expMonth,
    expYear,
    last4,
    expiration,
    paymentProgramId: String(req.body?.paymentProgramId || req.body?.recurringId || '').trim(),
    OneCRM__Last4__c: last4,
    OneCRM__Expiration_Date__c: expiration,
  };
  const valueJson = JSON.stringify(body);

  try {
    console.log(`[ADD-CREDIT-CARD] POST ${webhookUrl}`);
    console.log(`[ADD-CREDIT-CARD] body=`, JSON.stringify({
      ...body,
      cardNumber: `••••${last4}`,
    }));
    const makeRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...body,
        value: valueJson,
      }),
    });
    const text = await makeRes.text();
    console.log(`[ADD-CREDIT-CARD] Make response for ${auth.email}:`, text.slice(0, 800));

    // Make custom webhooks often return 500 / 404 after the scenario already ran.
    if (!makeRes.ok && makeRes.status !== 500 && makeRes.status !== 404) {
      return res.status(502).json({ error: `Make.com add credit card returned ${makeRes.status}` });
    }
    // Previous (commented out): 404 from Make was shown as a portal error
    // if (!makeRes.ok && makeRes.status !== 500) {
    //   return res.status(502).json({ error: `Make.com add credit card returned ${makeRes.status}` });
    // }

    let cards = [];
    try {
      cards = await lookupSalesforceCards(auth.email, auth.contactId, auth.memberDetails);
      const cached = userSalesforceData[auth.email];
      if (cached) {
        cached.cards = cards;
      }
    } catch (refreshErr) {
      console.warn('[ADD-CREDIT-CARD] card refresh failed:', refreshErr.message);
    }

    return res.json({
      success: true,
      message: 'Card added.',
      last4,
      expiration,
      cards,
    });
  } catch (error) {
    console.error('Add credit card error:', error);
    return res.status(500).json({ error: error.message || 'Failed to add credit card.' });
  }
});

app.post('/api/portal/update-membership-amount', async (req, res) => {
  const auth = await resolveAuthedPortalMember(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  const webhookUrl = process.env.MAKE_MEMBERSHIP_AMOUNT_UPDATE;
  if (!webhookUrl) {
    return res.status(503).json({
      error: 'MAKE_MEMBERSHIP_AMOUNT_UPDATE is not configured. Add your Make.com webhook to backend/.env',
    });
  }

  // Previous (commented out): amount was taken as-is from the client
  // const amount = String(req.body?.amount || req.body?.annualCommitment || '').trim();
  const outstanding = String(req.body?.outstanding || '').trim();
  const group = String(req.body?.group || req.body?.tier || '').trim();
  const pledgeId = String(req.body?.pledgeId || '').trim();

  // Update Membership (current month already paid, no Stripe):
  // amount = total paid this membership year + new tier × months from next month.
  const paidThisYear = Math.round(parsePortalMoney(req.body?.paidThisYear) * 100) / 100;
  const calculatedMembershipAmount = Math.round(parsePortalMoney(req.body?.calculatedMembershipAmount) * 100) / 100;
  const amountValue = calculatedMembershipAmount > 0
    ? Math.round((paidThisYear + calculatedMembershipAmount) * 100) / 100
    : parsePortalMoney(req.body?.amount || req.body?.annualCommitment);
  if (!(amountValue > 0)) {
    return res.status(400).json({ error: 'Membership amount is missing.' });
  }
  const amount = amountValue.toFixed(2);
  const frequency = toSalesforceFrequency(req.body?.frequency || '');
  const nextChargeDate = String(req.body?.nextChargeDate || '').slice(0, 10);
  const installmentAmount = Math.round(parsePortalMoney(req.body?.installmentAmount) * 100) / 100;

  const body = {
    action: 'update_membership_amount',
    email: auth.email,
    contactId: auth.contactId,
    accountId: auth.accountId,
    accountName: auth.accountName,
    amount,
    annualCommitment: amount,
    OneCRM__Amount__c: amountValue,
    paidThisYear,
    paymentsTotal: paidThisYear,
    calculatedMembershipAmount,
    annualPrice: parsePortalMoney(req.body?.annualPrice),
    remainingMonths: Number(req.body?.remainingMonths) || 0,
    frequency,
    OneCRM__Frequency__c: frequency,
    scheduleOption: String(req.body?.scheduleOption || ''),
    installmentAmount,
    nextChargeDate,
    OneCRM__Next_Charge_Date__c: nextChargeDate,
    previousGroup: String(req.body?.previousGroup || ''),
    previousFrequency: String(req.body?.previousFrequency || ''),
    outstanding,
    group,
    tier: group,
    pledgeId,
  };
  const valueJson = JSON.stringify(body);

  try {
    console.log(`[MEMBERSHIP-AMOUNT-UPDATE] POST ${webhookUrl}`);
    console.log(`[MEMBERSHIP-AMOUNT-UPDATE] body=`, valueJson);
    const makeRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...body,
        value: valueJson,
      }),
    });
    const text = await makeRes.text();
    console.log(`[MEMBERSHIP-AMOUNT-UPDATE] Make response for ${auth.email}:`, text.slice(0, 800));

    if (!makeRes.ok && makeRes.status !== 500 && makeRes.status !== 404) {
      return res.status(502).json({ error: `Make.com membership amount update returned ${makeRes.status}` });
    }

    saveMembershipSchedule(auth.email, {
      scheduleOption: body.scheduleOption,
      frequency: String(req.body?.frequency || ''),
      installmentAmount,
      nextChargeDate,
      secondChargeDate: String(req.body?.secondChargeDate || '').slice(0, 10),
      remainingMonths: body.remainingMonths,
      group,
      totalCommitment: amountValue,
      at: new Date().toISOString(),
    });

    return res.json({
      success: true,
      message: 'Membership amount update sent.',
    });
  } catch (error) {
    console.error('Membership amount update error:', error);
    return res.status(500).json({ error: error.message || 'Failed to update membership amount.' });
  }
});

// Stripe Checkout Session generation
async function resolveCheckoutContactId(authHeader, email, contactId = '') {
  let resolvedContactId = sanitizeContactId(contactId);
  if (authHeader?.startsWith('Bearer ') && !resolvedContactId) {
    try {
      const token = authHeader.split(' ')[1];
      if (isAllowedDevToken(token)) {
        const devEmail = (typeof token === 'string' && token.startsWith('dev:')) ? token.substring(4).toLowerCase() : (email || 'acc.appledev@gmail.com').toLowerCase();
        const cached = userSalesforceData[devEmail]?.contactId || '';
        if (cached.startsWith('003')) resolvedContactId = cached;
      } else {
        const decoded = await verifyClerkSessionToken(token);
        /* ==========================================================================
           CLERK USER FETCH (COMMENTED OUT FOR DIRECT JWT LOGIN)
           ==========================================================================
        const clerkUser = await clerkClient.users.getUser(decoded.sub);
        const clerkEmail = clerkUser.emailAddresses[0]?.emailAddress?.toLowerCase();
        ========================================================================== */
        const clerkEmail = decoded.sub || decoded.email;
        const cached = userSalesforceData[clerkEmail]?.contactId || '';
        if (cached.startsWith('003')) resolvedContactId = cached;
      }
    } catch {
      // Non-blocking
    }
  }
  if (!resolvedContactId && email) {
    const cached = userSalesforceData[email.toLowerCase()]?.contactId || '';
    if (cached.startsWith('003')) resolvedContactId = cached;
  }
  if (!resolvedContactId && email) {
    const lookup = await lookupSalesforceMember(email.toLowerCase());
    if (lookup.found && lookup.memberDetails?.contactId?.startsWith('003')) {
      resolvedContactId = lookup.memberDetails.contactId;
      userSalesforceData[email.toLowerCase()] = {
        ...(userSalesforceData[email.toLowerCase()] || {}),
        contactId: resolvedContactId,
        accountId: lookup.memberDetails.accountId || userSalesforceData[email.toLowerCase()]?.accountId || '',
      };
    }
  }
  return resolvedContactId;
}

function cacheMemberLookup(email, memberDetails = {}) {
  const emailLower = (email || memberDetails.email || '').toLowerCase();
  if (!emailLower) return;

  userSalesforceData[emailLower] = {
    ...(userSalesforceData[emailLower] || {}),
    contactId: memberDetails.contactId?.startsWith('003') ? memberDetails.contactId : (userSalesforceData[emailLower]?.contactId || ''),
    accountId: memberDetails.accountId?.startsWith('001') ? memberDetails.accountId : (userSalesforceData[emailLower]?.accountId || ''),
    name: memberDetails.name || userSalesforceData[emailLower]?.name || '',
    email: emailLower,
  };
}

async function resolveMemberIds(authHeader, email, { contactId = '', accountId = '' } = {}) {
  const emailLower = (email || '').toLowerCase();
  let resolvedContactId = sanitizeContactId(contactId);
  let resolvedAccountId = sanitizeAccountId(accountId);

  if (!resolvedContactId) {
    resolvedContactId = await resolveCheckoutContactId(authHeader, emailLower, '');
  }
  if (!resolvedAccountId) {
    resolvedAccountId = await resolveCheckoutAccountId(authHeader, emailLower, '');
  }

  if (emailLower && (!resolvedAccountId || !resolvedContactId)) {
    const lookup = await lookupSalesforceMember(emailLower);
    if (lookup.found) {
      cacheMemberLookup(emailLower, lookup.memberDetails);
      if (!resolvedContactId) {
        resolvedContactId = sanitizeContactId(lookup.memberDetails.contactId);
      }
      if (!resolvedAccountId) {
        resolvedAccountId = sanitizeAccountId(lookup.memberDetails.accountId);
      }
    }
  }

  return { contactId: resolvedContactId, accountId: resolvedAccountId };
}

async function ensureFinancialPayloadIds(payload, authHeader) {
  const email = (payload.email || '').toLowerCase();
  const ids = await resolveMemberIds(authHeader, email, {
    contactId: payload.contactId || '',
    accountId: payload.accountId || '',
  });
  payload.contactId = ids.contactId;
  payload.accountId = ids.accountId;
  return payload;
}

function pickCachedAccountId(email, accountId = '') {
  const normalized = (accountId || '').trim();
  if (normalized.startsWith('001')) return normalized;
  if (email) {
    const cached = userSalesforceData[email.toLowerCase()]?.accountId || '';
    return cached.startsWith('001') ? cached : '';
  }
  return '';
}

function toSalesforceDateIso(dateStr = '') {
  const dateOnly = (dateStr || new Date().toISOString().split('T')[0]).slice(0, 10);
  return `${dateOnly}T04:00:00.000Z`;
}

function stripeRecurringInterval(frequency = 'Monthly') {
  const map = {
    Monthly: 'month',
    Quarterly: 'month',
    'Semi-Annual': 'month',
    Yearly: 'year',
    Annual: 'year',
    Annually: 'year',
  };
  return map[frequency] || 'month';
}

function stripeRecurringIntervalCount(frequency = 'Monthly') {
  if (frequency === 'Quarterly') return 3;
  if (frequency === 'Semi-Annual') return 6;
  return 1;
}

/** TEST MODE: Monthly → 1 min / Half Yearly → 5 min / Full year → 10 min. */
// Previous (commented out): 1 minute ≈ 1 month recurring nextChargeDate
// const ACCELERATED_SCHEDULE_TEST = true;
const ACCELERATED_SCHEDULE_TEST = false;

function getAcceleratedRecurringDelayMinutes(frequency = 'Monthly') {
  if (!ACCELERATED_SCHEDULE_TEST) return 0;
  const normalized = String(frequency || '').trim().toLowerCase();
  if (normalized.includes('half') || normalized.includes('semi') || normalized.includes('install')) return 5;
  if (normalized.includes('year') || normalized.includes('annual') || normalized.includes('full')) return 10;
  if (normalized.includes('month') || !normalized) return 1;
  return 1;
}

function toYmdLocal(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Calendar due date stored in CRM (1st of next month / half-year / next Sep 1). */
function computeNextChargeCalendarDate(paymentDateStr = '', frequency = 'Monthly') {
  const baseStr = (paymentDateStr || new Date().toISOString().split('T')[0]).slice(0, 10);
  const [y, m, d] = baseStr.split('-').map(Number);
  const paid = new Date(y, (m || 1) - 1, d || 1);
  const freq = String(frequency || '').toLowerCase();

  if (freq.includes('half') || freq.includes('semi') || freq.includes('install')) {
    const month = paid.getMonth(); // 0-based
    // Sep–Nov → Dec 1; Dec–Apr → May 1; else Dec 1 next cycle
    if (month >= 8 && month <= 10) return `${paid.getFullYear()}-12-01`;
    if (month >= 11 || month <= 3) {
      const year = month >= 11 ? paid.getFullYear() + 1 : paid.getFullYear();
      return `${year}-05-01`;
    }
    return `${paid.getFullYear()}-12-01`;
  }

  if (freq.includes('year') || freq.includes('annual') || freq.includes('full') || freq.includes('one')) {
    // Next membership year starts Sep 1 after current FY end
    const endYear = paid.getMonth() >= 8 ? paid.getFullYear() + 1 : paid.getFullYear();
    return `${endYear}-09-01`;
  }

  if (freq.includes('quarter')) {
    const next = new Date(paid.getFullYear(), paid.getMonth() + 3, 1);
    return toYmdLocal(next);
  }

  // Monthly (default): 1st of next calendar month after payment
  const next = new Date(paid.getFullYear(), paid.getMonth() + 1, 1);
  return toYmdLocal(next);
}

/**
 * nextChargeDate for Make/CRM:
 * - calendar due date (e.g. 2026-10-01)
 * - in TEST MODE, same calendar day with clock time = now + 1/5/10 minutes
 */
function addRecurringIntervalToDate(dateStr = '', frequency = 'Monthly') {
  const calendarDate = computeNextChargeCalendarDate(dateStr, frequency);
  const acceleratedDelayMinutes = getAcceleratedRecurringDelayMinutes(frequency);

  if (acceleratedDelayMinutes > 0) {
    const openAt = new Date();
    openAt.setMinutes(openAt.getMinutes() + acceleratedDelayMinutes);
    const [y, m, d] = calendarDate.split('-').map(Number);
    const withTime = new Date(y, m - 1, d, openAt.getHours(), openAt.getMinutes(), openAt.getSeconds());
    return withTime.toISOString();
  }

  return calendarDate;
}

function normalizeFrequency(freqStr = '') {
  const s = String(freqStr || '').toLowerCase().trim();
  if (s.includes('half') || s.includes('semi') || s.includes('bi-annual') || s.includes('biannual') || s.includes('installment') || s === '2') {
    return 'Half Yearly';
  }
  if (s.includes('quarter')) return 'Quarterly';
  if (s.includes('year') || s.includes('annual')) return 'Annual';
  if (s.includes('week')) return 'Weekly';
  return 'Monthly';
}

function toSalesforceFrequency(frequency = '') {
  const norm = normalizeFrequency(frequency);
  if (norm === 'Half Yearly') return 'Semi-Annual';
  if (norm === 'Annual') return 'Annual';
  if (norm === 'Quarterly') return 'Quarterly';
  if (norm === 'Weekly') return 'Weekly';
  return 'Monthly';
}

function resolveMembershipGroupAnnualPrice(payload = {}) {
  const fields = [
    payload.groups,
    payload.membershipTier,
    payload.subType,
    payload.paymentSubType,
    payload.purpose,
    payload.memo,
  ].filter(Boolean);

  for (const field of fields) {
    const s = String(field).toLowerCase();
    if (s.includes('chai leadership')) return 36000;
    if (s.includes('chai rabbi')) return 18000;
    if (s.includes('chai partner')) return 10000;
    if (s.includes('chai donor')) return 5000;
    if (s.includes('upgraded')) return 3000;
    if (s.includes('senior')) return 1800;
    if (s.includes('single parent') || (s.includes('membership 26-27') && !s.includes('family') && !s.includes('single') && !s.includes('senior') && !s.includes('upgraded'))) return 1560;
    if (s.includes('family') && !s.includes('single')) return 2244;
    if (s.includes('single') && !s.includes('parent')) return 1128;
  }
  return 0;
}

/** Stripe uses card / us_bank_account. Make.com expects CREDIT  CARD / ACH. */
function toMakePaymentMethodType(value = '') {
  const raw = String(value || '').toLowerCase().trim();
  if (raw.includes('bank') || raw === 'ach' || raw === 'us_bank_account') return 'ACH';
  return 'CREDIT  CARD';
}

function enrichFinancialPayload(payload = {}) {
  // Pay Membership on an existing pledge: payment only, applied to that pledge.
  // Never creates a new pledge or a recurring plan.
  const existingPledgeId = String(payload.existingPledgeId || '').trim();
  let pledgeAmount = existingPledgeId ? 0 : (parseFloat(payload.pledgeAmount) || 0);
  const paymentAmount = parseFloat(payload.paymentAmount) || 0;
  const isRecurring = !existingPledgeId
    && (payload.billingMode === 'recurring' || payload.isRecurring === 'true');
  // Previous (commented out): every membership payment could create a new pledge
  // let pledgeAmount = parseFloat(payload.pledgeAmount) || 0;
  // const isRecurring = payload.billingMode === 'recurring' || payload.isRecurring === 'true';
  const recurringAmount = isRecurring ? (paymentAmount || pledgeAmount) : 0;
  const frequency = payload.frequency || 'Monthly';
  const paymentDate = payload.paymentDate || new Date().toISOString().split('T')[0];
  const stripePaid = payload.stripePaymentStatus === 'paid'
    || Boolean(payload.stripeSubscriptionId);

  const groupAnnualPrice = resolveMembershipGroupAnnualPrice(payload);
  const remainingMonths = Number(payload.remainingMonths) || 0;
  // The portal already sends the prorated pledge the member saw (e.g. Family 2244/12*11 = 2057).
  // Only fall back to the group price table when no pledge amount was sent.
  if (!existingPledgeId && !(pledgeAmount > 0) && groupAnnualPrice > 0) {
    pledgeAmount = remainingMonths > 0 && remainingMonths < 12
      ? Math.round((groupAnnualPrice / 12) * remainingMonths * 100) / 100
      : groupAnnualPrice;
  }
  // Previous (commented out): always replaced the sent pledge with a group-text guess, so a
  // Family 2057 pledge was sent to MAKE_QUICK_PAYMENT_WEBHOOK_URL as 1430 (1560/12*11).
  // if (remainingMonths > 0 && remainingMonths < 12 && groupAnnualPrice > 0) {
  //   pledgeAmount = Math.round((groupAnnualPrice / 12) * remainingMonths * 100) / 100;
  // } else if (!(pledgeAmount > 0) && groupAnnualPrice > 0) {
  //   pledgeAmount = groupAnnualPrice;
  // }
  // Previous (commented out): catalog annual / 12× monthly always overwrote prorated pledge to 2244
  // if (groupAnnualPrice > 0) {
  //   pledgeAmount = groupAnnualPrice;
  // }
  // if (!(pledgeAmount > 0) && groupAnnualPrice > 0) {
  //   pledgeAmount = groupAnnualPrice;
  // }
  // Previous (commented out): always replaced pledge with catalog annual, then 12 × monthly
  // if (groupAnnualPrice > 0) {
  //   pledgeAmount = groupAnnualPrice;
  // } else if (isRecurring) {
  //   const freqLower = frequency.toLowerCase();
  //   let multiplier = 1;
  //   if (freqLower.includes('half') || freqLower.includes('semi')) {
  //     multiplier = 2;
  //   } else if (freqLower.includes('month') && !freqLower.includes('semi')) {
  //     multiplier = 12;
  //   } else if (freqLower.includes('week')) {
  //     multiplier = 52;
  //   } else if (freqLower.includes('quarter')) {
  //     multiplier = 4;
  //   }
  //
  //   if (multiplier > 1) {
  //     const annualizedFromPayment = paymentAmount * multiplier;
  //     if (annualizedFromPayment > 0 && pledgeAmount < annualizedFromPayment) {
  //       pledgeAmount = annualizedFromPayment;
  //     } else if (pledgeAmount > 0 && pledgeAmount < (pledgeAmount * multiplier)) {
  //       pledgeAmount = pledgeAmount * multiplier;
  //     }
  //   }
  // }

  let action = 'none';
  if (isRecurring && recurringAmount > 0) action = 'recurring';
  else if (pledgeAmount > 0 && paymentAmount > 0) action = 'pledge_and_payment';
  else if (pledgeAmount > 0) action = 'pledge';
  else if (paymentAmount > 0) action = 'payment';

  const fullAnnualPledge = pledgeAmount > 0 ? pledgeAmount : (recurringAmount > 0 ? recurringAmount * 2 : 0);

  // Prefer client-provided next charge date; otherwise compute calendar (+ test time).
  const sfFrequency = toSalesforceFrequency(frequency);
  const computedNextCharge = addRecurringIntervalToDate(paymentDate, frequency);
  const nextChargeDate = String(payload.nextChargeDate || payload.nextPaymentDate || computedNextCharge || '').trim()
    || computedNextCharge;
  const nextChargeDateOnly = String(nextChargeDate).slice(0, 10);

  const recurringFields = (isRecurring && recurringAmount > 0) || (payload.createRecurring === true) ? {
    chargeStartDate: paymentDate,
    nextChargeDate,
    nextPaymentDate: nextChargeDate,
    nextChargeDateOnly,
    OneCRM__Next_Charge_Date__c: nextChargeDateOnly,
    OneCRM__Charge_Start_Date__c: String(paymentDate).slice(0, 10),
    OneCRM__Schedule__c: sfFrequency,
    Frequency: frequency,
    initialRecurrences: stripePaid ? 1 : 0,
    totalEstimatedRevenue: fullAnnualPledge > 0 ? fullAnnualPledge : recurringAmount,
    chargesRemaining: 0,
    paymentProcessorId: payload.stripeSubscriptionId || payload.stripePaymentIntentId || '',
    recurringInvoiceName: process.env.RECURRING_INVOICE_NAME || '',
    recurringLetterheadName: process.env.RECURRING_LETTERHEAD_NAME || '',
  } : {
    // Still send next due date on membership one-time / installment follow-up pays for CRM update.
    nextChargeDate,
    nextPaymentDate: nextChargeDate,
    nextChargeDateOnly,
    OneCRM__Next_Charge_Date__c: nextChargeDateOnly,
  };

  const method = payload.method || (payload.paymentMethodType === 'us_bank_account' ? 'Bank Transfer' : 'Stripe');
  const rawType = String(payload.paymentType || payload.type || '').toLowerCase();
  const rawSubType = String(payload.subType || '').toLowerCase();
  const isMembershipPayload = rawType.includes('member') || rawType.includes('campaign') || rawSubType.includes('member') || !payload.paymentType;

  const typeVal = isMembershipPayload ? 'Campaign' : (payload.paymentType || payload.type || 'Campaign');
  const subTypeVal = isMembershipPayload ? 'Membership' : (payload.subType || 'Membership');

  return {
    ...payload,
    ...recurringFields,
    type: typeVal,
    paymentType: typeVal,
    OneCRM__Type__c: typeVal,
    Type: typeVal,
    subType: subTypeVal,
    paymentSubType: subTypeVal,
    OneCRM__Sub_Type__c: subTypeVal,
    Sub_Type: subTypeVal,
    action,
    method,
    pledgeAmount: pledgeAmount > 0 ? pledgeAmount : 0,
    createPledge: pledgeAmount > 0,
    createPayment: paymentAmount > 0,
    createRecurring: isRecurring && recurringAmount > 0,
    paymentOnly: pledgeAmount <= 0 && paymentAmount > 0 && !isRecurring,
    existingPledgeId,
    pledgeId: existingPledgeId || payload.pledgeId || '',
    applyToPledgeId: existingPledgeId,
    recurringAmount,
    frequency,
    remainingMonths,
    paymentDateIso: payload.paymentDateIso || toSalesforceDateIso(paymentDate),
    isRecurring: isRecurring ? 'true' : 'false',
  };
}

function buildStripeCheckoutMetadata(payload, contactId, email) {
  const isRecurring = payload.billingMode === 'recurring';
  const enriched = enrichFinancialPayload(payload);
  const pledgeAmount = enriched.pledgeAmount;
  const paymentAmount = parseFloat(payload.paymentAmount) || 0;

  return {
    email: (email || payload.email || '').toLowerCase(),
    contactId: sanitizeContactId(contactId || payload.contactId || ''),
    accountId: sanitizeAccountId(payload.accountId || ''),
    purpose: payload.purpose || 'portal_payment',
    paymentType: payload.paymentType || 'Donation',
    subType: payload.subType || 'General',
    memo: payload.memo || '',
    source: payload.source || 'member_portal',
    billingMode: payload.billingMode || 'regular',
    frequency: payload.frequency || 'Monthly',
    paymentDate: payload.paymentDate || new Date().toISOString().split('T')[0],
    paymentDateIso: toSalesforceDateIso(payload.paymentDate),
    nextChargeDate: String(enriched.nextChargeDate || payload.nextChargeDate || ''),
    nextPaymentDate: String(enriched.nextPaymentDate || payload.nextPaymentDate || enriched.nextChargeDate || ''),
    nextChargeDateOnly: String(enriched.nextChargeDateOnly || '').slice(0, 10),
    donorId: payload.accountId || '',
    pledgeAmount: String(pledgeAmount > 0 ? pledgeAmount : 0),
    remainingMonths: String(Number(payload.remainingMonths) > 0 ? Number(payload.remainingMonths) : ''),
    paymentAmount: String(paymentAmount),
    action: enriched.action,
    createPledge: enriched.createPledge ? 'true' : 'false',
    createPayment: enriched.createPayment ? 'true' : 'false',
    createRecurring: enriched.createRecurring ? 'true' : 'false',
    paymentOnly: enriched.paymentOnly ? 'true' : 'false',
    isRecurring: isRecurring ? 'true' : 'false',
    paymentMethodType: payload.paymentMethodType || 'card',
    groups: payload.groups || '',
    existingPledgeId: String(payload.existingPledgeId || ''),
  };
}

function buildQuickPaymentPayload(body, contactId) {
  const pledgeAmount = parseFloat(body.pledgeAmount) || 0;
  const paymentAmount = parseFloat(body.paymentAmount) || 0;
  const billingMode = body.billingMode === 'recurring' ? 'recurring' : 'regular';
  return enrichFinancialPayload({
    email: (body.email || '').toLowerCase(),
    contactId,
    accountId: body.accountId || '',
    purpose: body.purpose || 'portal_payment',
    paymentType: body.paymentType || 'Donation',
    subType: body.subType || 'General',
    memo: body.memo || '',
    pledgeAmount,
    paymentAmount,
    billingMode,
    frequency: body.frequency || 'Monthly',
    paymentDate: body.paymentDate || new Date().toISOString().split('T')[0],
    nextChargeDate: body.nextChargeDate || body.nextPaymentDate || '',
    nextPaymentDate: body.nextPaymentDate || body.nextChargeDate || '',
    source: body.source || 'member_portal',
    paymentMethodType: body.paymentMethodType || 'card',
    groups: body.groups || '',
    remainingMonths: Number(body.remainingMonths) || 0,
    existingPledgeId: body.existingPledgeId || '',
  });
}

async function getOrCreateStripeCustomer(email) {
  if (!stripe) {
    throw new Error('Stripe integration is not configured.');
  }
  const customers = await stripe.customers.list({ email: email.toLowerCase(), limit: 1 });
  if (customers.data && customers.data.length > 0) {
    return customers.data[0].id;
  }
  const customer = await stripe.customers.create({ email: email.toLowerCase() });
  return customer.id;
}

async function createStripeCheckoutSession(payload, contactId, email) {
  const paymentAmount = parseFloat(payload.paymentAmount) || 0;
  const isRecurring = payload.billingMode === 'recurring';
  const checkoutLabel = [payload.paymentType, payload.subType].filter(Boolean).join(' — ');
  const metadata = buildStripeCheckoutMetadata(payload, contactId, email);

  const paymentMethodType = payload.paymentMethodType || 'card';
  const paymentMethodTypes = paymentMethodType === 'us_bank_account' ? ['us_bank_account'] : ['card'];
  const customerId = await getOrCreateStripeCustomer(email);

  const isOnboarding = payload.source === 'onboarding';
  const successUrl = CHECKOUT_SUCCESS_URL;
  const cancelUrl = isOnboarding
    ? `${FRONTEND_URL}/onboard/membership?payment=cancel`
    : CHECKOUT_CANCEL_URL;

  if (isRecurring && paymentAmount > 0 && !ACCELERATED_SCHEDULE_TEST) {
    return stripe.checkout.sessions.create({
      payment_method_types: paymentMethodTypes,
      customer: customerId,
      mode: 'subscription',
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: checkoutLabel || payload.purpose || 'Recurring Contribution',
            description: payload.memo || `Recurring ${payload.frequency}: ${payload.paymentType}`,
          },
          unit_amount: Math.round(paymentAmount * 100),
          recurring: {
            interval: stripeRecurringInterval(payload.frequency),
            interval_count: stripeRecurringIntervalCount(payload.frequency),
          },
        },
        quantity: 1,
      }],
      client_reference_id: buildCheckoutClientReferenceId({ ...payload, contactId }),
      metadata,
      subscription_data: { metadata },
      success_url: successUrl,
      cancel_url: cancelUrl,
    });
  }

  // TEST MODE: one-time Stripe charge; CRM nextChargeDate still uses 1/5/10 min cadence.
  return stripe.checkout.sessions.create({
    payment_method_types: paymentMethodTypes,
    customer: customerId,
    mode: 'payment',
    line_items: [{
      price_data: {
        currency: 'usd',
        product_data: {
          name: checkoutLabel || payload.purpose,
          description: payload.memo || `Portal: ${payload.paymentType} / ${payload.subType}`,
        },
        unit_amount: Math.round(paymentAmount * 100),
      },
      quantity: 1,
    }],
    client_reference_id: buildCheckoutClientReferenceId({ ...payload, contactId }),
    metadata,
    success_url: successUrl,
    cancel_url: cancelUrl,
  });
}

function isCheckoutSessionComplete(session) {
  if (!session) return false;
  return session.status === 'complete' || session.payment_status === 'paid';
}

function buildCheckoutClientReferenceId(payload) {
  return [
    payload.accountId || '',
    payload.contactId || '',
    String(payload.paymentAmount ?? ''),
    payload.paymentDate || '',
    payload.paymentType || 'Donation',
    String(payload.pledgeAmount ?? ''),
    String(payload.remainingMonths ?? ''),
  ].join('|');
}

function parseCheckoutClientReferenceId(clientReferenceId = '') {
  const parts = String(clientReferenceId || '').split('|');
  if (parts.length < 2) return {};
  return {
    accountId: parts[0] || '',
    contactId: parts[1] || '',
    paymentAmount: parseFloat(parts[2]) || 0,
    paymentDate: parts[3] || '',
    paymentType: parts[4] || 'Donation',
    pledgeAmount: parseFloat(parts[5]) || 0,
    remainingMonths: Number(parts[6]) || 0,
  };
}

async function resolveCheckoutAccountId(authHeader, email, accountId = '') {
  let resolvedAccountId = pickCachedAccountId(email, accountId);
  if (resolvedAccountId) return resolvedAccountId;

  if (authHeader?.startsWith('Bearer ')) {
    try {
      const token = authHeader.split(' ')[1];
      if (isAllowedDevToken(token)) {
        const devEmail = (typeof token === 'string' && token.startsWith('dev:')) ? token.substring(4).toLowerCase() : (email || 'acc.appledev@gmail.com').toLowerCase();
        resolvedAccountId = userSalesforceData[devEmail]?.accountId || '';
        if (resolvedAccountId.startsWith('001')) return resolvedAccountId;
      } else {
        const decoded = await verifyClerkSessionToken(token);
        /* ==========================================================================
           CLERK USER FETCH (COMMENTED OUT FOR DIRECT JWT LOGIN)
           ==========================================================================
        const clerkUser = await clerkClient.users.getUser(decoded.sub);
        const clerkEmail = clerkUser.emailAddresses[0]?.emailAddress?.toLowerCase();
        ========================================================================== */
        const clerkEmail = decoded.sub || decoded.email;
        resolvedAccountId = userSalesforceData[clerkEmail]?.accountId || '';
        if (resolvedAccountId.startsWith('001')) return resolvedAccountId;
      }
    } catch {
      // Non-blocking
    }
  }

  if (email) {
    const emailLower = email.toLowerCase();
    const lookup = await lookupSalesforceMember(emailLower);
    if (lookup.found) {
      cacheMemberLookup(emailLower, lookup.memberDetails);
      if (lookup.memberDetails.accountId?.startsWith('001')) {
        return lookup.memberDetails.accountId;
      }
    }

    try {
      const contactId = await resolveCheckoutContactId(authHeader, emailLower, '');
      if (contactId) {
        const portalData = await lookupSalesforcePortalData(emailLower, contactId);
        if (portalData.accountId?.startsWith('001')) {
          cacheMemberLookup(emailLower, { ...(lookup.memberDetails || {}), accountId: portalData.accountId, contactId });
          return portalData.accountId;
        }
      }
    } catch {
      // Non-blocking
    }
  }

  return '';
}

function buildPayloadFromCheckoutSession(session) {
  const subscriptionMeta = session.subscription && typeof session.subscription === 'object'
    ? (session.subscription.metadata || {})
    : {};
  const metadata = { ...subscriptionMeta, ...(session.metadata || {}) };
  const refData = parseCheckoutClientReferenceId(session.client_reference_id);
  const email = (metadata.email || session.customer_email || session.customer_details?.email || '').toLowerCase();
  const paymentAmount = parseFloat(metadata.paymentAmount)
    || refData.paymentAmount
    || (session.amount_total ? session.amount_total / 100 : 0);
  const remainingMonths = Number(metadata.remainingMonths) || Number(refData.remainingMonths) || 0;
  const pledgeAmount = parseFloat(metadata.pledgeAmount)
    || refData.pledgeAmount
    || 0;
  const billingMode = metadata.billingMode === 'recurring' ? 'recurring' : 'regular';

  return enrichFinancialPayload({
    email,
    contactId: sanitizeContactId(metadata.contactId || refData.contactId || ''),
    accountId: sanitizeAccountId(metadata.accountId || refData.accountId || ''),
    purpose: metadata.purpose || 'portal_payment',
    paymentType: metadata.paymentType || refData.paymentType || 'Donation',
    subType: metadata.subType || 'General',
    memo: metadata.memo || '',
    pledgeAmount,
    paymentAmount,
    billingMode,
    frequency: metadata.frequency || 'Monthly',
    paymentDate: metadata.paymentDate || refData.paymentDate || new Date().toISOString().split('T')[0],
    nextChargeDate: metadata.nextChargeDate || metadata.nextPaymentDate || '',
    nextPaymentDate: metadata.nextPaymentDate || metadata.nextChargeDate || '',
    source: metadata.source || 'member_portal',
    stripeSessionId: session.id,
    stripePaymentStatus: session.payment_status,
    stripeCheckoutMode: session.mode || 'payment',
    stripeSubscriptionId: typeof session.subscription === 'string'
      ? session.subscription
      : session.subscription?.id || '',
    stripePaymentIntentId: typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id || '',
    paymentMethodType: metadata.paymentMethodType || 'card',
    groups: metadata.groups || '',
    remainingMonths,
    membershipTier: metadata.subType || metadata.groups || '',
    existingPledgeId: metadata.existingPledgeId || '',
  });
}

async function postToMakeWebhook(webhookUrl, payload, label) {
  if (!webhookUrl) {
    throw new Error(`${label} is not configured in backend/.env`);
  }

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`Make.com ${label} returned ${response.status}`);
  }

  return response.text();
}

function parsePortalMoney(value) {
  if (value == null || value === '') return 0;
  const amount = parseFloat(String(value).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(amount) ? amount : 0;
}

function sumCachedPaymentAmounts(email = '') {
  const cached = userSalesforceData[String(email || '').toLowerCase()] || {};
  const payments = (cached.financials?.payments?.length ? cached.financials.payments : cached.payments) || [];
  return payments.reduce((sum, payment) => {
    const amount = parsePortalMoney(payment.amount || payment.total || payment.OneCRM__Paid__c || payment.OneCRM__Positive_Amount__c);
    return amount > 0 ? sum + amount : sum;
  }, 0);
}

function isUpdateMembershipPayload(payload = {}) {
  const source = String(payload.source || '').toLowerCase();
  return source === 'update_membership'
    || payload.updateMembership === true
    || payload.updateMembership === 'true'
    || payload.updateMembership === '1';
}

async function triggerFinancialWebhook(payload, authHeader = null) {
  await ensureFinancialPayloadIds(payload, authHeader);
  const enriched = enrichFinancialPayload(payload);

  if (!enriched.contactId?.startsWith('003')) {
    throw new Error('Salesforce Contact ID is missing or invalid. Cannot sync to ChabadOne CRM.');
  }
  if (!enriched.accountId?.startsWith('001')) {
    throw new Error('Salesforce Household Account ID is missing. Cannot sync payment to ChabadOne CRM.');
  }

  const paymentUrl = process.env.MAKE_STRIPE_PAYMENT_WEBHOOK_URL;
  const pledgeRecurringUrl = process.env.MAKE_QUICK_PAYMENT_WEBHOOK_URL;
  const masterPledgeUrl = process.env.MAKE_MASTER_PLEDGE_UPDATE
    || process.env.MAKE_MEMBERSHIP_AMOUNT_UPDATE;
  const updateMembership = isUpdateMembershipPayload(payload) || isUpdateMembershipPayload(enriched);

  const sfFrequency = toSalesforceFrequency(enriched.frequency);
  const fullPledgeVal = enriched.createPledge && enriched.pledgeAmount > 0 ? enriched.pledgeAmount : 0;
  const paidCharge = enriched.createPayment ? (parseFloat(enriched.paymentAmount) || 0) : 0;
  const webhookPayload = {
    ...enriched,
    frequency: sfFrequency,
    OneCRM__Frequency__c: sfFrequency,
    Frequency: sfFrequency,
    remainingMonths: Number(enriched.remainingMonths) || 0,
    pledgeAmount: fullPledgeVal,
    pledge: fullPledgeVal,
    annualCommitment: fullPledgeVal,
    annualPrice: fullPledgeVal,
    totalPledge: fullPledgeVal,
    totalCommitment: fullPledgeVal,
    totalEstimatedRevenue: fullPledgeVal > 0 ? fullPledgeVal : enriched.totalEstimatedRevenue,
    pledgeTotal: fullPledgeVal,
    annualPledge: fullPledgeVal,
    // Keep pledge total and paid charge distinct — Make must not treat pledge total as Charge Paid = 0.
    paymentAmount: paidCharge,
    chargePaidAmount: paidCharge,
    lineItemAmount: paidCharge > 0 ? -Math.abs(paidCharge) : 0,
    OneCRM__Amount__c: fullPledgeVal > 0 ? fullPledgeVal : paidCharge,
    OneCRM__Pledge_Amount__c: fullPledgeVal,
    OneCRM__Annual_Commitment__c: fullPledgeVal,
    OneCRM__Total__c: fullPledgeVal,
    OneCRM__Paid__c: paidCharge,
    amount: fullPledgeVal > 0 ? fullPledgeVal : paidCharge,
    createPledge: Boolean(enriched.createPledge),
    createPayment: Boolean(enriched.createPayment && paidCharge > 0),
    paymentOnly: Boolean(enriched.paymentOnly),
    doNotCreatePledge: !enriched.createPledge,
    nextChargeDate: enriched.nextChargeDate || '',
    nextPaymentDate: enriched.nextPaymentDate || enriched.nextChargeDate || '',
    nextChargeDateOnly: enriched.nextChargeDateOnly || String(enriched.nextChargeDate || '').slice(0, 10),
    OneCRM__Next_Charge_Date__c: enriched.OneCRM__Next_Charge_Date__c
      || String(enriched.nextChargeDate || '').slice(0, 10),
    OneCRM__Charge_Start_Date__c: enriched.OneCRM__Charge_Start_Date__c
      || String(enriched.paymentDate || '').slice(0, 10),
    // Previous (commented out): sent Stripe values "card" / "us_bank_account"
    // paymentMethodType: enriched.paymentMethodType || 'card',
    paymentMethodType: toMakePaymentMethodType(enriched.paymentMethodType),
    OneCRM__Payment_Type__c: toMakePaymentMethodType(enriched.paymentMethodType),
  };

  console.log('[FINANCIAL] nextChargeDate → Make/CRM:', webhookPayload.nextChargeDate, webhookPayload.OneCRM__Next_Charge_Date__c);

  // MAKE_QUICK_PAYMENT_WEBHOOK_URL: membership pledges carry the membership-year Sub Type,
  // same as MAKE_PAYMENTS_WEBHOOK_URL (Sep 1–Dec 31 → "Membership Y-(Y+1)", Jan 1–Aug 31 → "Membership (Y-1)-Y").
  const isMembershipSubType = /membership/i.test(String(webhookPayload.subType || ''));
  const membershipSubType = getMembershipSubType();
  const quickPaymentPayload = isMembershipSubType
    ? {
      ...webhookPayload,
      subType: membershipSubType,
      paymentSubType: membershipSubType,
      OneCRM__Sub_Type__c: membershipSubType,
      Sub_Type: membershipSubType,
    }
    : webhookPayload;

  const calls = [];
  if (webhookPayload.createPayment && paymentUrl) {
    // Payment scenario: send the Stripe charge amount as the primary amount fields.
    // Membership payments carry the membership-year Sub Type too (was pledge webhook only).
    // Previous (commented out): calls.push(postToMakeWebhook(paymentUrl, { ...webhookPayload,
    calls.push(postToMakeWebhook(paymentUrl, {
      ...quickPaymentPayload,
      amount: paidCharge,
      OneCRM__Amount__c: paidCharge,
      paymentOnly: true,
      createPledge: false,
      doNotCreatePledge: true,
    }, 'MAKE_STRIPE_PAYMENT_WEBHOOK_URL'));
  }
  if ((enriched.createPledge || enriched.createRecurring) && pledgeRecurringUrl) {
    // Previous (commented out): calls.push(postToMakeWebhook(pledgeRecurringUrl, webhookPayload, 'MAKE_QUICK_PAYMENT_WEBHOOK_URL'));
    calls.push(postToMakeWebhook(pledgeRecurringUrl, quickPaymentPayload, 'MAKE_QUICK_PAYMENT_WEBHOOK_URL'));
  }

  // Update Membership: same MAKE_QUICK_PAYMENT payload, but OneCRM__Amount__c =
  // remaining-months membership amount + total of existing payment amounts.
  if (updateMembership && masterPledgeUrl && (enriched.createPledge || enriched.createRecurring || webhookPayload.createPayment)) {
    const calculatedMembershipAmount = fullPledgeVal > 0 ? fullPledgeVal : paidCharge;
    const paymentsTotal = Math.round(sumCachedPaymentAmounts(enriched.email) * 100) / 100;
    const masterAmount = Math.round((calculatedMembershipAmount + paymentsTotal) * 100) / 100;
    const masterPayload = {
      ...webhookPayload,
      OneCRM__Amount__c: masterAmount,
      amount: masterAmount,
      calculatedMembershipAmount,
      paymentsTotal,
    };
    console.log(`[FINANCIAL] MAKE_MASTER_PLEDGE_UPDATE amount=${masterAmount} (calc=${calculatedMembershipAmount} + payments=${paymentsTotal})`);
    calls.push(
      postToMakeWebhook(masterPledgeUrl, masterPayload, 'MAKE_MASTER_PLEDGE_UPDATE').catch((err) => {
        console.warn('[FINANCIAL] MAKE_MASTER_PLEDGE_UPDATE:', err.message);
      }),
    );
  }

  // If payment was collected but only the pledge URL is configured, still send payment
  // fields on that webhook so Charge Paid is not dropped.
  if (webhookPayload.createPayment && !paymentUrl && pledgeRecurringUrl) {
    console.warn('[FINANCIAL] MAKE_STRIPE_PAYMENT_WEBHOOK_URL missing — sending payment fields on pledge webhook');
    if (!calls.length) {
      // Previous (commented out): calls.push(postToMakeWebhook(pledgeRecurringUrl, webhookPayload, 'MAKE_QUICK_PAYMENT_WEBHOOK_URL'));
      calls.push(postToMakeWebhook(pledgeRecurringUrl, quickPaymentPayload, 'MAKE_QUICK_PAYMENT_WEBHOOK_URL'));
    }
  }

  if (!calls.length) {
    const fallbackUrl = paymentUrl || pledgeRecurringUrl;
    if (!fallbackUrl) {
      throw new Error('Configure MAKE_STRIPE_PAYMENT_WEBHOOK_URL and/or MAKE_QUICK_PAYMENT_WEBHOOK_URL in backend/.env');
    }
    await postToMakeWebhook(fallbackUrl, webhookPayload, 'financial webhook');
  } else {
    await Promise.all(calls);
  }

  // Membership schedule chosen at checkout (onboarding / Pay Membership / Renew):
  // remember it like Update Membership does, so Upcoming Payment follows the member's
  // choice even when Salesforce still reports a different frequency.
  // Only when a membership pledge is created — later installment payments don't overwrite it.
  if (!updateMembership && enriched.createPledge && fullPledgeVal > 0
    && String(enriched.subType || '').toLowerCase().includes('member')) {
    const isRecurringPlan = enriched.billingMode === 'recurring' || Boolean(enriched.createRecurring);
    const freqLower = String(enriched.frequency || '').toLowerCase();
    const scheduleOption = !isRecurringPlan
      ? 'full'
      : (/half|semi/.test(freqLower) ? 'installments' : 'monthly');
    const outstandingAfterPayment = Math.round(Math.max(fullPledgeVal - paidCharge, 0) * 100) / 100;
    if (outstandingAfterPayment > 0 || scheduleOption !== 'full') {
      saveMembershipSchedule(enriched.email, {
        scheduleOption,
        frequency: scheduleOption === 'monthly' ? 'Monthly' : (scheduleOption === 'installments' ? 'Half Yearly' : 'Annual'),
        installmentAmount: scheduleOption === 'full'
          ? outstandingAfterPayment
          : (Math.round((paidCharge || enriched.recurringAmount || 0) * 100) / 100),
        // Next charge after today's payment (today's payment is before it, so not counted).
        nextChargeDate: String(webhookPayload.nextChargeDateOnly || '').slice(0, 10),
        secondChargeDate: '',
        remainingMonths: Number(enriched.remainingMonths) || 0,
        group: String(enriched.groups || enriched.group || ''),
        totalCommitment: fullPledgeVal,
        source: String(enriched.source || payload.source || 'checkout'),
        at: new Date().toISOString(),
      });
    }
  }

  console.log(`[FINANCIAL] action=${enriched.action}, contactId=${webhookPayload.contactId}, accountId=${webhookPayload.accountId}, pledge=${webhookPayload.pledgeAmount}, payment=${paidCharge}, recurring=${enriched.recurringAmount}, paymentOnly=${webhookPayload.paymentOnly}, paymentWebhook=${Boolean(webhookPayload.createPayment && paymentUrl)}, pledgeRecurringWebhook=${Boolean((enriched.createPledge || enriched.createRecurring) && pledgeRecurringUrl)}`);
  return enriched;
}

async function triggerQuickPaymentWebhook(payload) {
  return triggerFinancialWebhook(payload);
}

async function triggerStripePaymentWebhook(payload) {
  return triggerFinancialWebhook(payload);
}

// Test account $0.50 membership charge (COMMENTED OUT — every account is charged the real amount).
// // Test account: any membership checkout charges Stripe $0.50 (Stripe's minimum) instead of
// // the real amount. The pledge keeps the real tier amount; the payment recorded is the $0.50 charged.
// const TEST_MEMBERSHIP_CHARGE_EMAILS = new Set(['mak.sandboxuser@gmail.com']);
// const TEST_MEMBERSHIP_CHARGE_AMOUNT = 0.5;
//
// /** Email of the signed-in session (not the request body), or '' when it cannot be verified. */
// async function getVerifiedSessionEmail(authHeader) {
//   if (!authHeader?.startsWith('Bearer ')) return '';
//   const token = authHeader.split(' ')[1];
//   try {
//     if (isAllowedDevToken(token)) {
//       return token.startsWith('dev:') ? token.substring(4).toLowerCase().trim() : '';
//     }
//     const decoded = await verifyClerkSessionToken(token);
//     return String(decoded?.sub || decoded?.email || '').toLowerCase().trim();
//   } catch {
//     return '';
//   }
// }
//
// async function applyTestMembershipCharge(authHeader, body = {}) {
//   const isMembership = String(body.subType || '').toLowerCase() === 'membership'
//     || String(body.paymentType || '').toLowerCase() === 'membership';
//   if (!isMembership || !(parseFloat(body.paymentAmount) > 0)) return body;
//   const bodyEmail = String(body.email || '').toLowerCase().trim();
//   if (!TEST_MEMBERSHIP_CHARGE_EMAILS.has(bodyEmail)) return body;
//   const sessionEmail = await getVerifiedSessionEmail(authHeader);
//   if (sessionEmail !== bodyEmail) return body;
//   console.log(`[PAYMENT] test account ${bodyEmail}: membership charge ${body.paymentAmount} → ${TEST_MEMBERSHIP_CHARGE_AMOUNT}`);
//   return { ...body, paymentAmount: TEST_MEMBERSHIP_CHARGE_AMOUNT };
// }

app.post('/api/payments/quick-payment', async (req, res) => {
  const authHeader = req.headers.authorization;
  // Previous (commented out): test account mak.sandboxuser@gmail.com was charged $0.50
  // const body = await applyTestMembershipCharge(authHeader, req.body || {});
  const body = req.body || {};
  const email = (body.email || '').toLowerCase();
  const pledgeAmount = parseFloat(body.pledgeAmount) || 0;
  const paymentAmount = parseFloat(body.paymentAmount) || 0;
  const billingMode = body.billingMode === 'recurring' ? 'recurring' : 'regular';

  if (!email) {
    return res.status(400).json({ error: 'Email is required.' });
  }
  if (pledgeAmount <= 0 && paymentAmount <= 0) {
    return res.status(400).json({ error: 'Enter a pledge amount and/or payment amount.' });
  }

  const contactId = await resolveCheckoutContactId(authHeader, email, body.contactId || '');
  const accountId = await resolveCheckoutAccountId(authHeader, email, body.accountId || '');
  const payload = buildQuickPaymentPayload({ ...body, accountId }, contactId);

  if (!payload.accountId?.startsWith('001') || !payload.contactId?.startsWith('003')) {
    return res.status(400).json({
      error: 'Missing Salesforce IDs for this member. Log out, log in again, then retry.',
    });
  }

  if (billingMode === 'recurring' && pledgeAmount <= 0 && paymentAmount <= 0) {
    return res.status(400).json({ error: 'Enter an amount for the recurring billing plan.' });
  }

  // Pledge-only or recurring CRM setup without immediate Stripe charge
  if (paymentAmount <= 0) {
    try {
      await triggerFinancialWebhook(payload, authHeader);
      const message = billingMode === 'recurring'
        ? 'Recurring billing plan saved to ChabadOne CRM.'
        : 'Pledge saved to ChabadOne CRM.';
      return res.json({ success: true, message, action: payload.action });
    } catch (error) {
      console.error('Quick payment webhook error:', error);
      return res.status(500).json({ error: error.message });
    }
  }

  if (!stripe) {
    return res.status(500).json({ error: 'Stripe integration is not configured.' });
  }

  try {
    const session = await createStripeCheckoutSession(payload, contactId, email);

    console.log(`[PAYMENT] checkout session ${session.id} mode=${session.mode}, accountId=${payload.accountId || '(missing)'}, contactId=${contactId || '(missing)'}, email=${email}`);
    res.json({ url: session.url, mode: session.mode });
  } catch (error) {
    console.error('Error creating Stripe Checkout Session:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/payments/confirm-checkout', async (req, res) => {
  const authHeader = req.headers.authorization;
  const sessionId = (req.body?.sessionId || req.body?.session_id || '').trim();

  console.log(`[PAYMENT] confirm-checkout requested for session: ${sessionId || '(missing)'}`);

  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (!sessionId) {
    return res.status(400).json({ error: 'sessionId is required.' });
  }
  if (!stripe) {
    return res.status(500).json({ error: 'Stripe integration is not configured.' });
  }

  try {
    const token = authHeader.split(' ')[1];
    let userEmail = '';
    if (isAllowedDevToken(token)) {
      userEmail = devTokenEmail(token, req.body.email);
    } else {
      const decoded = await verifyClerkSessionToken(token);
      /* ==========================================================================
         CLERK USER FETCH (COMMENTED OUT FOR DIRECT JWT LOGIN)
         ==========================================================================
      const clerkUser = await clerkClient.users.getUser(decoded.sub);
      userEmail = clerkUser.emailAddresses[0]?.emailAddress?.toLowerCase() || '';
      ========================================================================== */
      userEmail = (decoded.sub || decoded.email || '').toLowerCase();
    }

    if (!userEmail) {
      return res.status(400).json({ error: 'No email address found for this user.' });
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['subscription'],
    });
    if (!isCheckoutSessionComplete(session)) {
      return res.status(400).json({ error: 'Payment is not completed yet.' });
    }

    const payload = buildPayloadFromCheckoutSession(session);
    if (payload.email && payload.email !== userEmail) {
      return res.status(403).json({ error: 'This checkout session does not belong to the signed-in user.' });
    }
    if (!payload.email) {
      payload.email = userEmail;
    }
    if (!payload.accountId?.startsWith('001')) {
      payload.accountId = await resolveCheckoutAccountId(authHeader, payload.email, payload.accountId || '');
    }
    if (!payload.contactId?.startsWith('003')) {
      payload.contactId = await resolveCheckoutContactId(authHeader, payload.email, '');
    }

    if (processedCheckoutSessions.has(sessionId)) {
      return res.json({ success: true, alreadyProcessed: true, message: 'Payment already synced to ChabadOne CRM.' });
    }
    if (processingCheckoutSessions.has(sessionId)) {
      return res.json({ success: true, alreadyProcessed: true, message: 'Payment sync already in progress.' });
    }

    if (!process.env.MAKE_STRIPE_PAYMENT_WEBHOOK_URL) {
      return res.status(500).json({
        error: 'MAKE_STRIPE_PAYMENT_WEBHOOK_URL is not configured. Add your Make.com Custom Webhook URL to backend/.env',
      });
    }

    processingCheckoutSessions.add(sessionId);
    try {
      await triggerFinancialWebhook(payload, authHeader);

      // Group assignment is only from Membership Selection (Select & Pay → /api/household/assign-group).
      // Pay Membership must not change the Salesforce group (e.g. Family → Upgraded from a $3000 price match).
      // Previous (commented out): auto-assign after every checkout that included groups metadata
      // const assignedGroup = payload.groups;
      // if (assignedGroup) {
      //   console.log(`[PAYMENT] Auto-assigning group "${assignedGroup}" to account ${payload.accountId} after checkout session ${sessionId}`);
      //   const assignWebhookUrl = process.env.MAKE_ASSIGN_GROUP_WEBHOOK_URL;
      //   if (assignWebhookUrl) {
      //     try {
      //       await fetch(assignWebhookUrl, {
      //         method: 'POST',
      //         headers: { 'Content-Type': 'application/json' },
      //         body: JSON.stringify({
      //           action: 'assign_group',
      //           accountId: payload.accountId,
      //           accountName: payload.accountName || 'Household Account',
      //           contactId: payload.contactId,
      //           email: payload.email,
      //           groups: assignedGroup,
      //         }),
      //       });
      //     } catch (groupErr) {
      //       console.error('[PAYMENT] Error auto-assigning group:', groupErr);
      //     }
      //   }
      // }

      processedCheckoutSessions.add(sessionId);
    } finally {
      processingCheckoutSessions.delete(sessionId);
    }

    // Payment received (once per checkout session — repeats return above as alreadyProcessed).
    const paidAmount = parseFloat(payload.paymentAmount) || 0;
    const pledgedAmount = parseFloat(payload.pledgeAmount) || 0;
    const usd = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    // Previous (commented out): card holder name from Stripe
    // const payerName = session.customer_details?.name || '';
    // Name = the portal member's name (Salesforce), not the card holder. Looked up in the
    // background so the member's confirm-checkout response isn't delayed.
    (async () => {
      let memberName = '';
      try {
        const lookup = await lookupSalesforceMember(String(payload.email || userEmail).toLowerCase());
        const d = lookup?.memberDetails || {};
        memberName = String(d.name || [d.firstName, d.lastName].filter(Boolean).join(' ')).trim();
      } catch (lookupErr) {
        console.warn('[PAYMENT] staff email member lookup failed:', lookupErr.message);
      }
      // Only when another payment is actually due (recurring, or a balance left on the pledge).
      const moreDue = payload.createRecurring || (pledgedAmount > 0 && paidAmount < pledgedAmount);
      const nextPaymentDate = moreDue
        ? String(payload.nextPaymentDate || payload.nextChargeDate || '').slice(0, 10)
        : '';
      notifyStaff({
        subject: `Payment received — ${usd(paidAmount)} from ${memberName || payload.email}`,
        heading: 'New payment received',
        replyTo: payload.email || undefined,
        rows: [
          ['Name', memberName],
          ['Email', payload.email],
          ['Amount paid', paidAmount > 0 ? usd(paidAmount) : ''],
          ['Pledge amount', pledgedAmount > 0 ? usd(pledgedAmount) : ''],
          // ['Payment type', payload.paymentType],
          // ['Sub type', payload.subType],
          ['Billing mode', payload.createRecurring ? `Recurring (${payload.frequency})` : 'One-time'],
          ['Payment date', payload.paymentDate],
          ['Next payment date', nextPaymentDate],
          // ['Memo', payload.memo],
          // ['Salesforce Contact ID', payload.contactId],
          // ['Salesforce Account ID', payload.accountId],
          // ['Stripe session', sessionId],
        ],
      });
    })();

    const message = payload.createRecurring
      ? 'Recurring billing synced to ChabadOne CRM.'
      : payload.createPledge && payload.createPayment
        ? 'Pledge and payment synced to ChabadOne CRM.'
        : payload.createPledge
          ? 'Pledge synced to ChabadOne CRM.'
          : 'Payment synced to ChabadOne CRM.';
    console.log(`[PAYMENT] confirm-checkout OK for ${payload.email}, action=${payload.action}, accountId=${payload.accountId || '(missing)'}`);
    res.json({
      success: true,
      message,
      action: payload.action,
      paymentAmount: parseFloat(payload.paymentAmount) || 0,
      pledgeAmount: parseFloat(payload.pledgeAmount) || 0,
      paymentDate: payload.paymentDate || new Date().toISOString().split('T')[0],
      subType: payload.subType || 'Membership',
      email: payload.email,
    });
  } catch (error) {
    console.error('Error confirming Stripe checkout:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/payments/create-checkout-session', async (req, res) => {
  const authHeader = req.headers.authorization;
  const {
    email,
    amount,
    contactId,
    purpose,
    paymentType = 'Donation',
    subType = 'General',
    memo = '',
  } = req.body;
  if (!email || !amount) {
    return res.status(400).json({ error: 'Email and amount are required.' });
  }

  if (!stripe) {
    return res.status(500).json({ error: 'Stripe integration is not configured. Please add STRIPE_SECRET_KEY to backend .env file.' });
  }

  try {
    const resolvedContactId = await resolveCheckoutContactId(authHeader, email, contactId || '');
    const checkoutLabel = [paymentType, subType].filter(Boolean).join(' — ');
    const paymentMethodType = req.body.paymentMethodType || 'card';
    const paymentMethodTypes = paymentMethodType === 'us_bank_account' ? ['us_bank_account'] : ['card'];
    const customerId = await getOrCreateStripeCustomer(email);

    const session = await stripe.checkout.sessions.create({
      payment_method_types: paymentMethodTypes,
      customer: customerId,
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: checkoutLabel || purpose || 'Chabad Bedford Payment',
            description: memo || `Portal payment: ${paymentType}${subType ? ` / ${subType}` : ''}`,
          },
          unit_amount: Math.round(amount * 100),
        },
        quantity: 1,
      }],
      mode: 'payment',
      metadata: {
        email: email.toLowerCase(),
        contactId: resolvedContactId,
        purpose: purpose || 'portal_payment',
        paymentType,
        subType,
        memo: memo || '',
        source: 'member_portal',
        pledgeAmount: '0',
        paymentAmount: String(amount),
        billingMode: 'regular',
        isRecurring: 'false',
        paymentMethodType,
      },
      success_url: CHECKOUT_SUCCESS_URL,
      cancel_url: CHECKOUT_CANCEL_URL,
    });

    res.json({ url: session.url });
  } catch (error) {
    console.error('Error creating Stripe Checkout Session:', error);
    res.status(500).json({ error: error.message });
  }
});

async function resolveAuthedPortalMember(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { error: { status: 401, message: 'Authentication required.' } };
  }

  const token = authHeader.split(' ')[1];
  let email;

  // Previous (commented out): dev tokens always accepted, with a hard-coded fallback email
  // if (token === 'dev_token_for_testing' || ...) { email = ... || 'acc.appledev@gmail.com'; }
  if (isDevToken(token)) {
    if (!isAllowedDevToken(token)) {
      return { error: { status: 401, message: 'Session expired or invalid. Please sign in again.' } };
    }
    email = devTokenEmail(token, req.body?.email);
  } else {
    let decoded;
    try {
      decoded = await verifyClerkSessionToken(token);
    } catch {
      return { error: { status: 401, message: 'Session expired or invalid. Please sign in again.' } };
    }
    /* ==========================================================================
       CLERK USER FETCH (COMMENTED OUT FOR DIRECT JWT LOGIN)
       ==========================================================================
    const clerkUser = await clerkClient.users.getUser(decoded.sub);
    email = clerkUser.emailAddresses[0]?.emailAddress?.toLowerCase() || '';
    ========================================================================== */
    email = decoded.sub || decoded.email;
  }

  if (!email) {
    return { error: { status: 400, message: 'No email address found for this user.' } };
  }

  const lookup = await lookupSalesforceMember(email);
  if (!lookup.found) {
    return {
      error: {
        status: 403,
        message: 'Please click "Join the Chabad of Bedford Family" button below',
        code: 'unauthorized_member',
      },
    };
  }

  const cached = userSalesforceData[email] || {};
  let contactId = sanitizeContactId(
    lookup.memberDetails.contactId || cached.contactId || '',
  );
  let accountId = sanitizeAccountId(
    lookup.memberDetails.accountId || cached.accountId || cached.account?.id || '',
  );

  if (!accountId?.startsWith('001')) {
    accountId = await resolveCheckoutAccountId(authHeader, email, accountId);
  }
  if (!contactId?.startsWith('003')) {
    contactId = await resolveCheckoutContactId(authHeader, email, contactId);
  }

  const contacts = cached.contacts || [];
  const householdContactIds = contacts
    .map((contact) => sanitizeContactId(contact.contactId || contact.id))
    .filter(Boolean);
  const primaryContact = contacts.find((contact) => contact.isPrimary) || contacts[0] || null;
  const secondaryContact = contacts.find((contact) => contact.isSecondary) || null;

  return {
    email,
    contactId,
    accountId,
    accountName: pickFirstNonEmpty(
      cached.account?.name,
      cached.profile?.accountName,
      lookup.memberDetails.profile?.accountName,
      lookup.memberDetails.name,
      'Household',
    ),
    householdContactIds,
    primaryContactId: sanitizeContactId(primaryContact?.contactId || contactId),
    secondaryContactId: sanitizeContactId(secondaryContact?.contactId || ''),
    memberDetails: lookup.memberDetails,
  };
}

function buildHouseholdValidationContext(auth) {
  const cached = userSalesforceData[auth.email] || {};
  const contacts = cached.contacts || [];
  const primaryContact = contacts.find((contact) => contact.isPrimary) || contacts[0] || null;
  const secondaryContact = contacts.find((contact) => contact.isSecondary) || null;

  return {
    primaryContact,
    secondaryContact,
    householdContactIds: auth.householdContactIds || [],
  };
}

function buildLinkContactMeta(body = {}, searchResults = []) {
  const contactIds = Array.isArray(body.contactIds) ? body.contactIds : [];
  const metaFromBody = Array.isArray(body.contactMeta) ? body.contactMeta : [];

  return contactIds.map((contactId) => {
    const fromBody = metaFromBody.find((item) => item.contactId === contactId);
    const fromSearch = searchResults.find((item) => item.contactId === contactId);
    return {
      contactId,
      name: fromBody?.name || fromSearch?.name || '',
      currentFamily: fromBody?.currentFamily || fromSearch?.currentFamily || '',
    };
  });
}
function buildHouseholdRoleFields(memberType) {
  const role = memberType === 'child' ? 'Child' : 'Parent';
  return {
    role,
    memberType,
    contactRole: role,
    householdRole: role,
    crmRole: role,
    acrRole: role,
    acrRoles: role,
    isPrimary: memberType === 'primary',
    isSecondary: memberType === 'secondary',
    isChild: memberType === 'child',
    isPrimaryMember: memberType === 'primary',
    isSecondaryMember: memberType === 'secondary',
  };
}

function buildAccountFamilyMemberPayload(auth, body, mode) {
  const householdAccountId = auth.accountId;
  const memberType = ['primary', 'secondary', 'child'].includes(body.memberType)
    ? body.memberType
    : 'child';
  const roleFields = buildHouseholdRoleFields(memberType);

  const basePayload = {
    action: 'add_family_member',
    objectType: 'Account',
    source: 'member_portal',
    operation: mode === 'link' ? 'link_existing' : 'create_new',
    householdAccountId,
    accountId: householdAccountId,
    accountName: auth.accountName,
    requestedByContactId: auth.contactId,
    requestedByEmail: auth.email,
    ...roleFields,
  };

  if (mode === 'link') {
    return {
      ...basePayload,
      contactIdsToAdd: body.contactIds || [],
      excludeContactIds: auth.householdContactIds,
    };
  }

  return {
    ...basePayload,
    salutation: String(body.salutation || '').trim(),
    firstName: String(body.firstName || '').trim(),
    lastName: String(body.lastName || '').trim(),
    gender: String(body.gender || '').trim(),
    mobilePhone: String(body.mobilePhone || body.phone || '').trim(),
    contactEmail: String(body.contactEmail || body.memberEmail || '').trim(),
    groups: body.groups || body.group || '',
    // Pre-login About You → Household → Marital (flat fields only)
    hebrewName: String(body.hebrewName || '').trim(),
    fathersHebrewName: String(body.fathersHebrewName || body.fatherHebrewName || '').trim(),
    mothersHebrewName: String(body.mothersHebrewName || body.motherHebrewName || '').trim(),
    occupation: String(body.occupation || '').trim(),
    birthdate: String(body.birthdate || body.birthDate || '').trim(),
    street: String(body.street || '').trim(),
    city: String(body.city || '').trim(),
    state: String(body.state || '').trim(),
    postalCode: String(body.postalCode || body.zipCode || '').trim(),
    country: String(body.country || '').trim(),
    homePhone: String(body.homePhone || '').trim(),
    workPhone: String(body.workPhone || '').trim(),
    maritalStatus: String(body.maritalStatus || '').trim(),
    anniversaryDate: String(body.anniversaryDate || '').trim(),
    weddingDate: String(body.weddingDate || body.anniversaryDate || '').trim(),
  };
}

function buildHouseholdRolePayload(auth, contactId, memberType) {
  const accountId = auth.accountId;
  const roleFields = buildHouseholdRoleFields(memberType);

  return {
    action: 'add_family_member',
    objectType: 'Relationship',
    source: 'member_portal',
    operation: 'set_household_role',
    householdAccountId: accountId,
    accountId,
    accountName: auth.accountName,
    contactId,
    requestedByContactId: auth.contactId,
    requestedByEmail: auth.email,
    ...roleFields,
    includeInRollUp: true,
    soqlFindRelationship:
      `SELECT Id FROM OneCRM__Relationship__c `
      + `WHERE OneCRM__Contact__c = '${contactId}' `
      + `AND OneCRM__Account__c = '${accountId}' `
      + `LIMIT 1`,
  };
}

function mergeAddedContactsIntoSfData(sfData, {
  contactIds = [],
  contactMeta = [],
  memberType = 'child',
} = {}) {
  if (!sfData || !contactIds.length) return sfData;

  const role = memberType === 'child' ? 'Child' : 'Parent';
  const contacts = [...(sfData.contacts || [])];

  contactIds.forEach((contactId) => {
    const meta = contactMeta.find((item) => item.contactId === contactId) || {};
    const existingIndex = contacts.findIndex((contact) => contact.contactId === contactId);

    if (existingIndex >= 0) {
      contacts[existingIndex] = {
        ...contacts[existingIndex],
        role,
        isPrimary: memberType === 'primary',
        isSecondary: memberType === 'secondary',
      };
      return;
    }

    contacts.push({
      id: contactId,
      contactId,
      name: meta.name || 'Member',
      role,
      isPrimary: memberType === 'primary',
      isSecondary: memberType === 'secondary',
      email: meta.email || '',
      phone: meta.phone || '',
    });
  });

  return {
    ...sfData,
    contacts,
  };
}

async function postMakeAddFamilyWebhook(webhookUrl, payload, label = 'add family member') {
  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const text = await response.text().catch(() => '');
  if (!response.ok) {
    throw new Error(`Make.com ${label} returned ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }

  return text;
}

async function applyHouseholdRolesViaMake(webhookUrl, auth, contactIds, memberType) {
  const roleWebhookUrl = process.env.MAKE_HOUSEHOLD_ROLE_WEBHOOK_URL;
  if (!roleWebhookUrl) {
    return contactIds.map((contactId) => ({
      contactId,
      ok: false,
      skipped: true,
      error: 'MAKE_HOUSEHOLD_ROLE_WEBHOOK_URL is not configured.',
    }));
  }

  const results = [];

  for (const contactId of contactIds) {
    try {
      const rolePayload = buildHouseholdRolePayload(auth, contactId, memberType);
      const responseText = await postMakeAddFamilyWebhook(
        roleWebhookUrl,
        rolePayload,
        'set household role',
      );
      results.push({ contactId, ok: true, response: responseText.slice(0, 200) });
      console.log(`Make.com set household role for ${contactId}:`, responseText.slice(0, 200));
    } catch (error) {
      console.warn(`Make.com set household role failed for ${contactId}:`, error.message);
      results.push({ contactId, ok: false, error: error.message });
    }
  }

  return results;
}

// Verification Endpoint called by Make.com after Stripe success webhook
app.post('/api/payments/verify', async (req, res) => {
  const { email, amount, type, method } = req.body;
  if (!email || !amount) {
    return res.status(400).json({ error: 'Email and amount are required.' });
  }

  try {
    console.log(`Verified payment from Make.com for email: ${email}, amount: ${amount}`);
    res.json({ success: true, message: 'Payment verified. Refresh the portal to load Salesforce records.' });
  } catch (error) {
    console.error('Error recording payment in backend:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/household/data', async (req, res) => {
  const auth = await resolveAuthedPortalMember(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  const webhookUrl = process.env.MAKE_HOUSEHOLD_DATA_WEBHOOK_URL;
  if (!webhookUrl) {
    return res.status(503).json({
      error: 'MAKE_HOUSEHOLD_DATA_WEBHOOK_URL is not configured. Add your household Make.com webhook to backend/.env',
    });
  }

  try {
    const householdData = await lookupHouseholdData(auth.email, auth.contactId, {
      accountId: auth.accountId,
      email: auth.email,
      name: auth.accountName,
    });

    if (!householdData) {
      return res.status(502).json({ error: 'Household data could not be loaded from Salesforce.' });
    }

    const cached = userSalesforceData[auth.email] || {};
    const sfData = applyHouseholdDataToSfData(cached, householdData);
    userSalesforceData[auth.email] = sfData;

    res.json({
      success: true,
      sfData,
      householdAccountId: auth.accountId,
      accountName: auth.accountName,
      contactCount: sfData.contacts?.length || 0,
      relationshipCount: sfData.relationships?.length || 0,
    });
  } catch (error) {
    console.error('Household data fetch error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/household/member-details', async (req, res) => {
  const auth = await resolveAuthedPortalMember(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  const webhookUrl = process.env.MAKE_HOUSEHOLD_DATA_WEBHOOK_URL;
  if (!webhookUrl) {
    return res.status(503).json({
      error: 'MAKE_HOUSEHOLD_DATA_WEBHOOK_URL is not configured. Add your household Make.com webhook to backend/.env',
    });
  }

  try {
    const result = await buildHouseholdMemberDetails(auth, req.body?.contactId);
    if (result.error) {
      return res.status(400).json({ error: result.error });
    }

    userSalesforceData[auth.email] = result.sfData;

    res.json({
      success: true,
      member: result.member,
      sfData: result.sfData,
    });
  } catch (error) {
    console.error('Household member details error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/household/search-contacts', async (req, res) => {
  const auth = await resolveAuthedPortalMember(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  const webhookUrl = process.env.MAKE_HOUSEHOLD_SEARCH_CONTACTS_WEBHOOK_URL;
  if (!webhookUrl) {
    return res.status(503).json({
      error: 'MAKE_HOUSEHOLD_SEARCH_CONTACTS_WEBHOOK_URL is not configured. Add your Make.com search webhook to backend/.env',
    });
  }

  const query = String(req.body?.query || '').trim();
  const limit = Math.min(parseInt(req.body?.limit, 10) || 50, 100);

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'search_contacts_for_account',
        objectType: 'Account',
        query,
        searchEmail: query.includes('@') ? query : '',
        searchName: query.includes('@') ? '' : query,
        limit,
        householdAccountId: auth.accountId,
        accountId: auth.accountId,
        accountName: auth.accountName,
        excludeContactIds: auth.householdContactIds,
        requestedByContactId: auth.contactId,
        requestedByEmail: auth.email,
      }),
    });

    if (!response.ok) {
      return res.status(502).json({ error: `Make.com contact search returned ${response.status}` });
    }

    const text = await response.text();
    const payload = parseMakePayload(text);
    let contacts = extractSearchContactsFromPayload(payload)
      .filter((contact) => !auth.householdContactIds.includes(contact.contactId));

    if (!contacts.length && query.includes('@')) {
      const lookup = await lookupSalesforceMember(query.toLowerCase());
      if (lookup.found && lookup.memberDetails?.contactId?.startsWith('003')) {
        const fallbackContact = memberDetailsToSearchContact(lookup.memberDetails);
        if (!auth.householdContactIds.includes(fallbackContact.contactId)) {
          contacts = [fallbackContact];
        }
      }
    }

    res.json({
      success: true,
      contacts,
      query,
      householdAccountId: auth.accountId,
      accountName: auth.accountName,
    });
  } catch (error) {
    console.error('Household contact search error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/groups', async (req, res) => {
  const webhookUrl = process.env.MAKE_GROUPS_WEBHOOK_URL;
  if (!webhookUrl) {
    return res.status(503).json({
      error: 'MAKE_GROUPS_WEBHOOK_URL is not configured. Add your Make.com groups webhook to backend/.env',
    });
  }

  try {
    const response = await fetch(webhookUrl, { method: 'GET' });
    if (!response.ok) {
      throw new Error(`Make webhook responded with status: ${response.status}`);
    }
    const data = await response.json().catch(() => null);
    if (!data) {
      return res.json([]);
    }
    return res.json(data);
  } catch (error) {
    console.error('Fetch groups error:', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/household/assign-group', async (req, res) => {
  const auth = await resolveAuthedPortalMember(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  const webhookUrl = process.env.MAKE_ASSIGN_GROUP_WEBHOOK_URL;
  if (!webhookUrl) {
    return res.status(503).json({ error: 'MAKE_ASSIGN_GROUP_WEBHOOK_URL is not configured in backend/.env' });
  }

  const groups = req.body?.groups || req.body?.group || '';
  if (!groups) {
    return res.status(400).json({ error: 'groups is required.' });
  }

  try {
    const payload = {
      action: 'assign_group',
      accountId: auth.accountId,
      accountName: auth.accountName,
      contactId: auth.contactId,
      email: auth.email,
      groups,
    };

    const makeRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const responseText = await makeRes.text();
    console.log(`[ASSIGN-GROUP] Make webhook response for ${auth.email} (AccountId: ${auth.accountId}):`, responseText);

    clearMemberLookupCache(auth.email);

    return res.json({
      success: true,
      message: `Group "${groups}" assigned to household account ${auth.accountName} (${auth.accountId}) successfully!`,
      accountId: auth.accountId,
      groups,
      makeResponse: responseText,
    });
  } catch (error) {
    console.error('Assign group webhook error:', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/household/add-family-member', async (req, res) => {
  const body = req.body || {};
  const isOnboarding = body.isOnboarding === true;

  let auth;
  if (isOnboarding) {
    auth = {
      email: String(body.email || '').toLowerCase(),
      accountId: body.householdAccountId || body.accountId || '',
      contactId: '',
      accountName: body.accountName || `${body.firstName || 'New'} ${body.lastName || 'Member'} Household`,
      householdContactIds: [],
    };
  } else {
    auth = await resolveAuthedPortalMember(req);
    if (auth.error) {
      return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
    }
  }

  const webhookUrl = process.env.MAKE_ADD_FAMILY_MEMBER_WEBHOOK_URL;
  if (!webhookUrl) {
    return res.status(503).json({
      error: 'MAKE_ADD_FAMILY_MEMBER_WEBHOOK_URL is not configured. Add your Make.com add-family-member webhook to backend/.env',
    });
  }

  if (!auth.accountId?.startsWith('001') && !isOnboarding) {
    return res.status(400).json({
      error: 'Missing Salesforce Household Account ID (001...). Log out, log in again, then retry from the Account page.',
    });
  }

  const requestedAccountId = sanitizeAccountId(body.accountId || body.householdAccountId || '');
  if (requestedAccountId && requestedAccountId !== auth.accountId && !isOnboarding) {
    return res.status(403).json({ error: 'You can only add family members to your own household account.' });
  }

  const mode = body.mode === 'link' ? 'link' : 'create';
  const memberType = ['primary', 'secondary', 'child'].includes(body.memberType)
    ? body.memberType
    : 'child';

  const householdContext = buildHouseholdValidationContext(auth);
  const linkContacts = mode === 'link'
    ? buildLinkContactMeta(body, body.searchResults || [])
    : [];
  const validation = validateAddFamilyMemberRequest({
    memberType,
    household: householdContext,
    contacts: linkContacts,
    accountName: auth.accountName,
  });

  if (!validation.ok && !isOnboarding) {
    return res.status(400).json({ error: validation.message });
  }

  if (mode === 'link') {
    const contactIds = Array.isArray(body.contactIds)
      ? body.contactIds.map((id) => sanitizeContactId(id)).filter(Boolean)
      : [];

    if (!contactIds.length) {
      return res.status(400).json({ error: 'Select at least one existing contact to add.' });
    }

    const alreadyInHousehold = contactIds.filter((id) => auth.householdContactIds.includes(id));
    if (alreadyInHousehold.length) {
      return res.status(400).json({ error: 'One or more selected contacts are already on this household account.' });
    }

    try {
      const webhookPayload = buildAccountFamilyMemberPayload(auth, { ...body, contactIds }, 'link');
      const makeText = await postMakeAddFamilyWebhook(webhookUrl, webhookPayload, 'add family member (link)');
      console.log('Make.com add family member (link) response:', makeText.slice(0, 500));

      const roleResults = await applyHouseholdRolesViaMake(webhookUrl, auth, contactIds, memberType);
      const roleFailures = roleResults.filter((result) => !result.ok);
      if (roleFailures.length && process.env.MAKE_REQUIRE_HOUSEHOLD_ROLE === 'true') {
        return res.status(502).json({
          error: 'Contact linked, but Salesforce role update failed. Complete the set_household_role route in Make.com.',
          roleResults,
        });
      }

      const refreshed = await buildPortalSfData(auth.email);
      if (refreshed.error) {
        return res.status(503).json({ error: 'Contact linked, but portal data could not be refreshed.' });
      }

      const linkContacts2 = buildLinkContactMeta(body, body.searchResults || []);
      const sfData = mergeAddedContactsIntoSfData(refreshed.sfData, {
        contactIds,
        contactMeta: linkContacts2,
        memberType,
      });
      userSalesforceData[auth.email.toLowerCase()] = sfData;
      clearMemberLookupCache(auth.email);

      return res.json({
        success: true,
        message: roleFailures.length
          ? `${contactIds.length} member${contactIds.length > 1 ? 's' : ''} linked to ${auth.accountName}, but Salesforce role update failed. Finish the set_household_role Make route.`
          : `${contactIds.length} member${contactIds.length > 1 ? 's' : ''} added to ${auth.accountName}.`,
        sfData,
        householdAccountId: auth.accountId,
        roleResults,
      });
    } catch (error) {
      console.error('Add family member (link) error:', error);
      return res.status(500).json({ error: error.message });
    }
  }

  const firstName = String(body.firstName || '').trim();
  const lastName = String(body.lastName || '').trim();

  if (!firstName || !lastName) {
    return res.status(400).json({ error: 'First Name and Last Name are required.' });
  }

  const createPayload = buildAccountFamilyMemberPayload(auth, body, 'create');

  try {
    const makeText = await postMakeAddFamilyWebhook(webhookUrl, createPayload, 'add family member (create)');
    console.log('Make.com add family member (create) response:', makeText.slice(0, 500));

    let createdContactId = '';
    let createdAccountId = '';
    try {
      const parsed = parseMakePayload(makeText);
      createdContactId = sanitizeContactId(
        parsed?.contactId || parsed?.id || parsed?.Id || parsed?.recordId || '',
      );
      createdAccountId = sanitizeAccountId(
        parsed?.accountId || parsed?.AccountId || parsed?.householdAccountId || '',
      );
    } catch {
      // Make may return plain Accepted text for create until response mapping is added.
    }

    if (createdContactId && !isOnboarding) {
      await applyHouseholdRolesViaMake(webhookUrl, auth, [createdContactId], memberType);
    }

    if (isOnboarding) {
      // New registration (Join form): the primary member is created once per application.
      if (memberType === 'primary') {
        const memberEmail = String(body.contactEmail || body.email || '').trim().toLowerCase();
        notifyStaff({
          subject: `New registration — ${firstName} ${lastName}`,
          heading: 'New member registration',
          replyTo: memberEmail || undefined,
          rows: [
            ['Name', [body.salutation, firstName, lastName].filter(Boolean).join(' ')],
            ['Email', memberEmail],
            ['Mobile phone', body.mobilePhone],
            ['Home phone', body.homePhone],
            // ['Membership', body.groups],
            ['Address', [body.street, body.city, body.state, body.postalCode, body.country].filter(Boolean).join(', ')],
            ['Marital status', body.maritalStatus],
            ['Hebrew name', body.hebrewName],
            ['Occupation', body.occupation],
            // ['Salesforce Contact ID', createdContactId],
            ['Salesforce Account ID', createdAccountId],
            ['Registered at', new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })],
          ],
        });
      }
      return res.json({
        success: true,
        message: `${firstName} ${lastName} was added to household.`,
        contactId: createdContactId,
        accountId: createdAccountId,
        householdAccountId: createdAccountId,
      });
    }

    const refreshed = await buildPortalSfData(auth.email);
    if (refreshed.error) {
      return res.status(503).json({ error: 'Contact created, but portal data could not be refreshed.' });
    }

    const sfData = createdContactId
      ? mergeAddedContactsIntoSfData(refreshed.sfData, {
        contactIds: [createdContactId],
        contactMeta: [{ contactId: createdContactId, name: `${firstName} ${lastName}`.trim() }],
        memberType,
      })
      : refreshed.sfData;
    userSalesforceData[auth.email.toLowerCase()] = sfData;
    clearMemberLookupCache(auth.email);

    return res.json({
      success: true,
      message: `${firstName} ${lastName} was added to ${auth.accountName}.`,
      sfData,
      householdAccountId: auth.accountId,
    });
  } catch (error) {
    console.error('Add family member (create) error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Profile update endpoint
app.post('/api/portal/update-profile', async (req, res) => {
  let auth;
  try {
    auth = await resolveAuthedPortalMember(req);
  } catch (error) {
    console.error('Profile update authorization error:', error);
    return res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
  }

  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  try {
    const email = auth.email;
    const body = req.body || {};
    const updateFields = Array.isArray(body.updateFields)
      ? body.updateFields.filter((key) => typeof key === 'string' && key.trim())
      : [];

    // Prefer explicit tab field list; otherwise include only keys actually sent.
    const PROFILE_FIELD_KEYS = [
      'firstName', 'lastName', 'phone', 'homePhone', 'street', 'city', 'state',
      'postalCode', 'country', 'nickname', 'title',
      'hebrewName', 'fathersHebrewName', 'mothersHebrewName', 'jewish', 'hebrewBirthdate',
      'nextHebrewBirthday', 'weddingDate', 'lifecycleStatus',
      'birthdate', 'age', 'gender',
    ];
    const keysToUpdate = updateFields.length > 0
      ? updateFields.filter((key) => PROFILE_FIELD_KEYS.includes(key))
      : PROFILE_FIELD_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(body, key));

    console.log(`Updating profile for: ${email} (fields: ${keysToUpdate.join(', ') || 'none'})`);

    let contactId = sanitizeContactId(auth.contactId || '');
    const accountId = sanitizeAccountId(auth.accountId || '');

    // Start from the latest known CRM values, then apply only this tab's edits.
    // This prevents an address save from overwriting a previously saved name
    // (Make.com scenarios typically map every field on every request).
    const cached = userSalesforceData[email] || {};
    const currentForm = {
      firstName: cached.firstName || '',
      lastName: cached.lastName || '',
      phone: cached.profile?.phone || cached.profile?.mobile || cached.phone || '',
      homePhone: cached.profile?.homePhone || cached.homePhone || '',
      street: cached.profile?.street || cached.street || cached.account?.street || '',
      city: cached.profile?.city || cached.city || cached.account?.city || '',
      state: cached.profile?.state || cached.state || cached.account?.state || '',
      postalCode: cached.profile?.postalCode || cached.postalCode || cached.account?.postalCode || '',
      country: cached.profile?.country || cached.country || cached.account?.country || '',
      nickname: cached.profile?.nickname || cached.nickname || '',
      title: cached.profile?.title || cached.title || '',
      hebrewName: cached.profile?.hebrewName || cached.profile?.lifecycle?.hebrewName || '',
      fathersHebrewName: cached.profile?.fathersHebrewName || cached.profile?.lifecycle?.fathersHebrewName || '',
      mothersHebrewName: cached.profile?.mothersHebrewName || cached.profile?.lifecycle?.mothersHebrewName || '',
      jewish: cached.profile?.jewish || cached.profile?.lifecycle?.jewish || '',
      hebrewBirthdate: cached.profile?.hebrewBirthdate || cached.profile?.lifecycle?.hebrewBirthdate || '',
      nextHebrewBirthday: cached.profile?.nextHebrewBirthday || cached.profile?.lifecycle?.nextHebrewBirthday || '',
      weddingDate: cached.profile?.weddingDate || cached.profile?.lifecycle?.weddingDate || '',
      lifecycleStatus: cached.profile?.lifecycleStatus || cached.profile?.lifecycle?.lifecycleStatus || '',
      birthdate: cached.profile?.birthdate || cached.profile?.additional?.birthdate || '',
      age: cached.profile?.age || cached.profile?.additional?.age || '',
      gender: cached.profile?.gender || cached.profile?.additional?.gender || '',
    };

    // Prefer the freshest member-lookup name when cache is incomplete.
    if (!currentForm.firstName || !currentForm.lastName) {
      try {
        const lookup = await lookupSalesforceMember(email);
        if (lookup.found) {
          currentForm.firstName = currentForm.firstName || lookup.memberDetails.firstName || '';
          currentForm.lastName = currentForm.lastName || lookup.memberDetails.lastName || '';
          if (!contactId) contactId = sanitizeContactId(lookup.memberDetails.contactId || '');
        }
      } catch {
        // Non-blocking — continue with cached values.
      }
    }

    const merged = { ...currentForm };
    for (const key of keysToUpdate) {
      const value = body[key];
      merged[key] = typeof value === 'string' ? value.trim() : (value ?? '');
    }

    // Optimistically keep the merged values in cache so a follow-up tab save
    // (before Salesforce read-back settles) still has the latest edits.
    userSalesforceData[email] = {
      ...cached,
      firstName: merged.firstName,
      lastName: merged.lastName,
      phone: merged.phone,
      homePhone: merged.homePhone,
      street: merged.street,
      city: merged.city,
      state: merged.state,
      postalCode: merged.postalCode,
      country: merged.country,
      nickname: merged.nickname,
      title: merged.title,
      profile: {
        ...(cached.profile || {}),
        ...merged,
        mobile: merged.phone,
        lifecycle: {
          ...(cached.profile?.lifecycle || {}),
          hebrewName: merged.hebrewName,
          fathersHebrewName: merged.fathersHebrewName,
          mothersHebrewName: merged.mothersHebrewName,
          jewish: merged.jewish,
          hebrewBirthdate: merged.hebrewBirthdate,
          nextHebrewBirthday: merged.nextHebrewBirthday,
          weddingDate: merged.weddingDate,
          lifecycleStatus: merged.lifecycleStatus,
        },
        additional: {
          ...(cached.profile?.additional || {}),
          birthdate: merged.birthdate,
          age: merged.age,
          gender: merged.gender,
        },
      },
      account: {
        ...(cached.account || {}),
        street: merged.street,
        city: merged.city,
        state: merged.state,
        postalCode: merged.postalCode,
        country: merged.country,
      },
    };

    // Call Make.com Profile Update Webhook if configured
    if (process.env.MAKE_PROFILE_UPDATE_WEBHOOK_URL) {
      console.log(`Triggering Make.com Profile Update webhook for Salesforce Contact ID ${contactId}: ${process.env.MAKE_PROFILE_UPDATE_WEBHOOK_URL}`);
      try {
        const webhookPayload = {
          contactId,
          accountId,
          email,
          updateFields: keysToUpdate,
          firstName: merged.firstName,
          lastName: merged.lastName,
          phone: merged.phone,
          mobile: merged.phone,
          homePhone: merged.homePhone || merged.phone,
          street: merged.street,
          city: merged.city,
          state: merged.state,
          postalCode: merged.postalCode,
          country: merged.country,
          nickname: merged.nickname,
          title: merged.title,
          hebrewName: merged.hebrewName,
          fathersHebrewName: merged.fathersHebrewName,
          mothersHebrewName: merged.mothersHebrewName,
          jewish: merged.jewish,
          hebrewBirthdate: merged.hebrewBirthdate,
          nextHebrewBirthday: nullableCrmDate(merged.nextHebrewBirthday),
          weddingDate: nullableCrmDate(merged.weddingDate),
          lifecycleStatus: merged.lifecycleStatus,
          birthdate: nullableCrmDate(merged.birthdate),
          clearBirthdate: !String(merged.birthdate || '').trim(),
          Birthdate: nullableCrmDate(merged.birthdate),
          age: String(merged.birthdate || '').trim() ? merged.age : '',
          gender: merged.gender,
        };

        const makeResponse = await fetch(process.env.MAKE_PROFILE_UPDATE_WEBHOOK_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(webhookPayload),
        });

        if (makeResponse.ok) {
          const makeText = await makeResponse.text();
          console.log('Make.com Profile Update raw response:', makeText);
        } else {
          console.error(`Make.com profile update webhook failed with status ${makeResponse.status}`);
          return res.status(502).json({
            error: `Profile update webhook failed (${makeResponse.status}). Changes were not saved to Salesforce.`,
          });
        }
      } catch (err) {
        console.error('Error calling Make.com profile update webhook:', err);
        return res.status(502).json({
          error: 'Unable to reach Salesforce profile update webhook. Please try again.',
        });
      }
    } else {
      console.warn('MAKE_PROFILE_UPDATE_WEBHOOK_URL is not configured in environment variables.');
      return res.status(500).json({
        error: 'MAKE_PROFILE_UPDATE_WEBHOOK_URL is not configured. Profile changes cannot sync to Salesforce.',
      });
    }

    // Give Make/Salesforce a brief moment to settle, then refresh portal data.
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const refreshed = await buildPortalSfData(email);
    if (refreshed.error) {
      return res.status(503).json({ error: 'Unable to refresh profile from Salesforce.' });
    }

    // Preserve just-saved tab values if Salesforce read-back is briefly stale.
    const refreshedSf = refreshed.sfData || {};
    userSalesforceData[email] = {
      ...refreshedSf,
      firstName: keysToUpdate.includes('firstName') ? merged.firstName : (refreshedSf.firstName || merged.firstName),
      lastName: keysToUpdate.includes('lastName') ? merged.lastName : (refreshedSf.lastName || merged.lastName),
      profile: {
        ...(refreshedSf.profile || {}),
        street: keysToUpdate.includes('street') ? merged.street : (refreshedSf.profile?.street || merged.street),
        city: keysToUpdate.includes('city') ? merged.city : (refreshedSf.profile?.city || merged.city),
        state: keysToUpdate.includes('state') ? merged.state : (refreshedSf.profile?.state || merged.state),
        postalCode: keysToUpdate.includes('postalCode') ? merged.postalCode : (refreshedSf.profile?.postalCode || merged.postalCode),
        country: keysToUpdate.includes('country') ? merged.country : (refreshedSf.profile?.country || merged.country),
        phone: keysToUpdate.includes('phone') ? merged.phone : (refreshedSf.profile?.phone || merged.phone),
        homePhone: keysToUpdate.includes('homePhone') ? merged.homePhone : (refreshedSf.profile?.homePhone || merged.homePhone),
        nickname: keysToUpdate.includes('nickname') ? merged.nickname : (refreshedSf.profile?.nickname || merged.nickname),
        title: keysToUpdate.includes('title') ? merged.title : (refreshedSf.profile?.title || merged.title),
      },
    };
    clearMemberLookupCache(email);

    res.json({
      success: true,
      message: 'Profile updated successfully.',
      sfData: userSalesforceData[email],
    });
  } catch (error) {
    console.error('Profile update save error:', error);
    res.status(500).json({ error: error.message || 'Failed to update profile.' });
  }
});

function nullableCrmDate(value) {
  const text = String(value ?? '').trim();
  if (!text || /^null$/i.test(text) || /^undefined$/i.test(text)) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10);
}

app.post('/api/household/update-member', async (req, res) => {
  const auth = await resolveAuthedPortalMember(req);
  if (auth.error) {
    return res.status(auth.error.status).json({ error: auth.error.message, code: auth.error.code });
  }

  const {
    contactId,
    memberType,
    groups,
    email,
    firstName,
    lastName,
    phone,
    homePhone,
    street,
    city,
    state,
    postalCode,
    country,
    nickname,
    title,
    hebrewName,
    fathersHebrewName,
    mothersHebrewName,
    jewish,
    hebrewBirthdate,
    nextHebrewBirthday,
    weddingDate,
    lifecycleStatus,
    birthdate,
    age,
    gender,
  } = req.body || {};

  const targetContactId = sanitizeContactId(contactId);
  if (!targetContactId?.startsWith('003')) {
    return res.status(400).json({ error: 'A valid Salesforce Contact ID is required.' });
  }

  // Check if contact belongs to the authorized user's household
  if (!auth.householdContactIds.includes(targetContactId)) {
    return res.status(403).json({ error: 'You can only edit family members in your own household account.' });
  }

  // Validate member type changes
  if (memberType) {
    if (memberType === 'primary') {
      if (auth.primaryContactId && auth.primaryContactId !== targetContactId) {
        return res.status(400).json({ error: 'This household already has a Primary member. Please change their role first.' });
      }
    } else if (memberType === 'secondary') {
      if (auth.secondaryContactId && auth.secondaryContactId !== targetContactId) {
        return res.status(400).json({ error: 'This household already has a Secondary member. Please change their role first.' });
      }
    }
  }

  // Empty date → null so Make/Salesforce clears Birthdate ("" is often ignored).
  const birthdateValue = nullableCrmDate(birthdate);
  const nextHebrewBirthdayValue = nullableCrmDate(nextHebrewBirthday);
  const weddingDateValue = nullableCrmDate(weddingDate);

  // Update contact details in Salesforce via MAKE_PROFILE_UPDATE_WEBHOOK_URL
  if (process.env.MAKE_PROFILE_UPDATE_WEBHOOK_URL) {
    console.log(`Triggering profile update for household member: ${targetContactId}`);
    try {
      const makeResponse = await fetch(process.env.MAKE_PROFILE_UPDATE_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contactId: targetContactId,
          accountId: auth.accountId,
          email,
          firstName,
          lastName,
          phone,
          mobile: phone,
          homePhone: homePhone || phone,
          street,
          city,
          state,
          postalCode,
          country,
          nickname,
          title,
          hebrewName,
          fathersHebrewName,
          mothersHebrewName,
          jewish,
          hebrewBirthdate: String(hebrewBirthdate || '').trim(),
          nextHebrewBirthday: nextHebrewBirthdayValue,
          weddingDate: weddingDateValue,
          lifecycleStatus,
          birthdate: birthdateValue,
          clearBirthdate: birthdateValue == null,
          Birthdate: birthdateValue,
          age: birthdateValue == null ? '' : age,
          gender,
          groups,
        }),
      });

      if (makeResponse.ok) {
        const makeText = await makeResponse.text();
        console.log('Household member details profile update webhook response:', makeText);
      } else {
        console.error(`Household member profile update webhook failed with status ${makeResponse.status}`);
      }
    } catch (err) {
      console.error('Error updating household member profile details:', err);
    }
  } else {
    console.warn('MAKE_PROFILE_UPDATE_WEBHOOK_URL is not configured.');
  }

  // Update household role if it changed
  const cached = userSalesforceData[auth.email] || {};
  const contacts = cached.contacts || [];
  const foundContact = contacts.find((c) => sanitizeContactId(c.contactId || c.id) === targetContactId);
  const currentRole = foundContact
    ? foundContact.isPrimary
      ? 'primary'
      : foundContact.isSecondary
        ? 'secondary'
        : 'child'
    : 'child';

  if (memberType && memberType !== currentRole) {
    try {
      console.log(`Updating role of household member ${targetContactId} from ${currentRole} to ${memberType}`);
      await applyHouseholdRolesViaMake('', auth, [targetContactId], memberType);
    } catch (err) {
      console.error('Error updating household member role:', err);
    }
  }

  // Refresh data from Salesforce
  const refreshed = await buildPortalSfData(auth.email);
  if (refreshed.error) {
    return res.status(503).json({ error: 'Contact updated, but portal data could not be refreshed.' });
  }

  userSalesforceData[auth.email.toLowerCase()] = refreshed.sfData;
  clearMemberLookupCache(auth.email);

  res.json({
    success: true,
    message: 'Household member updated successfully.',
    sfData: refreshed.sfData,
  });
});


app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'chabad-portal-api' });
});

app.listen(PORT, () => {
  console.log(`🚀 Church Portal backend server running on http://localhost:${PORT}`);
});
