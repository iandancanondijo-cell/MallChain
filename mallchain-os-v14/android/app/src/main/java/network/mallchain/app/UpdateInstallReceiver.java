package network.mallchain.app;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.util.Log;

/**
 * Receives the result of the package-installer session started by
 * PackageInstallerHelper. On Android 12+ the first result is
 * STATUS_PENDING_USER_ACTION and carries the system confirmation activity that
 * must be launched from an Activity context; later results (success, cancel,
 * failure) are recorded for the Settings row to read on the next launch.
 */
public class UpdateInstallReceiver extends BroadcastReceiver {
    static final String ACTION_INSTALL_RESULT = "network.mallchain.app.action.INSTALL_RESULT";
    private static final String TAG = "MallchainUpdater";

    static void submit(Context context, PackageInstaller.Session session, int sessionId, String versionName) {
        Intent intent = new Intent(context, UpdateInstallReceiver.class);
        intent.setAction(ACTION_INSTALL_RESULT);
        intent.putExtra("versionName", versionName);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags |= PendingIntent.FLAG_MUTABLE;
        PendingIntent pendingIntent = PendingIntent.getBroadcast(context, sessionId, intent, flags);
        session.commit(pendingIntent.getIntentSender());
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        String versionName = intent.getStringExtra("versionName");
        SharedPreferences.Editor prefs = context
                .getSharedPreferences(AppUpdaterPlugin.PREFS, Context.MODE_PRIVATE)
                .edit();

        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class);
            } else {
                confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            }
            if (confirm != null) {
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(confirm);
                prefs.putString(AppUpdaterPlugin.KEY_LAST_STATUS, "confirming");
            } else {
                prefs.putString(AppUpdaterPlugin.KEY_LAST_STATUS, "failed");
                prefs.putString(AppUpdaterPlugin.KEY_LAST_MESSAGE, "The installer prompt could not be opened");
            }
            if (versionName != null) prefs.putString(AppUpdaterPlugin.KEY_LAST_VERSION, versionName);
            prefs.apply();
            return;
        }

        if (status == PackageInstaller.STATUS_SUCCESS) {
            prefs.putString(AppUpdaterPlugin.KEY_LAST_STATUS, "installed");
            if (versionName != null) prefs.putString(AppUpdaterPlugin.KEY_LAST_VERSION, versionName);
            prefs.remove(AppUpdaterPlugin.KEY_LAST_MESSAGE);
        } else if (status == PackageInstaller.STATUS_FAILURE_ABORTED) {
            prefs.putString(AppUpdaterPlugin.KEY_LAST_STATUS, "cancelled");
            prefs.remove(AppUpdaterPlugin.KEY_LAST_MESSAGE);
        } else {
            Log.w(TAG, "Update install failed: " + status + " " + message);
            prefs.putString(AppUpdaterPlugin.KEY_LAST_STATUS, "failed");
            prefs.putString(AppUpdaterPlugin.KEY_LAST_MESSAGE, message != null ? message : "Android rejected the update");
        }
        prefs.apply();
    }
}
