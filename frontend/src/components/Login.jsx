import React, { useState, useEffect } from 'react';
// import { useAuth, useClerk, useSignUp } from '@clerk/clerk-react';
// import { useSignInSignal } from '@clerk/clerk-react/experimental';
import { Mail, ArrowRight, ShieldAlert, Shield, CheckCircle, HelpCircle, Moon, Sun, Lock, Headphones, KeyRound } from 'lucide-react';
import BuildingSketch from './shared/BuildingSketch';
import ChabadLogo from './shared/ChabadLogo';
import { ONBOARD_PATH } from './onboard/OnboardWelcome';
import {
  releasePostLoginStepperPending,
  prepareOnboardingDraftForLogin,
  // markPostLoginStepperPending,
  // getPostLoginStepperEntryPath,
} from '../onboard/utils/postLoginStepper';
import { clearDraft, writeThemeCookie } from '../onboard/utils/onboardingCookies';
import { clearRecentMembershipPayment } from '../utils/portalData';
import { apiUrl } from '../config/api';
import { authTrace } from '../utils/authTrace';
import {
  getClerkErrorMessage,
  getEffectiveAuthState,
  hasOrphanClerkSession,
  isAlreadySignedInError,
  sendSignInMagicLink,
} from '../utils/clerkMagicLink';
import { showToast } from '../utils/toast';
import { startPortalSession } from './VerifyLogin';

export default function Login({ initialError = '' }) {
  /* ==========================================================================
     CLERK AUTH HOOKS (COMMENTED OUT FOR DIRECT SALESFORCE LOGIN)
     ==========================================================================
     const clerk = useClerk();
     const { signIn, fetchStatus } = useSignInSignal();
     const { signUp } = useSignUp();
     const { userId, isSignedIn, signOut } = useAuth();
     const auth = getEffectiveAuthState(clerk, { isSignedIn, userId, isLoaded: true });
     ========================================================================== */

  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(initialError);
  const [sentTo, setSentTo] = useState('');
  const [devLink, setDevLink] = useState('');
  const [testCode, setTestCode] = useState('424242');
  const [verifyingOtp, setVerifyingOtp] = useState(false);
  /* Magic link on/off testing switch (COMMENTED OUT — magic link is always on).
     Shown only when the backend allows direct login (ALLOW_DIRECT_LOGIN).
  const [directLoginAllowed, setDirectLoginAllowed] = useState(false);
  const [magicLinkOn, setMagicLinkOn] = useState(true);

  useEffect(() => {
    fetch(apiUrl('/api/auth/login-options'))
      .then((res) => (res.ok ? res.json() : {}))
      .then((data) => setDirectLoginAllowed(data.directLoginAllowed === true))
      .catch(() => setDirectLoginAllowed(false));
  }, []);

  const useMagicLink = magicLinkOn || !directLoginAllowed;
  */
  // Magic link switched OFF on the website: members are signed in directly (no email).
  // To turn it back on, restore the line below and remove the `false` one.
  // const useMagicLink = true;
  const useMagicLink = false;

  useEffect(() => {
    if (initialError) {
      setError(initialError);
    }
  }, [initialError]);

  // Handle theme state
  // Dark mode hidden: always light.
  // const [theme, setTheme] = useState(() => {
  //   return localStorage.getItem('theme') || 'dark';
  // });
  const [theme, setTheme] = useState('light');

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'light') {
      root.classList.add('light-theme');
      root.setAttribute('data-theme', 'light');
    } else {
      root.classList.remove('light-theme');
      root.setAttribute('data-theme', 'dark');
    }
    localStorage.setItem('theme', theme);
    writeThemeCookie(theme);
  }, [theme]);

  const toggleTheme = () => {
    setTheme(prev => (prev === 'light' ? 'dark' : 'light'));
  };

  const UNAUTHORIZED_MSG = 'Please click "Join the Chabad of Bedford Family" button below';

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!email) return;

    setLoading(true);
    setError('');

    try {
      const cleanEmail = email.trim().toLowerCase();
      authTrace('LOGIN_SUBMIT_START', { email: cleanEmail });

      // 1. Only Salesforce members may proceed — block everyone else before Clerk
      const response = await fetch(apiUrl('/api/auth/check-member'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        // mode 'login' → backend emails a one-time sign-in link (no session until it is clicked).
        // mode 'direct' → testing only, magic link switched off: session returned straight away.
        body: JSON.stringify({ email: cleanEmail, mode: useMagicLink ? 'login' : 'direct' }),
      });

      const data = await response.json();

      // Magic link on/off switch (commented out):
      // if (data.error === 'direct_login_disabled') {
      //   setDirectLoginAllowed(false);
      //   throw new Error(data.message);
      // }
      if (data.allowed === false || response.status === 403) {
        authTrace('LOGIN_SALESFORCE_DENIED', { email: cleanEmail, message: data.message });
        throw new Error(UNAUTHORIZED_MSG);
      }
      if (!response.ok) {
        throw new Error(data.message || 'Something went wrong. Please try again.');
      }
      if (!useMagicLink) {
        if (!data.token) throw new Error('Direct login failed. Please try again.');
        const userSession = startPortalSession(data);
        authTrace('LOGIN_DIRECT_OK', { email: userSession.email });
        showToast({ message: `Welcome back, ${userSession.name}!`, type: 'success' });
        window.location.replace('/');
        return;
      }
      // Only show "Check your email" when the backend confirms the email went out
      // (an outdated backend answered allowed:true without sending anything).
      // Local testing only: backend could not email but returned the link (ALLOW_DEV_TOKENS).
      if (!data.linkSent && data.devLink) {
        setDevLink(data.devLink);
        setSentTo(cleanEmail);
        showToast({ message: 'Email could not be sent — local test link shown instead.', type: 'error' });
        return;
      }
      if (!data.linkSent) {
        throw new Error('We could not send your sign-in email. Please try again in a moment.');
      }

      authTrace('LOGIN_MAGIC_LINK_SENT', { email: cleanEmail });
      setSentTo(cleanEmail);
      showToast({ message: 'Sign-in link sent! Check your email.', type: 'success' });
      return;

      /* Previous (commented out): logged in immediately from check-member — no email verification.
         Session is now created in VerifyLogin after the emailed link is clicked.

      // Direct Salesforce Login (Clerk authentication commented out)
      const memberRole = data.member?.role || '';
      // Make.com often returns groups="" even for established members — do NOT
      // force the membership stepper from check-member groups alone. True new
      // guests (solo household / no financials) are routed by Portal after
      // dashboard data loads. Only explicit Guest role opens the stepper here.
      const needsMembershipStepper = /^guest$/i.test(memberRole) || memberRole === '';

      const userSession = {
        email: cleanEmail,
        name: data.member?.name || data.member?.firstName || cleanEmail.split('@')[0],
        token: data.token,
        role: needsMembershipStepper ? 'Guest' : (memberRole || 'Member'),
        memberDetails: data.member,
      };

      localStorage.setItem('sf_user_session', JSON.stringify(userSession));
      prepareOnboardingDraftForLogin(cleanEmail);

      // Previous (commented out): Guest/empty role jumped to the stepper before
      // portal household data loaded, so a 2-person household still started at Spouse.
      // if (needsMembershipStepper) {
      //   clearRecentMembershipPayment();
      //   markPostLoginStepperPending();
      //   showToast({ message: `Welcome, ${userSession.name}! Continue your membership application.`, type: 'success' });
      //   setTimeout(() => {
      //     window.location.replace(getPostLoginStepperEntryPath());
      //   }, 300);
      //   return;
      // }
      if (needsMembershipStepper) {
        clearRecentMembershipPayment();
      }

      // Do not mark stepper "completed" here — CRM often returns role "Member"
      // for brand-new pre-login contacts. Portal opens the stepper when
      // dashboard data confirms they are still a guest (no paid membership).
      releasePostLoginStepperPending();
      clearDraft();
      showToast({ message: `Welcome back, ${userSession.name}!`, type: 'success' });

      setTimeout(() => {
        window.location.replace('/');
      }, 300);
      */

      /* ==========================================================================
         ORIGINAL CLERK MAGIC LINK SEND LOGIC (COMMENTED OUT AS REQUESTED)
         ==========================================================================
         const clerkEmail = cleanEmail.includes('+clerk_test') ? cleanEmail : cleanEmail.replace('@', '+clerk_test@');
         if (!isSignedIn && !userId && hasOrphanClerkSession(clerk)) {
           await signOut();
         }
         try {
           await sendSignInMagicLink(signIn, clerkEmail, signUp);
         } catch (sendErr) {
           if (isAlreadySignedInError(sendErr)) {
             await signOut();
             await sendSignInMagicLink(signIn, clerkEmail, signUp);
           } else {
             throw sendErr;
           }
         }
         setSentTo(cleanEmail);
         showToast({ message: 'Sign-in link sent! Enter test code 424242 to complete login.', type: 'success' });
         ========================================================================== */
    } catch (err) {
      authTrace('LOGIN_FAIL', { email, error: getClerkErrorMessage(err) || err.message });
      const clerkMessage = getClerkErrorMessage(err);
      const isNetworkError = err.message === 'Failed to fetch' || err.name === 'TypeError';
      setError(
        clerkMessage
        || (isNetworkError ? 'Unable to reach the server. Please ensure the backend is running on port 5001.' : null)
        || err.message
        || 'Something went wrong. Please try again.'
      );
    } finally {
      setLoading(false);
    }
  };

  /* ==========================================================================
     ORIGINAL CLERK TEST OTP VERIFICATION HANDLER (COMMENTED OUT AS REQUESTED)
     ==========================================================================
  const handleTestOtpSubmit = async (e) => {
    if (e) e.preventDefault();
    if (!sentTo || verifyingOtp) return;
    setVerifyingOtp(true);
    setError('');

    try {
      const cleanEmail = sentTo.trim().toLowerCase();
      const clerkEmail = cleanEmail.includes('+clerk_test') ? cleanEmail : cleanEmail.replace('@', '+clerk_test@');
      let completedSessionId = null;

      const clientSignIn = clerk.client?.signIn;
      const clientSignUp = clerk.client?.signUp;

      try {
        let signInResource = clientSignIn;
        if (!signInResource || !signInResource.identifier) {
          signInResource = await clientSignIn.create({ identifier: clerkEmail });
        }

        const factor = signInResource.supportedFirstFactors?.find(
          (f) => f.strategy === 'email_code' || f.strategy === 'email_link'
        );

        if (factor && factor.emailAddressId) {
          await signInResource.prepareFirstFactor({
            strategy: 'email_code',
            emailAddressId: factor.emailAddressId,
          });
        }

        const res = await signInResource.attemptFirstFactor({
          strategy: 'email_code',
          code: testCode,
        });

        if (res.status === 'complete') {
          completedSessionId = res.createdSessionId;
        }
      } catch (err1) {
        try {
          let signUpResource = clientSignUp;
          if (!signUpResource || !signUpResource.emailAddress) {
            signUpResource = await clientSignUp.create({ emailAddress: clerkEmail });
          }
          if (signUpResource.prepareEmailAddressVerification) {
            await signUpResource.prepareEmailAddressVerification({ strategy: 'email_code' });
          }
          const res2 = await signUpResource.attemptEmailAddressVerification({ code: testCode });
          if (res2.status === 'complete') {
            completedSessionId = res2.createdSessionId;
          }
        } catch (err2) {
          throw err1 || err2;
        }
      }

      if (completedSessionId) {
        await clerk.setActive({ session: completedSessionId });
        showToast({ message: 'Welcome to your member portal!', type: 'success' });
        window.location.replace('/');
      } else {
        throw new Error('Test verification failed. Please check the test code (424242).');
      }
    } catch (err) {
      console.error('Test OTP verification error:', err);
      setError(getClerkErrorMessage(err) || err.message);
    } finally {
      setVerifyingOtp(false);
    }
  };
  ========================================================================== */

  return (
    <div className="chabad-login-layout">
      {/* Top Header */}
      <header className="chabad-header">
        <div className="header-brand">
          <ChabadLogo className="chabad-header-logo" theme={theme} alt="Chabad of Bedford" />
        </div>
        <div className="header-links">
          {/* Dark mode hidden — toggle kept for later
          <button className="theme-toggle-btn" onClick={toggleTheme} title="Toggle Theme">
            {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
          </button>
          */}
        </div>
      </header>

      {/* Main Split Body */}
      <main className="chabad-main-content">
        {/* Left Info Panel */}
        <section className="info-panel">
          <div className="info-content">
            <div className="info-top-row">
              <div className="welcome-block">
                <h1 className="welcome-heading">Welcome back</h1>
                <h2 className="membership-heading">to your membership</h2>
                <div className="gold-diamond-divider">
                  <span className="diamond">♦</span>
                </div>
                <p className="intro-text">
                  Access your membership, contributions, household information, and billing—all in one secure place.
                </p>
              </div>

              <BuildingSketch theme={theme} className="building-sketch building-sketch--login" />
            </div>
          </div>
        </section>

        {/* Right Form Card Panel */}
        <section className="form-panel">
          <div className="login-card-wrapper">
            {!sentTo ? (
              <form onSubmit={handleSubmit} className="login-card-form">
                <div className="card-top-icon">
                  <ChabadLogo className="chabad-logo chabad-logo--login-card" theme={theme} alt="Chabad Bedford" />
                </div>

                <h2 className="card-title">Sign in to your account</h2>
                <p className="card-subtitle">
                  {/* Magic link off (commented out): We'll send a secure, one-time sign-in link to your email. */}
                  {useMagicLink
                    ? "We'll send a secure, one-time sign-in link to your email."
                    : 'Enter your member email address to sign in.'}
                </p>

                {error && (
                  <div className="auth-error-box">
                    <ShieldAlert size={16} className="error-icon" />
                    <span>{error}</span>
                  </div>
                )}

                <div className="input-field-group">
                  <label className="input-field-label">Email address</label>
                  <div className="input-field-container">
                    <Mail size={20} className="input-field-icon" />
                    <input
                      type="email"
                      className="input-field-element"
                      placeholder="Enter your email address"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                      disabled={loading}
                    />
                  </div>
                </div>

                <button type="submit" className="submit-continue-btn" disabled={loading}>
                  {loading ? 'Verifying...' : 'Continue'}
                  <ArrowRight size={18} className="arrow-icon" />
                </button>

                {/* Magic link on/off testing switch (COMMENTED OUT — magic link is always on)
                {directLoginAllowed && (
                  <label className="magic-link-toggle">
                    <span>
                      <strong>Magic link: {magicLinkOn ? 'On' : 'Off'}</strong>
                      <small>{magicLinkOn ? 'Sign-in link is emailed' : 'Testing — signs in directly, no email'}</small>
                    </span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={magicLinkOn}
                      onChange={(e) => setMagicLinkOn(e.target.checked)}
                      disabled={loading}
                    />
                  </label>
                )}
                */}

                <div className="secure-link-note">
                  <Mail size={16} className="note-icon" />
                  <span>{useMagicLink ? "We'll email you a secure sign-in link." : 'Magic link off — you will be signed in directly.'}</span>
                </div>

                <div className="card-divider-line">
                  <span className="divider-text">Need help?</span>
                </div>

                <a href={ONBOARD_PATH} className="support-link-btn">
                  <Headphones size={18} className="phone-icon" />
                  <span>Join the Chabad of Bedford Family</span>
                </a>

                <div className="passwordless-footer-note">
                  <Lock size={14} className="lock-icon" />
                  <span>Secure passwordless login. No password. No worries.</span>
                </div>
                <div id="clerk-captcha" />
              </form>
            ) : (
              <div className="success-body-panel">
                <div className="success-icon-badge">
                  <CheckCircle size={48} />
                </div>
                <h2 className="card-title">{devLink ? 'Email not sent' : 'Check your email'}</h2>
                {devLink ? (
                  <p className="success-message-text">
                    The sign-in email to <strong className="highlight-email">{sentTo}</strong> could not be sent.
                  </p>
                ) : (
                  <>
                    <p className="success-message-text">
                      We sent a secure sign-in link to <strong className="highlight-email">{sentTo}</strong>.
                      Open it on this device to sign in. The link expires in 15 minutes.
                    </p>
                    <p className="success-message-text" style={{ fontSize: '13px', opacity: 0.8 }}>
                      Didn&apos;t get it? Check your spam folder, or go back and send it again.
                    </p>
                  </>
                )}
                {devLink && (
                  <div className="auth-error-box" style={{ marginTop: '12px', flexDirection: 'column', alignItems: 'stretch', gap: '8px' }}>
                    <span>
                      <strong>Local testing:</strong> the email could not be sent (check SMTP settings in backend/.env).
                      Use this sign-in link instead:
                    </span>
                    <a href={devLink} className="submit-continue-btn" style={{ textAlign: 'center', textDecoration: 'none' }}>
                      Open sign-in link
                    </a>
                  </div>
                )}
                {/* Previous (commented out):
                <h2 className="card-title">Sign In Verification</h2>
                <p className="success-message-text">
                  Salesforce account verified for <strong className="highlight-email">{sentTo}</strong>.
                </p>
                */}

                {error && (
                  <div className="auth-error-box" style={{ marginTop: '12px', marginBottom: '12px' }}>
                    <ShieldAlert size={16} className="error-icon" />
                    <span>{error}</span>
                  </div>
                )}

                {/* ==========================================================================
                   COMMENTED OUT CLERK OTP FORM (KEPT INTACT AS REQUESTED)
                   ========================================================================== */}
                {/* 
                <form onSubmit={handleTestOtpSubmit} style={{ marginTop: '16px', textAlign: 'left' }}>
                  <div className="input-field-group">
                    <label className="input-field-label">Test Verification Code (Clerk Test Mode)</label>
                    <div className="input-field-container">
                      <KeyRound size={20} className="input-field-icon" />
                      <input
                        type="text"
                        className="input-field-element"
                        placeholder="Enter 424242"
                        value={testCode}
                        onChange={(e) => setTestCode(e.target.value)}
                        required
                        disabled={verifyingOtp}
                      />
                    </div>
                  </div>

                  <button type="submit" className="submit-continue-btn" disabled={verifyingOtp} style={{ width: '100%', marginTop: '12px' }}>
                    {verifyingOtp ? 'Verifying...' : 'Sign In Now (424242)'}
                    <ArrowRight size={18} className="arrow-icon" />
                  </button>
                </form>
                */}

                <button className="dash-btn-outline" style={{ width: '100%', marginTop: '16px' }} onClick={() => { setSentTo(''); setDevLink(''); }}>
                  Back to Login
                </button>
              </div>
            )}
          </div>
        </section>
      </main>

      <footer className="chabad-footer">
        <p className="copyright-text">
          © {new Date().getFullYear()} Chabad Bedford. All rights reserved.
        </p>
      </footer>
    </div>
  );
}
