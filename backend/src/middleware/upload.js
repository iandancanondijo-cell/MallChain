const fs = require('fs');
const path = require('path');
const multer = require('multer');

// KYC files are validated from their bytes before they are written. Keeping
// this directory overridable also lets the focused upload tests use an isolated
// temporary directory instead of touching a developer's real uploads.
const KYC_UPLOAD_DIR = process.env.KYC_UPLOAD_DIR
  ? path.resolve(process.env.KYC_UPLOAD_DIR)
  : path.join(__dirname, '..', '..', 'uploads', 'kyc');
fs.mkdirSync(KYC_UPLOAD_DIR, { recursive: true });

const AML_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'aml');
fs.mkdirSync(AML_UPLOAD_DIR, { recursive: true });

function sanitizeFilename(name) {
  return String(name || 'document').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
}

const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'application/pdf'];
const KYC_MAX_BYTES = 10 * 1024 * 1024;
const KYC_ALLOWED_MIME_TYPES = ALLOWED_MIME_TYPES;

// Memory storage is intentional for KYC: the controller must inspect the
// actual PNG/JPEG/PDF signature before anything reaches disk. The previous
// diskStorage configuration left req.file.buffer empty, so every byte-level
// check was silently skipped. AML/EDU/badge/proof uploads below are unrelated
// and keep their existing storage behavior.
const uploadKycDocument = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: KYC_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!KYC_ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error('Only PNG, JPG, or PDF files are accepted'));
    }
    cb(null, true);
  },
});

// Withdrawal-AML supporting documents (source-of-funds evidence) — same
// settings and `${userId}-...` filename/ownership convention as
// uploadKycDocument, kept in a separate directory since it's a distinct
// document category reviewed through a separate admin flow.
const amlStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, AML_UPLOAD_DIR),
  filename: (req, file, cb) => {
    const userId = req.user?.id || req.user?._id || 'unknown';
    cb(null, `${userId}-${Date.now()}-${sanitizeFilename(file.originalname)}`);
  },
});

const uploadAmlDocument = multer({
  storage: amlStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error('Only PNG, JPG, or PDF files are accepted'));
    }
    cb(null, true);
  },
});

// EDU: educational resources users post for others to download (guides,
// slides, short explainer videos). Broader than KYC/AML's scan-only
// allowlist since real course material comes in more formats, but still a
// closed allowlist by real MIME type (via multer's fileFilter, which reads
// the browser/client-declared Content-Type — not a substitute for
// content-sniffing if this content is ever rendered inline rather than
// only offered as a download).
const EDU_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'edu');
fs.mkdirSync(EDU_UPLOAD_DIR, { recursive: true });

const EDU_ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'text/plain',
  'text/markdown',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'application/vnd.openxmlformats-officedocument.presentationml.presentation', // .pptx
  'video/mp4',
];

const eduStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, EDU_UPLOAD_DIR),
  filename: (req, file, cb) => {
    const userId = req.user?.id || req.user?._id || 'unknown';
    cb(null, `${userId}-${Date.now()}-${sanitizeFilename(file.originalname)}`);
  },
});

const uploadEduResource = multer({
  storage: eduStorage,
  limits: { fileSize: 50 * 1024 * 1024 }, // higher than KYC/AML's 10MB — this allowlist includes short video
  fileFilter: (_req, file, cb) => {
    if (!EDU_ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error('Unsupported file type. Accepted: PDF, JPG, PNG, TXT, Markdown, DOCX, PPTX, MP4.'));
    }
    cb(null, true);
  },
});

const BADGE_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'badges');
fs.mkdirSync(BADGE_UPLOAD_DIR, { recursive: true });

const BADGE_ALLOWED_MIME_TYPES = ['image/png', 'image/svg+xml'];

const badgeStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, BADGE_UPLOAD_DIR),
  filename: (_req, file, cb) => {
    cb(null, `badge-${Date.now()}-${sanitizeFilename(file.originalname)}`);
  },
});

const uploadBadgeImage = multer({
  storage: badgeStorage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!BADGE_ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error('Only PNG or SVG files are accepted for badge images'));
    }
    cb(null, true);
  },
});

// Mining task proofs (user-side screenshot of activity on the external
// platform) and admin review proofs (admin-side screenshot of their
// decision). Stored together under /uploads/proofs/ because they share
// the same ownership convention (`${userId}-${ts}-${filename}`) and
// the same hard allowlist, but kept off KYC/AML directories so a future
// retention-policy sweep can target one without touching the others.
const PROOFS_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'proofs');
fs.mkdirSync(PROOFS_UPLOAD_DIR, { recursive: true });

const PROOFS_ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png'];

const proofsStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, PROOFS_UPLOAD_DIR),
  filename: (req, file, cb) => {
    // req.user is the cached JSON object (see kycController.js's note) —
    // fall through to the same id-shapes authCache hands back.
    const userId = req.user?.id || req.user?._id || req.user?.userId || 'unknown';
    cb(null, `${userId}-${Date.now()}-${sanitizeFilename(file.originalname)}`);
  },
});

const uploadProof = multer({
  storage: proofsStorage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!PROOFS_ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      return cb(new Error('Only PNG or JPG files are accepted for activity proofs'));
    }
    cb(null, true);
  },
});

module.exports = {
  uploadKycDocument, KYC_UPLOAD_DIR, KYC_MAX_BYTES, KYC_ALLOWED_MIME_TYPES,
  uploadAmlDocument, AML_UPLOAD_DIR,
  uploadEduResource, EDU_UPLOAD_DIR,
  uploadBadgeImage, BADGE_UPLOAD_DIR,
  uploadProof, PROOFS_UPLOAD_DIR,
};
