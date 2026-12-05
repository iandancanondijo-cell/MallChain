/**
 * Arriving from a scanned invite.
 *
 * The referral QR is only worth having if the page it opens does the work: a
 * visitor who lands on `#/auth?ref=…` should be on the Register tab with the code
 * already in the field, so all they type is their own email and password. These
 * pin that, including the `hashchange` path — someone who is already looking at
 * sign-in when they follow an invite link must be switched too, and the code they
 * arrive with has to survive into the sign-up request that credits the referrer.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import AuthPage from './AuthPage';
import { authApi } from './authApi';

vi.mock('./authApi', () => ({
  authApi: {
    signUp: vi.fn(),
    signIn: vi.fn(),
    sendCode: vi.fn(),
    verifyCode: vi.fn(),
    resendCode: vi.fn(),
  },
}));

const CODE = 'MALL-AB12CD34';

describe('AuthPage from a referral invite', () => {
  beforeEach(() => {
    window.location.hash = '';
    vi.mocked(authApi.signUp).mockReset();
    vi.mocked(authApi.signUp).mockResolvedValue({ ok: true, verificationSent: true } as never);
  });

  afterEach(() => {
    window.location.hash = '';
  });

  test('an invite link opens registration with the code already filled in', () => {
    window.location.hash = `#/auth?ref=${CODE}`;
    render(<AuthPage />);

    expect(screen.getByLabelText(/Referral code/i)).toHaveValue(CODE);
    // Registration, not sign-in: the confirm-password field only exists there.
    expect(screen.getByLabelText(/Confirm password/i)).toBeInTheDocument();
  });

  test('a plain sign-in link keeps the login tab and an empty referral field', () => {
    window.location.hash = '#/auth?mode=login';
    render(<AuthPage />);

    expect(screen.queryByLabelText(/Confirm password/i)).not.toBeInTheDocument();
  });

  test('following an invite while the page is already open switches to registration', () => {
    window.location.hash = '#/auth?mode=login';
    render(<AuthPage />);
    expect(screen.queryByLabelText(/Confirm password/i)).not.toBeInTheDocument();

    window.location.hash = `#/auth?ref=${CODE}`;
    fireEvent(window, new HashChangeEvent('hashchange'));

    expect(screen.getByLabelText(/Referral code/i)).toHaveValue(CODE);
  });

  test('the invited code rides along in the sign-up request', async () => {
    window.location.hash = `#/auth?ref=${CODE}`;
    render(<AuthPage />);

    fireEvent.change(screen.getByLabelText(/Email/i), { target: { value: 'invited@example.com' } });
    fireEvent.change(screen.getByLabelText(/^Password/i), { target: { value: 'Str0ngPassw0rd' } });
    fireEvent.change(screen.getByLabelText(/Confirm password/i), { target: { value: 'Str0ngPassw0rd' } });
    const checks = screen.getAllByRole('checkbox');
    fireEvent.click(checks[0]);
    fireEvent.click(checks[1]);
    fireEvent.click(screen.getByRole('button', { name: /Create|Sign up|Continue/i }));

    await waitFor(() => expect(authApi.signUp).toHaveBeenCalled());
    expect(authApi.signUp).toHaveBeenCalledWith({
      email: 'invited@example.com',
      password: 'Str0ngPassw0rd',
      referral: CODE,
    });
  });

  test('a visitor can overwrite the invited code with one of their own', () => {
    window.location.hash = `#/auth?ref=${CODE}`;
    render(<AuthPage />);

    const field = screen.getByLabelText(/Referral code/i);
    fireEvent.change(field, { target: { value: 'MALL-OTHER99' } });
    expect(field).toHaveValue('MALL-OTHER99');
  });
});
