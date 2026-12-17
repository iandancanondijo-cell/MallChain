package network.mallchain.app;

import android.content.Context;
import android.content.pm.PackageInstaller;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/** Hands a verified APK to Android's package installer as an update of this app. */
final class PackageInstallerHelper {
    private static final String TAG = "MallchainUpdater";

    private PackageInstallerHelper() {}

    static void installUpdate(Context context, File apk, String versionName) throws IOException {
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
                PackageInstaller.SessionParams.MODE_FULL_INSTALL
        );
        params.setAppPackageName(context.getPackageName());
        long size = apk.length();
        if (size > 0) params.setSize(size);

        int sessionId = installer.createSession(params);
        PackageInstaller.Session session = installer.openSession(sessionId);
        boolean committed = false;
        try {
            try (InputStream input = new FileInputStream(apk);
                 OutputStream output = session.openWrite("mallchain-update.apk", 0, size)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    output.write(buffer, 0, read);
                }
                session.fsync(output);
            }
            UpdateInstallReceiver.submit(context, session, sessionId, versionName);
            committed = true;
        } catch (IOException | RuntimeException error) {
            Log.w(TAG, "Could not stage the update session", error);
            throw error;
        } finally {
            if (!committed) {
                try {
                    session.abandon();
                } catch (RuntimeException ignored) {
                    // Already closed or abandoned by the system.
                }
            }
            try {
                session.close();
            } catch (RuntimeException ignored) {
                // The installer takes ownership after commit.
            }
        }
    }
}
