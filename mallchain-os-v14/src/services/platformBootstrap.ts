import { initializePlatformShell, platform } from './platform';
import { loadSecureWalletEnvelope } from './secureWalletRepository';
import { stageSecureWalletBootstrap } from './secureWalletBootstrap';

/**
 * Runs before App/store are imported. Native builds fail closed: if the OS
 * keychain cannot be read, stale localStorage credential fields are ignored
 * rather than silently becoming the wallet's source of truth.
 */
export async function bootstrapPlatform(): Promise<void> {
  await initializePlatformShell();
  if (!platform.capabilities.secureStorage) return;

  try {
    const envelope = await loadSecureWalletEnvelope();
    stageSecureWalletBootstrap({ mode: 'secure', envelope });
  } catch (error) {
    console.error('[platform] Secure wallet restore failed; local credential mirrors will be ignored.', error);
    stageSecureWalletBootstrap({ mode: 'secure', envelope: null });
    window.dispatchEvent(new CustomEvent('mallchain:secure-storage-error', {
      detail: { message: 'The device secure store could not be opened. Wallet credentials were not loaded from browser storage.' },
    }));
  }
}
