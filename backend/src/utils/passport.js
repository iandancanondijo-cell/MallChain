const passport = require('passport');
const { googleStrategyCallbackUrl } = require('./googleCallback');
let GoogleStrategy;

// Register Google OAuth strategy only when client ID/secret are provided
if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  GoogleStrategy = require('passport-google-oauth20').Strategy;
  passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    // Default only: the routes pass a per-request redirect_uri derived from
    // the request's public origin (see utils/googleCallback.js), because this
    // module is required once and cannot know which host is serving the flow.
    callbackURL: googleStrategyCallbackUrl()
  }, function(accessToken, refreshToken, profile, cb) {
    cb(null, profile);
  }));
}

passport.serializeUser(function(user, done) { done(null, user); });
passport.deserializeUser(function(obj, done) { done(null, obj); });
