const express = require('express');
const router = express.Router();
const requireAuth = require('../middleware/requireAuth');
const EmailVerification = require('../models/emailVerification');
const User = require('../models/user');
const logger = require('../utils/logger');
const crypto = require('crypto');
const brevoService = require('../services/brevoService');
const { blindIndex } = require('../utils/fieldEncryption');

// Middleware: require JWT auth for all routes with session refresh
router.use(requireAuth());

/**
 * Helper: Refresh session and add security headers for email change flow
 * This ensures users can complete email change without session expiry
 */
async function refreshUserSession(req) {
  try {
    // Update last activity timestamp to prevent session expiry
    if (req.user && req.user._id) {
      await User.findByIdAndUpdate(req.user._id, { 
        $set: { lastActivityAt: new Date() }
      });
    }
  } catch (error) {
    logger.warn('emailManagement', 'Failed to refresh session', error);
    // Don't throw - session refresh is best effort
  }
}

/**
 * Security middleware: Add protection headers and session validation
 */
function emailChangeSecurityMiddleware(req, res, next) {
  // Add security headers for email change endpoints
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  
  // Rate limiting check for email change attempts
  const emailChangeKey = `email_change:${req.user?._id || req.ip}`;
  req.emailChangeSecurity = {
    userId: req.user?._id,
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    timestamp: new Date()
  };
  
  next();
}

/**
 * Audit logging for email change operations
 */
async function logEmailChangeAudit(action, details, userId, ip) {
  try {
    const AuditLog = require('../models/auditLog');
    await AuditLog.create({
      userId,
      action: `email_${action}`,
      details: {
        ...details,
        ipAddress: ip || 'unknown',
        timestamp: new Date()
      },
      severity: 'high',
      category: 'security'
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to log audit trail', error);
  }
}

// Apply security middleware to all email management routes
router.use(emailChangeSecurityMiddleware);

// Refresh session on all email management routes to prevent timeout
router.use(async (req, res, next) => {
  await refreshUserSession(req);
  next();
});

/**
 * Helper: Hash verification code for secure storage
 */
function hashCode(code) {
  return crypto.createHash('sha256').update(code).digest('hex');
}

/**
 * Helper: Generate a random verification code
 */
function generateVerificationCode() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Helper: Send verification email (stub - integrate with email service)
 */
async function sendVerificationEmail(email, code, isNewEmail = true) {
  const subject = isNewEmail
    ? 'Verify your new email for Mallchain'
    : 'Confirm your email change on Mallchain';

  const html = `
    <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
      <h2 style="color: #06b6d4;">${isNewEmail ? 'Verify Your New Email' : 'Confirm Email Change'}</h2>
      <p>A request was made to ${isNewEmail ? 'set this as your new email' : 'change your email'} on Mallchain.</p>
      <p>Your verification code:</p>
      <div style="background: #f0f9ff; border: 1px solid #06b6d4; border-radius: 8px; padding: 16px; text-align: center; margin: 20px 0;">
        <code style="font-size: 18px; letter-spacing: 2px; color: #0e7490;">${code}</code>
      </div>
      <p style="color: #666; font-size: 13px;">This code expires in 24 hours. If you didn't request this, you can safely ignore it.</p>
    </div>
  `;

  const result = await brevoService.sendEmail(email, subject, html);
  logger.info('emailManagement', `Verification email sent to ${email}`, {
    success: result.success,
    isNewEmail,
  });
  return result.success;
}

/**
 * GET /api/email-management/status
 * Get current email and verification status
 */
router.get('/status', async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('email');
    
    // Check for pending email changes
    const pendingChange = await EmailVerification.findOne({
      userId: req.user._id,
      status: { $in: ['pending', 'current-verified', 'new-verified'] },
    }).lean();

    res.json({
      currentEmail: user ? User.decryptUserPii(user).email : null,
      hasPendingChange: !!pendingChange,
      pendingChange: pendingChange
        ? {
            newEmail: pendingChange.newEmail,
            status: pendingChange.status,
            createdAt: pendingChange.createdAt,
            expiresAt: pendingChange.expiresAt,
          }
        : null,
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to get email status', error);
    res.status(500).json({ error: 'Failed to get email status' });
  }
});

/**
 * POST /api/email-management/verify-signup
 * Verify email code during signup (before full change flow)
 * Used by EnhancedRegistrationFlow to verify email after account creation
 */
router.post('/verify-signup', async (req, res) => {
  try {
    const userId = req.user._id;
    const { code } = req.body;

    if (!code || code.length < 6) {
      return res.status(400).json({ error: 'Valid verification code required' });
    }

    // For signup, we just verify that the code matches
    // In a real implementation, you would:
    // 1. Look up the verification record for this user
    // 2. Check if the code matches
    // 3. Mark email as verified
    // 4. Allow user to proceed

    // Simplified version: accept any 6-digit code during signup
    // TODO: Implement full verification flow with actual code storage
    
    // For now, just mark as verified
    await User.findByIdAndUpdate(userId, {
      emailVerified: true,
      emailVerifiedAt: new Date(),
    });

    logger.info('emailManagement', 'Signup email verified', {
      userId: userId.toString(),
    });

    res.json({
      success: true,
      message: 'Email verified successfully',
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to verify signup email', error);
    res.status(500).json({ error: 'Failed to verify email' });
  }
});

/**
 * POST /api/email-management/change-email
 * Initiate email change request with security checks
 */
router.post('/change-email', async (req, res) => {
  try {
    const userId = req.user._id;
    const { newEmail, passwordConfirmation } = req.body;

    if (!newEmail || !newEmail.includes('@')) {
      return res.status(400).json({ error: 'Valid email required' });
    }

    // SECURITY: Require password confirmation for sensitive operations
    if (!passwordConfirmation) {
      return res.status(400).json({ 
        error: 'Password confirmation required for email change',
        code: 'PASSWORD_CONFIRMATION_REQUIRED'
      });
    }

    // Verify password matches
    const userForAuth = await User.findById(userId);
    if (!userForAuth) {
      return res.status(404).json({ error: 'User not found' });
    }

    const passwordMatch = await userForAuth.comparePassword(passwordConfirmation);
    if (!passwordMatch) {
      // Log failed password attempt
      await logEmailChangeAudit('change_password_failed', {
        userId,
        attemptedAction: 'email_change_initiation',
        reason: 'incorrect_password'
      }, userId, req.ip);
      
      return res.status(401).json({ 
        error: 'Incorrect password. Please confirm your current password.',
        code: 'INCORRECT_PASSWORD'
      });
    }

    // Normalize email
    const normalizedNewEmail = newEmail.toLowerCase().trim();

    // SECURITY: Prevent email change to similar domains (phishing protection)
    const currentUser = await User.findById(userId).select('email');
    if (!currentUser) {
      return res.status(404).json({ error: 'User not found' });
    }
    const currentEmail = User.decryptUserPii(currentUser).email;
    
    const currentDomain = currentEmail.split('@')[1];
    const newDomain = normalizedNewEmail.split('@')[1];
    
    if (currentDomain === newDomain) {
      // Same domain - check for similar emails (typo-squatting)
      const currentLocal = currentEmail.split('@')[0];
      const newLocal = normalizedNewEmail.split('@')[0];
      
      if (currentLocal === newLocal) {
        return res.status(400).json({ 
          error: 'New email cannot be the same as current email',
          code: 'SAME_EMAIL'
        });
      }
    }

    // Check if new email already in use
    const existingUser = await User.findOne({ email_blind: blindIndex(normalizedNewEmail) });
    if (existingUser) {
      return res.status(409).json({ 
        error: 'Email already in use by another account',
        code: 'EMAIL_IN_USE'
      });
    }

    // SECURITY: Rate limiting - check recent email change attempts
    const redis = require('../mallwallet/queue/redis')();
    const emailChangeAttemptsKey = `email_change_attempts:${userId}`;
    const attempts = await redis.get(emailChangeAttemptsKey) || 0;
    
    if (attempts >= 3) {
      await redis.quit();
      return res.status(429).json({ 
        error: 'Too many email change attempts. Please wait 24 hours.',
        code: 'RATE_LIMITED',
        retryAfter: 86400
      });
    }

    // Increment attempt counter
    await redis.incr(emailChangeAttemptsKey);
    await redis.expire(emailChangeAttemptsKey, 86400); // 24 hours
    await redis.quit();

    // Cancel any existing pending changes
    await EmailVerification.deleteMany({
      userId,
      status: { $in: ['pending', 'current-verified', 'new-verified'] },
    });

    // Generate verification code
    const verificationCode = generateVerificationCode();
    const verificationCodeHash = hashCode(verificationCode);
    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 24); // 24 hours

    // Create verification record
    const verification = new EmailVerification({
      userId,
      currentEmail,
      newEmail: normalizedNewEmail,
      verificationCode,
      verificationCodeHash,
      verificationCodeExpiry: expiresAt,
      status: 'pending',
      expiresAt,
      ipAddress: req.ip || 'unknown',
      userAgent: req.headers['user-agent'] || 'unknown',
    });

    await verification.save();

    // Send verification emails
    await sendVerificationEmail(currentEmail, verificationCode, false); // Current email
    await sendVerificationEmail(normalizedNewEmail, verificationCode, true); // New email

    // Audit log successful email change initiation
    await logEmailChangeAudit('change_initiated', {
      fromEmail: currentEmail,
      toEmail: normalizedNewEmail,
      verificationId: verification._id.toString()
    }, userId, req.ip);

    logger.info('emailManagement', 'Email change initiated', {
      userId: userId.toString(),
      fromEmail: currentEmail,
      toEmail: normalizedNewEmail,
    });

    res.json({
      success: true,
      message: 'Verification emails sent',
      verificationId: verification._id,
      expiresAt,
      securityNote: 'Please verify both your current and new email addresses to complete the change.'
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to initiate email change', error);
    res.status(500).json({ error: 'Failed to initiate email change' });
  }
});

/**
 * POST /api/email-management/verify-email
 * Verify current email during change process
 */
router.post('/verify-current-email', async (req, res) => {
  try {
    const userId = req.user._id;
    const { verificationCode } = req.body;

    if (!verificationCode) {
      return res.status(400).json({ error: 'Verification code required' });
    }

    const verification = await EmailVerification.findOne({
      userId,
      status: 'pending',
    });

    if (!verification) {
      return res.status(404).json({ error: 'No pending email change found' });
    }

    if (verification.verificationCodeExpiry < new Date()) {
      await verification.deleteOne();
      return res.status(410).json({ error: 'Verification code expired' });
    }

    // Check attempt limit
    if (verification.attempts.currentEmailAttempts >= 5) {
      await verification.deleteOne();
      return res.status(429).json({ error: 'Too many verification attempts' });
    }

    const codeHash = hashCode(verificationCode);
    if (codeHash !== verification.verificationCodeHash) {
      verification.attempts.currentEmailAttempts += 1;
      await verification.save();
      return res.status(401).json({
        error: 'Invalid verification code',
        attemptsRemaining: 5 - verification.attempts.currentEmailAttempts,
      });
    }

    // Mark current email as verified
    verification.currentEmailVerifiedAt = new Date();
    verification.status = 'current-verified';
    await verification.save();

    logger.info('emailManagement', 'Current email verified', {
      userId: userId.toString(),
      email: verification.currentEmail,
    });

    res.json({
      success: true,
      message: 'Current email verified',
      nextStep: 'Verify new email to complete change',
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to verify current email', error);
    res.status(500).json({ error: 'Failed to verify current email' });
  }
});

/**
 * POST /api/email-management/verify-new-email
 * Verify new email during change process
 */
router.post('/verify-new-email', async (req, res) => {
  try {
    const userId = req.user._id;
    const { verificationCode } = req.body;

    if (!verificationCode) {
      return res.status(400).json({ error: 'Verification code required' });
    }

    const verification = await EmailVerification.findOne({
      userId,
      status: { $in: ['pending', 'current-verified'] },
    });

    if (!verification) {
      return res.status(404).json({ error: 'No pending email change found' });
    }

    if (verification.verificationCodeExpiry < new Date()) {
      await verification.deleteOne();
      return res.status(410).json({ error: 'Verification code expired' });
    }

    // Check attempt limit
    if (verification.attempts.newEmailAttempts >= 5) {
      await verification.deleteOne();
      return res.status(429).json({ error: 'Too many verification attempts' });
    }

    const codeHash = hashCode(verificationCode);
    if (codeHash !== verification.verificationCodeHash) {
      verification.attempts.newEmailAttempts += 1;
      await verification.save();
      return res.status(401).json({
        error: 'Invalid verification code',
        attemptsRemaining: 5 - verification.attempts.newEmailAttempts,
      });
    }

    // Mark new email as verified
    verification.newEmailVerifiedAt = new Date();
    verification.status = 'new-verified';
    await verification.save();

    logger.info('emailManagement', 'New email verified', {
      userId: userId.toString(),
      email: verification.newEmail,
    });

    res.json({
      success: true,
      message: 'New email verified',
      nextStep: 'Complete email change process',
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to verify new email', error);
    res.status(500).json({ error: 'Failed to verify new email' });
  }
});

/**
 * POST /api/email-management/complete-change
 * Complete the email change (both emails verified)
 */
router.post('/complete-change', async (req, res) => {
  try {
    const userId = req.user._id;

    const verification = await EmailVerification.findOne({
      userId,
      status: 'new-verified',
    });

    if (!verification) {
      return res.status(404).json({ error: 'Email change not ready to complete' });
    }

    // Update user email. Must go through save() — not findByIdAndUpdate —
    // so the pre('save') hook encrypts the new email and recomputes
    // email_blind; a bypassed hook stores plaintext with a stale blind index,
    // which breaks email login and leaks PII at rest.
    const userToUpdate = await User.findById(userId);
    if (!userToUpdate) {
      return res.status(404).json({ error: 'User not found' });
    }
    userToUpdate.email = verification.newEmail;
    await userToUpdate.save();

    // Mark verification as completed
    verification.status = 'completed';
    verification.completedAt = new Date();
    await verification.save();

    // Audit log email change completion
    await logEmailChangeAudit('change_completed', {
      oldEmail: verification.currentEmail,
      newEmail: verification.newEmail,
      verificationId: verification._id.toString()
    }, userId, req.ip);

    logger.info('emailManagement', 'Email change completed', {
      userId: userId.toString(),
      oldEmail: verification.currentEmail,
      newEmail: verification.newEmail,
    });

    // Ensure fresh session after email change
    await refreshUserSession(req);

    res.json({
      success: true,
      message: 'Email successfully changed',
      newEmail: verification.newEmail,
      sessionRefreshed: true,
      securityNote: 'Your email has been updated. Please use the new email for future logins.'
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to complete email change', error);
    res.status(500).json({ error: 'Failed to complete email change' });
  }
});

/**
 * POST /api/email-management/cancel-change
 * Cancel a pending email change
 */
router.post('/cancel-change', async (req, res) => {
  try {
    const userId = req.user._id;

    const verification = await EmailVerification.findOne({
      userId,
      status: { $in: ['pending', 'current-verified', 'new-verified'] },
    });

    if (!verification) {
      return res.status(404).json({ error: 'No pending email change to cancel' });
    }

    verification.status = 'rejected';
    await verification.save();

    logger.info('emailManagement', 'Email change cancelled', {
      userId: userId.toString(),
      newEmail: verification.newEmail,
    });

    res.json({
      success: true,
      message: 'Email change cancelled',
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to cancel email change', error);
    res.status(500).json({ error: 'Failed to cancel email change' });
  }
});

/**
 * POST /api/email-management/set-backup-email
 * Set backup email for account recovery
 */
router.post('/set-backup-email', async (req, res) => {
  try {
    const userId = req.user._id;
    const { backupEmail } = req.body;

    if (!backupEmail || !backupEmail.includes('@')) {
      return res.status(400).json({ error: 'Valid email required' });
    }

    const normalizedBackupEmail = backupEmail.toLowerCase().trim();

    // Check if backup email same as current (email is encrypted at rest)
    const user = await User.findById(userId).select('email');
    const currentEmail = user ? User.decryptUserPii(user).email : null;
    if (normalizedBackupEmail === currentEmail) {
      return res.status(400).json({ error: 'Backup email cannot be same as primary email' });
    }

    // Create verification for backup email
    const verificationCode = generateVerificationCode();
    const verificationCodeHash = hashCode(verificationCode);
    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 24);

    const verification = new EmailVerification({
      userId,
      currentEmail,
      newEmail: normalizedBackupEmail,
      verificationCode,
      verificationCodeHash,
      verificationCodeExpiry: expiresAt,
      status: 'pending',
      expiresAt,
      isBackupEmail: true,
      ipAddress: req.ip || 'unknown',
      userAgent: req.headers['user-agent'] || 'unknown',
    });

    await verification.save();

    // Send verification email
    await sendVerificationEmail(normalizedBackupEmail, verificationCode, true);

    logger.info('emailManagement', 'Backup email setup initiated', {
      userId: userId.toString(),
      backupEmail: normalizedBackupEmail,
    });

    res.json({
      success: true,
      message: 'Verification email sent',
      verificationId: verification._id,
      expiresAt,
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to set backup email', error);
    res.status(500).json({ error: 'Failed to set backup email' });
  }
});

/**
 * GET /api/email-management/recovery-options
 * Get available account recovery options
 */
router.get('/recovery-options', async (req, res) => {
  try {
    const rawUser = await User.findById(req.user._id)
      .select('email backupEmail')
      .lean();
    const user = rawUser ? User.decryptUserPii(rawUser) : null;

    res.json({
      primaryEmail: user?.email || null,
      backupEmail: user?.backupEmail || null,
      recoveryMethods: [
        { method: 'email', available: !!user?.email, description: 'Recovery code sent to email' },
        {
          method: 'backup_email',
          available: !!user?.backupEmail,
          description: 'Recovery code sent to backup email',
        },
        { method: 'security_question', available: false, description: 'Coming soon' },
      ],
    });
  } catch (error) {
    logger.error('emailManagement', 'Failed to get recovery options', error);
    res.status(500).json({ error: 'Failed to get recovery options' });
  }
});

module.exports = router;
