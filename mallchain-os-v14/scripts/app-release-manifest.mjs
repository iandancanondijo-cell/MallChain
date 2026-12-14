/**
 * The release manifest the running app compares itself against.
 *
 * Pure so `src/services/appUpdate.test.ts` can feed the exact object this file
 * writes into the client's parser: an update check is only as good as the two
 * sides agreeing on the shape, and that agreement used to live in a comment.
 *
 * Shape (schema 1):
 *   { schema, updatedAt, webVersion, android: null | { versionName, versionCode,
 *     file, url, bytes, sha256 } }
 */
export const RELEASE_SCHEMA = 1;
export const PRIMARY_APK = 'mallchain-android.apk';

/**
 * versionName / versionCode as `android/app/build.gradle` states them. Gradle is
 * the source: it is what the installer reads, and a manifest stamped from
 * anything else can tell a phone it is current when it is not.
 */
export function readAndroidVersions(gradle) {
  const versionName = /^\s*versionName\s+"([^"]+)"/m.exec(gradle)?.[1] ?? null;
  const versionCode = /^\s*versionCode\s+(\d+)/m.exec(gradle)?.[1] ?? null;
  if (!versionName || !versionCode) return null;
  return { versionName, versionCode: Number(versionCode) };
}

/**
 * @param staged - APKs already copied into the site: `{ name, bytes, sha256 }`
 * @param android - `{ versionName, versionCode }` from build.gradle, or null
 * @param webVersion - package.json version of the build being published
 */
export function buildReleaseManifest({ staged, android, webVersion, now = new Date() }) {
  const primary = staged.find((p) => p.name === PRIMARY_APK) ?? null;
  return {
    schema: RELEASE_SCHEMA,
    updatedAt: now.toISOString(),
    webVersion,
    android: primary && android
      ? {
        versionName: android.versionName,
        versionCode: android.versionCode,
        file: primary.name,
        url: `/downloads/app/${primary.name}`,
        bytes: primary.bytes,
        sha256: primary.sha256,
      }
      : null,
  };
}
