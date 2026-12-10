/**
 * Device-backed cold storage for a Mallchain wallet.
 *
 * A cold wallet is a JSON file written to a removable drive the person selects
 * themselves. The file carries two things:
 *
 *   1. a manifest of the wallet (address, compressed secp256k1 public key,
 *      HD path, creation time, device label) plus a secp256k1 signature over
 *      sha256(canonical({ manifest, envelope })) made with the wallet's own
 *      private key — proof the file was authored by the key it claims; and
 *   2. the recovery phrase, AES-GCM encrypted under the wallet cipher.
 *
 * Because the phrase is never left on this machine when a wallet is marked
 * cold, unplugging the drive takes the wallet with it: without the file there
 * is no signing key, and without the cipher the file is opaque. The 24-word
 * phrase the person already wrote down at creation is the recovery path if the
 * drive is lost.
 *
 * Browser reality (handled honestly, not hidden): this uses the File System
 * Access API, which only Chromium desktop browsers implement, and it cannot see
 * a passive unplug. Attaching therefore means "pick the drive and let us read
 * the signed file again"; detaching means "drop the in-memory phrase now", and
 * a reload/close does the same.
 */
import { ExtendedSecp256k1Signature, Secp256k1, sha256 } from '@cosmjs/crypto';
import { fromBase64, fromHex, toBase64 } from '@cosmjs/encoding';
import { deriveAddressFromMnemonic, derivePrivateKeyFromMnemonic } from '../../services/wallet';
import { decryptMnemonic, encryptMnemonic, type VaultEntry } from './walletCrypto';

export interface ColdWalletManifest {
  format: 'mallchain-cold-wallet';
  version: 1;
  address: string;
  publicKey: string;
  derivationPath: string;
  index: number;
  createdAt: number;
  deviceLabel: string;
}

export interface ColdWalletEnvelope {
  saltB64: string;
  ivB64: string;
  cipherB64: string;
}

export interface ColdWalletFile {
  manifest: ColdWalletManifest;
  envelope: ColdWalletEnvelope;
  /** base64 of a 65-byte fixed-length secp256k1 signature. */
  signature: string;
}

export type ColdResult<T> = ({ ok: true } & T) | { ok: false; error: string };

/* ---------------- minimal File System Access typings ---------------- */

interface WritableFileStream {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

interface ColdFileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<WritableFileStream>;
}

export interface ColdDirectoryHandle {
  kind: 'directory';
  name: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<ColdFileHandle>;
  removeEntry?(name: string): Promise<void>;
}

type DirectoryPicker = (options?: {
  id?: string;
  mode?: 'read' | 'readwrite';
}) => Promise<ColdDirectoryHandle>;

function directoryPicker(): DirectoryPicker | null {
  const picker = (window as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
  return typeof picker === 'function' ? picker : null;
}

/** Chromium desktop only — everything else must keep the local/keyfile paths. */
export function isColdWalletDriveSupported(): boolean {
  return typeof window !== 'undefined' && !!directoryPicker();
}

export function coldWalletFileName(address: string): string {
  const safe = address.replace(/[^a-z0-9]/gi, '').slice(-20) || 'wallet';
  return `mallchain-cold-wallet-${safe}.json`;
}

/**
 * Ask the person to choose the drive/folder. Must be called directly from a
 * click handler: the browser ties this prompt to user activation.
 */
export async function pickColdWalletDirectory(mode: 'read' | 'readwrite' = 'readwrite'): Promise<ColdDirectoryHandle> {
  const picker = directoryPicker();
  if (!picker) {
    throw new Error('This browser cannot access a removable drive. Cold storage needs Chrome or Edge on desktop.');
  }
  try {
    return await picker({ id: 'mallchain-cold-wallet', mode });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ColdPickerCancelled();
    }
    throw error;
  }
}

/** Marker so callers can treat a cancelled picker as "nothing happened". */
export class ColdPickerCancelled extends Error {
  constructor() {
    super('No drive was selected.');
    this.name = 'ColdPickerCancelled';
  }
}

/* ---------------- canonical JSON + signing ---------------- */

/** Deterministic JSON so the signature survives a prettified rewrite. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`;
}

function signingDigest(manifest: ColdWalletManifest, envelope: ColdWalletEnvelope): Uint8Array {
  return sha256(new TextEncoder().encode(canonicalJson({ manifest, envelope })));
}

function signFile(manifest: ColdWalletManifest, envelope: ColdWalletEnvelope, privateKeyHex: string): string {
  const signature = Secp256k1.createSignature(signingDigest(manifest, envelope), fromHex(privateKeyHex));
  return toBase64(signature.toFixedLength());
}

function isValidManifest(value: unknown): value is ColdWalletManifest {
  if (!value || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  return m.format === 'mallchain-cold-wallet'
    && m.version === 1
    && typeof m.address === 'string' && m.address.length > 0
    && typeof m.publicKey === 'string' && /^[0-9a-f]+$/i.test(m.publicKey)
    && typeof m.derivationPath === 'string'
    && typeof m.index === 'number'
    && typeof m.createdAt === 'number'
    && typeof m.deviceLabel === 'string';
}

function isValidEnvelope(value: unknown): value is ColdWalletEnvelope {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return typeof e.saltB64 === 'string' && !!e.saltB64
    && typeof e.ivB64 === 'string' && !!e.ivB64
    && typeof e.cipherB64 === 'string' && !!e.cipherB64;
}

/* ---------------- write ---------------- */

export interface CreateColdWalletParams {
  mnemonic: string;
  cipher: string;
  /** Expected address; when supplied the derived address must match it. */
  address?: string;
  index?: number;
  deviceLabel?: string;
}

/**
 * Derive the wallet key, build the signed manifest + encrypted envelope, write
 * it to the chosen drive, then read it back and verify the signature before
 * reporting success. A file that cannot be verified on read-back is deleted.
 */
export async function createColdWalletOnDrive(
  dir: ColdDirectoryHandle,
  params: CreateColdWalletParams,
): Promise<ColdResult<{ fileName: string; file: ColdWalletFile }>> {
  const index = params.index ?? 0;
  try {
    const info = await deriveAddressFromMnemonic(params.mnemonic, index);
    if (params.address && params.address !== info.address) {
      return { ok: false, error: 'That phrase does not match the wallet being saved to the drive.' };
    }
    const privateKeyHex = await derivePrivateKeyFromMnemonic(params.mnemonic, index);
    const encrypted = await encryptMnemonic(params.mnemonic.trim(), params.cipher);
    const manifest: ColdWalletManifest = {
      format: 'mallchain-cold-wallet',
      version: 1,
      address: info.address,
      publicKey: info.publicKey,
      derivationPath: info.derivationPath,
      index,
      createdAt: Date.now(),
      deviceLabel: params.deviceLabel || dir.name || 'Removable drive',
    };
    const envelope: ColdWalletEnvelope = {
      saltB64: encrypted.saltB64,
      ivB64: encrypted.ivB64,
      cipherB64: encrypted.cipherB64,
    };
    const file: ColdWalletFile = {
      manifest,
      envelope,
      signature: signFile(manifest, envelope, privateKeyHex),
    };
    const fileName = coldWalletFileName(manifest.address);
    const handle = await dir.getFileHandle(fileName, { create: true });
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(file, null, 2));
    await writable.close();

    // Prove the bytes on the drive are the bytes we meant to write. A drive
    // that silently corrupts (or a browser that wrote somewhere else) must not
    // be reported as a cold wallet.
    const readBack = await handle.getFile();
    let recreated: ColdResult<{ manifest: ColdWalletManifest; envelope: ColdWalletEnvelope }>;
    try {
      recreated = verifyColdWalletFile(JSON.parse(await readBack.text()), manifest.address);
    } catch {
      recreated = { ok: false, error: 'the drive copy could not be parsed' };
    }
    if (!recreated.ok) {
      await removeColdWalletFile(dir, fileName);
      return { ok: false, error: `The drive copy did not verify after writing (${recreated.error}). Nothing was removed from this device.` };
    }
    return { ok: true, fileName, file };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'The drive copy could not be written.',
    };
  }
}

export async function removeColdWalletFile(dir: ColdDirectoryHandle, fileName: string): Promise<void> {
  try {
    await dir.removeEntry?.(fileName);
  } catch {
    // Best effort: a leftover file cannot unlock anything without the cipher,
    // and the caller has already failed the operation it belongs to.
  }
}

/* ---------------- read + verify ---------------- */

/**
 * Verify a parsed cold-wallet file: shape, then the secp256k1 signature over
 * the canonical manifest+envelope. When `expectedAddress` is given the manifest
 * must name that address — this is how an attach is bound to the account.
 */
export function verifyColdWalletFile(
  parsed: unknown,
  expectedAddress?: string,
): ColdResult<{ manifest: ColdWalletManifest; envelope: ColdWalletEnvelope }> {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'this file is not a Mallchain cold-wallet backup' };
  }
  const file = parsed as Partial<ColdWalletFile>;
  if (!isValidManifest(file.manifest)) {
    return { ok: false, error: 'the manifest is missing or has been altered' };
  }
  if (!isValidEnvelope(file.envelope)) {
    return { ok: false, error: 'the encrypted phrase is missing or has been altered' };
  }
  if (typeof file.signature !== 'string' || !file.signature) {
    return { ok: false, error: 'the file carries no wallet signature' };
  }
  if (expectedAddress && file.manifest.address !== expectedAddress) {
    return { ok: false, error: `this drive holds a different wallet (${file.manifest.address.slice(0, 10)}…), not the one being unlocked` };
  }
  try {
    const signature = ExtendedSecp256k1Signature.fromFixedLength(fromBase64(file.signature));
    const digest = signingDigest(file.manifest, file.envelope);
    const valid = Secp256k1.verifySignature(signature, digest, fromHex(file.manifest.publicKey));
    if (!valid) {
      return { ok: false, error: 'the wallet signature does not match the manifest — the file was modified' };
    }
  } catch {
    return { ok: false, error: 'the wallet signature could not be read' };
  }
  return { ok: true, manifest: file.manifest, envelope: file.envelope };
}

export async function readColdWalletFromDrive(
  dir: ColdDirectoryHandle,
  fileName: string,
  expectedAddress?: string,
): Promise<ColdResult<{ manifest: ColdWalletManifest; envelope: ColdWalletEnvelope }>> {
  let handle: ColdFileHandle;
  try {
    handle = await dir.getFileHandle(fileName);
  } catch {
    return { ok: false, error: 'the cold-wallet file is not on this drive. Is it the drive you set up?' };
  }
  let parsed: unknown;
  try {
    const file = await handle.getFile();
    parsed = JSON.parse(await file.text());
  } catch {
    return { ok: false, error: 'the cold-wallet file could not be read from this drive' };
  }
  return verifyColdWalletFile(parsed, expectedAddress);
}

/**
 * Decrypt the envelope with the wallet cipher and prove it really holds the
 * expected wallet: the derived address must match the signed manifest. The
 * signature has already been checked by the caller.
 */
export async function decryptColdWalletEnvelope(
  manifest: ColdWalletManifest,
  envelope: ColdWalletEnvelope,
  cipher: string,
): Promise<ColdResult<{ mnemonic: string }>> {
  if (!cipher) return { ok: false, error: 'Enter the cipher that protects this wallet.' };
  try {
    const entry: VaultEntry = {
      address: manifest.address,
      saltB64: envelope.saltB64,
      ivB64: envelope.ivB64,
      cipherB64: envelope.cipherB64,
      savedAt: manifest.createdAt,
    };
    const mnemonic = await decryptMnemonic(entry, cipher);
    const info = await deriveAddressFromMnemonic(mnemonic.trim(), manifest.index);
    if (info.address !== manifest.address) {
      return { ok: false, error: 'The phrase on this drive does not belong to the signed wallet address.' };
    }
    return { ok: true, mnemonic: mnemonic.trim() };
  } catch {
    // AES-GCM cannot distinguish a wrong cipher from tampering, and both mean
    // "do not open" — say so without blaming the person for a hardware fault.
    return { ok: false, error: 'That cipher does not open the copy on this drive — or the file has been altered.' };
  }
}
