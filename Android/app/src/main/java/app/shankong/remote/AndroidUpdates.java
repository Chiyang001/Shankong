package app.shankong.remote;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class AndroidUpdates {
    static final int INSTALL_ACCESS = 9210;
    private static final String API = "https://api.github.com/repos/Chiyang001/Shankong/releases?per_page=20";
    private final MainActivity activity;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private UpdateNetwork job;
    private long jobId;
    private AndroidRelease available;
    private File verified;
    private long pendingInstall;

    AndroidUpdates(MainActivity activity) { this.activity = activity; }

    private static AndroidRelease check(UpdateNetwork network) throws IOException {
        AndroidRelease current = AndroidRelease.parse(BuildConfig.VERSION_NAME);
        if (current == null) throw new IOException("Invalid current version");
        AndroidRelease best = null;
        try {
            JSONArray feed = new JSONArray(network.metadata(API));
            for (int i = 0; i < feed.length(); i++) {
                JSONObject release = feed.getJSONObject(i);
                if (release.optBoolean("draft") || release.optBoolean("prerelease")) continue;
                AndroidRelease next = AndroidRelease.parse(release.optString("tag_name"));
                if (next == null || !next.newerThan(best == null ? current : best)) continue;
                JSONArray assets = release.getJSONArray("assets");
                for (int j = 0; j < assets.length(); j++) {
                    JSONObject apk = assets.getJSONObject(j);
                    if (!"uploaded".equals(apk.optString("state")) || !next.filename.equals(apk.optString("name"))) continue;
                    next.asset(apk.optString("digest"), apk.optLong("size"));
                    best = next;
                    break;
                }
            }
            return best;
        } catch (IOException | JSONException unavailable) {
            return network.latestPage(current);
        }
    }

    void check(long id, String proxy) {
        if (job != null || pendingInstall != 0) {
            activity.respond(id, null, "请等待当前更新操作完成。");
            return;
        }
        jobId = id;
        UpdateNetwork request = job = new UpdateNetwork(proxy);
        worker.execute(() -> {
            try {
                AndroidRelease result = check(request);
                JSONObject info = new JSONObject().put("current", BuildConfig.VERSION_NAME);
                if (result != null) info.put("version", result.version).put("size", result.size)
                        .put("downloadable", result.digest != null);
                activity.runOnUiThread(() -> {
                    if (job != request) return;
                    available = result;
                    job = null;
                    activity.respond(id, info, null);
                });
            } catch (Exception error) {
                finishError(request, id, "无法获取 GitHub 发布信息，请检查网络后重试。");
            }
        });
    }

    void download(long id, String version, String proxy) {
        AndroidRelease release = available;
        if (job != null || pendingInstall != 0 || release == null || release.digest == null ||
                !release.version.equals(version) || !activity.canUpdate()) {
            activity.respond(id, null, "请结束远控并在前台重新检查更新。");
            return;
        }
        verified = null;
        jobId = id;
        UpdateNetwork request = job = new UpdateNetwork(proxy);
        worker.execute(() -> {
            File directory = new File(activity.getCacheDir(), "updates");
            File temp = new File(directory, "pending.apk");
            try {
                if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("Cache unavailable");
                request.download(release, temp, (source, bytes, size) -> activity.runOnUiThread(() -> {
                    if (job == request) activity.updateProgress(source, bytes, size);
                }));
                if (!validPackage(temp, release)) {
                    finishError(request, id, activity.getPackageName().endsWith(".preview")
                            ? "独立预览版不能覆盖安装正式版，已保留原应用。"
                            : "安装包的应用标识、版本或签名不匹配，已停止更新。");
                    return;
                }
                File apk = new File(directory, "update.apk");
                if (!temp.renameTo(apk)) throw new IOException("Rename failed");
                activity.runOnUiThread(() -> {
                    if (job != request) return;
                    job = null;
                    verified = apk;
                    activity.respond(id, true, null);
                });
            } catch (Exception failure) {
                finishError(request, id, "安装包下载或校验失败，请稍后重试。");
            } finally { temp.delete(); }
        });
    }

    @SuppressWarnings("deprecation")
    private boolean validPackage(File apk, AndroidRelease release) throws PackageManager.NameNotFoundException {
        PackageManager pm = activity.getPackageManager();
        boolean modern = Build.VERSION.SDK_INT >= 28;
        int flags = modern ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo local = pm.getPackageInfo(activity.getPackageName(), flags);
        PackageInfo next = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
        if (next == null || !local.packageName.equals(next.packageName) || !release.version.equals(next.versionName) ||
                (modern ? next.getLongVersionCode() <= local.getLongVersionCode() : next.versionCode <= local.versionCode))
            return false;
        if (modern && (local.signingInfo == null || next.signingInfo == null)) return false;
        Signature[] installed = modern ? local.signingInfo.getApkContentsSigners() : local.signatures;
        Signature[] downloaded = modern ? next.signingInfo.getApkContentsSigners() : next.signatures;
        return installed != null && installed.length > 0 && Arrays.equals(installed, downloaded);
    }

    void install(long id, boolean fromSettings) {
        if (verified == null || !verified.isFile() || job != null || pendingInstall != 0 ||
                (!fromSettings && !activity.hasWindowFocus()) || activity.isRemoteBusy()) {
            activity.respond(id, null, "请结束远控，返回闪控后重试安装。");
            return;
        }
        try {
            if (!activity.getPackageManager().canRequestPackageInstalls()) {
                if (fromSettings) {
                    activity.respond(id, null, "未允许此来源安装应用，授权后可以继续安装。");
                    return;
                }
                pendingInstall = id;
                activity.startActivityForResult(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + activity.getPackageName())), INSTALL_ACCESS);
                return;
            }
            Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".updates", verified);
            activity.startActivity(new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
            activity.respond(id, true, null);
        } catch (RuntimeException failure) {
            pendingInstall = 0;
            activity.respond(id, null, "无法打开系统安装器，请检查安装权限。");
        }
    }

    void permissionResult() {
        long id = pendingInstall;
        pendingInstall = 0;
        if (id != 0) install(id, true);
    }

    private void finishError(UpdateNetwork request, long id, String message) {
        activity.runOnUiThread(() -> {
            if (job != request) return;
            job = null;
            activity.respond(id, null, message);
        });
    }

    void cancel() {
        if (job != null) {
            job.cancel();
            activity.respond(jobId, null, "已取消更新。");
        }
        job = null;
        verified = null;
        pendingInstall = 0;
    }

    void close() {
        cancel();
        worker.shutdownNow();
    }
}
