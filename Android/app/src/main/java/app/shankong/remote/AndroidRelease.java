package app.shankong.remote;

import java.io.IOException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Only release metadata from GitHub is allowed to determine an APK URL and hash. */
final class AndroidRelease {
    static final String PROJECT = "/Chiyang001/Shankong/releases/";
    static final String BASE = "https://github.com" + PROJECT;
    static final long LIMIT = 256L << 20;
    private static final Pattern TAG = Pattern.compile("[vV]?(\\d{1,8})\\.(\\d{1,8})\\.(\\d{1,8})(-[a-zA-Z0-9.-]{1,48})?");
    private static final Pattern HASH = Pattern.compile("sha256:([a-fA-F0-9]{64})\\b");
    final String tag, version, filename;
    private final int[] parts = new int[4];
    String digest;
    long size;

    static AndroidRelease parse(String tag) {
        Matcher match = TAG.matcher(tag);
        return match.matches() ? new AndroidRelease(tag, match) : null;
    }

    private AndroidRelease(String tag, Matcher match) {
        this.tag = tag;
        version = tag.substring(match.start(1));
        filename = "Shankong-" + version + "-Android-Universal.apk";
        for (int i = 0; i < 3; ++i) parts[i] = Integer.parseInt(match.group(i + 1));
        parts[3] = match.group(4) == null ? 1 : 0;
    }

    boolean newerThan(AndroidRelease other) {
        for (int i = 0; i < parts.length; ++i) {
            if (parts[i] != other.parts[i]) return parts[i] > other.parts[i];
        }
        return false;
    }

    String url() { return BASE + "download/" + tag + "/" + filename; }

    void asset(String hash, long bytes) {
        Matcher matcher = HASH.matcher(hash);
        if (matcher.matches() && bytes > 0 && bytes <= LIMIT) {
            digest = matcher.group(1);
            size = bytes;
        }
    }

    boolean readPage(String html) throws IOException {
        if (!html.contains("<li")) throw new IOException("No release assets");
        String link = "href=\"" + PROJECT + "download/" + tag + "/" + filename + "\"";
        for (String row : html.split("</li>")) {
            if (!row.contains(link)) continue;
            Matcher hash = HASH.matcher(row);
            if (hash.find()) digest = hash.group(1);
            return true;
        }
        return false;
    }
}
