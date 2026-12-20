package app.shankong.remote;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Point;
import android.os.Build;
import android.view.View;
import android.view.WindowManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;

final class ScreenAnnotation extends View {
    private final WindowManager windows;
    private final Point displaySize;
    private final ArrayDeque<Path> strokes = new ArrayDeque<>();
    private final Matrix transform = new Matrix();
    private final Path rendered = new Path();
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final int[] location = new int[2];
    private final float density;
    private int strokePoints;

    ScreenAnnotation(Context context, Point displaySize) {
        super(context);
        windows = context.getSystemService(WindowManager.class);
        density = getResources().getDisplayMetrics().density;
        this.displaySize = displaySize;
        paint.setStrokeCap(Paint.Cap.ROUND);
        paint.setStrokeJoin(Paint.Join.ROUND);
        paint.setStyle(Paint.Style.STROKE);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }

    boolean show() {
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        if (Build.VERSION.SDK_INT >= 30) {
            params.setFitInsetsTypes(0);
            params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
        } else if (Build.VERSION.SDK_INT >= 28) {
            params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
        params.setTitle("Shankong screen annotations");
        try {
            windows.addView(this, params);
            return true;
        } catch (WindowManager.BadTokenException | SecurityException ignored) {
            return false;
        }
    }

    boolean matchesDisplay(Point size) { return displaySize.equals(size); }

    void remove() {
        if (getParent() != null) windows.removeViewImmediate(this);
    }

    void paint(String action, JSONArray points) {
        if (points == null || points.length() == 0 || points.length() > 16) return;
        Path stroke = strokes.peekLast();
        boolean start = "start".equals(action);
        if (!start && (!"append".equals(action) || stroke == null)) return;
        for (int i = 0; i < points.length(); i++) {
            JSONObject point = points.optJSONObject(i);
            if (point == null) continue;
            double x = point.optDouble("x"), y = point.optDouble("y");
            if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) continue;
            if (start) {
                if (strokes.size() >= 60) strokes.removeFirst();
                stroke = new Path();
                stroke.moveTo((float) x, (float) y);
                stroke.rLineTo(0.0001f, 0);
                strokes.addLast(stroke);
                strokePoints = 0;
                start = false;
            }
            if (strokePoints >= 1500) break;
            stroke.lineTo((float) x, (float) y);
            strokePoints++;
        }
        invalidate();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        getLocationOnScreen(location);
        transform.setScale(displaySize.x, displaySize.y);
        transform.postTranslate(-location[0], -location[1]);
        for (Path stroke : strokes) {
            stroke.transform(transform, rendered);
            paint.setColor(0xff191919);
            paint.setStrokeWidth(5 * density);
            canvas.drawPath(rendered, paint);
            paint.setColor(0xffffffff);
            paint.setStrokeWidth(2 * density);
            canvas.drawPath(rendered, paint);
        }
    }
}
