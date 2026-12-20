package app.shankong.remote;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.accessibilityservice.GestureDescription;
import android.accessibilityservice.InputMethod;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Path;
import android.graphics.Point;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.view.Display;
import android.view.KeyEvent;
import android.view.accessibility.AccessibilityEvent;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.SurroundingText;

import androidx.annotation.RequiresApi;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.function.BiConsumer;
import java.util.function.BooleanSupplier;

public final class RemoteTouchService extends AccessibilityService {
    private static RemoteTouchService connected;

    private static final class Touch {
        final Point display;
        float x, y, sentX, sentY;
        boolean released;
        GestureDescription.StrokeDescription stroke;

        Touch(Point display, float x, float y) {
            this.display = display;
            this.x = sentX = x;
            this.y = sentY = y;
        }
    }

    private final ArrayDeque<Touch> touches = new ArrayDeque<>();
    private boolean dispatching;
    private boolean keyboardEnabled;
    private long lastScroll;
    private ScreenAnnotation annotation;

    static boolean isConnected() {
        return connected != null;
    }

    static void dispatchInput(JSONObject event) {
        if (connected != null) connected.handleInput(event);
    }

    static void resetInput() {
        if (connected != null) connected.clearGesture();
    }

    static void paintScreenAnnotation(String action, JSONArray points) {
        if (connected == null) return;
        Point size = connected.defaultDisplaySize();
        if (size == null) return;
        if (connected.annotation != null && !connected.annotation.matchesDisplay(size)) clearScreenAnnotation();
        if (connected.annotation == null && "start".equals(action) && points != null) {
            ScreenAnnotation overlay = new ScreenAnnotation(connected, size);
            if (overlay.show()) connected.annotation = overlay;
        }
        if (connected.annotation != null) connected.annotation.paint(action, points);
    }

    static void clearScreenAnnotation() {
        if (connected != null) connected.removeAnnotation();
    }

    private void removeAnnotation() {
        if (annotation == null) return;
        annotation.remove();
        annotation = null;
    }

    static void enableKeyboard(boolean enabled) {
        if (connected != null && Build.VERSION.SDK_INT >= 33) connected.setKeyboardEnabled(enabled);
    }

    static void copySelection(BooleanSupplier allowed, BiConsumer<String, String> reply) {
        if (connected == null || !connected.keyboardEnabled || Build.VERSION.SDK_INT < 33) {
            reply.accept(null, "手机当前无法复制远程输入框中的文字。");
            return;
        }
        connected.copyEditorSelection(allowed, reply);
    }

    static boolean pasteText(String text) {
        return connected != null && connected.keyboardEnabled && Build.VERSION.SDK_INT >= 33
                && connected.pasteIntoEditor(text);
    }

    @RequiresApi(33)
    private boolean pasteIntoEditor(String text) {
        InputMethod method = getInputMethod();
        InputMethod.AccessibilityInputConnection editor = method == null ? null : method.getCurrentInputConnection();
        if (editor == null) return false;
        if (text == null) editor.performContextMenuAction(android.R.id.paste);
        else editor.commitText(text, 1, null);
        return true;
    }

    @RequiresApi(33)
    private void copyEditorSelection(BooleanSupplier allowed, BiConsumer<String, String> reply) {
        InputMethod method = getInputMethod();
        InputMethod.AccessibilityInputConnection editor = method == null ? null : method.getCurrentInputConnection();
        EditorInfo info = method == null ? null : method.getCurrentInputEditorInfo();
        if (editor == null || info == null || isPassword(info.inputType)) {
            reply.accept(null, "请先选中手机输入框内可复制的文字。");
            return;
        }
        Handler main = new Handler(Looper.getMainLooper());
        new Thread(() -> {
            try {
                SurroundingText selection = editor.getSurroundingText(0, 0, 0);
                int start = selection == null ? 0 : Math.min(selection.getSelectionStart(), selection.getSelectionEnd());
                int end = selection == null ? 0 : Math.max(selection.getSelectionStart(), selection.getSelectionEnd());
                String text = selection != null && start >= 0 && end > start && end <= selection.getText().length()
                        ? selection.getText().subSequence(start, end).toString() : null;
                main.post(() -> {
                    if (!allowed.getAsBoolean() || connected != this || !keyboardEnabled ||
                            method.getCurrentInputEditorInfo() != info) {
                        reply.accept(null, "远程输入框已切换，请重新复制。");
                    } else if (text == null) {
                        reply.accept(null, "请先选中手机输入框内可复制的文字。");
                    } else if (text.length() > 8192) {
                        reply.accept(null, "单次跨设备复制最多支持 8192 个字符。");
                    } else {
                        try { editor.performContextMenuAction(android.R.id.copy); }
                        catch (RuntimeException ignored) { /* The selection is already available for the controller. */ }
                        reply.accept(text, null);
                    }
                });
            } catch (RuntimeException error) {
                main.post(() -> reply.accept(null, "无法读取手机选中的文字，请重试。"));
            }
        }, "shankong-copy-selection").start();
    }

    private static boolean isPassword(int type) {
        int inputClass = type & InputType.TYPE_MASK_CLASS;
        int variation = type & InputType.TYPE_MASK_VARIATION;
        return inputClass == InputType.TYPE_CLASS_NUMBER && variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD ||
                inputClass == InputType.TYPE_CLASS_TEXT && (variation == InputType.TYPE_TEXT_VARIATION_PASSWORD ||
                variation == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD || variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD);
    }

    @RequiresApi(33)
    private void setKeyboardEnabled(boolean enabled) {
        if (enabled == keyboardEnabled) return;
        keyboardEnabled = enabled;
        AccessibilityServiceInfo info = getServiceInfo();
        if (enabled) info.flags |= AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR;
        else info.flags &= ~AccessibilityServiceInfo.FLAG_INPUT_METHOD_EDITOR;
        setServiceInfo(info);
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
        removeAnnotation();
    }

    @Override
    public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (annotation != null && !annotation.matchesDisplay(defaultDisplaySize())) removeAnnotation();
    }

    @Override
    public boolean onUnbind(Intent intent) {
        removeAnnotation();
        if (connected == this) connected = null;
        touches.clear();
        keyboardEnabled = false;
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        removeAnnotation();
        if (connected == this) connected = null;
        touches.clear();
        super.onDestroy();
    }

    private void handleInput(JSONObject event) {
        String action = event.optString("action");
        if ("reset".equals(action)) {
            clearGesture();
            return;
        }
        if ("androidNavigation".equals(action)) {
            int systemAction = switch (event.optString("target")) {
                case "back" -> GLOBAL_ACTION_BACK;
                case "home" -> GLOBAL_ACTION_HOME;
                case "recents" -> GLOBAL_ACTION_RECENTS;
                default -> 0;
            };
            if (systemAction != 0) {
                clearGesture();
                performGlobalAction(systemAction);
            }
            return;
        }
        if ("text".equals(action) || "keyDown".equals(action)) {
            if (keyboardEnabled && Build.VERSION.SDK_INT >= 33) edit(action, event);
            return;
        }

        Point display = defaultDisplaySize();
        if (display == null) {
            clearGesture();
            return;
        }
        Touch touch = touches.peekLast();
        if (touch != null && !touch.display.equals(display)) {
            clearGesture();
            return;
        }

        double x = event.optDouble("x");
        double y = event.optDouble("y");
        if ("scroll".equals(action)) {
            if (touch == null) scroll(event, display, x, y);
            return;
        }
        if (!unitCoordinate(x) || !unitCoordinate(y)) return;

        float px = (float) (x * (display.x - 1));
        float py = (float) (y * (display.y - 1));
        boolean primary = event.optInt("button", -1) == 0;
        if ("down".equals(action) && primary && touches.size() < 4 && (touch == null || touch.released)) {
            touches.addLast(new Touch(display, px, py));
        } else if (touch != null && !touch.released && ("move".equals(action) || "up".equals(action) && primary)) {
            touch.x = px;
            touch.y = py;
            touch.released = "up".equals(action);
        } else {
            return;
        }
        sendTouchSegment();
    }

    @RequiresApi(33)
    private void edit(String action, JSONObject event) {
        InputMethod method = getInputMethod();
        InputMethod.AccessibilityInputConnection editor = method == null ? null : method.getCurrentInputConnection();
        if (editor == null) return;
        if ("text".equals(action)) {
            String text = event.optString("text");
            if (!text.isEmpty() && text.length() <= 256) editor.commitText(text, 1, null);
            return;
        }
        String code = event.optString("code");
        if ("SelectAll".equals(code)) {
            editor.performContextMenuAction(android.R.id.selectAll);
            return;
        }
        if ("Enter".equals(code) || "NumpadEnter".equals(code)) {
            EditorInfo info = method.getCurrentInputEditorInfo();
            int imeAction = info == null ? EditorInfo.IME_ACTION_NONE : info.imeOptions & EditorInfo.IME_MASK_ACTION;
            if (info != null && (info.imeOptions & EditorInfo.IME_FLAG_NO_ENTER_ACTION) == 0
                    && imeAction != EditorInfo.IME_ACTION_NONE && imeAction != EditorInfo.IME_ACTION_UNSPECIFIED) {
                editor.performEditorAction(imeAction);
                return;
            }
        }
        int key = switch (code) {
            case "Backspace" -> KeyEvent.KEYCODE_DEL;
            case "Delete" -> KeyEvent.KEYCODE_FORWARD_DEL;
            case "ArrowLeft" -> KeyEvent.KEYCODE_DPAD_LEFT;
            case "ArrowRight" -> KeyEvent.KEYCODE_DPAD_RIGHT;
            case "ArrowUp" -> KeyEvent.KEYCODE_DPAD_UP;
            case "ArrowDown" -> KeyEvent.KEYCODE_DPAD_DOWN;
            case "Home" -> KeyEvent.KEYCODE_MOVE_HOME;
            case "End" -> KeyEvent.KEYCODE_MOVE_END;
            case "Tab" -> KeyEvent.KEYCODE_TAB;
            case "Enter", "NumpadEnter" -> KeyEvent.KEYCODE_ENTER;
            default -> KeyEvent.KEYCODE_UNKNOWN;
        };
        if (key == KeyEvent.KEYCODE_UNKNOWN) return;
        long now = SystemClock.uptimeMillis();
        editor.sendKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, key, 0));
        editor.sendKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_UP, key, 0));
    }

    private void sendTouchSegment() {
        Touch touch = touches.peekFirst();
        if (touch == null || dispatching) return;
        boolean changed = touch.sentX != touch.x || touch.sentY != touch.y;
        boolean released = touch.released;
        if (touch.stroke != null && !changed && !released) return;
        Path path = new Path();
        path.moveTo(touch.sentX, touch.sentY);
        if (changed) path.lineTo(touch.x, touch.y);
        long duration = changed ? 24 : released && touch.stroke != null ? 8 : 24;
        touch.stroke = touch.stroke == null
                ? new GestureDescription.StrokeDescription(path, 0, duration, !released)
                : touch.stroke.continueStroke(path, 0, duration, !released);
        touch.sentX = touch.x;
        touch.sentY = touch.y;
        dispatching = true;
        boolean dispatched = dispatchGesture(new GestureDescription.Builder().addStroke(touch.stroke).build(),
                new GestureResultCallback() {
                    @Override
                    public void onCompleted(GestureDescription gesture) {
                        if (released && touches.peekFirst() == touch) touches.removeFirst();
                        dispatching = false;
                        sendTouchSegment();
                    }

                    @Override
                    public void onCancelled(GestureDescription gesture) {
                        touches.clear();
                        dispatching = false;
                    }
                }, null);
        if (!dispatched) {
            touches.clear();
            dispatching = false;
        }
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
        Touch touch = touches.pollFirst();
        touches.clear();
        if (touch == null || touch.stroke == null) return;
        touch.x = touch.sentX;
        touch.y = touch.sentY;
        touch.released = true;
        touches.add(touch);
        sendTouchSegment();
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
