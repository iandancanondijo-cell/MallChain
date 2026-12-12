const mongoose = require('mongoose');
const Schema = mongoose.Schema;

/**
 * One enrolled passkey per row.
 *
 * This is the whole of what the server learns about a biometric sign-in: the
 * authenticator's credential id, its **public** key, and a signature counter.
 * The fingerprint/face template never leaves the device's secure element, and
 * neither the browser nor this server can read it — WebAuthn hands the site a
 * signature over a server-issued challenge, and a public key is all that is
 * needed to check it. Storing the credential id alone is not enough (it is
 * not a secret), and storing anything biometric would be both impossible and
 * a liability.
 */
const WebAuthnCredentialSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  // base64url encoding of the raw credential id — the browser hands this back
  // on every assertion, so it is the lookup key.
  credentialId: { type: String, required: true, unique: true },
  // base64url COSE public key (ES256/RS256/etc. as chosen by the
  // authenticator). Public by definition; still never returned to a client.
  publicKey: { type: String, required: true },
  counter: { type: Number, default: 0 },
  transports: { type: [String], default: [] },
  // 'singleDevice' | 'multiDevice' — a synced passkey (iCloud Keychain,
  // Google Password Manager) can sign in on a new device; a device-bound one
  // cannot. Surfaced so the UI can say which the person actually enrolled.
  deviceType: { type: String, default: null },
  backedUp: { type: Boolean, default: false },
  label: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
  lastUsedAt: { type: Date, default: null },
});

WebAuthnCredentialSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.models.WebAuthnCredential
  || mongoose.model('WebAuthnCredential', WebAuthnCredentialSchema);
