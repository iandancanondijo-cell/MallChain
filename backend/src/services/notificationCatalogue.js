/**
 * Mallchain Notification Template Catalogue
 *
 * Every notification event in the Mallchain ecosystem has a template here.
 * Each template defines: id, eventType, category, severity, channels, required
 * data fields, and title/body/subject text with {{variable}} placeholders.
 *
 * Categories map to Notification schema `type` enum values:
 *   transaction, security, governance, campaign, badge, marketing, system
 */

function t(id, eventType, category, severity, required, title, body, channels, subject) {
  return {
    id,
    version: 1,
    eventType,
    category,
    severity,
    transactional: true,
    required: required || [],
    channels: channels || ['in_app', 'email'],
    title,
    body,
    subject: subject || title,
  };
}

// ─── ACCOUNT & ONBOARDING ────────────────────────────────────────────

const accountTemplates = [
  t('account.welcome', 'account.created', 'system', 'success', [],
    'Welcome to Mallchain',
    'Welcome to Mallchain! Your account has been created successfully. You\'re now ready to explore the Mallchain ecosystem, manage your wallet, and discover opportunities across The Market Place.\n\nSecure your account before getting started. Never share your password, private key, recovery phrase, or verification codes.',
    ['in_app', 'email'],
    'Welcome to Mallchain'),

  t('account.email_verification', 'account.email_verification_requested', 'security', 'warning',
    ['otp_code', 'expiry_minutes'],
    'Verify your email address',
    'Welcome to Mallchain. Please verify your email address to complete this step of your registration.\n\nYour verification code is {{otp_code}}. It expires in {{expiry_minutes}} minutes.\n\nIf you did not initiate this request, you can ignore this message and secure your account if necessary.',
    ['email'],
    'Verify your email address'),

  t('account.email_verified', 'account.email_verified', 'system', 'success', [],
    'Email verification successful',
    'Your email address has been verified successfully. You can continue setting up your Mallchain account.\n\nWelcome aboard!',
    ['in_app', 'email'],
    'Email verification successful'),

  t('account.phone_verified', 'account.phone_verified', 'security', 'success', [],
    'Phone number verified',
    'Your phone number has been verified successfully. You can now receive SMS and WhatsApp notifications from Mallchain.',
    ['in_app', 'email'],
    'Phone number verified'),

  t('account.registration_incomplete', 'account.registration_incomplete', 'marketing', 'info', [],
    'Complete your Mallchain setup',
    'Your Mallchain account setup is not yet complete. Sign in to continue where you left off.',
    ['email'],
    'Complete your Mallchain setup'),

  t('account.new_login', 'account.new_login', 'security', 'warning',
    ['event_time', 'device_name'],
    'New sign-in to your Mallchain account',
    'A sign-in to your Mallchain account was detected at {{event_time}}.\n\nDevice: {{device_name}}\nLocation estimate: {{location}}\n\nIf this was you, no action is required. If you don\'t recognize this activity, secure your account immediately.',
    ['in_app', 'email'],
    'New sign-in to your Mallchain account'),

  t('account.password_changed', 'account.password_changed', 'security', 'warning', [],
    'Password changed',
    'Your Mallchain account password was changed successfully. If you did not make this change, secure your account immediately.',
    ['in_app', 'email'],
    'Password changed'),

  t('account.password_reset_requested', 'account.password_reset_requested', 'security', 'warning',
    ['reset_link_expiry'],
    'Password reset requested',
    'A password reset was requested for your Mallchain account. Follow the instructions to continue.\n\nThis link expires in {{reset_link_expiry}} minutes. If you did not request this, you can safely ignore this email.',
    ['email'],
    'Password reset requested'),

  t('account.password_reset_completed', 'account.password_reset_completed', 'security', 'info', [],
    'Password reset completed',
    'Your password has been reset successfully. You can now sign in using your new password.',
    ['in_app', 'email'],
    'Password reset completed'),

  t('account.two_factor_enabled', 'account.two_factor_enabled', 'security', 'warning', [],
    'Two-factor authentication enabled',
    'Two-factor authentication is now enabled on your account. Keep your recovery options secure.',
    ['in_app', 'email'],
    'Two-factor authentication enabled'),

  t('account.two_factor_disabled', 'account.two_factor_disabled', 'security', 'critical', [],
    'Two-factor authentication disabled',
    'Two-factor authentication was disabled on your account. If you did not authorize this change, take immediate action to secure your account.',
    ['in_app', 'email', 'sms'],
    'Two-factor authentication disabled'),

  t('account.new_device', 'account.new_device', 'security', 'warning',
    ['device_name'],
    'New device detected',
    'A new device was used to access your Mallchain account: {{device_name}}. Review the activity if you do not recognize it.',
    ['in_app', 'email'],
    'New device detected'),

  t('account.restricted', 'account.restricted', 'security', 'critical', ['reason'],
    'Account restricted',
    'Some account functions have been temporarily restricted. Reason: {{reason}}. Sign in to review the reason and any available next steps.',
    ['in_app', 'email'],
    'Account restricted'),

  t('account.restored', 'account.restored', 'system', 'success', [],
    'Account restored',
    'Your Mallchain account restrictions have been lifted. Available features depend on your account status.',
    ['in_app', 'email'],
    'Account restored'),

  t('account.deletion_requested', 'account.deletion_requested', 'security', 'critical', [],
    'Account deletion requested',
    'A request to delete your Mallchain account has been received. Review the confirmation instructions and any applicable waiting period.',
    ['in_app', 'email'],
    'Account deletion requested'),
];

// ─── WALLET & ASSETS ─────────────────────────────────────────────────

const walletTemplates = [
  t('wallet.created', 'wallet.created', 'system', 'success',
    ['wallet_address_short', 'network_name'],
    'Wallet created successfully',
    'Your Mallchain wallet has been created successfully.\n\nWallet: {{wallet_address_short}}\nNetwork: {{network_name}}\n\nYour wallet is ready to use. Keep your private keys and recovery phrase confidential. Mallchain support will never ask you to disclose them.',
    ['in_app', 'email'],
    'Wallet created successfully'),

  // Both link states are email, not just in-app: the address that is on file
  // decides where every future money notification goes, so the holder needs to
  // see the change even when they are not sitting in the app.
  t('wallet.connected', 'wallet.connected', 'system', 'info',
    ['network_name', 'wallet_address_short'],
    'Wallet connected',
    'Your wallet has been connected to {{network_name}}. Review transaction details carefully before approving any request.\n\nWallet: {{wallet_address_short}}\n\nIf you did not connect this wallet, secure your account immediately.',
    ['in_app', 'email'],
    'Wallet connected'),

  t('wallet.disconnected', 'wallet.disconnected', 'system', 'info',
    ['network_name'],
    'Wallet disconnected',
    'Your wallet has been disconnected from {{network_name}}. This does not necessarily affect funds held on the blockchain.\n\nIf you did not disconnect this wallet, secure your account immediately.',
    ['in_app', 'email'],
    'Wallet disconnected'),

  t('wallet.backup_reminder', 'wallet.backup_reminder', 'security', 'warning', [],
    'Wallet backup reminder',
    'Make sure your wallet recovery method is stored securely. Mallchain cannot recover a lost private key unless the wallet architecture provides a supported recovery mechanism.',
    ['in_app', 'email'],
    'Wallet backup reminder'),

  t('wallet.deposit_detected', 'wallet.deposit_detected', 'transaction', 'info',
    ['amount', 'asset', 'tx_hash_short'],
    'Deposit detected',
    'An incoming transfer of {{amount}} {{asset}} has been detected. Status: awaiting confirmation.\nReference: {{tx_hash_short}}.',
    ['in_app', 'email'],
    'Deposit detected — awaiting confirmation'),

  t('wallet.deposit_confirming', 'wallet.deposit_confirming', 'transaction', 'info',
    ['amount', 'asset'],
    'Deposit confirming',
    'Your deposit of {{amount}} {{asset}} is being confirmed by the network.',
    ['in_app'],
    'Deposit confirming'),

  t('wallet.deposit_completed', 'wallet.deposit_confirmed', 'transaction', 'success',
    ['amount', 'asset', 'available_balance', 'tx_hash_short'],
    'Deposit completed',
    'Your deposit of {{amount}} {{asset}} has been confirmed and credited to your Mallchain wallet.\nNew available balance: {{available_balance}} {{asset}}.\nReference: {{tx_hash_short}}.',
    ['in_app', 'email'],
    'Deposit completed'),

  t('wallet.deposit_delayed', 'wallet.deposit_delayed', 'transaction', 'warning',
    ['amount', 'asset', 'tx_hash_short'],
    'Deposit delayed',
    'Your deposit of {{amount}} {{asset}} is taking longer than expected to confirm.\nReference: {{tx_hash_short}}.\nYour balance will update when the applicable processing conditions are met.',
    ['in_app', 'email'],
    'Deposit delayed'),

  t('wallet.deposit_failed', 'wallet.deposit_failed', 'transaction', 'warning',
    ['amount', 'asset', 'tx_hash_short'],
    'Deposit failed',
    'Your deposit of {{amount}} {{asset}} could not be credited successfully.\nReference: {{tx_hash_short}}.\nCheck the transaction details or contact support.',
    ['in_app', 'email'],
    'Deposit failed'),

  t('wallet.unsupported_deposit', 'wallet.unsupported_deposit', 'transaction', 'warning',
    ['asset', 'network_name'],
    'Unsupported deposit',
    'An incoming transfer was detected, but the asset or network is not currently supported for automatic crediting.\nAsset: {{asset}}\nNetwork: {{network_name}}\nReview the deposit status and contact support.',
    ['in_app', 'email'],
    'Unsupported deposit detected'),

  t('wallet.withdrawal_requested', 'wallet.withdrawal_requested', 'transaction', 'info',
    ['amount', 'asset', 'destination_short', 'reference_id'],
    'Withdrawal requested',
    'Your withdrawal request has been received.\n\nAmount: {{amount}} {{asset}}\nDestination: {{destination_short}}\nStatus: Pending verification.\nReference: {{reference_id}}.',
    ['in_app', 'email'],
    'Withdrawal requested'),

  t('wallet.withdrawal_verification_required', 'wallet.withdrawal_verification_required', 'security', 'warning',
    ['amount', 'asset', 'expiry_minutes'],
    'Withdrawal verification required',
    'Confirm your withdrawal of {{amount}} {{asset}} using the verification method configured for your account.\nThis request expires in {{expiry_minutes}} minutes.\n\nIf you did not initiate this withdrawal, do not approve it.',
    ['in_app', 'email', 'sms'],
    'Withdrawal verification required'),

  t('wallet.withdrawal_processing', 'wallet.withdrawal_processing', 'transaction', 'info',
    ['amount', 'asset', 'reference_id'],
    'Withdrawal processing',
    'Your withdrawal of {{amount}} {{asset}} has passed the required checks and is being processed.\nTransaction reference: {{reference_id}}.',
    ['in_app', 'email'],
    'Withdrawal processing'),

  t('wallet.withdrawal_completed', 'wallet.withdrawal_completed', 'transaction', 'success',
    ['amount', 'asset', 'tx_status', 'reference_id'],
    'Withdrawal completed',
    'Your withdrawal of {{amount}} {{asset}} has been broadcast or confirmed.\n\nTransaction status: {{tx_status}}\nTransaction reference: {{reference_id}}.',
    ['in_app', 'email'],
    'Withdrawal completed'),

  t('wallet.withdrawal_failed', 'wallet.withdrawal_failed', 'transaction', 'warning',
    ['amount', 'asset', 'user_safe_reason', 'reference_id'],
    'Withdrawal failed',
    'Your withdrawal request for {{amount}} {{asset}} could not be completed.\n\nReason: {{user_safe_reason}}\nReference: {{reference_id}}.\n\nRefund or balance status will follow the applicable process.',
    ['in_app', 'email'],
    'Withdrawal failed'),

  t('wallet.transfer_received', 'wallet.transfer_received', 'transaction', 'success',
    ['amount', 'asset', 'sender_display', 'reference_id'],
    'Transfer received',
    'You received {{amount}} {{asset}} from {{sender_display}}.\nReference: {{reference_id}}.',
    ['in_app', 'email'],
    'Transfer received'),

  t('wallet.transfer_sent', 'wallet.transfer_sent', 'transaction', 'info',
    ['amount', 'asset', 'recipient_display', 'transaction_status', 'tx_hash_short'],
    'Transfer sent',
    'Your transfer of {{amount}} {{asset}} to {{recipient_display}} has reached status: {{transaction_status}}.\nReference: {{tx_hash_short}}.',
    ['in_app', 'email'],
    'Transfer sent'),

  t('wallet.transfer_pending', 'wallet.transfer_pending', 'transaction', 'info',
    ['amount', 'asset', 'pending_reason'],
    'Transfer pending',
    'Your transfer of {{amount}} {{asset}} is awaiting {{pending_reason}}. You can track its status in your wallet history.',
    ['in_app'],
    'Transfer pending'),

  t('wallet.transfer_failed', 'wallet.transfer_failed', 'transaction', 'warning',
    ['amount', 'asset', 'user_safe_reason'],
    'Transfer failed',
    'Your transfer of {{amount}} {{asset}} could not be completed.\nReason: {{user_safe_reason}}.\nCheck the failure reason and whether the amount has been returned to your available balance.',
    ['in_app', 'email'],
    'Transfer failed'),

  t('wallet.large_transfer_alert', 'wallet.large_transfer_alert', 'security', 'warning',
    ['amount', 'asset'],
    'Large transfer alert',
    'A transfer of {{amount}} {{asset}} requires additional verification before it can proceed.',
    ['in_app', 'email', 'sms'],
    'Large transfer requires verification'),

  t('wallet.suspicious_transfer_alert', 'wallet.suspicious_transfer_alert', 'security', 'critical',
    ['amount', 'asset', 'review_status'],
    'Suspicious transfer alert',
    'An unusual transfer request of {{amount}} {{asset}} was detected. The request has been {{review_status}} pending review.',
    ['in_app', 'email', 'sms'],
    'Suspicious transfer detected'),

  t('wallet.fee_charged', 'wallet.fee_charged', 'transaction', 'info',
    ['fee_amount', 'asset', 'tx_hash_short'],
    'Transaction fee charged',
    'A network fee of {{fee_amount}} {{asset}} was charged for transaction {{tx_hash_short}}.',
    ['in_app'],
    'Transaction fee charged'),

  t('wallet.balance_changed', 'wallet.balance_changed', 'transaction', 'info',
    ['asset', 'change_amount', 'change_reason'],
    'Balance changed',
    'Your {{asset}} balance changed by {{change_amount}} due to {{change_reason}}.\nReview your transaction history for details.',
    ['in_app'],
    'Balance changed'),

  // ─── Wallet updates that used to be silent ─────────────────────────
  // Each of these marks money or wallet authority actually moving, and until
  // now none of them notified the holder at all. Unlike wallet.balance_changed
  // (which fires on every balance read and must stay in-app), each one is
  // anchored to a single mutation with a natural idempotency key — a transaction
  // hash, a WalletTransaction id, or a protection operation id — so the
  // engine's dedup can suppress a retry instead of emailing twice.

  t('wallet.referral_claimed', 'wallet.referral_claimed', 'transaction', 'success',
    ['amount', 'asset', 'available_balance', 'reference_id'],
    'Referral rewards claimed',
    'You claimed {{amount}} {{asset}} from your referral rewards.\n\nNew available balance: {{available_balance}} {{asset}}.\nReference: {{reference_id}}.',
    ['in_app', 'email'],
    'Referral rewards claimed'),

  // Distinct from wallet.referral_claimed: this is the moment the reward becomes
  // claimable (a referee passing KYC), not the moment it is moved into the
  // spendable balance. The body must not claim a balance change it did not make.
  t('wallet.referral_reward_credited', 'wallet.referral_reward_credited', 'transaction', 'success',
    ['amount', 'asset', 'referral_reference'],
    'Referral reward credited',
    '{{amount}} {{asset}} has been added to your referral rewards because an account you referred completed verification.\n\nReferral reference: {{referral_reference}}.\nClaim it from your referrals page to move it into your spendable balance.',
    ['in_app', 'email'],
    'Referral reward credited'),

  t('wallet.liquidity_added', 'wallet.liquidity_added', 'transaction', 'info',
    ['pool_name', 'lp_amount', 'new_position', 'tx_hash_short'],
    'Liquidity position opened',
    '{{lp_amount}} LP tokens were added to the {{pool_name}} liquidity pool.\n\nYour position: {{new_position}} LP.\nReference: {{tx_hash_short}}.',
    ['in_app', 'email'],
    'Liquidity added to {{pool_name}}'),

  t('wallet.liquidity_removed', 'wallet.liquidity_removed', 'transaction', 'success',
    ['pool_name', 'lp_amount', 'new_position', 'tx_hash_short'],
    'Liquidity withdrawn',
    '{{lp_amount}} LP tokens were removed from the {{pool_name}} liquidity pool.\n\nRemaining position: {{new_position}} LP.\nReference: {{tx_hash_short}}.',
    ['in_app', 'email'],
    'Liquidity withdrawn from {{pool_name}}'),

  t('wallet.protection_enabled', 'wallet.protection_enabled', 'security', 'success',
    ['method_name'],
    'Wallet protection enabled',
    'Your wallet now requires {{method_name}} verification before sensitive actions.\n\nIf you did not make this change, secure your account immediately.',
    ['in_app', 'email'],
    'Wallet protection enabled'),

  // Phrased around the secret being replaced rather than the method being
  // switched: a rotation may keep the same method with a new secret, and "was
  // changed to X" would be wrong in that case.
  t('wallet.protection_changed', 'wallet.protection_changed', 'security', 'warning',
    ['method_name'],
    'Wallet protection changed',
    'The secret protecting your wallet was replaced. It is now {{method_name}}.\n\nAny older PIN or cipher pattern for this account no longer unlocks it. If you did not make this change, secure your account immediately.',
    ['in_app', 'email'],
    'Wallet protection changed'),
];

// ─── MALLCOIN (MLCNS) ────────────────────────────────────────────────

const mlcnsTemplates = [
  t('mlcns.purchase_initiated', 'mlcns.purchase_initiated', 'transaction', 'info',
    ['mlcns_amount', 'payment_amount', 'payment_currency', 'purchase_status'],
    'Mallcoin purchase initiated',
    'Your Mallcoin purchase request has been received.\n\nAmount: {{mlcns_amount}} MLCNS\nPayment amount: {{payment_amount}} {{payment_currency}}\nStatus: {{purchase_status}}.\n\nYour Mallcoin balance will update according to the purchase settlement process.',
    ['in_app', 'email'],
    'Mallcoin purchase initiated'),

  t('mlcns.purchase_successful', 'mlcns.purchase_confirmed', 'transaction', 'success',
    ['mlcns_amount', 'payment_amount', 'payment_currency', 'purchase_reference', 'mlcns_balance'],
    'Mallcoin purchase successful',
    'Your purchase of {{mlcns_amount}} MLCNS has been completed successfully.\n\nAmount paid: {{payment_amount}} {{payment_currency}}\nReference: {{purchase_reference}}\nUpdated available balance: {{mlcns_balance}} MLCNS.',
    ['in_app', 'email'],
    'Mallcoin purchase successful'),

  t('mlcns.purchase_failed', 'mlcns.purchase_failed', 'transaction', 'warning',
    ['user_safe_reason', 'payment_status'],
    'Mallcoin purchase unsuccessful',
    'Your Mallcoin purchase could not be completed.\n\nReason: {{user_safe_reason}}\nPayment status: {{payment_status}}.\n\nAny refund will follow the payment provider\'s confirmed refund process.',
    ['in_app', 'email'],
    'Mallcoin purchase unsuccessful'),

  t('mlcns.transfer_received', 'mlcns.transfer_received', 'transaction', 'success',
    ['mlcns_amount', 'sender_display', 'reference_id'],
    'Mallcoin transfer received',
    'You have received {{mlcns_amount}} MLCNS in your Mallchain wallet.\nSender: {{sender_display}}\nReference: {{reference_id}}.',
    ['in_app', 'email'],
    'Mallcoin received'),

  t('mlcns.transfer_sent', 'mlcns.transfer_sent', 'transaction', 'info',
    ['mlcns_amount', 'recipient_display', 'transaction_status', 'reference_id'],
    'Mallcoin transfer sent',
    'Your transfer of {{mlcns_amount}} MLCNS to {{recipient_display}} has been {{transaction_status}}.\nNetwork reference: {{reference_id}}.',
    ['in_app', 'email'],
    'Mallcoin transfer sent'),

  t('mlcns.purchase_limit_reached', 'mlcns.purchase_limit_reached', 'transaction', 'warning',
    ['limit_amount', 'reset_date'],
    'Purchase limit reached',
    'You have reached your Mallcoin purchase limit of {{limit_amount}} MLCNS.\nYour limit will reset on {{reset_date}}.',
    ['in_app', 'email'],
    'Mallcoin purchase limit reached'),

  t('mlcns.purchase_limit_reset', 'mlcns.purchase_limit_reset', 'transaction', 'info', [],
    'Purchase limit reset',
    'Your Mallcoin purchase limit has been reset. You can now make new purchases within your applicable limit.',
    ['in_app', 'email'],
    'Mallcoin purchase limit reset'),

  t('mlcns.purchase_pending_verification', 'mlcns.purchase_pending_verification', 'security', 'warning',
    ['mlcns_amount', 'payment_currency'],
    'Purchase pending verification',
    'Your Mallcoin purchase of {{mlcns_amount}} MLCNS requires additional verification before it can proceed.\nPayment currency: {{payment_currency}}.',
    ['in_app', 'email', 'sms'],
    'Mallcoin purchase pending verification'),

  t('mlcns.insufficient_balance', 'mlcns.insufficient_balance', 'transaction', 'warning',
    ['requested_amount', 'available_balance'],
    'Insufficient Mallcoin balance',
    'Your requested amount of {{requested_amount}} MLCNS exceeds your available balance of {{available_balance}} MLCNS.',
    ['in_app'],
    'Insufficient Mallcoin balance'),

  t('mlcns.conversion_requested', 'mlcns.conversion_requested', 'transaction', 'info',
    ['input_amount', 'input_asset', 'output_amount', 'output_asset', 'rate'],
    'Conversion request received',
    'Your conversion request has been received.\n\nFrom: {{input_amount}} {{input_asset}}\nTo: {{output_amount}} {{output_asset}}\nRate: {{rate}}\n\nFinal output and fees will be confirmed when the conversion is processed.',
    ['in_app', 'email'],
    'Conversion request received'),

  t('mlcns.conversion_completed', 'mlcns.conversion_completed', 'transaction', 'success',
    ['input_amount', 'input_asset', 'output_amount', 'output_asset', 'rate', 'conversion_reference'],
    'Conversion completed',
    'Your conversion has been completed successfully.\n\nFrom: {{input_amount}} {{input_asset}}\nTo: {{output_amount}} {{output_asset}}\nRate: {{rate}}\nReference: {{conversion_reference}}.',
    ['in_app', 'email'],
    'Conversion completed'),

  t('mlcns.conversion_failed', 'mlcns.conversion_failed', 'transaction', 'warning',
    ['input_amount', 'input_asset', 'user_safe_reason'],
    'Conversion failed',
    'Your conversion of {{input_amount}} {{input_asset}} could not be completed.\nReason: {{user_safe_reason}}.',
    ['in_app', 'email'],
    'Conversion failed'),

  t('mlcns.treasury_event', 'mlcns.treasury_event', 'system', 'info',
    ['event_type', 'mlcns_amount', 'description'],
    'Treasury event',
    'A treasury event has occurred: {{event_type}}.\nAmount: {{mlcns_amount}} MLCNS\n{{description}}',
    ['in_app', 'email'],
    'Mallchain treasury event'),
];

// ─── MALLPOINTS (MLPTS) ──────────────────────────────────────────────

const mlptsTemplates = [
  t('mlpts.earned', 'mlpts.reward_earned', 'campaign', 'success',
    ['amount', 'earning_activity', 'reward_status', 'activity_reference'],
    'Mallpoints earned',
    'Congratulations! You have earned {{amount}} MLPTS from {{earning_activity}}.\n\nStatus: {{reward_status}}\nReference: {{activity_reference}}.',
    ['in_app', 'email'],
    'Mallpoints earned!'),

  t('mlpts.pending', 'mlpts.reward_pending', 'campaign', 'info',
    ['amount', 'earning_activity'],
    'Mallpoints pending approval',
    'You have earned {{amount}} MLPTS from {{earning_activity}}. The reward is pending verification and is not yet available to spend or convert.',
    ['in_app', 'email'],
    'Mallpoints pending approval'),

  t('mlpts.approved', 'mlpts.reward_approved', 'campaign', 'success',
    ['amount'],
    'Mallpoints approved',
    'Your reward of {{amount}} MLPTS has been approved and credited to your available Mallpoints balance.',
    ['in_app', 'email'],
    'Mallpoints approved'),

  t('mlpts.rejected', 'mlpts.reward_rejected', 'campaign', 'warning',
    ['amount', 'user_safe_reason'],
    'Mallpoints reward rejected',
    'Your reward request for {{amount}} MLPTS was not approved.\n\nReason: {{user_safe_reason}}.\n\nIf an appeal is available, you can submit it through your dashboard.',
    ['in_app', 'email'],
    'Mallpoints reward rejected'),

  t('mlpts.used', 'mlpts.used', 'campaign', 'info',
    ['amount', 'use_description', 'remaining_balance'],
    'Mallpoints used',
    'You have used {{amount}} MLPTS for {{use_description}}.\nRemaining available balance: {{remaining_balance}} MLPTS.',
    ['in_app', 'email'],
    'Mallpoints used'),

  t('mlpts.cycle_opened', 'mlpts.emission_cycle_opened', 'campaign', 'info',
    ['cycle_id', 'total_pool', 'window_start', 'window_end'],
    'Monthly reward cycle opened',
    'The monthly Mallpoints reward cycle is now open.\n\nCycle: {{cycle_id}}\nTotal pool: {{total_pool}} MLPTS\nClaim window: {{window_start}} to {{window_end}}.',
    ['in_app', 'email'],
    'Monthly reward cycle opened'),

  t('mlpts.allocation_issued', 'mlpts.allocation_issued', 'campaign', 'success',
    ['amount', 'cycle_id'],
    'Monthly allocation issued',
    'Your monthly Mallpoints allocation of {{amount}} MLPTS has been issued for cycle {{cycle_id}}.',
    ['in_app', 'email'],
    'Monthly allocation issued'),

  t('mlpts.pool_depleted', 'mlpts.pool_depleted', 'campaign', 'warning',
    ['cycle_id'],
    'Reward pool depleted',
    'The reward pool for cycle {{cycle_id}} has been fully allocated. No further claims can be processed for this cycle.',
    ['in_app', 'email'],
    'Reward pool depleted'),

  t('mlpts.claim_window_opened', 'mlpts.claim_window_opened', 'campaign', 'info',
    ['window_end'],
    'Claim window opened',
    'Your Mallpoints claim window is now open. Submit your claim before {{window_end}}.',
    ['in_app', 'email'],
    'Mallpoints claim window opened'),

  t('mlpts.claim_window_closed', 'mlpts.claim_window_closed', 'campaign', 'warning', [],
    'Claim window closed',
    'The Mallpoints claim window has closed. Unclaimed allocations will be handled according to the current cycle rules.',
    ['in_app', 'email'],
    'Mallpoints claim window closed'),

  t('mlpts.conversion_eligible', 'mlpts.conversion_eligible', 'campaign', 'info',
    ['available_amount', 'conversion_rate', 'estimated_output'],
    'Conversion eligibility confirmed',
    'Your account is eligible to request a Mallpoints conversion during the current conversion window.\n\nAvailable amount: {{available_amount}} MLPTS\nApplicable conversion rate: {{conversion_rate}}\nEstimated output: {{estimated_output}} MLCNS\n\nFinal output and fees, if any, will be confirmed when the conversion is processed.',
    ['in_app', 'email'],
    'You are eligible to convert Mallpoints'),

  t('mlpts.badge_required', 'mlpts.badge_required', 'campaign', 'warning',
    ['required_badge'],
    'Badge required for conversion',
    'A qualifying Mallchain badge is required to convert MLPTS under the current conversion rules.\nRequired badge: {{required_badge}}\n\nYour Mallpoints balance remains subject to the existing account and reward rules. Review the eligibility requirements in your account.',
    ['in_app', 'email'],
    'Badge required for Mallpoints conversion'),

  t('mlpts.conversion_window_opening', 'mlpts.conversion_window_opening', 'campaign', 'info',
    ['window_start', 'window_end'],
    'Conversion window reminder',
    'The Mallpoints conversion window will open on {{window_start}} and close on {{window_end}}. Ensure your account meets the eligibility requirements before the window opens.',
    ['in_app', 'email'],
    'Mallpoints conversion window opening soon'),

  t('mlpts.conversion_submitted', 'mlpts.conversion_submitted', 'campaign', 'info',
    ['input_amount', 'rate'],
    'Conversion request submitted',
    'Your Mallpoints conversion request has been submitted.\n\nAmount: {{input_amount}} MLPTS\nApplicable rate: {{rate}}\n\nYou will be notified when the conversion is processed.',
    ['in_app', 'email'],
    'Mallpoints conversion submitted'),

  t('mlpts.conversion_completed', 'mlpts.conversion_completed', 'campaign', 'success',
    ['input_amount', 'output_amount', 'rate', 'conversion_reference'],
    'Conversion completed',
    'Your Mallpoints conversion has been completed successfully.\n\nInput: {{input_amount}} MLPTS\nOutput: {{output_amount}} MLCNS\nRate: {{rate}}\nReference: {{conversion_reference}}.',
    ['in_app', 'email'],
    'Mallpoints conversion completed'),

  t('mlpts.swap_in_completed', 'mlpts.swap_in_completed', 'campaign', 'success',
    ['input_amount', 'output_amount', 'rate', 'swap_reference'],
    'Swap into Mallpoints completed',
    'Your Mallcoin swap has been completed and the Mallpoints are in your balance.\n\nPaid: {{input_amount}} MLCNS\nReceived: {{output_amount}} MLPTS\nRate applied: {{rate}}\nTransaction reference: {{swap_reference}}.',
    ['in_app', 'email'],
    'Mallcoin swapped into Mallpoints'),

  t('mlpts.conversion_rejected', 'mlpts.conversion_rejected', 'campaign', 'warning',
    ['input_amount', 'user_safe_reason'],
    'Conversion rejected',
    'Your Mallpoints conversion request for {{input_amount}} MLPTS was not approved.\nReason: {{user_safe_reason}}.',
    ['in_app', 'email'],
    'Mallpoints conversion rejected'),

  t('mlpts.cycle_settled', 'mlpts.cycle_settled', 'campaign', 'info',
    ['cycle_id', 'total_distributed', 'total_burned'],
    'Monthly reward cycle settled',
    'The monthly reward cycle {{cycle_id}} has been settled.\n\nTotal distributed: {{total_distributed}} MLPTS\nUnused allocation burned: {{total_burned}} MLPTS.',
    ['in_app', 'email'],
    'Monthly reward cycle settled'),

  t('mlpts.allocation_burned', 'mlpts.allocation_burned', 'campaign', 'info',
    ['amount', 'cycle_id'],
    'Unused allocation burned',
    '{{amount}} MLPTS from cycle {{cycle_id}} has been burned as unused. This record is auditable on the Mallchain ledger.',
    ['in_app', 'email'],
    'Unused Mallpoints allocation burned'),
];

// ─── MINING: CAMPAIGNS, TASKS, VALIDATORS ────────────────────────────

const miningTemplates = [
  t('mining.campaign_created', 'mining.campaign_created', 'campaign', 'success',
    ['campaign_name', 'platform_name', 'task_type', 'budget_amount', 'campaign_status'],
    'Campaign created',
    'Your mining campaign, "{{campaign_name}}", has been created successfully.\n\nPlatform: {{platform_name}}\nTask: {{task_type}}\nReward budget: {{budget_amount}} MLPTS\nStatus: {{campaign_status}}.',
    ['in_app', 'email'],
    'Mining campaign created'),

  t('mining.campaign_submitted', 'mining.campaign_submitted', 'campaign', 'info',
    ['campaign_name'],
    'Campaign submitted for review',
    'Your campaign "{{campaign_name}}" has been submitted for review. It will become available to participants once it meets the applicable approval requirements.',
    ['in_app', 'email'],
    'Campaign submitted for review'),

  t('mining.campaign_approved', 'mining.campaign_approved', 'campaign', 'success',
    ['campaign_name', 'campaign_status'],
    'Campaign approved',
    'Your campaign "{{campaign_name}}" has been approved and is now {{campaign_status}}.',
    ['in_app', 'email'],
    'Campaign approved'),

  t('mining.campaign_rejected', 'mining.campaign_rejected', 'campaign', 'warning',
    ['campaign_name', 'user_safe_reason'],
    'Campaign rejected',
    'Your campaign "{{campaign_name}}" was not approved.\n\nReason: {{user_safe_reason}}.\n\nPlease review the campaign requirements before resubmitting, if resubmission is permitted.',
    ['in_app', 'email'],
    'Campaign rejected'),

  t('mining.campaign_budget_low', 'mining.campaign_budget_low', 'campaign', 'warning',
    ['campaign_name', 'remaining_budget', 'percentage_remaining'],
    'Campaign budget running low',
    'Your campaign "{{campaign_name}}" has {{remaining_budget}} MLPTS remaining, approximately {{percentage_remaining}}% of its original budget.\n\nReview the campaign budget to determine whether any action is required.',
    ['in_app', 'email'],
    'Campaign budget running low'),

  t('mining.campaign_completed', 'mining.campaign_completed', 'campaign', 'success',
    ['campaign_name', 'approved_submissions', 'rejected_submissions', 'total_distributed'],
    'Campaign completed',
    'Your campaign "{{campaign_name}}" has ended.\n\nApproved submissions: {{approved_submissions}}\nRejected submissions: {{rejected_submissions}}\nRewards distributed: {{total_distributed}} MLPTS.',
    ['in_app', 'email'],
    'Campaign completed'),

  t('mining.task_available', 'mining.task_available', 'campaign', 'info',
    ['task_name', 'reward_amount'],
    'New eligible task',
    'A new task is available: {{task_name}}.\nReward: {{reward_amount}} MLPTS.\nReview its requirements and reward before participating.',
    ['in_app', 'email'],
    'New mining task available'),

  t('mining.task_started', 'mining.task_started', 'campaign', 'info',
    ['campaign_name'],
    'Task started',
    'You have started "{{campaign_name}}". Follow the task instructions and submission requirements.',
    ['in_app'],
    'Task started'),

  t('mining.proof_submitted', 'mining.proof_submitted', 'campaign', 'info',
    ['campaign_name', 'submission_reference'],
    'Proof submitted',
    'Your proof for "{{campaign_name}}" has been received and is awaiting validation.\nReference: {{submission_reference}}.',
    ['in_app', 'email'],
    'Proof submitted'),

  t('mining.proof_accepted', 'mining.proof_accepted', 'campaign', 'info',
    ['campaign_name', 'submission_reference'],
    'Proof accepted for review',
    'Your submission for "{{campaign_name}}" has passed the initial checks and is awaiting the required review. This is not yet final reward approval.\nReference: {{submission_reference}}.',
    ['in_app', 'email'],
    'Proof accepted for review'),

  t('mining.proof_approved', 'mining.proof_approved', 'campaign', 'success',
    ['campaign_name', 'reward_amount', 'submission_reference'],
    'Proof approved',
    'Your submission for "{{campaign_name}}" has been approved. {{reward_amount}} MLPTS has been credited to your available balance.\nReference: {{submission_reference}}.',
    ['in_app', 'email'],
    'Proof approved — reward credited'),

  t('mining.proof_rejected', 'mining.proof_rejected', 'campaign', 'warning',
    ['campaign_name', 'user_safe_reason'],
    'Proof rejected',
    'Your submission for "{{campaign_name}}" was not approved.\nReason: {{user_safe_reason}}.\nYou may appeal if the campaign rules permit it.',
    ['in_app', 'email'],
    'Proof rejected'),

  t('mining.duplicate_detected', 'mining.duplicate_detected', 'campaign', 'warning',
    ['campaign_name'],
    'Duplicate detected',
    'This activity appears to match a submission already recorded for "{{campaign_name}}". No additional reward has been issued for the duplicate submission.',
    ['in_app', 'email'],
    'Duplicate submission detected'),

  t('mining.task_cancelled', 'mining.task_cancelled', 'campaign', 'warning',
    ['campaign_name', 'submission_status'],
    'Task cancelled',
    '"{{campaign_name}}" has been cancelled.\nYour submission and reward status: {{submission_status}}.',
    ['in_app', 'email'],
    'Task cancelled'),

  t('mining.task_expired', 'mining.task_expired', 'campaign', 'info',
    ['campaign_name'],
    'Task expired',
    'The submission window for "{{campaign_name}}" has closed. Check your activity history for the final status.',
    ['in_app', 'email'],
    'Task expired'),

  t('mining.validation_assigned', 'mining.validation_assigned', 'campaign', 'info',
    ['campaign_name', 'submission_reference'],
    'New validation assigned',
    'A submission requires your review.\nCampaign: {{campaign_name}}\nReference: {{submission_reference}}\n\nReview it according to the validation criteria.',
    ['in_app', 'email'],
    'New validation assigned'),

  t('mining.validation_submitted', 'mining.validation_submitted', 'campaign', 'info',
    ['submission_reference'],
    'Validation submitted',
    'Your assessment has been recorded for submission {{submission_reference}}.',
    ['in_app'],
    'Validation submitted'),

  t('mining.validation_finalized', 'mining.validation_finalized', 'campaign', 'info',
    ['submission_reference', 'final_decision'],
    'Validation decision finalised',
    'The submission {{submission_reference}} has reached a final decision: {{final_decision}}.',
    ['in_app', 'email'],
    'Validation decision finalised'),

  t('mining.validator_reward', 'mining.validator_reward', 'campaign', 'success',
    ['reward_amount', 'submission_reference'],
    'Validator reward issued',
    'Your approved validation contribution earned {{reward_amount}} MLPTS.\nSubmission: {{submission_reference}}.',
    ['in_app', 'email'],
    'Validator reward issued'),

  t('mining.validator_performance', 'mining.validator_performance', 'campaign', 'warning',
    ['accuracy_rate'],
    'Validator performance alert',
    'Your validation accuracy or participation requires attention.\nCurrent accuracy: {{accuracy_rate}}%.\nReview the published validator standards.',
    ['in_app', 'email'],
    'Validator performance alert'),

  t('mining.validator_reward_withheld', 'mining.validator_reward_withheld', 'campaign', 'warning',
    ['review_reason'],
    'Validator reward withheld',
    'Your reward is pending a review of: {{review_reason}}.',
    ['in_app', 'email'],
    'Validator reward withheld'),

  t('mining.validator_suspended', 'mining.validator_suspended', 'security', 'critical',
    ['user_safe_reason', 'appeal_details'],
    'Validator access suspended',
    'Your validation privileges have been suspended pending review.\nReason: {{user_safe_reason}}\nAppeal details: {{appeal_details}}.',
    ['in_app', 'email'],
    'Validator access suspended'),
];

// ─── MARKETPLACE ─────────────────────────────────────────────────────

const marketplaceTemplates = [
  t('marketplace.order_placed', 'marketplace.order_placed', 'transaction', 'success',
    ['order_number', 'item_name', 'order_total', 'currency', 'order_status'],
    'Order placed',
    'Your order {{order_number}} has been placed successfully.\n\nItem: {{item_name}}\nTotal: {{order_total}} {{currency}}\nStatus: {{order_status}}.',
    ['in_app', 'email'],
    'Order placed successfully'),

  t('marketplace.new_order', 'marketplace.new_order', 'transaction', 'info',
    ['order_number', 'item_name', 'order_total', 'currency'],
    'New order received',
    'You have received a new order, {{order_number}}.\n\nItem: {{item_name}}\nOrder total: {{order_total}} {{currency}}\n\nPlease review the order and complete the next required step.',
    ['in_app', 'email'],
    'New order received'),

  t('marketplace.payment_received', 'marketplace.payment_received', 'transaction', 'success',
    ['order_number', 'amount', 'currency', 'reference_id'],
    'Payment received',
    'Payment for order {{order_number}} has been confirmed.\nAmount: {{amount}} {{currency}}\nReference: {{reference_id}}.',
    ['in_app', 'email'],
    'Payment received'),

  t('marketplace.order_dispatched', 'marketplace.order_dispatched', 'transaction', 'info',
    ['order_number', 'tracking_reference'],
    'Order dispatched',
    'Order {{order_number}} has been dispatched.\nTracking reference: {{tracking_reference}}.',
    ['in_app', 'email'],
    'Order dispatched'),

  t('marketplace.order_completed', 'marketplace.order_completed', 'transaction', 'success',
    ['order_number'],
    'Order completed',
    'Order {{order_number}} has been marked as completed. Visit your order history to review the transaction and any available next steps.',
    ['in_app', 'email'],
    'Order completed'),

  t('marketplace.order_cancelled', 'marketplace.order_cancelled', 'transaction', 'warning',
    ['order_number', 'user_safe_reason', 'refund_status'],
    'Order cancelled',
    'Order {{order_number}} has been cancelled.\n\nReason: {{user_safe_reason}}\nRefund status: {{refund_status}}.',
    ['in_app', 'email'],
    'Order cancelled'),

  t('marketplace.product_published', 'marketplace.product_published', 'campaign', 'success',
    ['listing_name'],
    'Product published',
    'Your listing "{{listing_name}}" is now published on The Market Place.',
    ['in_app', 'email'],
    'Listing published'),

  t('marketplace.listing_under_review', 'marketplace.listing_under_review', 'campaign', 'info',
    ['listing_name'],
    'Listing under review',
    'Your listing "{{listing_name}}" is awaiting moderation.',
    ['in_app', 'email'],
    'Listing under review'),

  t('marketplace.listing_rejected', 'marketplace.listing_rejected', 'campaign', 'warning',
    ['listing_name', 'user_safe_reason'],
    'Listing rejected',
    'Your listing "{{listing_name}}" was not approved.\nReason: {{user_safe_reason}}.',
    ['in_app', 'email'],
    'Listing rejected'),

  t('marketplace.listing_updated', 'marketplace.listing_updated', 'campaign', 'info',
    ['listing_name'],
    'Listing updated',
    'Your changes to "{{listing_name}}" have been saved successfully.',
    ['in_app'],
    'Listing updated'),

  t('marketplace.listing_unavailable', 'marketplace.listing_unavailable', 'campaign', 'warning',
    ['listing_name'],
    'Listing unavailable',
    '"{{listing_name}}" is no longer available for purchase.',
    ['in_app', 'email'],
    'Listing unavailable'),

  t('marketplace.inventory_alert', 'marketplace.inventory_alert', 'campaign', 'warning',
    ['listing_name', 'units_remaining'],
    'Inventory alert',
    'Inventory for "{{listing_name}}" has reached {{units_remaining}} units.',
    ['in_app', 'email'],
    'Low inventory alert'),

  t('marketplace.seller_verification_required', 'marketplace.seller_verification_required', 'security', 'warning', [],
    'Seller verification required',
    'Complete the required seller verification steps to access the restricted seller functions.',
    ['in_app', 'email'],
    'Seller verification required'),

  t('marketplace.payout_requested', 'marketplace.payout_requested', 'transaction', 'info',
    ['amount', 'currency'],
    'Payout requested',
    'Your payout request for {{amount}} {{currency}} has been received.',
    ['in_app', 'email'],
    'Payout requested'),

  t('marketplace.payout_completed', 'marketplace.payout_completed', 'transaction', 'success',
    ['amount', 'currency'],
    'Payout completed',
    'Your payout of {{amount}} {{currency}} has been confirmed by the payout service.',
    ['in_app', 'email'],
    'Payout completed'),

  t('marketplace.dispute_opened', 'marketplace.dispute_opened', 'transaction', 'warning',
    ['order_number', 'evidence_deadline'],
    'Dispute opened',
    'A dispute has been opened for order {{order_number}}.\nReview the case details and submit relevant evidence before {{evidence_deadline}}.',
    ['in_app', 'email'],
    'Dispute opened'),

  t('marketplace.dispute_resolved', 'marketplace.dispute_resolved', 'transaction', 'info',
    ['order_number', 'outcome'],
    'Dispute resolved',
    'The dispute for order {{order_number}} has been resolved.\nOutcome: {{outcome}}.',
    ['in_app', 'email'],
    'Dispute resolved'),

  t('marketplace.creator_profile_published', 'marketplace.creator_profile_published', 'campaign', 'success', [],
    'Creator profile published',
    'Your creator profile is now published. You can manage your profile and eligible marketplace offerings from your dashboard.',
    ['in_app', 'email'],
    'Creator profile published'),

  t('marketplace.creator_submission_approved', 'marketplace.creator_submission_approved', 'campaign', 'success',
    ['submission_name'],
    'Creator submission approved',
    'Your submission "{{submission_name}}" has been approved.',
    ['in_app', 'email'],
    'Creator submission approved'),

  t('marketplace.referral_recorded', 'marketplace.referral_recorded', 'campaign', 'info',
    ['referral_reference'],
    'Referral recorded',
    'Your referral has been recorded successfully.\nReference: {{referral_reference}}\nAny reward is subject to the applicable referral rules and eligibility checks.',
    ['in_app', 'email'],
    'Referral recorded'),

  t('marketplace.referral_reward_confirmed', 'marketplace.referral_reward_confirmed', 'campaign', 'success',
    ['amount', 'referral_reference'],
    'Referral reward confirmed',
    'Your referral reward of {{amount}} MLCNS has been credited.\nReferral reference: {{referral_reference}}.',
    ['in_app', 'email'],
    'Referral reward confirmed'),

  t('marketplace.referral_reward_pending', 'marketplace.referral_reward_pending', 'campaign', 'info',
    ['referral_reference'],
    'Referral reward pending',
    'Your referral activity is recorded but the reward has not yet been finalised.\nReference: {{referral_reference}}.',
    ['in_app', 'email'],
    'Referral reward pending'),

  t('marketplace.referral_reward_rejected', 'marketplace.referral_reward_rejected', 'campaign', 'warning',
    ['user_safe_reason'],
    'Referral reward rejected',
    'Your referral reward was not approved.\nReason: {{user_safe_reason}}.',
    ['in_app', 'email'],
    'Referral reward rejected'),

  t('marketplace.agent_assignment', 'marketplace.agent_assignment', 'campaign', 'info',
    ['activity_name'],
    'Agent assignment',
    'You have been assigned a new agent activity: {{activity_name}}.\nReview the scope, responsibilities, and status in your dashboard.',
    ['in_app', 'email'],
    'New agent assignment'),

  t('marketplace.agent_commission', 'marketplace.agent_commission', 'campaign', 'success',
    ['commission_amount', 'activity_name'],
    'Agent commission confirmed',
    'A commission of {{commission_amount}} has been confirmed for activity: {{activity_name}}.',
    ['in_app', 'email'],
    'Agent commission confirmed'),

  t('marketplace.review_received', 'marketplace.review_received', 'campaign', 'info',
    ['listing_name'],
    'Review received',
    'A new review has been submitted for "{{listing_name}}". Review it in your seller dashboard.',
    ['in_app', 'email'],
    'New review received'),

  t('marketplace.review_published', 'marketplace.review_published', 'campaign', 'info',
    ['listing_name'],
    'Review published',
    'Your review of "{{listing_name}}" has been published.',
    ['in_app', 'email'],
    'Review published'),

  t('marketplace.application_received', 'marketplace.application_received', 'campaign', 'info',
    ['position_title'],
    'Application received',
    'Your application for "{{position_title}}" has been received and is being reviewed.',
    ['in_app', 'email'],
    'Application received'),

  t('marketplace.application_viewed', 'marketplace.application_viewed', 'campaign', 'info',
    ['position_title'],
    'Application viewed',
    'Your application for "{{position_title}}" has been viewed by the employer.',
    ['in_app', 'email'],
    'Application viewed'),

  t('marketplace.interview_invitation', 'marketplace.interview_invitation', 'campaign', 'success',
    ['position_title', 'company_name'],
    'Interview invitation',
    'You have been invited to interview for "{{position_title}}" at {{company_name}}.\nCheck your dashboard for details and to respond.',
    ['in_app', 'email'],
    'Interview invitation'),

  t('marketplace.application_status_updated', 'marketplace.application_status_updated', 'campaign', 'info',
    ['position_title', 'new_status'],
    'Application status updated',
    'Your application for "{{position_title}}" has been updated.\nNew status: {{new_status}}.',
    ['in_app', 'email'],
    'Application status updated'),
];

// ─── BADGES & ELIGIBILITY ────────────────────────────────────────────

const badgeTemplates = [
  t('badge.awarded', 'badge.awarded', 'badge', 'success',
    ['badge_name', 'award_reason'],
    'Badge awarded',
    'Congratulations! You have been awarded the {{badge_name}} badge.\n\nAwarded for: {{award_reason}}\n\nYour newly available privileges are listed in your Mallchain account.',
    ['in_app', 'email'],
    'Badge awarded!'),

  t('badge.application_received', 'badge.application_received', 'badge', 'info',
    ['badge_name'],
    'Badge application received',
    'Your application for the {{badge_name}} badge has been received.\nStatus: Under review.',
    ['in_app', 'email'],
    'Badge application received'),

  t('badge.application_declined', 'badge.application_declined', 'badge', 'warning',
    ['badge_name', 'user_safe_reason'],
    'Badge application declined',
    'Your application for the {{badge_name}} badge was not approved.\nReason: {{user_safe_reason}}.',
    ['in_app', 'email'],
    'Badge application declined'),

  t('badge.expiring', 'badge.expiring', 'badge', 'warning',
    ['badge_name', 'expiry_date'],
    'Badge expiring',
    'Your {{badge_name}} badge is due to expire on {{expiry_date}}.\nReview the renewal requirements to avoid interruption to any features that depend on this badge.',
    ['in_app', 'email'],
    'Badge expiring soon'),

  t('badge.eligibility_changed', 'badge.eligibility_changed', 'badge', 'warning',
    ['feature_name', 'change_reason'],
    'Feature eligibility changed',
    'Your access to {{feature_name}} has changed because {{change_reason}}.\nReview your account to understand the impact and available next steps.',
    ['in_app', 'email'],
    'Feature eligibility changed'),
];

// ─── BLOCKCHAIN NETWORK ──────────────────────────────────────────────

const networkTemplates = [
  t('network.connected', 'network.connected', 'system', 'success',
    ['latest_block'],
    'Network connected',
    'Mallchain is connected to the network.\nLatest block: {{latest_block}}.',
    ['in_app'],
    'Network connected'),

  t('network.block_produced', 'network.block_produced', 'system', 'info',
    ['block_height', 'validator_address'],
    'Block produced',
    'New block produced at height {{block_height}} by validator {{validator_address}}.',
    ['in_app'],
    'Block produced'),

  t('network.validator_joined', 'network.validator_joined', 'system', 'info',
    ['validator_address'],
    'New validator joined',
    'A new validator has joined the Mallchain network: {{validator_address}}.',
    ['in_app'],
    'New validator joined'),

  t('network.validator_left', 'network.validator_left', 'system', 'warning',
    ['validator_address'],
    'Validator left',
    'Validator {{validator_address}} has left the active validator set.',
    ['in_app'],
    'Validator left'),

  t('network.rpc_unavailable', 'network.rpc_unavailable', 'system', 'critical',
    ['network_name', 'incident_id'],
    'Network RPC unavailable',
    'The Mallchain {{network_name}} RPC endpoint is currently unavailable.\nIncident ID: {{incident_id}}\n\nSome features may be temporarily limited. The team has been notified.',
    ['in_app', 'email'],
    'Network RPC unavailable'),

  t('network.rpc_restored', 'network.rpc_restored', 'system', 'success',
    ['network_name', 'incident_id'],
    'Network RPC restored',
    'The Mallchain {{network_name}} RPC endpoint has been restored.\nIncident {{incident_id}} is now resolved.',
    ['in_app', 'email'],
    'Network RPC restored'),

  t('network.high_latency', 'network.high_latency', 'system', 'warning',
    ['latency_ms', 'network_name'],
    'High network latency',
    'The Mallchain {{network_name}} is experiencing higher than normal latency ({{latency_ms}}ms).\nTransactions may take longer to confirm.',
    ['in_app'],
    'High network latency'),

  t('network.chain_reorg', 'network.chain_reorg', 'system', 'warning',
    ['reorg_depth', 'block_height'],
    'Chain reorganization',
    'A chain reorganization has occurred at block height {{block_height}} (depth: {{reorg_depth}}).\nAffected transactions are being reprocessed.',
    ['in_app'],
    'Chain reorganization detected'),

  t('network.node_sync_complete', 'network.node_sync_complete', 'system', 'success',
    ['block_height'],
    'Node sync complete',
    'Your Mallchain node has completed synchronization.\nCurrent block height: {{block_height}}.',
    ['in_app'],
    'Node sync complete'),

  t('network.maintenance_scheduled', 'network.maintenance_scheduled', 'system', 'warning',
    ['maintenance_start', 'maintenance_end', 'description'],
    'Scheduled maintenance',
    'Mallchain will undergo scheduled maintenance.\n\nStart: {{maintenance_start}}\nEnd: {{maintenance_end}}\nDetails: {{description}}\n\nSome services may be temporarily unavailable during this window.',
    ['in_app', 'email'],
    'Scheduled maintenance'),

  t('network.upgrade_applied', 'network.upgrade_applied', 'system', 'success',
    ['version', 'block_height'],
    'Network upgrade applied',
    'Mallchain network upgrade to version {{version}} has been applied at block height {{block_height}}.',
    ['in_app', 'email'],
    'Network upgrade applied'),

  t('network.governance_proposal', 'network.governance_proposal', 'governance', 'info',
    ['proposal_id', 'proposal_title'],
    'Network governance proposal',
    'A new governance proposal affects the Mallchain network: {{proposal_title}} ({{proposal_id}}).\nReview and vote in your governance dashboard.',
    ['in_app', 'email'],
    'Network governance proposal'),
];

// ─── SECURITY ────────────────────────────────────────────────────────

const securityTemplates = [
  t('security.login_detected', 'security.login_detected', 'security', 'info',
    ['event_time', 'device_name', 'ip_address', 'location'],
    'New login detected',
    'A new login to your Mallchain account was detected.\n\nTime: {{event_time}}\nDevice: {{device_name}}\nIP: {{ip_address}}\nLocation: {{location}}\n\nIf this was not you, secure your account immediately.',
    ['in_app', 'email'],
    'New login detected'),

  t('security.failed_login', 'security.failed_login', 'security', 'warning',
    ['ip_address', 'attempt_count'],
    'Failed login attempt',
    'There have been {{attempt_count}} failed login attempts to your Mallchain account from IP {{ip_address}}.\n\nIf this was not you, consider changing your password and enabling two-factor authentication.',
    ['in_app', 'email'],
    'Failed login attempts detected'),

  t('security.session_expired', 'security.session_expired', 'security', 'info', [],
    'Session expired',
    'Your Mallchain session has expired due to inactivity. Please sign in again to continue.',
    ['in_app'],
    'Session expired'),

  t('security.suspicious_activity', 'security.suspicious_activity', 'security', 'critical',
    ['activity_description'],
    'Suspicious activity detected',
    'Suspicious activity has been detected on your Mallchain account.\n\nDetails: {{activity_description}}\n\nYour account has been temporarily secured. Please sign in to review and take appropriate action.',
    ['in_app', 'email', 'sms'],
    'Suspicious activity detected'),

  t('security.account_locked', 'security.account_locked', 'security', 'critical',
    ['lock_reason', 'unlock_method'],
    'Account locked',
    'Your Mallchain account has been locked.\nReason: {{lock_reason}}\n\nTo unlock your account: {{unlock_method}}.',
    ['in_app', 'email', 'sms'],
    'Account locked'),

  t('security.account_unlocked', 'security.account_unlocked', 'security', 'info', [],
    'Account unlocked',
    'Your Mallchain account has been unlocked. All features are now available.',
    ['in_app', 'email'],
    'Account unlocked'),

  t('security.compliance_alert', 'security.compliance_alert', 'security', 'critical',
    ['alert_type', 'required_action'],
    'Compliance alert',
    'A compliance alert has been raised on your account.\nType: {{alert_type}}\nRequired action: {{required_action}}\n\nPlease review and resolve this at your earliest convenience.',
    ['in_app', 'email'],
    'Compliance alert'),

  t('security.kyc_submitted', 'security.kyc_submitted', 'security', 'info', [],
    'KYC submitted',
    'Your KYC verification has been submitted for review. You will be notified when the review is complete.',
    ['in_app', 'email'],
    'KYC verification submitted'),

  t('security.kyc_approved', 'security.kyc_approved', 'security', 'success',
    ['kyc_level'],
    'KYC approved',
    'Your KYC verification has been approved.\nVerification level: {{kyc_level}}\nYou now have access to additional features.',
    ['in_app', 'email'],
    'KYC verification approved'),

  t('security.kyc_rejected', 'security.kyc_rejected', 'security', 'warning',
    ['user_safe_reason'],
    'KYC rejected',
    'Your KYC verification was not approved.\nReason: {{user_safe_reason}}\n\nYou may resubmit with the required corrections.',
    ['in_app', 'email'],
    'KYC verification rejected'),

  t('security.transfer_held', 'security.transfer_held', 'security', 'critical',
    ['amount', 'asset', 'reference_id'],
    'Transfer held for review',
    'A transfer of {{amount}} {{asset}} has been held for security review.\nReference: {{reference_id}}\n\nThis is a protective measure. The transfer will be released once the review is complete.',
    ['in_app', 'email', 'sms'],
    'Transfer held for security review'),
];

// ─── GOVERNANCE ──────────────────────────────────────────────────────

const governanceTemplates = [
  t('governance.proposal_created', 'governance.proposal_created', 'governance', 'info',
    ['proposal_id', 'proposal_title', 'voting_start', 'voting_end'],
    'New governance proposal',
    'A new governance proposal has been created.\n\n{{proposal_title}} ({{proposal_id}})\nVoting period: {{voting_start}} to {{voting_end}}\n\nReview the proposal and prepare to cast your vote.',
    ['in_app', 'email'],
    'New governance proposal'),

  t('governance.voting_started', 'governance.voting_started', 'governance', 'info',
    ['proposal_id', 'proposal_title'],
    'Voting started',
    'Voting has started for: {{proposal_title}} ({{proposal_id}}).\nCast your vote in the governance dashboard.',
    ['in_app', 'email'],
    'Voting has started'),

  t('governance.voting_ended', 'governance.voting_ended', 'governance', 'info',
    ['proposal_id', 'proposal_title', 'outcome'],
    'Voting ended',
    'Voting has ended for: {{proposal_title}} ({{proposal_id}}).\nOutcome: {{outcome}}.',
    ['in_app', 'email'],
    'Voting ended'),

  t('governance.vote_submitted', 'governance.vote_submitted', 'governance', 'info',
    ['proposal_id', 'proposal_title', 'vote_choice'],
    'Vote submitted',
    'Your vote on {{proposal_title}} has been recorded.\nYour choice: {{vote_choice}}.',
    ['in_app', 'email'],
    'Vote recorded'),

  t('governance.proposal_executed', 'governance.proposal_executed', 'governance', 'success',
    ['proposal_id', 'proposal_title'],
    'Proposal executed',
    'Governance proposal {{proposal_title}} ({{proposal_id}}) has been executed successfully.\nThe changes are now in effect.',
    ['in_app', 'email'],
    'Proposal executed'),
];

// ─── ADMINISTRATION ──────────────────────────────────────────────────

const adminTemplates = [
  t('admin.permissions_changed', 'admin.permissions_changed', 'system', 'critical',
    ['admin_identifier', 'admin_action', 'audit_reference'],
    'Admin permissions changed',
    'Administrative permissions have been modified.\n\nAdministrator: {{admin_identifier}}\nAction: {{admin_action}}\nAudit reference: {{audit_reference}}.',
    ['in_app', 'email'],
    'Admin permissions changed'),

  t('admin.user_suspended', 'admin.user_suspended', 'system', 'critical',
    ['user_identifier', 'reason', 'duration'],
    'User suspended',
    'User {{user_identifier}} has been suspended.\nReason: {{reason}}\nDuration: {{duration}}.',
    ['in_app', 'email'],
    'User suspended'),

  t('admin.user_unsuspended', 'admin.user_unsuspended', 'system', 'info',
    ['user_identifier'],
    'User unsuspended',
    'User {{user_identifier}} has been unsuspended. All features have been restored.',
    ['in_app', 'email'],
    'User unsuspended'),

  t('admin.system_maintenance', 'admin.system_maintenance', 'system', 'warning',
    ['maintenance_start', 'maintenance_end', 'affected_services'],
    'System maintenance',
    'Mallchain will undergo system maintenance.\n\nStart: {{maintenance_start}}\nEnd: {{maintenance_end}}\nAffected services: {{affected_services}}',
    ['in_app', 'email'],
    'System maintenance scheduled'),

  t('admin.audit_log_entry', 'admin.audit_log_entry', 'system', 'info',
    ['action_type', 'actor_identifier', 'audit_reference'],
    'Audit log entry',
    'An administrative action has been recorded.\n\nAction: {{action_type}}\nActor: {{actor_identifier}}\nReference: {{audit_reference}}.',
    ['in_app'],
    'Audit log entry'),
];

// ─── SUPPORT ─────────────────────────────────────────────────────────

const supportTemplates = [
  t('support.ticket_created', 'support.ticket_created', 'system', 'info',
    ['ticket_number'],
    'Support ticket created',
    'Your support request {{ticket_number}} has been received. A member of the team will respond shortly.',
    ['in_app', 'email'],
    'Support ticket created'),

  t('support.ticket_response', 'support.ticket_response', 'system', 'info',
    ['ticket_number'],
    'Support response received',
    'There is a new response to support ticket {{ticket_number}}.\nCheck your dashboard to view the response.',
    ['in_app', 'email'],
    'New response to your support ticket'),

  t('support.ticket_resolved', 'support.ticket_resolved', 'system', 'success',
    ['ticket_number'],
    'Support ticket resolved',
    'Support ticket {{ticket_number}} has been marked as resolved.\nYou can reopen it if the available support policy allows.',
    ['in_app', 'email'],
    'Support ticket resolved'),

  t('support.complaint_escalated', 'support.complaint_escalated', 'system', 'warning',
    ['case_number'],
    'Complaint escalated',
    'Your case {{case_number}} has been escalated for further review.',
    ['in_app', 'email'],
    'Complaint escalated'),
];

// ─── COMBINED CATALOGUE ──────────────────────────────────────────────

const templates = [
  ...accountTemplates,
  ...walletTemplates,
  ...mlcnsTemplates,
  ...mlptsTemplates,
  ...miningTemplates,
  ...marketplaceTemplates,
  ...badgeTemplates,
  ...networkTemplates,
  ...securityTemplates,
  ...governanceTemplates,
  ...adminTemplates,
  ...supportTemplates,
];

const templateByEvent = new Map();
const templateById = new Map();
for (const tpl of templates) {
  templateByEvent.set(tpl.eventType, tpl);
  templateById.set(tpl.id, tpl);
}

module.exports = {
  templates,
  templateByEvent,
  templateById,
};
