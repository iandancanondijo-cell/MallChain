/**
 * Public identity labels for community and transactional surfaces.
 *
 * The username an account chose is the only name shown to other people. The
 * `name` field carries the legal name captured at registration/KYC and must
 * never be rendered beside someone's activity, in a request, or in a
 * notification — so every label goes through this helper rather than falling
 * back to `user.name`.
 */

/** The account's chosen username, trimmed, or null when it has none. */
function usernameOf(user) {
  return String(user?.username || '').trim() || null;
}

/** The label to show for `user`: its username, or a neutral fallback. */
function usernameLabel(user, fallback = 'Mallchain user') {
  return usernameOf(user) || fallback;
}

module.exports = { usernameOf, usernameLabel };
