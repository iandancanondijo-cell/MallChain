import { platform } from './platform';

export interface SecureStorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

function missingKey(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /does not exist|no entry|not found/i.test(message);
}

class NativeSecureStorage implements SecureStorageAdapter {
  async getItem(key: string): Promise<string | null> {
    if (platform.kind === 'capacitor-ios' || platform.kind === 'capacitor-android') {
      const { SecureStoragePlugin } = await import('capacitor-secure-storage-plugin');
      try {
        const result = await SecureStoragePlugin.get({ key });
        return result.value;
      } catch (error) {
        if (missingKey(error)) return null;
        throw error;
      }
    }
    if (platform.kind.startsWith('tauri-')) {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<string | null>('secure_storage_get', { key });
    }
    throw new Error('OS-backed secure storage is only available in a native Mallchain shell.');
  }

  async setItem(key: string, value: string): Promise<void> {
    if (platform.kind === 'capacitor-ios' || platform.kind === 'capacitor-android') {
      const { SecureStoragePlugin } = await import('capacitor-secure-storage-plugin');
      const result = await SecureStoragePlugin.set({ key, value });
      if (!result.value) throw new Error('The OS secure-storage service did not confirm the write.');
      return;
    }
    if (platform.kind.startsWith('tauri-')) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('secure_storage_set', { key, value });
      return;
    }
    throw new Error('OS-backed secure storage is only available in a native Mallchain shell.');
  }

  async removeItem(key: string): Promise<void> {
    if (platform.kind === 'capacitor-ios' || platform.kind === 'capacitor-android') {
      const { SecureStoragePlugin } = await import('capacitor-secure-storage-plugin');
      const result = await SecureStoragePlugin.remove({ key });
      if (!result.value) throw new Error('The OS secure-storage service did not confirm removal.');
      return;
    }
    if (platform.kind.startsWith('tauri-')) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('secure_storage_delete', { key });
      return;
    }
    throw new Error('OS-backed secure storage is only available in a native Mallchain shell.');
  }
}

export const secureStorage: SecureStorageAdapter = new NativeSecureStorage();
