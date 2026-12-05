/**
 * The wallet-code scanner's read side: what a scanned QR is allowed to become,
 * and what the user is told when the camera cannot be used at all.
 *
 * The address is the load-bearing value here — a scanner that accepted loose
 * text could silently drop a different recipient into the send form — so these
 * pin the checksum requirement and the two payload shapes the app actually
 * publishes, plus the honest fallback copy for a device with no camera.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import AddressScanner, { parseWalletQr } from './AddressScanner';

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const SCAN_TOKEN = '000000000000000000000001';

describe('parseWalletQr', () => {
  test('reads the recipient and stated amount out of the app’s own receive link', () => {
    const link = `https://mallchain.network/#/wallet/send?to=${ADDRESS}&amount=42.5`;
    expect(parseWalletQr(link)).toEqual({ address: ADDRESS, amount: '42.5', scanToken: null });
  });

  test('reads a link with no stated amount', () => {
    expect(parseWalletQr(`https://mallchain.network/#/wallet/send?to=${ADDRESS}`)).toEqual({
      address: ADDRESS,
      amount: null,
      scanToken: null,
    });
  });

  test('carries the one-time code token a receive QR encodes', () => {
    const link = `http://localhost:5173/#/wallet/send?to=${ADDRESS}&scan=${SCAN_TOKEN.toUpperCase()}`;
    expect(parseWalletQr(link)).toEqual({ address: ADDRESS, amount: null, scanToken: SCAN_TOKEN });
  });

  test('accepts a bare address printed on its own', () => {
    expect(parseWalletQr(`  ${ADDRESS}  `)).toEqual({ address: ADDRESS, amount: null, scanToken: null });
  });

  test('normalizes the casing a camera can read off a bright screen', () => {
    expect(parseWalletQr(ADDRESS.toUpperCase())?.address).toBe(ADDRESS);
  });

  test('rejects anything that is not a checksummed mall address', () => {
    expect(parseWalletQr('https://example.com/product/8812')).toBeNull();
    expect(parseWalletQr('mall1not-a-real-address')).toBeNull();
    // Last character flipped: right length, right alphabet, broken checksum.
    expect(parseWalletQr(`${ADDRESS.slice(0, -1)}q`)).toBeNull();
    expect(parseWalletQr('')).toBeNull();
  });

  test('does not invent an amount from unrelated digits in the payload', () => {
    expect(parseWalletQr('https://mallchain.network/#/marketplace?amount=99')).toBeNull();
  });
});

describe('AddressScanner', () => {
  const window = globalThis.window as unknown as { isSecureContext?: boolean };
  const secureDescriptor = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  const mediaDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'mediaDevices');

  const setSecure = (value: boolean) => {
    Object.defineProperty(window, 'isSecureContext', { value, configurable: true });
  };
  const setMediaDevices = (value: unknown) => {
    Object.defineProperty(window.navigator, 'mediaDevices', { value, configurable: true });
  };

  afterEach(() => {
    if (secureDescriptor) Object.defineProperty(window, 'isSecureContext', secureDescriptor);
    else delete window.isSecureContext;
    if (mediaDescriptor) Object.defineProperty(window.navigator, 'mediaDevices', mediaDescriptor);
    else delete (window.navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
  });

  test('a browser with no camera API says so and offers the two ways forward', async () => {
    setSecure(true);
    setMediaDevices(undefined);
    render(<AddressScanner open onClose={vi.fn()} onScanned={vi.fn()} />);

    await vi.waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert').textContent).toMatch(/cannot open a camera/i);
    expect(screen.getByRole('button', { name: /Upload a photo of the code/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Type the address/i })).toBeInTheDocument();
  });

  test('an insecure page explains that scanning needs HTTPS', async () => {
    setSecure(false);
    setMediaDevices({ getUserMedia: vi.fn() });
    render(<AddressScanner open onClose={vi.fn()} onScanned={vi.fn()} />);

    await vi.waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert').textContent).toMatch(/needs HTTPS/i);
  });
});
