/**
 * Task 8.6: Input Validation Middleware for Critical Routes
 * 
 * Comprehensive input validation and sanitization middleware to prevent:
 * - NoSQL injection attacks
 * - XSS attacks
 * - Invalid data types
 * - Oversized payloads
 * 
 * Validates:
 * - /api/auth routes (username, password, email)
 * - /api/tx routes (transaction parameters)
 * - /api/market routes (market data)
 * 
 * Integration with Express:
 * - validateInput(schema): Validates req.body against Joi schema
 * - validateQuery(schema): Validates req.query parameters
 * - preventNoSQLInjection: Checks for MongoDB operators ($ne, $gt, etc.)
 * - sanitizeInputs: Removes HTML tags from string inputs
 * - limitPayloadSize: Rejects oversized requests (prevents memory exhaustion)
 * 
 * Middleware stack example (from auth.js):
 * POST /register → limitPayloadSize → preventNoSQLInjection → sanitizeInputs → validateInput → controller
 * Each middleware progressively hardens the request before reaching application logic
 */

const Joi = require('joi');
const sanitizeHtml = require('sanitize-html');
const { normalizePhone } = require('../utils/phone');

function emailOptions() {
  if (process.env.TEST_MODE === 'true') {
    return { tlds: false };
  }
  return undefined;
}

// DOMPurify was the first choice here, but it needs a real DOM (via jsdom)
// to operate against, and jsdom's html-encoding-sniffer -> @exodus/bytes
// dependency ships ESM-only syntax Jest's default CJS transform can't
// parse — and the lighter linkedom-as-DOM alternative silently no-ops
// (verified live: DOMPurify against a linkedom window let a <script> tag
// straight through untouched, which is worse than no sanitizer at all).
// sanitize-html needs no DOM, is pure-JS, and produces identical output to
// the working jsdom+DOMPurify combination for every case tested.
const SANITIZE_HTML_OPTS = { allowedTags: [], allowedAttributes: {} };

// Optional phone, captured at signup when offered. This field existed on the
// October snapshot side of the 2026-11-11 history merge and was dropped along
// with it: with stripUnknown:true an undeclared `phone` is silently deleted,
// so every registration lost the number and the SMS/WhatsApp channels had
// nowhere to send (utils/phone.js itself survived with no non-test caller).
const phoneField = Joi.string()
  .trim()
  .max(20)
  .custom((value, helpers) => {
    const normalized = normalizePhone(value);
    if (!normalized) return helpers.error('phone.invalid');
    return normalized;
  })
  .optional()
  .messages({
    'phone.invalid': 'Invalid phone number — use international format, e.g. +254712345678',
  });

/**
 * Task 8.6: Auth validation schemas
 * Define acceptable formats for authentication data
 * Joi handles type coercion and normalization (e.g., email.lowercase())
 */
const authSchemas = {
  // Registration with email
  register: Joi.object({
    email: Joi.string()
      .email(emailOptions())
      .lowercase()
      .trim()
      .max(255)
      .required()
      .messages({
        'string.email': 'Invalid email format',
        'string.max': 'Email exceeds maximum length',
      }),
    password: Joi.string()
      .min(8)
      .max(128)
      // Require at least one uppercase letter (security requirement)
      .pattern(/[A-Z]/)
      // Require at least one lowercase letter (security requirement)
      .pattern(/[a-z]/)
      // Require at least one digit (security requirement)
      .pattern(/[0-9]/)
      .required()
      .messages({
        'string.min': 'Password must be at least 8 characters',
        'string.pattern.base': 'Password must contain uppercase, lowercase, and numbers',
      }),
    // Referral code carried in from a shared invite link. Without this field in
    // the schema stripUnknown:true silently deletes it and no referrer is ever
    // credited. What it does at signup is *attribution* only
    // (authController.recordReferralAttribution); the code itself and the
    // commission are a wallet-link event — authController.activateReferralCode.
    // allow('') because the signup form always sends the field — an optional
    // referral left blank arrives as "" and Joi's default string.empty rule
    // rejected the WHOLE register request with "referral code is not allowed
    // to be empty" (confirmed live 2026-11-02; blocked every no-referral
    // signup). The controller's `if (referralCodeInput)` guard already treats
    // '' as "no referral", so an empty value is harmless downstream.
    referralCode: Joi.string().trim().allow('').max(64).optional(),
    phone: phoneField,
  }),
  
  // Registration with username
  registerUsername: Joi.object({
    username: Joi.string()
      .lowercase()
      .trim()
      // Only allow lowercase letters, digits, underscore
      // Prevents confusing usernames like "I1l" (I, one, lowercase L)
      .pattern(/^[a-z0-9_]{3,32}$/)
      .required()
      .messages({
        'string.pattern.base': 'Username must be 3-32 chars using lowercase letters, numbers, or underscores',
      }),
    password: Joi.string()
      .min(8)
      .max(128)
      .pattern(/[A-Z]/)
      .pattern(/[a-z]/)
      .pattern(/[0-9]/)
      .required()
      .messages({
        'string.min': 'Password must be at least 8 characters',
        'string.pattern.base': 'Password must contain uppercase, lowercase, and numbers',
      }),
    referralCode: Joi.string().trim().optional(),
    phone: phoneField,
  }),

  // Login with email
  login: Joi.object({
    email: Joi.string()
      .email(emailOptions())
      .lowercase()
      .trim()
      .max(255)
      .required(),
    password: Joi.string()
      .min(1)
      .max(256)
      .required(),
  }),

  // Login with username
  loginUsername: Joi.object({
    username: Joi.string()
      .lowercase()
      .trim()
      .max(32)
      .required(),
    password: Joi.string()
      .min(1)
      .max(256)
      .required(),
  }),

  // Link wallet: requires a signed ADR-036 payload proving address custody.
  // timestamp is an integer ms unix timestamp; pubKey/signature are base64.
  linkWallet: Joi.object({
    address: Joi.string()
      .trim()
      .pattern(/^mall1[a-z0-9]{38,58}$/)
      .required()
      .messages({
        'string.pattern.base': 'Invalid wallet address format',
      }),
    timestamp: Joi.number()
      .integer()
      .positive()
      .required(),
    pubKey: Joi.string()
      .trim()
      .base64()
      .max(1024)
      .required(),
    signature: Joi.string()
      .trim()
      .base64()
      .max(2048)
      .required(),
  }),

  // me route has no body, but declare a schema so validateInput can reject
  // any unexpected fields an attacker tries to POST/GET with.
  me: Joi.object({}).unknown(false),

  // Forgot password: request a reset code by email. The controller answers a
  // generic message whether or not the address exists (no account enumeration),
  // so the only thing validated here is that the input is a plausible address.
  forgotPassword: Joi.object({
    email: Joi.string()
      .email(emailOptions())
      .lowercase()
      .trim()
      .max(255)
      .required(),
  }),

  // Reset password: the code emailed by forgot-password plus the new password.
  // The password rules match register exactly, so an account cannot be reset
  // into a weaker password than it could have been created with.
  resetPassword: Joi.object({
    email: Joi.string()
      .email(emailOptions())
      .lowercase()
      .trim()
      .max(255)
      .required(),
    code: Joi.string()
      .trim()
      .pattern(/^\d{6}$/)
      .required()
      .messages({ 'string.pattern.base': 'Enter the 6-digit code from your email' }),
    newPassword: Joi.string()
      .min(8)
      .max(128)
      .pattern(/[A-Z]/)
      .pattern(/[a-z]/)
      .pattern(/[0-9]/)
      .required()
      .messages({
        'string.min': 'Password must be at least 8 characters',
        'string.pattern.base': 'Password must contain uppercase, lowercase, and numbers',
      }),
  }),
};

/**
 * Task 8.6: Transaction validation schemas
 * Validate blockchain transaction parameters before processing
 */
const txSchemas = {
  // Send transaction (user initiates send to another address)
  send: Joi.object({
    to: Joi.string()
      // Mallchain addresses: mall1<38-58 hex chars>
      // This pattern prevents sending to invalid addresses
      .pattern(/^mall1[a-z0-9]{38,58}$/)
      .required()
      .messages({
        'string.pattern.base': 'Invalid recipient address format',
      }),
    amount: Joi.number()
      .positive()        // Prevent negative or zero amounts
      .max(1e15)         // Cap at 10^15 (prevents integer overflow in blockchain)
      .required()
      .messages({
        'number.positive': 'Amount must be positive',
      }),
    memo: Joi.string()
      .max(256)          // Limit memo size to reduce transaction size
      .optional()
      .messages({
        'string.max': 'Memo exceeds maximum length',
      }),
    txBytes: Joi.string()
      .max(10000)        // Signed transaction bytes limit
      .optional(),
  }),

  // Transfer transaction (system-initiated transfer)
  transfer: Joi.object({
    from: Joi.string()
      .pattern(/^mall1[a-z0-9]{38,58}$/)
      .required(),
    to: Joi.string()
      .pattern(/^mall1[a-z0-9]{38,58}$/)
      .required(),
    amount: Joi.number()
      .positive()
      .max(1e15)
      .required(),
    memo: Joi.string()
      .max(256)
      .optional(),
  }),
};

/**
 * Task 8.6: Market validation schemas
 * Validate marketplace listing parameters
 */
const marketSchemas = {
  createListing: Joi.object({
    itemId: Joi.string()
      .alphanum()        // Only letters and digits, prevents injection
      .max(64)
      .required()
      .messages({
        'string.alphanum': 'Item ID must contain only alphanumeric characters',
      }),
    price: Joi.number()
      .positive()
      .max(1e15)
      .required(),
    quantity: Joi.number()
      .positive()
      .integer()
      .max(1000000)      // Prevent listing excessive quantities
      .required(),
    description: Joi.string()
      .max(1000)         // Limit description to prevent storage bloat
      .optional(),
  }),

  updateListing: Joi.object({
    listingId: Joi.string()
      .alphanum()
      .max(64)
      .required(),
    price: Joi.number()
      .positive()
      .max(1e15)
      .optional(),
    quantity: Joi.number()
      .positive()
      .integer()
      .max(1000000)
      .optional(),
  }),
};

/**
 * Task 8.6: Generic validation middleware factory
 * 
 * Returns Express middleware that validates request body against Joi schema
 * If validation fails, returns 400 error with detailed validation errors
 * If validation succeeds, stores validated/sanitized body in req.validatedBody
 */
function validateInput(schema, options = {}) {
  // Joi schemas with `.external()` rules must be validated with
  // validateAsync (it returns a Promise that the rule's async work can run
  // inside); passing such a schema to `validate()` throws
  // "Schema with external rules must use validateAsync()" and turns the
  // request into a generic 500. Always go through validateAsync so the
  // sync-only and async-rule paths share one code path.
  const validate = (body) =>
    schema.validateAsync(body, {
      abortEarly: false,     // Report all errors, not just first one
      stripUnknown: true,    // Remove unexpected fields (security)
      convert: true,         // Type coercion (e.g., "123" → 123)
      ...options,
    });

  return async (req, res, next) => {
    let value;
    try {
      value = await validate(req.body);
    } catch (err) {
      // Joi validateAsync rejects with the same `error` object validate()
      // would have produced; normalise it back into the documented 400
      // response shape so callers don't see a difference between sync and
      // async rule failures.
      const joiError = err && err.isJoi ? err : null;
      if (joiError) {
        const details = joiError.details.map((detail) => ({
          field: detail.path.join('.'),
          message: detail.message,
        }));
        return res.status(400).json({
          ok: false,
          error: 'validation_failed',
          code: 400,
          details,
        });
      }
      return next(err);
    }

    // Store validated and sanitized body for route handler
    // This replaces req.body with schema-normalized version
    req.validatedBody = value;
    next();
  };
}

/**
 * Query parameter validation
 * Similar to validateInput but for URL query parameters (req.query)
 */
function validateQuery(schema, options = {}) {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.query, {
      abortEarly: false,
      stripUnknown: true,
      convert: true,
      ...options,
    });

    if (error) {
      const details = error.details.map((detail) => ({
        field: detail.path.join('.'),
        message: detail.message,
      }));

      return res.status(400).json({
        ok: false,
        error: 'validation_failed',
        code: 400,
        details,
      });
    }

    req.validatedQuery = value;
    next();
  };
}

/**
 * Task 8.6: NoSQL injection prevention
 * 
 * Detects common NoSQL injection patterns in request body:
 * - MongoDB operators: $ne, $gt, $where, etc.
 * - Malicious objects: { $where: "..." }
 * - Eval-like patterns: eval(), function declarations
 * 
 * NoSQL injection example attack:
 * POST /login with body: { email: { $ne: null }, password: { $ne: null } }
 * Without validation, this might bypass authentication (MongoDB semantics)
 * 
 * This middleware prevents such attacks by rejecting operator-like structures
 */
function preventNoSQLInjection(req, res, next) {
  const checkValue = (value) => {
    if (typeof value === 'string') {
      // Check for dangerous code execution patterns only
      // Note: String values (like passwords) can safely contain $, {, }, [, ] characters
      // The object-level check for $-prefixed keys is sufficient to catch MongoDB operators
      const injectionPatterns = [
        /eval\s*\(/i,       // eval() calls
        /function\s*\(/i,   // function declarations
      ];

      for (const pattern of injectionPatterns) {
        if (pattern.test(value)) {
          return false;
        }
      }
    } else if (typeof value === 'object' && value !== null) {
      // Check nested objects for MongoDB operators
      for (const key of Object.keys(value)) {
        // Check if key is a MongoDB operator (starts with $)
        // Example: { $ne: null } is rejected
        if (key.startsWith('$')) {
          return false;
        }
        // Recursively check values in nested objects
        if (!checkValue(value[key])) {
          return false;
        }
      }
    }
    return true;
  };

  if (!checkValue(req.body)) {
    return res.status(400).json({
      ok: false,
      error: 'Invalid input detected',
      code: 400,
    });
  }

  next();
}

/**
 * Task 8.6: XSS (Cross-Site Scripting) prevention
 * 
 * Sanitizes string inputs to remove potential XSS vectors
 * XSS attack example in form input:
 * <input value="<script>alert('xss')</script>">
 * 
 * Backed by sanitize-html rather than a hand-rolled character-strip regex
 * — see sanitize()'s inline comment for why that mattered beyond just XSS
 * coverage, and why sanitize-html specifically (not DOMPurify+jsdom).
 */
// Fields that must reach the controller byte-for-byte: credentials and
// opaque binary/base64 payloads. Stripping HTML-context characters from a
// password silently narrows its entropy and can collapse two different
// "real" passwords to the same stored hash (confirmed live: registering
// with `Sup3r/Secret'Pass(1)` and later logging in with the
// character-stripped `Sup3rSecretPass1` both succeeded against the same
// account, since only the stripped string was ever hashed). The same class
// of bug already corrupted base64 tx payloads elsewhere in this codebase
// (see routes/governance.js, routes/staking.js) — this is that fix applied
// to auth.
const SANITIZE_SKIP_FIELDS = new Set(['password', 'newPassword', 'oldPassword', 'confirmPassword', 'txBytes', 'signature', 'signedTx']);

function sanitizeInputs(req, res, next) {
  const sanitize = (value, key) => {
    if (typeof value === 'string') {
      if (key && SANITIZE_SKIP_FIELDS.has(key)) return value;
      // sanitize-html (allowedTags/allowedAttributes: {}) strips real
      // markup — <script>, event-handler attributes, etc. — while leaving
      // plain punctuation (', /, (, )) untouched, unlike the previous
      // character-strip approach this replaced (see SANITIZE_SKIP_FIELDS'
      // comment: that regex silently corrupted any password containing
      // those characters, hashing a different string than the user typed).
      return sanitizeHtml(value, SANITIZE_HTML_OPTS).trim();
    } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      // Recursively sanitize object properties
      const sanitized = {};
      for (const k of Object.keys(value)) {
        sanitized[k] = sanitize(value[k], k);
      }
      return sanitized;
    } else if (Array.isArray(value)) {
      // Recursively sanitize array elements
      return value.map((v) => sanitize(v, key));
    }
    return value;
  };

  if (req.body && typeof req.body === 'object') {
    req.body = sanitize(req.body, undefined);
  }

  next();
}

/**
 * Task 8.6: Payload size limiting
 * 
 * Rejects requests with excessively large payloads
 * Prevents memory exhaustion attacks (sending huge JSON bodies)
 * 
 * Example: If maxSizeMb=1, requests > 1MB are rejected with 413 Payload Too Large
 */
function limitPayloadSize(maxSizeMb = 1) {
  return (req, res, next) => {
    if (req.headers['content-length']) {
      const sizeMb = parseInt(req.headers['content-length'], 10) / (1024 * 1024);
      if (sizeMb > maxSizeMb) {
        return res.status(413).json({
          ok: false,
          error: 'Payload too large',
          code: 413,
        });
      }
    }
    next();
  };
}

module.exports = {
  validateInput,
  validateQuery,
  preventNoSQLInjection,
  sanitizeInputs,
  limitPayloadSize,
  schemas: {
    auth: authSchemas,
    tx: txSchemas,
    market: marketSchemas,
  },
};
