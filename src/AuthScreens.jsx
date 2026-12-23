import React from 'react';

const COUNTRY_CODES = [
  { name: 'United States / Canada', code: '+1' },
  { name: 'India', code: '+91' },
  { name: 'United Kingdom', code: '+44' },
  { name: 'Australia', code: '+61' },
  { name: 'New Zealand', code: '+64' },
];

function phoneValue(code, digits) {
  const cleaned = digits.replace(/[^0-9]/g, '');
  return cleaned ? `${code}${cleaned}` : null;
}

function passwordStrength(password) {
  if (!password) return { score: 0, label: 'Use at least 12 characters.' };
  const checks = [password.length >= 12, /[A-Z]/.test(password), /[a-z]/.test(password), /[0-9]/.test(password), /[^A-Za-z0-9]/.test(password)];
  const score = checks.filter(Boolean).length;
  return { score, label: ['Very weak', 'Weak', 'Fair', 'Good', 'Strong', 'Strong'][score] };
}

function ProviderButtons({ statuses, mode }) {
  const providers = [
    ['google', 'Google'],
    ['facebook', 'Facebook'],
  ];
  return <div className="auth-provider-list">
    {providers.map(([id, label]) => <button className="auth-provider-button" type="button" disabled key={id} title={statuses?.[id]?.message || `${label} is not connected`}>
      <span className={`auth-provider-icon ${id}`}>{id === 'google' ? 'G' : 'f'}</span>
      {mode === 'register' ? `Sign up with ${label}` : `Continue with ${label}`}
      <small>Not configured</small>
    </button>)}
  </div>;
}

function PhoneField({ label = 'Mobile number', code, setCode, digits, setDigits, required = false }) {
  return <label className="auth-field">{label}
    <span className="auth-phone-control">
      <select aria-label="Country calling code" value={code} onChange={(event) => setCode(event.target.value)}>
        {COUNTRY_CODES.map((country) => <option key={country.code} value={country.code}>{country.code} · {country.name}</option>)}
      </select>
      <input type="tel" autoComplete="tel-national" inputMode="tel" value={digits} onChange={(event) => setDigits(event.target.value)} placeholder="Phone number" required={required} maxLength={15} />
    </span>
  </label>;
}

function AuthFrame({ children, caption = 'LOCAL ACCOUNT · DEVICE ONLY' }) {
  return <div className="auth-page"><main className="auth-card">
    <header className="auth-brand"><span className="auth-brand-mark" aria-hidden="true">♞</span><div><strong>ChessMate</strong><span>{caption}</span></div></header>
    {children}
    <div className="auth-local-note"><span className="auth-lock" aria-hidden="true">◇</span><span>Local development authentication. Your chess history stays in its existing local library and is not linked to this account.</span></div>
  </main></div>;
}

export function AuthPortal({ onAuthenticated, onGuest }) {
  const [screen, setScreen] = React.useState('login');
  const [providers, setProviders] = React.useState(null);
  const [bridgeReady, setBridgeReady] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const [error, setError] = React.useState('');
  const [fieldErrors, setFieldErrors] = React.useState({});
  const [email, setEmail] = React.useState('');
  const [loginIdentifier, setLoginIdentifier] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);
  const [rememberMe, setRememberMe] = React.useState(false);
  const [fullName, setFullName] = React.useState('');
  const [phoneCode, setPhoneCode] = React.useState('+1');
  const [phoneDigits, setPhoneDigits] = React.useState('');
  const [termsAccepted, setTermsAccepted] = React.useState(false);
  const [verificationCode, setVerificationCode] = React.useState('');
  const [emailOtpRequested, setEmailOtpRequested] = React.useState(false);
  const [whatsappOptIn, setWhatsappOptIn] = React.useState(false);
  const [pendingUser, setPendingUser] = React.useState(null);
  const [resetToken, setResetToken] = React.useState('');
  const [newPassword, setNewPassword] = React.useState('');
  const [mobileSent, setMobileSent] = React.useState(false);
  const [mobileCode, setMobileCode] = React.useState('');
  const [resendCountdown, setResendCountdown] = React.useState(0);
  const registrationPendingRef = React.useRef(false);

  React.useEffect(() => {
    let alive = true;
    async function checkAuthBridge() {
      const auth = window.chessmate?.auth;
      if (typeof auth?.capabilities !== 'function') {
        if (alive) setError('This ChessMate window is running an older Electron main/preload pair. Close this window and start ChessMate again with the current launcher.');
        return;
      }
      try {
        const capabilities = await auth.capabilities();
        const required = ['auth:providers', 'auth:register', 'auth:login', 'auth:logout', 'auth:me', 'auth:verify-email', 'auth:request-email-otp', 'auth:resend-email-verification', 'auth:request-mobile-otp', 'auth:verify-mobile-otp', 'auth:request-password-reset', 'auth:reset-password', 'auth:update-profile', 'auth:change-password'];
        if (capabilities?.protocol !== 'chessmate-auth-v2' || !required.every((channel) => capabilities.channels?.includes(channel))) {
          throw new Error('The Electron main process reported an incomplete authentication bridge.');
        }
        if (alive) setBridgeReady(true);
        try {
          const result = await auth.providers();
          if (alive) setProviders(result);
        } catch (providerError) {
          if (alive) setError(providerError.message || 'Could not read authentication provider status from the local backend.');
        }
      } catch (bridgeError) {
        if (alive) setError(`Authentication IPC is unavailable: ${bridgeError.message || 'restart ChessMate with the current launcher.'}`);
      }
    }
    void checkAuthBridge();
    return () => { alive = false; };
  }, []);

  React.useEffect(() => {
    if (resendCountdown <= 0) return undefined;
    const timer = setTimeout(() => setResendCountdown((value) => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [resendCountdown]);

  function switchScreen(next) {
    setScreen(next); setError(''); setMessage(''); setBusy(false);
  }

  async function submitLogin(event) {
    event.preventDefault(); setBusy(true); setError(''); setMessage('');
    try {
      const result = await window.chessmate.auth.login({ identifier: loginIdentifier, password, remember_me: rememberMe });
      setPassword('');
      onAuthenticated(result.user, result.remember_persisted === false && rememberMe
        ? 'Signed in. Secure remember-me storage is unavailable, so this session will end when ChessMate closes.' : '');
    } catch (err) { setError(err.message || 'Sign-in failed.'); }
    finally { setBusy(false); }
  }

  async function submitRegistration(event) {
    event.preventDefault();
    if (registrationPendingRef.current) return;
    const errors = {};
    const normalizedName = fullName.trim();
    if (!normalizedName) errors.fullName = 'Enter your full name.';
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email.trim())) errors.email = 'Enter a valid email address.';
    const mobile = phoneValue(phoneCode, phoneDigits);
    if (mobile && !/^\+[1-9][0-9]{7,14}$/.test(mobile)) errors.phone = 'Enter a valid number with its country code.';
    if (password.length < 12 || password.length > 128) errors.password = 'Use a password between 12 and 128 characters.';
    if (password !== confirmPassword) errors.confirmPassword = 'Passwords do not match.';
    if (!termsAccepted) errors.terms = 'Accept the local account terms to continue.';
    setFieldErrors(errors);
    if (Object.keys(errors).length) {
      setError('Check the highlighted fields and try again.');
      return;
    }
    registrationPendingRef.current = true;
    setBusy(true); setError(''); setMessage('Creating your local account…');
    try {
      const result = await window.chessmate.auth.register({
        full_name: normalizedName, email: email.trim(), mobile_e164: mobile,
        password, confirm_password: confirmPassword, terms_accepted: termsAccepted,
      });
      setPendingUser(result.user); setPassword(''); setConfirmPassword(''); setFieldErrors({}); setScreen('verify-email');
      setMessage(providers?.email?.available
        ? 'Account created. Request a verification code below; you are signed in only after the code is verified.'
        : 'Account created successfully. Email delivery is not configured, so no verification code was sent. You can continue with the local account while email remains unverified.');
    } catch (err) {
      const messageText = err.message || 'Account creation failed. Please try again.';
      const lower = messageText.toLowerCase();
      if (lower.includes('already linked') || lower.includes('already exists')) {
        setFieldErrors({ email: 'This email or phone number is already linked to a local account.', phone: 'This email or phone number is already linked to a local account.' });
      } else if (lower.includes('valid international number') || lower.includes('mobile number')) {
        setFieldErrors({ phone: messageText });
      } else if (lower.includes('valid email')) {
        setFieldErrors({ email: messageText });
      } else if (lower.includes('passwords do not match')) {
        setFieldErrors({ confirmPassword: messageText });
      }
      setMessage(''); setError(messageText);
    }
    finally { registrationPendingRef.current = false; setBusy(false); }
  }

  async function verifyEmail(event) {
    event.preventDefault(); setBusy(true); setError(''); setMessage('');
    try {
      const result = await window.chessmate.auth.verifyEmail({ email, code: verificationCode });
      if (result.verified) {
        setPendingUser((current) => current ? { ...current, email_verified: true } : current);
        onAuthenticated(result.user, 'Email verified. You are signed in.');
      }
    } catch (err) { setError(err.message || 'The verification code could not be checked.'); }
    finally { setBusy(false); }
  }

  async function requestEmailOtp(event) {
    event.preventDefault(); setBusy(true); setError(''); setMessage('');
    try {
      const result = await window.chessmate.auth.requestEmailOtp(email.trim());
      setEmailOtpRequested(true); setResendCountdown(60); setMessage(result.message || 'Check the address if it belongs to a local account.');
    } catch (err) { setError(err.message || 'Email OTP delivery failed. No code was sent.'); }
    finally { setBusy(false); }
  }

  async function resendEmail() {
    setBusy(true); setError(''); setMessage('');
    try { const result = await window.chessmate.auth.resendEmailVerification(email); setMessage(result.message); }
    catch (err) { setError(err.message || 'Verification delivery is unavailable.'); }
    finally { setBusy(false); }
  }

  async function requestReset(event) {
    event.preventDefault(); setBusy(true); setError(''); setMessage('');
    try { const result = await window.chessmate.auth.requestPasswordReset(email); setMessage(result.message); }
    catch (err) { setError(err.message || 'Password recovery is unavailable.'); }
    finally { setBusy(false); }
  }

  async function finishReset(event) {
    event.preventDefault(); setBusy(true); setError(''); setMessage('');
    if (newPassword !== confirmPassword) { setBusy(false); setError('Passwords do not match.'); return; }
    try {
      await window.chessmate.auth.resetPassword({ token: resetToken, new_password: newPassword });
      setPassword(''); setNewPassword(''); setConfirmPassword(''); setMessage('Password reset. Sign in with your new password.'); setScreen('login');
    } catch (err) { setError(err.message || 'Password reset failed.'); }
    finally { setBusy(false); }
  }

  async function requestMobileCode(event) {
    event.preventDefault(); setBusy(true); setError(''); setMessage(''); setMobileSent(false);
    if (!whatsappOptIn) { setBusy(false); setError('Confirm WhatsApp opt-in before requesting an authentication code.'); return; }
    try {
      const response = await window.chessmate.auth.requestMobileOtp({ mobile_e164: phoneValue(phoneCode, phoneDigits), consent_accepted: true });
      setMobileSent(true); setResendCountdown(60); setMessage(response.message || 'Meta accepted the request. Enter the code if it arrives.');
    } catch (err) { setError(err.message || 'WhatsApp delivery failed. No code was sent.'); }
    finally { setBusy(false); }
  }

  async function verifyMobile(event) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const result = await window.chessmate.auth.verifyMobileOtp({ mobile_e164: phoneValue(phoneCode, phoneDigits), code: mobileCode, remember_me: rememberMe });
      onAuthenticated(result.user, 'Mobile sign-in complete.');
    } catch (err) { setError(err.message || 'Mobile verification failed.'); }
    finally { setBusy(false); }
  }

  const strength = passwordStrength(password);
  return <AuthFrame>
    {screen === 'login' && <>
      <div className="auth-heading"><div className="eyebrow">WELCOME BACK</div><h1>Sign in to ChessMate</h1><p>Use your device-local ChessMate account, or continue as a guest.</p></div>
      <form className="auth-form" onSubmit={submitLogin}>
        <label className="auth-field">Email address or phone number<input type="text" autoComplete="username" value={loginIdentifier} onChange={(event) => setLoginIdentifier(event.target.value)} placeholder="name@example.com or +14155552671" maxLength={254} required /></label>
        <label className="auth-field">Password<span className="auth-password-control"><input type={showPassword ? 'text' : 'password'} autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} maxLength={128} required /><button type="button" className="auth-inline-button" onClick={() => setShowPassword((value) => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? 'Hide' : 'Show'}</button></span></label>
        <div className="auth-form-row"><label className="auth-check"><input type="checkbox" checked={rememberMe} onChange={(event) => setRememberMe(event.target.checked)} /> Remember me on this Windows account</label><button type="button" className="auth-link" onClick={() => switchScreen('forgot')}>Forgot password?</button></div>
        <button className="auth-submit" type="submit" disabled={busy || !bridgeReady}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
      <button className="auth-secondary-button" type="button" onClick={() => { setScreen('email-otp'); setError(''); setMessage(''); setEmailOtpRequested(false); }} disabled={!bridgeReady}>Continue with email code</button>
      <div className="auth-divider"><span>OR CONTINUE WITH</span></div><ProviderButtons statuses={providers} mode="login" />
      <button className="auth-mobile-link" type="button" onClick={() => { switchScreen('mobile'); setWhatsappOptIn(false); }}>Continue with WhatsApp OTP</button>
      <p className="auth-switch">New to ChessMate? <button type="button" className="auth-link" onClick={() => switchScreen('register')}>Create a local account</button></p>
      <button className="auth-guest-button" type="button" onClick={onGuest}>Continue as guest</button>
    </>}

    {screen === 'register' && <>
      <div className="auth-heading"><div className="eyebrow">CREATE A LOCAL ACCOUNT</div><h1>Join ChessMate</h1><p>This account stays on this device and does not sync to a cloud service.</p></div>
      <form className="auth-form" onSubmit={submitRegistration} noValidate>
        <label className="auth-field">Full name<input autoComplete="name" value={fullName} onChange={(event) => { setFullName(event.target.value); setFieldErrors((value) => ({ ...value, fullName: '' })); }} maxLength={120} required />{fieldErrors.fullName && <small className="auth-field-error">{fieldErrors.fullName}</small>}</label>
        <label className="auth-field">Email address<input type="email" autoComplete="email" value={email} onChange={(event) => { setEmail(event.target.value); setFieldErrors((value) => ({ ...value, email: '' })); }} maxLength={254} required />{fieldErrors.email && <small className="auth-field-error">{fieldErrors.email}</small>}</label>
        <PhoneField code={phoneCode} setCode={setPhoneCode} digits={phoneDigits} setDigits={(value) => { setPhoneDigits(value); setFieldErrors((current) => ({ ...current, phone: '' })); }} />
        {fieldErrors.phone && <small className="auth-field-error">{fieldErrors.phone}</small>}
        <label className="auth-field">Password<input type={showPassword ? 'text' : 'password'} autoComplete="new-password" value={password} onChange={(event) => { setPassword(event.target.value); setFieldErrors((value) => ({ ...value, password: '' })); }} maxLength={128} minLength={12} required />{fieldErrors.password && <small className="auth-field-error">{fieldErrors.password}</small>}</label>
        <div className="auth-strength"><span className={`auth-strength-bar score-${strength.score}`}><i /></span><span>{strength.label}</span></div>
        <label className="auth-field">Confirm password<input type={showPassword ? 'text' : 'password'} autoComplete="new-password" value={confirmPassword} onChange={(event) => { setConfirmPassword(event.target.value); setFieldErrors((value) => ({ ...value, confirmPassword: '' })); }} maxLength={128} minLength={12} required />{fieldErrors.confirmPassword && <small className="auth-field-error">{fieldErrors.confirmPassword}</small>}</label>
        <details className="auth-legal"><summary>Local account terms and privacy notice</summary><p>ChessMate stores your profile and password hash in its local SQLite database. Passwords are never stored as text. A remembered session is encrypted by Windows through Electron. Your existing local games stay separate and are not assigned to this account. No cloud sync, email delivery or SMS is active in this phase.</p></details>
        <label className="auth-check auth-terms"><input type="checkbox" checked={termsAccepted} onChange={(event) => { setTermsAccepted(event.target.checked); setFieldErrors((value) => ({ ...value, terms: '' })); }} /> I accept the local account terms and privacy notice.</label>
        {fieldErrors.terms && <small className="auth-field-error">{fieldErrors.terms}</small>}
        <button className="auth-submit" type="submit" disabled={busy || !bridgeReady}>{busy ? 'Creating account…' : 'Create account'}</button>
      </form>
      <ProviderButtons statuses={providers} mode="register" />
      <p className="auth-switch">Already have an account? <button type="button" className="auth-link" onClick={() => switchScreen('login')}>Sign in</button></p>
    </>}

    {screen === 'verify-email' && <>
      <div className="auth-heading"><div className="auth-status-icon">✉</div><div className="eyebrow">EMAIL VERIFICATION</div><h1>Verify your email</h1><p>{email || pendingUser?.email}</p></div>
      <div className="auth-provider-notice"><strong>{providers?.email?.available ? 'Email OTP is available.' : 'Email delivery is not configured.'}</strong><span>{providers?.email?.available ? 'A code is sent only after you request one. Delivery must be accepted by the provider.' : 'No verification message or code was sent. ChessMate will not mark this address verified without a valid code.'}</span></div>
      <form className="auth-form" onSubmit={verifyEmail}><label className="auth-field">Six-digit verification code<input className="auth-code-input" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={verificationCode} onChange={(event) => setVerificationCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="000000" required /></label><button className="auth-submit" type="submit" disabled={busy || !bridgeReady || verificationCode.length !== 6}>{busy ? 'Verifying…' : 'Verify email'}</button></form>
      <button className="auth-secondary-button" type="button" onClick={() => void resendEmail()} disabled={busy || !bridgeReady}>{busy ? 'Requesting…' : 'Send email verification code'}</button>
      {pendingUser && <button className="auth-guest-button" type="button" onClick={() => onAuthenticated(pendingUser, providers?.email?.available ? 'Your account is local. Email verification is still incomplete.' : 'You are signed in locally. Email remains unverified because delivery is not configured.')}>Continue to ChessMate</button>}
      <button className="auth-text-button" type="button" onClick={() => switchScreen('login')}>Back to sign in</button>
    </>}

    {screen === 'mobile' && <>
      <div className="auth-heading"><div className="eyebrow">WHATSAPP SIGN-IN</div><h1>Continue with WhatsApp</h1><p>Use your registered number. A code is requested only after you opt in and press the button.</p></div>
      <form className="auth-form" onSubmit={mobileSent ? verifyMobile : requestMobileCode}>
        <PhoneField code={phoneCode} setCode={setPhoneCode} digits={phoneDigits} setDigits={setPhoneDigits} required />
        {mobileSent && <><label className="auth-field">Six-digit code<input className="auth-code-input" inputMode="numeric" autoComplete="one-time-code" value={mobileCode} onChange={(event) => setMobileCode(event.target.value.replace(/\D/g, '').slice(0, 6))} maxLength={6} required /></label><p className="auth-countdown">{resendCountdown ? `Request another code in ${resendCountdown}s` : 'You can request another code now.'}</p><button className="auth-secondary-button" type="button" onClick={requestMobileCode} disabled={busy || resendCountdown > 0}>Resend code</button></>}
        {!mobileSent && <label className="auth-check"><input type="checkbox" checked={whatsappOptIn} onChange={(event) => setWhatsappOptIn(event.target.checked)} /> I agree to receive a ChessMate authentication code on WhatsApp at this number.</label>}
        <label className="auth-check"><input type="checkbox" checked={rememberMe} onChange={(event) => setRememberMe(event.target.checked)} /> Remember me on this Windows account</label>
        <button className="auth-submit" type="submit" disabled={busy || !bridgeReady || (!mobileSent && !whatsappOptIn) || (mobileSent && mobileCode.length !== 6)}>{busy ? 'Please wait…' : mobileSent ? 'Verify code' : 'Request WhatsApp code'}</button>
      </form>
      {!mobileSent && <div className="auth-provider-notice"><strong>{providers?.whatsapp?.available ? 'WhatsApp OTP is configured.' : 'WhatsApp delivery is not configured.'}</strong><span>{providers?.whatsapp?.available ? 'An approved Meta authentication template is required. No message is sent until you request one.' : 'No OTP is generated or sent. You can still use email/password, phone/password, or continue as a guest.'}</span></div>}
      <button className="auth-text-button" type="button" onClick={() => switchScreen('login')}>Back to sign in</button>
    </>}

    {screen === 'email-otp' && <>
      <div className="auth-heading"><div className="eyebrow">EMAIL ONE-TIME CODE</div><h1>Sign in with email</h1><p>Codes expire after 10 minutes and can be used once.</p></div>
      {!providers?.email?.available && <div className="auth-provider-notice"><strong>Email delivery is unavailable.</strong><span>No code will be generated or sent until Brevo is configured.</span></div>}
      <form className="auth-form" onSubmit={emailOtpRequested ? verifyEmail : requestEmailOtp}>
        <label className="auth-field">Email address<input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={254} required /></label>
        {emailOtpRequested && <><label className="auth-field">Six-digit email code<input className="auth-code-input" inputMode="numeric" autoComplete="one-time-code" value={verificationCode} onChange={(event) => setVerificationCode(event.target.value.replace(/\D/g, '').slice(0, 6))} maxLength={6} required /></label><p className="auth-countdown">{resendCountdown ? `Request another code in ${resendCountdown}s` : 'You can request another code now.'}</p></>}
        <button className="auth-submit" type="submit" disabled={busy || !bridgeReady || (emailOtpRequested && verificationCode.length !== 6) || (!emailOtpRequested && !providers?.email?.available)}>{busy ? 'Please wait…' : emailOtpRequested ? 'Verify and sign in' : 'Send email code'}</button>
      </form>
      {emailOtpRequested && <button className="auth-secondary-button" type="button" onClick={requestEmailOtp} disabled={busy || resendCountdown > 0}>Resend email code</button>}
      <button className="auth-text-button" type="button" onClick={() => switchScreen('login')}>Back to sign in</button>
    </>}

    {screen === 'forgot' && <>
      <div className="auth-heading"><div className="eyebrow">ACCOUNT RECOVERY</div><h1>Reset your password</h1><p>Enter the address used for this device-local account.</p></div>
      <form className="auth-form" onSubmit={requestReset}><label className="auth-field">Email address<input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={254} required /></label><button className="auth-submit" type="submit" disabled={busy}>{busy ? 'Checking…' : 'Request reset instructions'}</button></form>
      <button className="auth-secondary-button" type="button" onClick={() => switchScreen('reset')}>I have a reset token</button>
      <button className="auth-text-button" type="button" onClick={() => switchScreen('login')}>Back to sign in</button>
    </>}

    {screen === 'reset' && <>
      <div className="auth-heading"><div className="eyebrow">PASSWORD RESET</div><h1>Choose a new password</h1><p>A reset token can only come from a configured delivery provider.</p></div>
      <form className="auth-form" onSubmit={finishReset}><label className="auth-field">Reset token<input autoComplete="off" value={resetToken} onChange={(event) => setResetToken(event.target.value)} maxLength={256} required /></label><label className="auth-field">New password<input type={showPassword ? 'text' : 'password'} autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} minLength={12} maxLength={128} required /></label><label className="auth-field">Confirm new password<input type={showPassword ? 'text' : 'password'} autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} minLength={12} maxLength={128} required /></label><button className="auth-submit" type="submit" disabled={busy}>{busy ? 'Resetting…' : 'Reset password'}</button></form>
      <button className="auth-text-button" type="button" onClick={() => switchScreen('login')}>Back to sign in</button>
    </>}

    {error && <div className="auth-message error-message" role="alert">{error}</div>}
    {message && <div className="auth-message" role="status">{message}</div>}
  </AuthFrame>;
}

export function AccountPanel({ user, onUserUpdated, onLogout }) {
  const [name, setName] = React.useState(user.full_name || '');
  const [mobile, setMobile] = React.useState(user.mobile_e164 || '');
  const [currentPassword, setCurrentPassword] = React.useState('');
  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [providers, setProviders] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const [error, setError] = React.useState('');
  const [mobileCodeRequested, setMobileCodeRequested] = React.useState(false);
  const [mobileCode, setMobileCode] = React.useState('');
  const [mobileCountdown, setMobileCountdown] = React.useState(0);
  const [whatsappOptIn, setWhatsappOptIn] = React.useState(false);

  React.useEffect(() => { window.chessmate.auth.providers().then(setProviders).catch(() => setProviders({})); }, []);

  React.useEffect(() => {
    if (mobileCountdown <= 0) return undefined;
    const timer = setTimeout(() => setMobileCountdown((value) => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [mobileCountdown]);

  async function saveProfile(event) {
    event.preventDefault(); setBusy(true); setMessage(''); setError('');
    try {
      const result = await window.chessmate.auth.updateProfile({ full_name: name, mobile_e164: mobile || null });
      onUserUpdated(result.user); setMessage('Account profile saved on this device.');
    } catch (err) { setError(err.message || 'Profile could not be saved.'); }
    finally { setBusy(false); }
  }

  async function requestVerification() {
    setBusy(true); setMessage(''); setError('');
    try { const result = await window.chessmate.auth.resendEmailVerification(user.email); setMessage(result.message); }
    catch (err) { setError(err.message || 'Email delivery is unavailable.'); }
    finally { setBusy(false); }
  }

  async function requestMobileCode() {
    setBusy(true); setMessage(''); setError('');
    if (!whatsappOptIn) { setBusy(false); setError('Confirm WhatsApp opt-in before requesting a code.'); return; }
    try { const result = await window.chessmate.auth.requestMobileOtp({ mobile_e164: user.mobile_e164, consent_accepted: true }); setMobileCodeRequested(true); setMobileCountdown(60); setMessage(result.message || 'Meta accepted the request. Enter the code if it arrives.'); }
    catch (err) { setError(err.message || 'WhatsApp delivery is unavailable. No code was sent.'); }
    finally { setBusy(false); }
  }

  async function verifyProfileMobile(event) {
    event.preventDefault(); setBusy(true); setMessage(''); setError('');
    try {
      const result = await window.chessmate.auth.verifyMobileOtp({ mobile_e164: user.mobile_e164, code: mobileCode, remember_me: false });
      onUserUpdated(result.user); setMessage('Mobile number verified.'); setMobileCode(''); setMobileCodeRequested(false);
    } catch (err) { setError(err.message || 'Mobile verification failed.'); }
    finally { setBusy(false); }
  }

  async function savePassword(event) {
    event.preventDefault(); setBusy(true); setMessage(''); setError('');
    if (newPassword !== confirmPassword) { setBusy(false); setError('Passwords do not match.'); return; }
    try {
      const result = await window.chessmate.auth.changePassword({ current_password: currentPassword, new_password: newPassword });
      onUserUpdated(result.user); setCurrentPassword(''); setNewPassword(''); setConfirmPassword(''); setMessage('Password changed and the local session was rotated.');
    } catch (err) { setError(err.message || 'Password could not be changed.'); }
    finally { setBusy(false); }
  }

  return <main className="account-layout">
    <div className="dashboard-heading"><div><div className="eyebrow">DEVICE-LOCAL PROFILE</div><h1>Account settings</h1><p>This account is stored on this device and is not a global ChessMate identity.</p></div><button className="secondary-button" type="button" onClick={() => void onLogout()}>Sign out</button></div>
    <section className="account-grid">
      <article className="panel account-card"><div className="account-profile-head"><div className="account-avatar" aria-hidden="true">{(user.full_name || 'C').trim().slice(0, 1).toUpperCase()}</div><div><h2>{user.full_name}</h2><span>Local ChessMate account</span></div></div>
        <form className="auth-form" onSubmit={saveProfile}><label className="auth-field">Full name<input autoComplete="name" maxLength={120} value={name} onChange={(event) => setName(event.target.value)} required /></label><label className="auth-field">Email address<input value={user.email} readOnly /></label><label className="auth-field">Mobile number in E.164 format<input type="tel" autoComplete="tel" placeholder="+14155550123" maxLength={16} value={mobile} onChange={(event) => setMobile(event.target.value)} /></label><button className="auth-submit" type="submit" disabled={busy}>Save profile</button></form>
        <div className="account-status-list"><p><span>Email</span><strong className={user.email_verified ? 'verified' : 'unverified'}>{user.email_verified ? 'Verified' : 'Not verified'}</strong></p><p><span>Mobile</span><strong className={user.mobile_verified ? 'verified' : 'unverified'}>{user.mobile_verified ? 'Verified' : user.mobile_e164 ? 'Not verified' : 'Not added'}</strong></p></div>
        {!user.email_verified && <button className="auth-secondary-button" type="button" onClick={() => void requestVerification()} disabled={busy}>Resend email verification</button>}
        {user.mobile_e164 && !user.mobile_verified && <>{!mobileCodeRequested && <label className="auth-check"><input type="checkbox" checked={whatsappOptIn} onChange={(event) => setWhatsappOptIn(event.target.checked)} /> I agree to receive an authentication code on WhatsApp at this number.</label>}<button className="auth-secondary-button" type="button" onClick={() => void requestMobileCode()} disabled={busy || !whatsappOptIn || (mobileCodeRequested && mobileCountdown > 0)}>{mobileCodeRequested && mobileCountdown > 0 ? `Resend in ${mobileCountdown}s` : mobileCodeRequested ? 'Resend WhatsApp code' : 'Request WhatsApp verification'}</button>{mobileCodeRequested && <form className="auth-form" onSubmit={verifyProfileMobile}><label className="auth-field">Six-digit WhatsApp code<input className="auth-code-input" inputMode="numeric" autoComplete="one-time-code" value={mobileCode} onChange={(event) => setMobileCode(event.target.value.replace(/\D/g, '').slice(0, 6))} maxLength={6} required /></label><button className="auth-secondary-button" type="submit" disabled={busy || mobileCode.length !== 6}>Verify mobile number</button></form>}</>}
      </article>
      <article className="panel account-card"><div className="panel-heading"><div><div className="eyebrow">SECURITY</div><h2>Change password</h2></div></div><form className="auth-form" onSubmit={savePassword}><label className="auth-field">Current password<input type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} maxLength={128} required /></label><label className="auth-field">New password<input type="password" autoComplete="new-password" minLength={12} maxLength={128} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} required /></label><label className="auth-field">Confirm new password<input type="password" autoComplete="new-password" minLength={12} maxLength={128} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} required /></label><button className="auth-submit" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Change password'}</button></form><div className="account-linked"><div className="eyebrow">LINKED SIGN-IN PROVIDERS</div><p>Email and password <strong>Local</strong></p><p>Google <strong>{providers?.google?.status || 'Checking'}</strong></p><p>Facebook <strong>{providers?.facebook?.status || 'Checking'}</strong></p></div></article>
    </section>
    {error && <div className="auth-message error-message" role="alert">{error}</div>}{message && <div className="auth-message" role="status">{message}</div>}
  </main>;
}
