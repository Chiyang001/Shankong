package app.shankong.remote;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.AlertDialog;
import android.app.Application;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.os.Build;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.text.DateFormat;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Date;
import java.util.UUID;

public final class ShankongApplication extends Application {
    private static final long RETENTION_MS = 7L * 24 * 60 * 60 * 1000;
    private static final int MAX_LOGS = 20;
    private static final int MAX_BYTES = 64 * 1024;

    @Override public void onCreate() {
        super.onCreate();
        Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, failure) -> {
            record(this, "Android uncaught exception", failure);
            if (previous != null) previous.uncaughtException(thread, failure);
        });
        logs(this);
        if (Build.VERSION.SDK_INT >= 30) recordPreviousExit();
    }

    private void recordPreviousExit() {
        if (Build.VERSION.SDK_INT < 30) return;
        try {
            var state = getSharedPreferences("crash-log", MODE_PRIVATE);
            long previous = state.getLong("checked", 0);
            long newest = previous;
            for (ApplicationExitInfo exit : getSystemService(ActivityManager.class)
                    .getHistoricalProcessExitReasons(getPackageName(), 0, MAX_LOGS)) {
                long time = exit.getTimestamp();
                if (time <= previous) continue;
                newest = Math.max(newest, time);
                int reason = exit.getReason();
                // Java crashes have their own stack trace from the exception handler.
                if (time >= System.currentTimeMillis() - RETENTION_MS &&
                        (reason == ApplicationExitInfo.REASON_CRASH_NATIVE || reason == ApplicationExitInfo.REASON_ANR)) {
                    record(this, "Android process exit: " + reason + " at " + new Date(time), null);
                }
            }
            if (newest > previous) state.edit().putLong("checked", newest).apply();
        } catch (RuntimeException ignored) { /* This diagnostic is optional on vendor builds. */ }
    }

    private static File directory(Context context) {
        return new File(context.getFilesDir(), "crash-logs");
    }

    private static File[] logs(Context context) {
        File[] files = directory(context).listFiles((dir, name) -> name.matches("crash-[0-9]+-[a-f0-9-]+\\.log"));
        if (files == null) return new File[0];
        Arrays.sort(files, Comparator.comparingLong(File::lastModified).reversed());
        long cutoff = System.currentTimeMillis() - RETENTION_MS;
        int keep = 0;
        while (keep < files.length && keep < MAX_LOGS && files[keep].lastModified() >= cutoff) keep++;
        for (int i = keep; i < files.length; i++) files[i].delete();
        return Arrays.copyOf(files, keep);
    }

    static synchronized void record(Context context, String source, Throwable failure) {
        try {
            File folder = directory(context);
            if (!folder.isDirectory() && !folder.mkdirs()) return;
            long time = System.currentTimeMillis();
            StringBuilder report = new StringBuilder(new Date(time).toString())
                    .append("  闪控 ").append(BuildConfig.VERSION_NAME)
                    .append("  Android ").append(Build.VERSION.RELEASE).append('\n').append(source).append('\n');
            for (int causes = 0; failure != null && causes < 5; causes++, failure = failure.getCause()) {
                report.append(failure.getClass().getName()).append('\n');
                for (StackTraceElement frame : failure.getStackTrace()) {
                    report.append("    at ").append(frame).append('\n');
                    if (report.length() >= MAX_BYTES / 2) break;
                }
            }
            byte[] bytes = report.toString().getBytes(StandardCharsets.UTF_8);
            try (FileOutputStream output = new FileOutputStream(new File(folder, "crash-" + time + "-" + UUID.randomUUID() + ".log"))) {
                output.write(bytes, 0, Math.min(bytes.length, MAX_BYTES));
            }
            logs(context);
        } catch (RuntimeException | IOException ignored) { /* The original failure still takes precedence. */ }
    }

    static void showLogs(Activity activity) {
        File[] files = logs(activity);
        AlertDialog.Builder dialog = new AlertDialog.Builder(activity).setTitle("崩溃日志").setNegativeButton("关闭", null);
        if (files.length == 0) {
            dialog.setMessage("最近 7 天没有崩溃日志。").show();
            return;
        }
        DateFormat format = DateFormat.getDateTimeInstance();
        String[] labels = Arrays.stream(files).map(file -> format.format(new Date(file.lastModified()))).toArray(String[]::new);
        dialog.setItems(labels, (ignored, index) -> {
            String report;
            try (FileInputStream input = new FileInputStream(files[index])) {
                byte[] bytes = new byte[MAX_BYTES];
                int count = 0;
                for (int read; count < bytes.length && (read = input.read(bytes, count, bytes.length - count)) > 0;) count += read;
                report = new String(bytes, 0, count, StandardCharsets.UTF_8);
            } catch (IOException error) {
                report = "无法读取这条日志。";
            }
            TextView text = new TextView(activity);
            text.setTextIsSelectable(true);
            text.setText(report);
            int padding = (int) (20 * activity.getResources().getDisplayMetrics().density);
            text.setPadding(padding, padding, padding, padding);
            ScrollView scroll = new ScrollView(activity);
            scroll.addView(text);
            new AlertDialog.Builder(activity).setTitle(labels[index]).setView(scroll)
                    .setPositiveButton("完成", null).show();
        }).show();
    }
}
