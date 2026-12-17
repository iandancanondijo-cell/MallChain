package network.mallchain.app;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;

import androidx.core.content.pm.PackageInfoCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * In-place updater for the installed Android package.
 *
 * The web page can check the release manifest, but only the native process can
 * download the APK and hand it to Android's package installer as an update of
 * the package that is already installed. Android replaces the app under the
 * same identity and keeps its data; the system installer still shows its own
 * confirmation dialog, and on Android 8+ the person must allow Mallchain to
 * install updates once (REQUEST_INSTALL_PACKAGES).
 */
@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {
    static final String PREFS = "app_updater";
    static final String KEY_LAST_STATUS = "last_status";
    static final String KEY_LAST_MESSAGE = "last_message";
    static final String KEY_LAST_VERSION = "last_version";

    private static final Set<String> ALLOWED_HOSTS = new HashSet<>(Arrays.asList(
            "mallchain.network",
            "www.mallchain.network",
            "api.mallchain.network"
    ));

    private final AtomicBoolean busy = new AtomicBoolean(false);
    private ExecutorService executor;

    @Override
    public void load() {
        executor = Executors.newSingleThreadExecutor();
    }

    @Override
    protected void handleOnDestroy() {
        if (executor != null) executor.shutdownNow();
    }

    private boolean canRequestPackageInstalls() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        return getContext().getPackageManager().canRequestPackageInstalls();
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        Context context = getContext();
        JSObject result = new JSObject();
        result.put("supported", true);
        result.put("packageName", context.getPackageName());
        result.put("canInstallPackages", canRequestPackageInstalls());

        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String lastStatus = prefs.getString(KEY_LAST_STATUS, null);
        String lastMessage = prefs.getString(KEY_LAST_MESSAGE, null);
        String lastVersion = prefs.getString(KEY_LAST_VERSION, null);
        if (lastStatus != null) result.put("lastStatus", lastStatus);
        if (lastMessage != null) result.put("lastMessage", lastMessage);
        if (lastVersion != null) result.put("lastVersion", lastVersion);

        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            result.put("installedVersion", info.versionName);
            result.put("installedVersionCode", PackageInfoCompat.getLongVersionCode(info));
        } catch (PackageManager.NameNotFoundException ignored) {
            // The caller already reads the installed version through @capacitor/app.
        }
        call.resolve(result);
    }

    @PluginMethod
    public void openInstallSettings(PluginCall call) {
        try {
            Intent intent;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                intent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getContext().getPackageName())
                );
            } else {
                intent = new Intent(Settings.ACTION_SECURITY_SETTINGS);
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception error) {
            call.reject("Could not open the install-permission screen", error);
        }
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String urlText = call.getString("url");
        String expectedSha256 = call.getString("sha256");
        Integer expectedVersionCode = call.getInt("versionCode");
        String expectedVersionName = call.getString("versionName");
        if (urlText == null || expectedSha256 == null || expectedVersionCode == null) {
            call.reject("url, sha256 and versionCode are required");
            return;
        }
        String initialUrl;
        try {
            initialUrl = validateUrl(new URL(urlText)).toString();
        } catch (Exception error) {
            call.reject("Refusing to download a package from an untrusted address");
            return;
        }
        if (!canRequestPackageInstalls()) {
            JSObject result = new JSObject();
            result.put("status", "permission_required");
            resolveOnMain(call, result);
            return;
        }
        if (!busy.compareAndSet(false, true)) {
            JSObject result = new JSObject();
            result.put("status", "busy");
            resolveOnMain(call, result);
            return;
        }

        Context context = getContext().getApplicationContext();
        executor.execute(() -> {
            File updatesDir = new File(context.getCacheDir(), "updates");
            File part = new File(updatesDir, "mallchain-android.apk.part");
            File apk = new File(updatesDir, "mallchain-android.apk");
            try {
                if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                    throw new IOException("Could not create the download folder");
                }
                if (apk.exists() && !apk.delete()) {
                    throw new IOException("Could not clear the previous download");
                }
                if (part.exists() && !part.delete()) {
                    throw new IOException("Could not clear the previous download");
                }

                download(initialUrl, part, expectedSha256);
                if (!part.renameTo(apk)) {
                    throw new IOException("Could not finish the download");
                }

                PackageManager pm = context.getPackageManager();
                PackageInfo archive = pm.getPackageArchiveInfo(apk.getAbsolutePath(), 0);
                if (archive == null) {
                    throw new IOException("The downloaded file is not a valid Android package");
                }
                if (!context.getPackageName().equals(archive.packageName)) {
                    throw new IOException("The downloaded package is for a different app");
                }
                long archiveCode = PackageInfoCompat.getLongVersionCode(archive);
                if (archiveCode != expectedVersionCode.longValue()) {
                    throw new IOException("The downloaded package does not match the published release");
                }
                PackageInfo current = pm.getPackageInfo(context.getPackageName(), 0);
                long currentCode = PackageInfoCompat.getLongVersionCode(current);
                if (archiveCode <= currentCode) {
                    JSObject result = new JSObject();
                    result.put("status", "up_to_date");
                    resolveOnMain(call, result);
                    return;
                }

                PackageInstallerHelper.installUpdate(context, apk, expectedVersionName);
                SharedPreferences.Editor editor = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit();
                editor.putString(KEY_LAST_STATUS, "confirming");
                editor.putString(KEY_LAST_VERSION, expectedVersionName);
                editor.remove(KEY_LAST_MESSAGE);
                editor.apply();

                JSObject result = new JSObject();
                result.put("status", "installing");
                result.put("versionName", expectedVersionName);
                resolveOnMain(call, result);
            } catch (SecurityException error) {
                deleteQuietly(part);
                JSObject result = new JSObject();
                result.put("status", canRequestPackageInstalls() ? "error" : "permission_required");
                if (canRequestPackageInstalls()) result.put("message", error.getMessage());
                resolveOnMain(call, result);
            } catch (Exception error) {
                deleteQuietly(part);
                JSObject result = new JSObject();
                result.put("status", "error");
                result.put("message", error.getMessage() != null ? error.getMessage() : "The update could not be applied");
                resolveOnMain(call, result);
            } finally {
                busy.set(false);
            }
        });
    }

    private URL validateUrl(URL url) throws IOException {
        String protocol = url.getProtocol();
        String host = url.getHost();
        if (!"https".equalsIgnoreCase(protocol) || host == null || !ALLOWED_HOSTS.contains(host.toLowerCase(Locale.US))) {
            throw new IOException("Untrusted package address");
        }
        return url;
    }

    private void download(String initialUrl, File target, String expectedSha256) throws Exception {
        URL current = validateUrl(new URL(initialUrl));
        HttpURLConnection connection = null;
        int redirects = 0;
        try {
            while (true) {
                connection = (HttpURLConnection) current.openConnection();
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(30000);
                connection.setInstanceFollowRedirects(false);
                connection.setRequestProperty("Accept", "application/vnd.android.package-archive, application/octet-stream");
                int status = connection.getResponseCode();
                if (status >= 300 && status < 400) {
                    String location = connection.getHeaderField("Location");
                    connection.disconnect();
                    connection = null;
                    if (location == null || ++redirects > 3) {
                        throw new IOException("The download server redirected too many times");
                    }
                    current = validateUrl(new URL(current, location));
                    continue;
                }
                if (status != HttpURLConnection.HTTP_OK) {
                    throw new IOException("Download server answered HTTP " + status);
                }
                break;
            }

            long total = connection.getContentLength();
            long received = 0;
            long lastNotice = 0;
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(target)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    output.write(buffer, 0, read);
                    digest.update(buffer, 0, read);
                    received += read;
                    long now = SystemClock.elapsedRealtime();
                    if (now - lastNotice >= 200) {
                        lastNotice = now;
                        emitProgress(received, total);
                    }
                }
                output.getFD().sync();
            }
            emitProgress(received, total);

            String actual = hex(digest.digest());
            if (!actual.equalsIgnoreCase(expectedSha256)) {
                throw new IOException("The downloaded package failed its integrity check");
            }
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) out.append(String.format(Locale.US, "%02x", b & 0xff));
        return out.toString();
    }

    private void emitProgress(long received, long total) {
        int percent = total > 0 ? (int) Math.max(0, Math.min(100, (received * 100) / total)) : -1;
        JSObject data = new JSObject();
        data.put("received", received);
        data.put("total", total);
        data.put("percent", percent);
        getBridge().executeOnMainThread(() -> notifyListeners("downloadProgress", data));
    }

    private void resolveOnMain(PluginCall call, JSObject data) {
        getBridge().executeOnMainThread(() -> call.resolve(data));
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }
}
