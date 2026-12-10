/**
 * The cold-wallet drive contract.
 *
 * The drive file is the only copy of the wallet once the browser goes
 * watch-only, so two things have to hold: what we write must verify, and
 * anything altered on the drive afterwards must be rejected on the way back in.
 * These tests exercise the real secp256k1 sign/verify and the real AES-GCM
 * envelope against an in-memory folder standing in for a removable drive.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { generateMnemonic } from 'bip39';
import {
  ColdPickerCancelled,
  coldWalletFileName,
  createColdWalletOnDrive,
  decryptColdWalletEnvelope,
  isColdWalletDriveSupported,
  pickColdWalletDirectory,
  readColdWalletFromDrive,
  verifyColdWalletFile,
  type ColdDirectoryHandle,
  type ColdWalletFile,
  type ColdWalletManifest,
} from './coldWalletDrive';
import { deriveAddressFromMnemonic } from '../../services/wallet';

// Generated per run so no real-looking recovery phrase lives in the repo.
const PHRASE = generateMnemonic(256);
const CIPHER = 'riverstone19';

interface FakeDrive {
  dir: ColdDirectoryHandle;
  files: Map<string, string>;
}

/** In-memory stand-in for the folder the person picked on a removable drive. */
function fakeDrive(name = 'SanDisk USB'): FakeDrive {
  const files = new Map<string, string>();
  const dir = {
    kind: 'directory',
    name,
    async getFileHandle(fileName: string, options?: { create?: boolean }) {
      if (!files.has(fileName)) {
        if (!options?.create) throw new DOMException('The file was not found.', 'NotFoundError');
        files.set(fileName, '');
      }
      return {
        kind: 'file',
        name: fileName,
        async getFile() {
          return { text: async () => files.get(fileName) ?? '' } as unknown as File;
        },
        async createWritable() {
          let buffer = '';
          return {
            async write(data: string) {
              buffer += data;
            },
            async close() {
              files.set(fileName, buffer);
            },
          };
        },
      };
    },
    async removeEntry(fileName: string) {
      files.delete(fileName);
    },
  };
  return { dir: dir as unknown as ColdDirectoryHandle, files };
}

describe('coldWalletFileName', () => {
  it('keeps only the tail of the address and ends in .json', () => {
    expect(coldWalletFileName('mall1abcdefghijklmnopqrstuvwxyz'))
      .toBe('mallchain-cold-wallet-ghijklmnopqrstuvwxyz.json');
  });

  it('never produces path separators from an odd address', () => {
    expect(coldWalletFileName('../../etc/passwd')).toMatch(/^mallchain-cold-wallet-[a-z0-9]+\.json$/);
  });
});

describe('cold-wallet drive support and picking', () => {
  const pickerWindow = window as unknown as { showDirectoryPicker?: unknown };
  const originalPicker = pickerWindow.showDirectoryPicker;

  afterEach(() => {
    if (originalPicker === undefined) delete pickerWindow.showDirectoryPicker;
    else pickerWindow.showDirectoryPicker = originalPicker;
  });

  it('reports unsupported when the browser has no directory picker', () => {
    delete pickerWindow.showDirectoryPicker;
    expect(isColdWalletDriveSupported()).toBe(false);
  });

  it('reports supported when the picker exists', () => {
    pickerWindow.showDirectoryPicker = async () => fakeDrive().dir;
    expect(isColdWalletDriveSupported()).toBe(true);
  });

  it('turns a cancelled picker into ColdPickerCancelled', async () => {
    pickerWindow.showDirectoryPicker = async () => {
      throw new DOMException('The user aborted a request.', 'AbortError');
    };
    await expect(pickColdWalletDirectory()).rejects.toBeInstanceOf(ColdPickerCancelled);
  });

  it('says what is missing instead of failing silently', async () => {
    delete pickerWindow.showDirectoryPicker;
    await expect(pickColdWalletDirectory()).rejects.toThrow(/Chrome or Edge on desktop/);
  });
});

describe('cold-wallet file on the drive', () => {
  let info: Awaited<ReturnType<typeof deriveAddressFromMnemonic>>;
  let drive: FakeDrive;
  let fileName: string;
  let file: ColdWalletFile;

  beforeAll(async () => {
    info = await deriveAddressFromMnemonic(PHRASE);
    drive = fakeDrive();
    const created = await createColdWalletOnDrive(drive.dir, {
      mnemonic: PHRASE,
      cipher: CIPHER,
      deviceLabel: 'SanDisk USB',
    });
    if (!created.ok) throw new Error(`fixture creation failed: ${created.error}`);
    fileName = created.fileName;
    file = created.file;
  });

  function cloneFile(): ColdWalletFile {
    return JSON.parse(JSON.stringify(file)) as ColdWalletFile;
  }

  it('writes one signed file named for the wallet address', async () => {
    expect(drive.files.size).toBe(1);
    expect([...drive.files.keys()]).toEqual([fileName]);
    expect(fileName).toBe(coldWalletFileName(info.address));
  });

  it('binds the manifest to the wallet that signed it', () => {
    expect(file.manifest).toMatchObject({
      format: 'mallchain-cold-wallet',
      version: 1,
      address: info.address,
      publicKey: info.publicKey,
      derivationPath: info.derivationPath,
      index: 0,
      deviceLabel: 'SanDisk USB',
    });
    expect(file.signature).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it('verifies the copy on the drive for the expected address', () => {
    const parsed = JSON.parse(drive.files.get(fileName)!) as unknown;
    expect(verifyColdWalletFile(parsed, info.address).ok).toBe(true);
  });

  it('never writes the phrase in the clear', () => {
    expect(drive.files.get(fileName)).not.toContain(PHRASE);
  });

  it('refuses to save a phrase that does not own the expected address', async () => {
    const other = fakeDrive();
    const result = await createColdWalletOnDrive(other.dir, {
      mnemonic: PHRASE,
      cipher: CIPHER,
      address: 'mall1someoneelse',
    });
    expect(result.ok).toBe(false);
    expect(other.files.size).toBe(0);
  });

  it('deletes the copy when the drive does not give it back intact', async () => {
    let removed = false;
    const broken = {
      kind: 'directory',
      name: 'Corrupt drive',
      async getFileHandle() {
        return {
          kind: 'file',
          name: 'cold.json',
          async getFile() {
            return { text: async () => '{ not json' } as unknown as File;
          },
          async createWritable() {
            return { async write() {}, async close() {} };
          },
        };
      },
      async removeEntry() {
        removed = true;
      },
    } as unknown as ColdDirectoryHandle;

    const result = await createColdWalletOnDrive(broken, { mnemonic: PHRASE, cipher: CIPHER });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/did not verify/);
    expect(removed).toBe(true);
  });

  it('rejects a manifest edited after signing', () => {
    const tampered = cloneFile();
    tampered.manifest.deviceLabel = 'SOMEONE ELSE’S DRIVE';
    const result = verifyColdWalletFile(tampered, info.address);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/signature does not match/);
  });

  it('rejects an encrypted phrase edited after signing', () => {
    const tampered = cloneFile();
    tampered.envelope.cipherB64 = 'AAAA';
    const result = verifyColdWalletFile(tampered, info.address);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/signature does not match/);
  });

  it('rejects a manifest of the wrong shape', () => {
    const tampered = cloneFile();
    (tampered.manifest as unknown as { version: number }).version = 2;
    expect(verifyColdWalletFile(tampered).ok).toBe(false);
  });

  it('rejects a file with no signature', () => {
    const tampered = cloneFile();
    tampered.signature = '';
    const result = verifyColdWalletFile(tampered, info.address);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/no wallet signature/);
  });

  it('rejects a drive holding a different wallet', () => {
    const result = verifyColdWalletFile(file, 'mall1differentwallet');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/different wallet/);
  });

  it('rejects a value that is not a cold-wallet file', () => {
    expect(verifyColdWalletFile({ hello: 'world' }).ok).toBe(false);
    expect(verifyColdWalletFile(null).ok).toBe(false);
  });

  it('reads the verified file back from the drive', async () => {
    const result = await readColdWalletFromDrive(drive.dir, fileName, info.address);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.address).toBe(info.address);
  });

  it('says so when the expected file is not on the chosen drive', async () => {
    const result = await readColdWalletFromDrive(drive.dir, 'missing.json', info.address);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/not on this drive/);
  });

  it('opens the envelope with the wallet cipher', async () => {
    const result = await decryptColdWalletEnvelope(file.manifest, file.envelope, CIPHER);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.mnemonic).toBe(PHRASE);
  });

  it('refuses the wrong cipher', async () => {
    const result = await decryptColdWalletEnvelope(file.manifest, file.envelope, 'not-the-cipher');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/does not open/);
  });

  it('rejects an empty cipher without touching the envelope', async () => {
    expect((await decryptColdWalletEnvelope(file.manifest, file.envelope, '')).ok).toBe(false);
  });

  it('refuses a phrase that derives a different wallet than the manifest names', async () => {
    // Same phrase, different account index: the derived address changes, so the
    // decrypted key cannot belong to the address the signature was made for.
    const impostor: ColdWalletManifest = { ...file.manifest, index: 1 };
    const result = await decryptColdWalletEnvelope(impostor, file.envelope, CIPHER);
    expect(result.ok).toBe(false);
  });
});
