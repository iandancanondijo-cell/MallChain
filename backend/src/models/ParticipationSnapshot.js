const mongoose = require('mongoose');

/**
 * One row per UTC hour: who led Mallchain's task economy at that instant, and
 * who earned the most inside that hour.
 *
 * Both halves are snapshots because neither can be rebuilt afterwards. The
 * all-time board is derived from TaskSubmission totals, so a table of "the
 * leader at 14:00" only exists if somebody wrote it at 14:00 — recomputing it
 * today answers a different question. And the hourly figure cannot be derived
 * from the board at all: an account that earned 3 MLPTS this hour while sitting
 * 40th overall is invisible in a ranking, which is exactly the participant the
 * hourly view is meant to find.
 *
 * Uniqueness is on `hour`, not on a timestamp, so a retried or manually
 * re-triggered run replaces that hour's row instead of adding a second one: an
 * analytics series with two answers for 03:00 is a series nothing can be
 * plotted from.
 *
 * Only rows the public board may show are stored. `name` is whatever
 * rankedParticipants() decided that account could be identified by — a username
 * when its profile is discoverable, `participant xxxxxx` when it is not — and an
 * account that hid its activity is left out entirely. This collection is
 * readable by any signed-in participant, so a snapshot that ignored those
 * switches would leak around Profile & Settings through the back door.
 */
const ParticipationSnapshotSchema = new mongoose.Schema({
  // 'YYYY-MM-DDTHH' (UTC) — the hour this row summarises.
  hour: { type: String, required: true, unique: true },
  captured_at: { type: Date, default: Date.now },

  all_time: {
    // A failed read is recorded as unavailable with its reason, never as an
    // empty board: "nobody had earned anything at 03:00" is a different claim
    // from "the ranking could not be read at 03:00", and the series has to be
    // able to tell them apart a month later.
    available: { type: Boolean, default: false },
    reason: { type: String },
    participants: { type: Number },
    listed: { type: Number },
    // Ranked participants this row does not carry because they hid activity.
    hidden: { type: Number },
    leader: {
      account: { type: String },
      name: { type: String },
      earned: { type: Number },
      tasks: { type: Number },
      rank_points: { type: Number },
    },
    top: [{
      position: Number,
      account: String,
      name: String,
      earned: Number,
      tasks: Number,
    }],
  },

  hourly: {
    available: { type: Boolean, default: false },
    reason: { type: String },
    // What the hour's figures were counted over, stored rather than implied: a
    // row read two months from now has to say whether it summed only the
    // credits that name an account.
    scope: { type: String },
    leader: {
      account: { type: String },
      name: { type: String },
      earned: { type: Number },
    },
    total_mlpts: { type: Number },
    events: { type: Number },
    // Accounts with a positive credit in the window, and how many of them the
    // privacy switch kept out of `top`. Without these two an hour whose leader
    // row is missing reads the same as an hour nobody earned anything in.
    earners: { type: Number },
    hidden: { type: Number },
    // The window these credits fall in, kept so a reader can tell a quiet hour
    // apart from an hour whose ledger write never landed.
    since: { type: Date },
    until: { type: Date },
    // Purchases and swaps credit the wallet, not an account, so no name can be
    // attached to them without decrypting every user row. They are kept as an
    // hour-level figure rather than dropped, so the screen can say "this hour
    // created X points and only Y of them belong to somebody you can see".
    unaccounted_mlpts: { type: Number },
    unaccounted_events: { type: Number },
    top: [{
      account: String,
      name: String,
      earned: Number,
      events: Number,
    }],
  },
});

ParticipationSnapshotSchema.index({ captured_at: -1 });

module.exports = mongoose.models.ParticipationSnapshot
  || mongoose.model('ParticipationSnapshot', ParticipationSnapshotSchema);
