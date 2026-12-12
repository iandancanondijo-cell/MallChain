/**
 * The privacy switches that decide what an unauthenticated reader may see
 * about an account.
 *
 * Both come from `privacy` on the settings document (Profile & Settings →
 * Privacy) and both default to the visible value, so an account that never
 * opened Settings is treated as visible rather than hidden:
 *  - `profileVisibility` — may others see this account's NAME and PROFILE
 *    PICTURE. Already enforced by routes/identity.js (address→name lookups)
 *    and routes/marketplaceCatalog.js (seller profiles on listings); this
 *    helper is what the leaderboard boards use, because they are
 *    unauthenticated and they were publishing neither switch at all.
 *  - `showActivity` — the Settings UI promises this controls "mining streaks
 *    and completed tasks in the leaderboard views". Nothing on the server
 *    read the field before this file, which made that switch a decoration.
 *
 * The two fail in opposite directions, deliberately:
 *  - identity fails CLOSED, because showing a name or a face without the
 *    account's consent is the thing being guarded against, and an anonymous
 *    looking row is a less informative row rather than a false claim;
 *  - activity fails OPEN, because the default is visible and blanking every
 *    row during a database blip would tell the reader "nobody has earned
 *    anything" — a false statement about the platform, which is a worse
 *    outcome than a temporarily unhidden number.
 */
const UserSettings = require('../models/UserSettings');
const logger = require('./logger');

/** The value that means "identify me". Matches the schema default. */
const PUBLIC = 'public';

/** Only ids that can match a settings document; anything else is not an account id. */
function isAccountId(id) {
  return /^[a-f0-9]{24}$/i.test(String(id));
}

/**
 * Map of account id -> { profileVisibility, showActivity } for a set of ids.
 *
 * Returns null when the read itself failed — NOT an empty Map. An empty Map
 * means "none of these accounts have a settings document, so all of them are
 * on the default", which is a different claim from "the collection could not
 * be read". The helpers below take null as unknown and apply their own
 * fail-open/closed rule.
 */
async function privacyByAccount(accountIds) {
  const ids = [...new Set((accountIds || []).map(String).filter(isAccountId))];
  if (!ids.length) return new Map();
  try {
    const settings = await UserSettings
      .find({ userId: { $in: ids } }, 'userId privacy.profileVisibility privacy.showActivity')
      .lean();
    return new Map(settings.map((s) => [String(s.userId), {
      profileVisibility: s.privacy?.profileVisibility,
      showActivity: s.privacy?.showActivity,
    }]));
  } catch (err) {
    logger.error('profileVisibility', { read: 'privacyByAccount', error: err.message });
    return null;
  }
}

/** May this account be shown by name and profile picture? Unknown = no. */
function isDiscoverable(privacy, accountId) {
  if (!privacy) return false;
  const choice = privacy.get(String(accountId))?.profileVisibility;
  return choice === undefined || choice === PUBLIC;
}

/** May this account's activity be listed? Unknown = yes (the schema default). */
function isActivityShown(privacy, accountId) {
  if (!privacy) return true;
  return privacy.get(String(accountId))?.showActivity !== false;
}

module.exports = { PUBLIC, isAccountId, privacyByAccount, isDiscoverable, isActivityShown };
