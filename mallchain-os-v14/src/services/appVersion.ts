/**
 * The version this bundle was built as.
 *
 * vite.config.ts inlines `__APP_VERSION__` from package.json, so the number a
 * person reads here is the number the release was cut with — not a string someone
 * remembered to edit in three files. `appVersion.test.ts` fails the suite if the
 * Android and desktop shells are stamped with anything else, because an update
 * check that compares against a drifted version is worse than no check at all.
 */
export const APP_VERSION: string = __APP_VERSION__;
