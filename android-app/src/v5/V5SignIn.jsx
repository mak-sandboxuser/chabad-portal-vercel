// Android app v5: Sign In and Check Email (Figma 06d · "Android / Sign In", "Android / Check Email").
// Markup only. vite.config.js makes the portal's Login.jsx render this view and passes in its
// own state and handlers, so sign-in itself (member check, magic link, direct login) is unchanged.
import React, { useState } from 'react';
import { ArrowLeft, ArrowRight, Headphones, Info, Lock, Mail, ShieldAlert } from 'lucide-react';
import ContactSupportModal from '@portal/components/shared/ContactSupportModal';

export default function V5SignIn({
  email,
  setEmail,
  loading,
  error,
  sentTo,
  setSentTo,
  devLink,
  setDevLink,
  handleSubmit,
  directLoginAllowed,
  magicLinkOn,
  setMagicLinkOn,
  useMagicLink,
  joinPath,
}) {
  const [supportOpen, setSupportOpen] = useState(false);

  const support = (
    <ContactSupportModal open={supportOpen} onClose={() => setSupportOpen(false)} user={{ email }} />
  );

  const backToSignIn = () => {
    setSentTo('');
    setDevLink('');
  };

  if (sentTo) {
    return (
      <div className="v5-auth v5-auth--sent">
        <div className="v5-topbar">
          <button type="button" className="v5-icon-btn" onClick={backToSignIn} aria-label="Back to sign in">
            <ArrowLeft size={24} strokeWidth={1.75} />
          </button>
        </div>
        <div className="v5-sent__badge v5-rise" aria-hidden="true">
          <Mail size={40} strokeWidth={1.75} />
        </div>
        <h1 className="v5-sent__title v5-rise v5-rise-1">{devLink ? 'Email not sent' : 'Check your email'}</h1>
        {devLink ? (
          <>
            <p className="v5-sent__text v5-rise v5-rise-2">
              The sign-in email to <strong>{sentTo}</strong> could not be sent.
            </p>
            <a href={devLink} className="v5-btn v5-btn--primary v5-rise v5-rise-3">Open sign-in link</a>
          </>
        ) : (
          <>
            <p className="v5-sent__text v5-rise v5-rise-2">
              We sent a secure sign-in link to <strong>{sentTo}</strong>. Open it on this phone — the app
              opens automatically. The link expires in 15 minutes.
            </p>
            <div className="v5-banner v5-rise v5-rise-3">
              <Info className="v5-banner__icon" size={22} strokeWidth={1.75} />
              <div className="v5-banner__content">
                <p className="v5-banner__title">Didn’t get it?</p>
                <p className="v5-banner__body">Check your spam folder, or go back and confirm your email address.</p>
              </div>
            </div>
          </>
        )}
        {error && (
          <div className="v5-auth__error">
            <ShieldAlert size={16} />
            <span>{error}</span>
          </div>
        )}
        <button type="button" className="v5-btn v5-btn--text v5-rise v5-rise-4" onClick={backToSignIn}>
          Back to Sign In
        </button>
      </div>
    );
  }

  return (
    <div className="v5-auth">
      <img className="v5-auth__mark v5-rise" src="/chabad-bedford-mark-light.png" alt="Chabad of Bedford" />
      <h1 className="v5-auth__title v5-rise v5-rise-1">Welcome back</h1>
      <p className="v5-auth__accent v5-rise v5-rise-1">to your membership</p>
      <p className="v5-auth__lead v5-rise v5-rise-2">We’ll send a secure, one-time sign-in link to your email.</p>

      <form className="v5-auth__form v5-rise v5-rise-3" onSubmit={handleSubmit} noValidate={false}>
        {error && (
          <div className="v5-auth__error" role="alert">
            <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{error}</span>
          </div>
        )}

        <label className="v5-field">
          <span>
            <span className="v5-field__label">Email</span>
            <span className="v5-field__helper" style={{ display: 'block' }}>
              {useMagicLink ? 'We’ll email you a secure sign-in link.' : 'Magic link off: you will be signed in directly.'}
            </span>
          </span>
          <span className="v5-field__input">
            <Mail size={20} strokeWidth={1.75} />
            <input
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              placeholder="Enter your email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              disabled={loading}
            />
          </span>
        </label>

        <button type="submit" className="v5-btn v5-btn--primary" disabled={loading}>
          {loading ? (
            <>
              <span className="v5-spinner" aria-hidden="true" />
              Sending link…
            </>
          ) : (
            <>
              Continue
              <ArrowRight size={20} strokeWidth={1.75} />
            </>
          )}
        </button>

        {/* Testing switch from the portal: shows only when the backend allows direct login. */}
        {directLoginAllowed && (
          <label className="v5-switch">
            <span>
              <strong>Magic link: {magicLinkOn ? 'On' : 'Off'}</strong>
              {magicLinkOn ? 'Sign-in link is emailed' : 'Testing — signs in directly, no email'}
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
      </form>

      <div className="v5-auth__divider v5-rise v5-rise-4">New here?</div>
      <a href={joinPath} className="v5-btn v5-btn--outline v5-rise v5-rise-4">Join the Chabad of Bedford Family</a>

      <div className="v5-auth__spacer" />
      <div className="v5-auth__note">
        <Lock size={16} strokeWidth={1.75} />
        <span>Secure passwordless login. No password. No worries.</span>
      </div>
      <button type="button" className="v5-auth__help" onClick={() => setSupportOpen(true)}>
        <Headphones size={16} strokeWidth={1.75} />
        Need help? Contact Support
      </button>
      {support}
    </div>
  );
}
