/**
 * Who is online, as far as the community vote is concerned.
 *
 * Socket.IO already knows: every authenticated connection presents the same
 * JWT cookie as an HTTP request, so a user is "online" exactly while at least
 * one of their sockets is connected. Keeping the registry here (rather than
 * querying User.lastSeenAt, which only superadmins update) makes the claim
 * honest for ordinary accounts.
 *
 * The vote route is HTTP, so it consults this registry instead of trusting the
 * caller. A signed-in account with no live socket — a closed tab, a phone in
 * the background — is not an available voter, which is what the product asks
 * for: only people actually present decide whether a post goes live.
 */
const socketsByUser = new Map();

function add(userId, socketId) {
  const key = String(userId);
  let set = socketsByUser.get(key);
  if (!set) {
    set = new Set();
    socketsByUser.set(key, set);
  }
  set.add(String(socketId));
}

function remove(userId, socketId) {
  const key = String(userId);
  const set = socketsByUser.get(key);
  if (!set) return;
  set.delete(String(socketId));
  if (set.size === 0) socketsByUser.delete(key);
}

function isOnline(userId) {
  return socketsByUser.has(String(userId));
}

function onlineUserIds() {
  return [...socketsByUser.keys()];
}

/** How many accounts are present, optionally excluding one (the author). */
function onlineCount({ exclude } = {}) {
  if (!exclude) return socketsByUser.size;
  return [...socketsByUser.keys()].filter((id) => id !== String(exclude)).length;
}

/** Test hook — the registry is process state and would leak between suites. */
function reset() {
  socketsByUser.clear();
}

module.exports = { add, remove, isOnline, onlineUserIds, onlineCount, reset };
