/**
 * Enhanced Registration Flow
 * 
 * Improved registration sequence with clear progression:
 * 1. Welcome & Compliance Gate (Age + TOS + Privacy)
 * 2. Account Creation (Email + Password)
 * 3. Email Verification
 * 4. Security Setup (2FA optional)
 * 5. Wallet Creation
 * 6. KYC/AML Verification
 * 7. Dashboard Access
 * 
 * Features:
 * - Clear progress tracking (7-step wizard)
 * - One thing at a time (focused experience)
 * - Smart validation and error handling
 * - Draft resumption on page reload
 * - Accessible design with ARIA labels
 * - Mobile-optimized layout
 */

import { useState, useEffect, useCallback, type ComponentType, type CSSProperties } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { store } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import { api } from '../../services/api';
import { kycApi } from '../../services/kycApi';
import { useWalletGate, invalidateWalletGate } from '../wallet/walletGate';
import WalletGateNotice from '../wallet/WalletGateNotice';
import { authService } from '../../services/auth';
import { handleApiError } from '../../services/errorHandler';
import { socketManager } from '../../services/socket';
import { generateNewMnemonic, deriveAddressFromMnemonic } from '../../services/wallet';
import { config, chain } from '../../services/config';
import {
  Mail, Lock, Eye, EyeOff, ArrowRight, Check, AlertTriangle, Sparkles, Shield, 
  Zap, Globe, CheckCircle, Clock, ChevronRight, ChevronLeft, AlertCircle, Wallet
} from 'lucide-react';
import { Button, Heading, Text, Badge } from '../../components/shared';
import { AgeVerificationModal } from '../../components/ComplianceGates';
import { PublicDocumentModal } from '../../components/PublicDocument';
import { PRIVACY_DOCUMENT, TERMS_DOCUMENT } from '../../content/publicContent';
import '../../components/ComplianceGates.css';
import './EnhancedRegistrationFlow.css';

// Registration flow steps
type RegistrationStep = 
  | 'welcome'           // 1: Compliance gates (age + TOS + privacy)
  | 'account'           // 2: Email + password
  | 'email-verify'      // 3: Email verification
  | 'security'          // 4: 2FA setup (optional)
  | 'wallet'            // 5: Wallet creation/import
  | 'kyc'               // 6: KYC/AML form
  | 'completion';       // 7: Success screen

interface RegistrationState {
  step: RegistrationStep;
  email: string;
  password: string;
  confirmPassword: string;
  referralCode: string;
  emailVerificationCode: string;
  setup2fa: boolean;
  walletCreated: boolean;
  kycStarted: boolean;
  progress: number; // 0-100
}

interface ComplianceConsent {
  ageConfirmed: boolean;
  tosAccepted: boolean;
  privacyAccepted: boolean;
  allAccepted: boolean;
}

type CodeDelivery =
  | { state: 'idle' }
  | { state: 'sending' }
  | { state: 'sent'; sentTo: string }
  | { state: 'failed'; error: string }
  | { state: 'already-verified' };

const RESEND_COOLDOWN_MS = 60_000;

// Step configuration
const STEPS: Record<RegistrationStep, { index: number; title: string; icon: ComponentType<{ size?: number; className?: string; style?: CSSProperties }>; description: string }> = {
  welcome: { index: 1, title: 'Welcome', icon: Sparkles, description: 'Let\'s get started' },
  account: { index: 2, title: 'Account', icon: Mail, description: 'Create your account' },
  'email-verify': { index: 3, title: 'Verify Email', icon: CheckCircle, description: 'Confirm your email' },
  security: { index: 4, title: 'Security', icon: Shield, description: 'Secure your account' },
  // Verification comes before the wallet, in the numbered path as well as in
  // the rules: an unverified account cannot have a wallet attached to it.
  kyc: { index: 5, title: 'Verification', icon: Globe, description: 'Verify your identity' },
  wallet: { index: 6, title: 'Wallet', icon: Wallet, description: 'Set up your wallet' },
  completion: { index: 7, title: 'Complete', icon: Check, description: 'All done!' },
};

const REG_STEPS: RegistrationStep[] = ['welcome', 'account', 'email-verify', 'security', 'kyc', 'wallet', 'completion'];

export default function EnhancedRegistrationFlow({ navigate }: { navigate: (path: string) => void }) {
  useStoreVersion();
  // Verification is now a step of this wizard, not an afterthought: it is what
  // lets the wallet step below do anything at all.
  const { gate, refresh: refreshGate } = useWalletGate();
  const [state, setState] = useState<RegistrationState>(() => {
    // Try to resume from sessionStorage
    const saved = sessionStorage.getItem('mallchain_registration_draft');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        return parsed;
      } catch (e) {
        // Ignore parse errors, start fresh
      }
    }
    
    return {
      step: 'welcome',
      email: '',
      password: '',
      confirmPassword: '',
      // Referral links arrive as `#/signup-v2?ref=CODE` under hash routing, so
      // the query lives inside location.hash, not location.search — reading
      // search alone always came back empty. Parse both to be safe.
      referralCode: (() => {
        const hash = window.location.hash.split('?')[1] ?? '';
        return new URLSearchParams(hash).get('ref')
          || new URLSearchParams(window.location.search).get('ref')
          || '';
      })(),
      emailVerificationCode: '',
      setup2fa: false,
      walletCreated: false,
      kycStarted: false,
      progress: 0,
    };
  });

  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [showAgeModal, setShowAgeModal] = useState(false);
  const [legalDocument, setLegalDocument] = useState<'terms' | 'privacy' | null>(null);
  const closeLegalDocument = useCallback(() => setLegalDocument(null), []);
  const [compliance, setCompliance] = useState<ComplianceConsent>({
    ageConfirmed: false,
    tosAccepted: false,
    privacyAccepted: false,
    allAccepted: false,
  });

  // Email code delivery, reported by the server rather than assumed.
  const [codeDelivery, setCodeDelivery] = useState<CodeDelivery>({ state: 'idle' });
  const [resendAvailableAt, setResendAvailableAt] = useState(0);
  const [resendNow, setResendNow] = useState(Date.now());

  // Auto-save draft
  useEffect(() => {
    sessionStorage.setItem('mallchain_registration_draft', JSON.stringify(state));
  }, [state]);

  // Calculate progress
  useEffect(() => {
    const steps = REG_STEPS;
    const currentStepIndex = steps.indexOf(state.step);
    const progress = ((currentStepIndex + 1) / steps.length) * 100;
    setState(prev => ({ ...prev, progress }));
  }, [state.step]);

  // Validation helpers
  const validateEmail = (email: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  const validatePassword = (pwd: string): boolean => pwd.length >= 8;
  const passwordStrength = (pwd: string): number => {
    let score = 0;
    if (pwd.length >= 12) score++;
    if (/[A-Z]/.test(pwd)) score++;
    if (/[a-z]/.test(pwd)) score++;
    if (/[0-9]/.test(pwd)) score++;
    if (/[^A-Za-z0-9]/.test(pwd)) score++;
    return Math.min(score, 4);
  };

  // Navigation
  const goToStep = useCallback((step: RegistrationStep) => {
    setError('');
    setState(prev => ({ ...prev, step }));
  }, []);

  const nextStep = useCallback(async (validate?: () => Promise<boolean>) => {
    if (validate) {
      setLoading(true);
      const valid = await validate();
      setLoading(false);
      if (!valid) return;
    }

    const steps = REG_STEPS;
    const currentIndex = steps.indexOf(state.step);
    if (currentIndex < steps.length - 1) {
      goToStep(steps[currentIndex + 1]);
    }
  }, [state.step, goToStep]);

  const prevStep = useCallback(() => {
    const steps = REG_STEPS;
    const currentIndex = steps.indexOf(state.step);
    if (currentIndex > 0) {
      goToStep(steps[currentIndex - 1]);
    }
  }, [state.step, goToStep]);

  // Step 1: Welcome & Compliance
  const handleCompliance = async () => {
    if (!compliance.allAccepted) {
      setError('Please accept all terms to continue');
      return;
    }
    
    // Store compliance in localStorage
    localStorage.setItem('mallchain_age_verified', JSON.stringify({ timestamp: Date.now(), userConfirmed: true }));
    localStorage.setItem('mallchain_tos_accepted', JSON.stringify({ timestamp: Date.now(), version: TERMS_DOCUMENT.version }));
    localStorage.setItem('mallchain_privacy_accepted', JSON.stringify({ timestamp: Date.now(), version: PRIVACY_DOCUMENT.version }));
    
    await nextStep();
  };

  // Step 2: Account Creation
  const handleCreateAccount = async () => {
    // Validation
    if (!validateEmail(state.email)) {
      setError('Please enter a valid email address');
      return false;
    }
    if (!validatePassword(state.password)) {
      setError('Password must be at least 8 characters');
      return false;
    }
    if (state.password !== state.confirmPassword) {
      setError('Passwords do not match');
      return false;
    }
    if (passwordStrength(state.password) < 2) {
      setError('Password is too weak. Use uppercase, lowercase, numbers, and symbols');
      return false;
    }

    // Submit registration
    setLoading(true);
    setError('');

    const res = await api.post<any>('/api/auth/register', {
      email: state.email,
      password: state.password,
      referralCode: state.referralCode || undefined,
    });

    if (res.ok && res.data) {
      authService.setSession(res.data.expiresAt);
      store.reset();
      const u = res.data.user;
      store.state.user = {
        ...store.state.user,
        id: u?.id || '',
        authed: true,
        name: u?.name || u?.username || state.email.split('@')[0],
        email: state.email,
        avatarInitial: state.email[0].toUpperCase(),
        kycLevel: u?.kycLevel ?? 1,
        role: u?.role || 'user',
      };
      store.commit();
      // App.tsx re-establishes the realtime connection on this session
      // change; the intent recorded below is replayed on the new handshake.
      if (u?.id) socketManager.subscribeUser(u.id);
      
      setLoading(false);
      return true;
    } else {
      setError(res.error || 'Failed to create account');
      setLoading(false);
      return false;
    }
  };

  // Step 3: Email Verification
  //
  // The old version of this step printed "We sent a 6-digit code to …" and
  // never sent anything: /verify-signup accepted any 6 characters. The server
  // now issues a real code, so this step asks for one when it opens and
  // reports what the server actually did about it.
  const requestSignupCode = useCallback(async () => {
    setCodeDelivery({ state: 'sending' });
    const res = await api.post('/api/email-management/send-signup-code', {});

    if (res.ok) {
      const d = res.data as { alreadyVerified?: boolean; sentTo?: string } | undefined;
      if (d?.alreadyVerified) {
        // Nothing to answer: this address was proven earlier. Marking the gate
        // satisfied lets Continue through instead of demanding a code.
        setCodeDelivery({ state: 'already-verified' });
        void refreshGate();
        return true;
      }
      setCodeDelivery({ state: 'sent', sentTo: d?.sentTo || '' });
      setResendAvailableAt(Date.now() + RESEND_COOLDOWN_MS);
      return true;
    }

    setCodeDelivery({ state: 'failed', error: res.error || 'The code could not be sent' });
    return false;
  }, [refreshGate]);

  useEffect(() => {
    if (state.step !== 'email-verify') return;
    if (codeDelivery.state !== 'idle') return;
    void requestSignupCode();
  }, [state.step, codeDelivery.state, requestSignupCode]);

  useEffect(() => {
    if (codeDelivery.state !== 'sent') return;
    const tick = setInterval(() => setResendNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [codeDelivery.state]);

  const handleResendCode = async () => {
    if (resendNow < resendAvailableAt) return;
    await requestSignupCode();
  };

  const handleVerifyEmail = async () => {
    if (codeDelivery.state === 'already-verified') {
      setError('');
      return true;
    }

    if (!state.emailVerificationCode || state.emailVerificationCode.length !== 6) {
      setError('Please enter a valid 6-digit code');
      return false;
    }

    setLoading(true);
    setError('');

    const res = await api.post('/api/email-management/verify-signup', {
      code: state.emailVerificationCode,
    });

    if (res.ok) {
      setLoading(false);
      // The wallet step is gated on the server's view of this account, not on
      // this response, so re-read it the moment the address is proven.
      void refreshGate();
      return true;
    }

    const remaining = (res.details as { attemptsRemaining?: number } | undefined)?.attemptsRemaining;
    setError(
      res.error && res.error !== `HTTP ${res.code}`
        ? res.error + (remaining ? ` (${remaining} attempts left)` : '')
        : 'That code is not correct' + (remaining ? ` - ${remaining} attempts left` : '')
    );
    setLoading(false);
    return false;
  };

  // Step 4: Security Setup (skip-able)
  const handleSecuritySetup = async () => {
    if (state.setup2fa) {
      // For now, just proceed (2FA setup would be more complex)
      toast('2FA setup skipped - you can enable it later in settings');
    }
    await nextStep();
  };

  // Step 6: Wallet Creation
  const handleCreateWallet = async () => {
    // The wizard puts verification before this step, and the server refuses to
    // attach a wallet to an account that has none — so a resumed draft (this
    // flow persists in sessionStorage) cannot mint a key the account cannot
    // keep. The wallet step's own notice carries the way forward.
    if (!gate.allowed) {
      setError(gate.state === 'checking'
        ? 'Checking your verification status — hold on a moment.'
        : gate.message);
      return;
    }
    setLoading(true);
    setError('');

    try {
      const mnemonic = generateNewMnemonic(24);
      const info = await deriveAddressFromMnemonic(mnemonic);
      if (!store.beginWalletConnection()) {
        setError(`This browser could not lift the previous wallet disconnect (${store.storageError || 'storage unavailable'}). Free up browser storage and try again.`);
        setLoading(false);
        return;
      }
      
      store.state.wallet.address = info.address;
      store.state.wallet.accountId = info.address;
      store.state.wallet.chainId = chain.chainId;
      store.commit();

      setState(prev => ({ ...prev, walletCreated: true }));
      toast(`Wallet created: ${info.address.slice(0, 8)}...`);
      setLoading(false);
      await nextStep();
    } catch (err) {
      setError('Failed to create wallet');
      setLoading(false);
    }
  };

  // Step 5: KYC/AML.
  // This step has never collected a document or sent a request — it only
  // flipped a local flag, which used to be good enough because nothing
  // downstream depended on it. The wallet step after it now does, and the
  // server decides that step from the reviewer's record, not this flag. So the
  // button hands off to the real verification container, and the draft this
  // wizard keeps in sessionStorage is still here when the person comes back.
  const handleKYCSubmit = async () => {
    setState(prev => ({ ...prev, kycStarted: true }));
    invalidateWalletGate();
    navigate('/kyc');
  };

  // Render step content
  const renderStep = () => {
    switch (state.step) {
      case 'welcome':
        return (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="registration-step"
          >
            <div className="step-header">
              <div className="step-header-icon">
                <Sparkles size={32} />
              </div>
              <Heading level={2} className="step-header-title">
                Welcome to Mallchain
              </Heading>
              <Text size="md" color="secondary" className="step-header-description">
                Join our decentralized commerce platform. Please review and accept our terms to get started.
              </Text>
            </div>

            <div className="registration-form">
              {/* Age Verification */}
              <div className="compliance-check">
                <div className="compliance-check-content">
                  <span className="compliance-check-label">
                    Age Verification
                  </span>
                  <span className="compliance-check-description">
                    {compliance.ageConfirmed
                      ? '✓ You have confirmed you are 18 years or older'
                      : 'Required to use our platform'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAgeModal(true)}
                  className="compliance-check-action"
                  style={{
                    padding: '6px 14px',
                    fontSize: 12,
                    fontWeight: 600,
                    borderRadius: 8,
                    border: compliance.ageConfirmed ? '1px solid var(--gold-dim, rgba(212, 175, 55, 0.3))' : '1px solid var(--border)',
                    background: compliance.ageConfirmed ? 'var(--gold-dim, rgba(212, 175, 55, 0.12))' : 'var(--bg-2)',
                    color: compliance.ageConfirmed ? 'var(--gold)' : 'var(--txt-2)',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {compliance.ageConfirmed ? 'Verified' : 'Verify Age'}
                </button>
              </div>

              {/* TOS Acceptance */}
              <label className="compliance-check">
                <input
                  type="checkbox"
                  checked={compliance.tosAccepted}
                  onChange={(e) => {
                    const updated = { ...compliance, tosAccepted: e.target.checked };
                    updated.allAccepted = updated.ageConfirmed && updated.tosAccepted && updated.privacyAccepted;
                    setCompliance(updated);
                  }}
                  aria-label="Accept Terms of Service"
                />
                <div className="compliance-check-content">
                  <span className="compliance-check-label">
                    I accept the{' '}
                    <button
                      type="button"
                      onClick={() => setLegalDocument('terms')}
                      className="compliance-check-label"
                    >
                      Terms of Service
                    </button>
                  </span>
                  <span className="compliance-check-description">
                    You agree to our rules and policies
                  </span>
                </div>
              </label>

              {/* Privacy Acceptance */}
              <label className="compliance-check">
                <input
                  type="checkbox"
                  checked={compliance.privacyAccepted}
                  onChange={(e) => {
                    const updated = { ...compliance, privacyAccepted: e.target.checked };
                    updated.allAccepted = updated.ageConfirmed && updated.tosAccepted && updated.privacyAccepted;
                    setCompliance(updated);
                  }}
                  aria-label="Accept Privacy Policy"
                />
                <div className="compliance-check-content">
                  <span className="compliance-check-label">
                    I accept the{' '}
                    <button
                      type="button"
                      onClick={() => setLegalDocument('privacy')}
                      className="compliance-check-label"
                    >
                      Privacy Policy
                    </button>
                  </span>
                  <span className="compliance-check-description">
                    We respect your data privacy
                  </span>
                </div>
              </label>

              {error && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  className="form-error"
                  role="alert"
                >
                  <div className="form-error-icon">
                    <AlertTriangle size={18} />
                  </div>
                  <div className="form-error-text">
                    {error}
                  </div>
                </motion.div>
              )}
            </div>

            {showAgeModal && (
              <AgeVerificationModal
                onVerify={() => {
                  setShowAgeModal(false);
                  const updated = { ...compliance, ageConfirmed: true };
                  updated.allAccepted = updated.ageConfirmed && updated.tosAccepted && updated.privacyAccepted;
                  setCompliance(updated);
                }}
              />
            )}

            {legalDocument && (
              <PublicDocumentModal
                document={legalDocument === 'terms' ? TERMS_DOCUMENT : PRIVACY_DOCUMENT}
                onClose={closeLegalDocument}
              />
            )}
          </motion.div>
        );

      case 'account':
        return (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="registration-step"
          >
            <h2 style={{ fontSize: 24, fontWeight: 700, marginBottom: 24 }}>Create Your Account</h2>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              {/* Email */}
              <div>
                <label htmlFor="reg-email" style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                  Email Address
                </label>
                <div style={{ position: 'relative' }}>
                  <Mail size={18} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--txt-3)' }} />
                  <input
                    id="reg-email"
                    type="email"
                    value={state.email}
                    onChange={(e) => setState(prev => ({ ...prev, email: e.target.value }))}
                    placeholder="you@example.com"
                    style={{
                      width: '100%',
                      padding: '12px 12px 12px 40px',
                      background: 'var(--bg-2)',
                      border: '1px solid var(--border)',
                      borderRadius: 10,
                      color: 'var(--txt)',
                      fontSize: 14,
                    }}
                  />
                </div>
              </div>

              {/* Password */}
              <div>
                <label htmlFor="reg-password" style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                  Password
                </label>
                <div style={{ position: 'relative' }}>
                  <Lock size={18} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--txt-3)' }} />
                  <input
                    id="reg-password"
                    type="password"
                    value={state.password}
                    onChange={(e) => setState(prev => ({ ...prev, password: e.target.value }))}
                    placeholder="••••••••"
                    style={{
                      width: '100%',
                      padding: '12px 12px 12px 40px',
                      background: 'var(--bg-2)',
                      border: '1px solid var(--border)',
                      borderRadius: 10,
                      color: 'var(--txt)',
                      fontSize: 14,
                    }}
                  />
                </div>
                {state.password && (
                  <div style={{ marginTop: 8 }}>
                    <div style={{ display: 'flex', gap: 4, marginBottom: 4 }}>
                      {[0, 1, 2, 3].map(i => (
                        <div
                          key={i}
                          style={{
                            flex: 1,
                            height: 4,
                            borderRadius: 2,
                            background: i < passwordStrength(state.password) ? 'var(--gold)' : 'var(--bg-2)',
                          }}
                        />
                      ))}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--txt-3)' }}>
                      Strength: {['Very weak', 'Weak', 'Fair', 'Good', 'Strong'][passwordStrength(state.password)] || 'Very weak'}
                    </div>
                  </div>
                )}
              </div>

              {/* Confirm Password */}
              <div>
                <label htmlFor="reg-confirm" style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                  Confirm Password
                </label>
                <div style={{ position: 'relative' }}>
                  <Lock size={18} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--txt-3)' }} />
                  <input
                    id="reg-confirm"
                    type="password"
                    value={state.confirmPassword}
                    onChange={(e) => setState(prev => ({ ...prev, confirmPassword: e.target.value }))}
                    placeholder="••••••••"
                    style={{
                      width: '100%',
                      padding: '12px 12px 12px 40px',
                      background: 'var(--bg-2)',
                      border: state.confirmPassword && state.password !== state.confirmPassword ? '1px solid var(--red)' : '1px solid var(--border)',
                      borderRadius: 10,
                      color: 'var(--txt)',
                      fontSize: 14,
                    }}
                  />
                </div>
                {state.confirmPassword && state.password !== state.confirmPassword && (
                  <div style={{ fontSize: 12, color: 'var(--red)', marginTop: 6 }}>
                    Passwords do not match
                  </div>
                )}
              </div>

              {/* Referral (optional) */}
              <div>
                <label htmlFor="reg-referral" style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 8, color: 'var(--txt-3)' }}>
                  Referral Code (optional)
                </label>
                <input
                  id="reg-referral"
                  type="text"
                  value={state.referralCode}
                  onChange={(e) => setState(prev => ({ ...prev, referralCode: e.target.value }))}
                  placeholder="e.g. MALL-XXXXXXXX"
                  style={{
                    width: '100%',
                    padding: '12px',
                    background: 'var(--bg-2)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    color: 'var(--txt)',
                    fontSize: 14,
                  }}
                />
              </div>

              {error && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  style={{
                    padding: 12,
                    background: 'var(--red-dim)',
                    borderRadius: 8,
                    color: 'var(--red)',
                    fontSize: 13,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <AlertTriangle size={16} />
                  {error}
                </motion.div>
              )}
            </div>
          </motion.div>
        );

      case 'email-verify':
        return (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="registration-step"
          >
            <div style={{ textAlign: 'center', marginBottom: 24 }}>
              <CheckCircle size={48} style={{ color: 'var(--gold)', marginBottom: 16 }} />
              <h2 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Verify Your Email</h2>
              <p style={{ color: 'var(--txt-3)', fontSize: 14 }}>
                {codeDelivery.state === 'sending' && `Sending a 6-digit code to ${state.email}…`}
                {codeDelivery.state === 'idle' && `Preparing a code for ${state.email}…`}
                {codeDelivery.state === 'sent' && (
                  <>A one-time code is on its way to <strong>{codeDelivery.sentTo || state.email}</strong>.</>
                )}
                {codeDelivery.state === 'already-verified' && 'This address is already confirmed.'}
                {codeDelivery.state === 'failed' && 'We could not deliver a code to this address.'}
              </p>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              {codeDelivery.state === 'failed' ? (
                <>
                  <div
                    style={{
                      padding: 12,
                      background: 'var(--red-dim)',
                      borderRadius: 8,
                      color: 'var(--red)',
                      fontSize: 13,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <AlertTriangle size={16} />
                    {codeDelivery.error}
                  </div>
                  <button
                    onClick={() => void requestSignupCode()}
                    style={{
                      background: 'var(--bg-2)',
                      border: '1px solid var(--border)',
                      color: 'var(--txt)',
                      cursor: 'pointer',
                      fontSize: 14,
                      fontWeight: 600,
                      padding: '12px 16px',
                      borderRadius: 10,
                    }}
                  >
                    Try sending again
                  </button>
                </>
              ) : codeDelivery.state === 'already-verified' ? (
                <div
                  style={{
                    padding: 12,
                    background: 'var(--green-dim, rgba(16,185,129,0.12))',
                    borderRadius: 8,
                    color: 'var(--txt-2)',
                    fontSize: 13,
                  }}
                >
                  Your email is confirmed on our side — continue to finish setting up the account.
                </div>
              ) : (
                <>
                  <div>
                    <label htmlFor="reg-verify-code" style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                      Verification Code
                    </label>
                    <input
                      id="reg-verify-code"
                      type="text"
                      value={state.emailVerificationCode}
                      onChange={(e) => setState(prev => ({ ...prev, emailVerificationCode: e.target.value.replace(/\D/g, '').slice(0, 6) }))}
                      placeholder="000000"
                      maxLength={6}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      disabled={codeDelivery.state === 'sending'}
                      style={{
                        width: '100%',
                        padding: '16px',
                        background: 'var(--bg-2)',
                        border: '1px solid var(--border)',
                        borderRadius: 10,
                        color: 'var(--txt)',
                        fontSize: 24,
                        fontWeight: 600,
                        letterSpacing: 8,
                        textAlign: 'center',
                      }}
                    />
                  </div>

                  <button
                    onClick={() => void handleResendCode()}
                    disabled={codeDelivery.state !== 'sent' || resendNow < resendAvailableAt}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      color: resendNow < resendAvailableAt ? 'var(--txt-3)' : 'var(--gold)',
                      cursor: resendNow < resendAvailableAt ? 'not-allowed' : 'pointer',
                      fontSize: 13,
                      fontWeight: 600,
                      textDecoration: 'underline',
                    }}
                  >
                    {codeDelivery.state !== 'sent'
                      ? 'Didn’t receive the code? Resend'
                      : resendNow < resendAvailableAt
                        ? `Resend available in ${Math.ceil((resendAvailableAt - resendNow) / 1000)}s`
                        : 'Didn’t receive the code? Resend'}
                  </button>
                </>
              )}

              {error && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  style={{
                    padding: 12,
                    background: 'var(--red-dim)',
                    borderRadius: 8,
                    color: 'var(--red)',
                    fontSize: 13,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <AlertTriangle size={16} />
                  {error}
                </motion.div>
              )}
            </div>
          </motion.div>
        );

      case 'security':
        return (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="registration-step"
          >
            <div style={{ textAlign: 'center', marginBottom: 24 }}>
              <Shield size={48} style={{ color: 'var(--gold)', marginBottom: 16 }} />
              <h2 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Secure Your Account</h2>
              <p style={{ color: 'var(--txt-3)', fontSize: 14 }}>
                Add extra security with two-factor authentication (optional)
              </p>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <label style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                padding: 16,
                background: 'var(--bg-2)',
                borderRadius: 12,
                border: '1px solid var(--border)',
                cursor: 'pointer',
              }}>
                <input
                  type="checkbox"
                  checked={state.setup2fa}
                  onChange={(e) => setState(prev => ({ ...prev, setup2fa: e.target.checked }))}
                />
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>Enable Two-Factor Authentication</div>
                  <div style={{ fontSize: 12, color: 'var(--txt-3)', marginTop: 2 }}>
                    Requires an authenticator app (Google Authenticator, Authy, etc.)
                  </div>
                </div>
              </label>

              <div style={{
                padding: 16,
                background: 'var(--bg-2)',
                borderRadius: 12,
                border: '1px solid var(--border)',
              }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                  <Zap size={20} style={{ color: 'var(--gold)', marginTop: 2 }} />
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 6 }}>Tip: Security Best Practices</div>
                    <ul style={{ fontSize: 12, color: 'var(--txt-3)', lineHeight: 1.6, margin: 0, paddingLeft: 16 }}>
                      <li>Use a strong, unique password</li>
                      <li>Enable 2FA for maximum security</li>
                      <li>Never share your recovery codes</li>
                      <li>Use an authenticator app instead of SMS</li>
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        );

      case 'wallet':
        return (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="registration-step"
          >
            <div style={{ textAlign: 'center', marginBottom: 24 }}>
              <Wallet size={48} style={{ color: 'var(--gold)', marginBottom: 16 }} />
              <h2 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>
                {gate.allowed ? 'Create Your Wallet' : 'Your wallet unlocks after verification'}
              </h2>
              <p style={{ color: 'var(--txt-3)', fontSize: 14 }}>
                {gate.allowed
                  ? 'Your blockchain wallet for Mallchain transactions'
                  : 'A wallet attaches to a verified identity, so this step opens the moment a reviewer approves your documents.'}
              </p>
            </div>

            {!gate.allowed && (
              <div style={{ marginBottom: 16 }}>
                <WalletGateNotice gate={gate} onRetry={refreshGate} />
              </div>
            )}

            <div style={{
              padding: 16,
              background: 'var(--bg-2)',
              borderRadius: 12,
              border: '1px solid var(--gold-dim)',
            }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                <AlertCircle size={20} style={{ color: 'var(--gold)', marginTop: 2 }} />
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 6, color: 'var(--txt-2)' }}>
                    Your wallet will be created securely
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--txt-3)', lineHeight: 1.6 }}>
                    • Your private keys are generated locally and never leave your device<br />
                    • You'll receive a recovery phrase (keep it safe!)<br />
                    • You can import an existing wallet instead
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        );

      case 'kyc':
        return (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="registration-step"
          >
            <div style={{ textAlign: 'center', marginBottom: 24 }}>
              <Globe size={48} style={{ color: 'var(--gold)', marginBottom: 16 }} />
              <h2 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Complete Verification</h2>
              <p style={{ color: 'var(--txt-3)', fontSize: 14 }}>
                Identity &amp; compliance verification (KYC/AML) — this is what unlocks the wallet
              </p>
            </div>

            <div style={{
              padding: 16,
              background: 'var(--bg-2)',
              borderRadius: 12,
              border: '1px solid var(--border)',
            }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                <Clock size={20} style={{ color: 'var(--gold)', marginTop: 2 }} />
                <div>
                  <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 6 }}>What We Need</div>
                  <ul style={{ fontSize: 12, color: 'var(--txt-3)', lineHeight: 1.8, margin: 0, paddingLeft: 16 }}>
                    <li>✓ Personal information (name, DOB, nationality)</li>
                    <li>✓ Address & contact details</li>
                    <li>✓ Identity document (passport/ID)</li>
                    <li>✓ Financial information & source of funds</li>
                  </ul>
                  <div style={{ fontSize: 12, color: 'var(--txt-2)', marginTop: 12 }}>
                    Typically reviewed within 24-48 hours
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        );

      case 'completion':
        return (
          <motion.div
            initial={{ opacity: 0, y: 20, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -20, scale: 0.95 }}
            className="registration-step"
          >
            <div style={{ textAlign: 'center' }}>
              <div style={{
                width: 80,
                height: 80,
                borderRadius: '50%',
                background: 'linear-gradient(135deg, var(--gold), #c9781a)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                margin: '0 auto 24px',
              }}>
                <Check size={40} style={{ color: 'var(--gold-ink)' }} />
              </div>
              <h2 style={{ fontSize: 28, fontWeight: 800, marginBottom: 8 }}>Welcome Aboard!</h2>
              <p style={{ color: 'var(--txt-3)', fontSize: 15, marginBottom: 32 }}>
                Your Mallchain account is ready. The dashboard is open while your documents are
                reviewed; connecting a wallet is the part that waits for that approval.
              </p>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <button
                  onClick={() => navigate('/')}
                  style={{
                    padding: 14,
                    background: 'linear-gradient(135deg, var(--gold), #c9781a)',
                    border: 'none',
                    borderRadius: 10,
                    color: 'var(--gold-ink)',
                    fontSize: 14,
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  Go to Dashboard
                </button>
                <button
                  onClick={() => navigate('/settings')}
                  style={{
                    padding: 14,
                    background: 'var(--bg-2)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    color: 'var(--txt)',
                    fontSize: 14,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Go to Settings
                </button>
              </div>
            </div>
          </motion.div>
        );

      default:
        return null;
    }
  };

  // Main render
  const StepConfig = STEPS[state.step];
  const StepIcon = StepConfig.icon;

  return (
    <div style={{
      minHeight: '100vh',
      background: 'linear-gradient(135deg, var(--bg) 0%, var(--bg-2) 100%)',
      display: 'flex',
      alignItems: 'center',
      padding: '20px',
    }}>
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95 }}
        style={{
          maxWidth: 520,
          margin: '0 auto',
          width: '100%',
        }}
      >
        {/* Header with Progress */}
        <div style={{ marginBottom: 40 }}>
          {/* Progress Bar */}
          <div style={{ height: 4, background: 'var(--bg-2)', borderRadius: 2, overflow: 'hidden', marginBottom: 24 }}>
            <motion.div
              animate={{ width: `${state.progress}%` }}
              transition={{ duration: 0.3 }}
              style={{
                height: '100%',
                background: 'linear-gradient(90deg, var(--gold), #c9781a)',
              }}
            />
          </div>

          {/* Step Indicator */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{
              width: 40,
              height: 40,
              borderRadius: '50%',
              background: 'var(--gold-dim)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}>
              <StepIcon size={20} style={{ color: 'var(--gold)' }} />
            </div>
            <div>
              <div style={{ fontSize: 12, color: 'var(--txt-3)', textTransform: 'uppercase', fontWeight: 600 }}>
                Step {StepConfig.index} of 7
              </div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>{StepConfig.title}</div>
            </div>
          </div>
        </div>

        {/* Step Content */}
        <div style={{
          background: 'var(--bg)',
          borderRadius: 16,
          padding: 32,
          border: '1px solid var(--border)',
          minHeight: 380,
        }}>
          <AnimatePresence mode="wait">
            {renderStep()}
          </AnimatePresence>
        </div>

        {/* Navigation */}
        <div style={{ display: 'flex', gap: 12, marginTop: 24 }}>
          {state.step !== 'welcome' && state.step !== 'completion' && (
            <button
              onClick={prevStep}
              style={{
                flex: 1,
                padding: 12,
                background: 'var(--bg-2)',
                border: '1px solid var(--border)',
                borderRadius: 10,
                color: 'var(--txt)',
                fontSize: 14,
                fontWeight: 600,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
              }}
            >
              <ChevronLeft size={16} /> Back
            </button>
          )}

          <button
            onClick={async () => {
              switch (state.step) {
                case 'welcome':
                  await handleCompliance();
                  break;
                case 'account':
                  await nextStep(async () => {
                    await handleCreateAccount();
                    return true;
                  });
                  break;
                case 'email-verify':
                  await nextStep(async () => {
                    await handleVerifyEmail();
                    return true;
                  });
                  break;
                case 'security':
                  await handleSecuritySetup();
                  break;
                case 'wallet':
                  await handleCreateWallet();
                  break;
                case 'kyc':
                  await handleKYCSubmit();
                  break;
              }
            }}
            disabled={loading}
            style={{
              flex: 1,
              padding: 12,
              background: 'linear-gradient(135deg, var(--gold), #c9781a)',
              border: 'none',
              borderRadius: 10,
              color: 'var(--gold-ink)',
              fontSize: 14,
              fontWeight: 700,
              cursor: loading ? 'not-allowed' : 'pointer',
              opacity: loading ? 0.6 : 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
            }}
          >
            {loading ? (
              <>
                <span className="spin" style={{ width: 14, height: 14, border: '2px solid var(--gold-ink)', borderTopColor: 'transparent' }} />
                Processing...
              </>
            ) : (
              <>
                {state.step === 'completion' ? 'Done' : 'Continue'} <ChevronRight size={16} />
              </>
            )}
          </button>
        </div>

        {/* Skip/Help */}
        <div style={{
          textAlign: 'center',
          marginTop: 20,
          fontSize: 12,
          color: 'var(--txt-3)',
        }}>
          {state.step === 'security' && (
            <button
              onClick={() => nextStep()}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--txt-3)',
                cursor: 'pointer',
                fontSize: 12,
              }}
            >
              Skip for now →
            </button>
          )}
          {state.step === 'kyc' && (
            <div>
              You can start with limited features and complete KYC later in your settings
            </div>
          )}
        </div>
      </motion.div>
    </div>
  );
}
