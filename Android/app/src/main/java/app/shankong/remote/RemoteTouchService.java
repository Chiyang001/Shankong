package app.shankong.remote;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.Intent;
import android.graphics.Path;
import android.graphics.Point;
import android.hardware.display.DisplayManager;
import android.os.SystemClock;
import android.view.Display;
import android.view.ViewConfiguration;
import android.view.accessibility.AccessibilityEvent;

import org.json.JSONObject;

public final class RemoteTouchService extends AccessibilityService {
    private static final int MAX_GESTURE_POINTS = 160;
    private static RemoteTouchService connected;

    private Path path;
    private int pointCount;
    private Point gestureDisplay;
    private float startX;
    private float startY;
    private float lastX;
    private float lastY;
    private float maximumMovement;
    private long started;
    private long lastScroll;

    static boolean isConnected() {
        return connected != null;
    }

    static void dispatchInput(JSONObject event) {
        if (connected != null) connected.handleInput(event);
    }

    static void resetInput() {
        if (connected != null) connected.clearGesture();
    }

    @Override
    protected void onServiceConnected() {
        connected = this;
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {}

    @Override
    public void onInterrupt() {
        clearGesture();
    }

    @Override
    public boolean onUnbind(Intent intent) {
        if (connected == this) connected = null;
        clearGesture();
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        if (connected == this) connected = null;
        clearGesture();
        super.onDestroy();
    }

    private void handleInput(JSONObject event) {
        String action = event.optString("action");
        if ("reset".equals(action)) {
            clearGesture();
            return;
        }

        Point display = defaultDisplaySize();
        if (display == null) {
            clearGesture();
            return;
        }
        if (gestureDisplay != null && !gestureDisplay.equals(display)) clearGesture();

        double x = event.optDouble("x");
        double y = event.optDouble("y");
        if ("scroll".equals(action)) {
            scroll(event, display, x, y);
            return;
        }
        if (!unitCoordinate(x) || !unitCoordinate(y)) return;

        float px = (float) (x * (display.x - 1));
        float py = (float) (y * (display.y - 1));
        switch (action) {
            case "down":
                if (event.optInt("button", -1) == 0) begin(display, px, py);
                break;
            case "move":
                if (path != null) addPoint(px, py, false);
                break;
            case "up":
                if (path != null && event.optInt("button", -1) == 0) finish(px, py);
                break;
            default:
                break;
        }
    }

    private void begin(Point display, float x, float y) {
        path = new Path();
        path.moveTo(x, y);
        pointCount = 1;
        gestureDisplay = display;
        startX = lastX = x;
        startY = lastY = y;
        maximumMovement = 0;
        started = SystemClock.uptimeMillis();
    }

    private void addPoint(float x, float y, boolean finalPoint) {
        if (!finalPoint && (pointCount >= MAX_GESTURE_POINTS || Math.hypot(x - lastX, y - lastY) < 3)) return;
        if (x != lastX || y != lastY) {
            path.lineTo(x, y);
            pointCount++;
            lastX = x;
            lastY = y;
            maximumMovement = Math.max(maximumMovement, (float) Math.hypot(x - startX, y - startY));
        }
    }

    private void finish(float x, float y) {
        addPoint(x, y, true);
        long duration = SystemClock.uptimeMillis() - started;
        Path gesture = path;
        if (maximumMovement < ViewConfiguration.get(this).getScaledTouchSlop()) {
            gesture = new Path();
            gesture.moveTo(startX, startY);
            duration = duration < ViewConfiguration.getLongPressTimeout() ? 55 : Math.min(850, duration);
        } else {
            duration = Math.max(80, Math.min(850, duration));
        }
        clearGesture();
        dispatch(gesture, duration);
    }

    private void scroll(JSONObject event, Point display, double x, double y) {
        double deltaX = event.optDouble("deltaX", 0);
        double deltaY = event.optDouble("deltaY", 0);
        if (!Double.isFinite(deltaX) || !Double.isFinite(deltaY)) return;
        if (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) return;
        long now = SystemClock.uptimeMillis();
        if (now - lastScroll < 160) return;
        lastScroll = now;

        float px = unitCoordinate(x) ? (float) (x * (display.x - 1)) : display.x / 2f;
        float py = unitCoordinate(y) ? (float) (y * (display.y - 1)) : display.y / 2f;
        float dx = boundedScroll(deltaX, display.x);
        float dy = boundedScroll(deltaY, display.y);
        float fromX = clamp(px + dx / 2, display.x);
        float fromY = clamp(py + dy / 2, display.y);
        float toX = clamp(px - dx / 2, display.x);
        float toY = clamp(py - dy / 2, display.y);
        Path scrollPath = new Path();
        scrollPath.moveTo(fromX, fromY);
        scrollPath.lineTo(toX, toY);
        clearGesture();
        dispatch(scrollPath, 145);
    }

    private void dispatch(Path gesture, long duration) {
        GestureDescription gestureDescription = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(gesture, 0, duration)).build();
        dispatchGesture(gestureDescription, null, null);
    }

    private void clearGesture() {
        path = null;
        gestureDisplay = null;
    }

    private static boolean unitCoordinate(double value) {
        return value >= 0 && value <= 1;
    }

    private static float clamp(float value, int limit) {
        return Math.max(0, Math.min(limit - 1, value));
    }

    private static float boundedScroll(double delta, int extent) {
        if (Math.abs(delta) < 1) return 0;
        return (float) Math.copySign(Math.min(extent * 0.36, Math.max(extent * 0.10, Math.abs(delta))), delta);
    }

    @SuppressWarnings("deprecation")
    private Point defaultDisplaySize() {
        Display display = getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
        if (display == null) return null;
        Point size = new Point();
        display.getRealSize(size);
        return size.x > 0 && size.y > 0 ? size : null;
    }
}
