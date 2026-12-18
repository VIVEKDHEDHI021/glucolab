package com.vioraa.glucolab.widgets;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.util.Log;
import org.json.JSONArray;
import org.json.JSONObject;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;

public class WidgetDataStore {

    private static final String TAG = "GlucoLabWidget_DataStore";
    private static final String PREF_NAME = "glucolab_widget_prefs";

    public static final long CONFIRMATION_TIMEOUT_MS = 10000L;

    public static SharedPreferences getPrefs(Context context) {
        return context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
    }

    // ==========================================
    // 1. DASHBOARD WIDGET DATA
    // ==========================================

    public static void saveWidgetData(Context context, JSONObject data) {
        if (context == null || data == null) return;
        try {
            Log.d(TAG, "saveWidgetData called with keys: " + data.toString());
            SharedPreferences.Editor editor = getPrefs(context).edit();
            if (data.has("glucose")) editor.putString("latest_glucose", data.optString("glucose"));
            if (data.has("unit")) editor.putString("glucose_unit", data.optString("unit"));
            if (data.has("lastInsulin")) editor.putString("last_insulin", data.optString("lastInsulin"));
            if (data.has("todayCount")) editor.putInt("readings_today_count", data.optInt("todayCount"));
            if (data.has("sparkline") && data.optJSONArray("sparkline") != null) {
                editor.putString("glucose_sparkline_data", data.optJSONArray("sparkline").toString());
            }

            String timeStr = new SimpleDateFormat("h:mm a", Locale.getDefault()).format(new Date());
            editor.putString("updated_time", "Today • " + timeStr);
            editor.apply();
            Log.d(TAG, "saveWidgetData successfully applied to SharedPreferences.");
        } catch (Exception e) {
            Log.e(TAG, "Error in saveWidgetData:", e);
        }
    }

    // ==========================================
    // 2. INSULIN TRACKER WIDGET DATA
    // ==========================================

    public static void saveInsulinTrackerData(Context context, JSONObject payload) {
        if (context == null || payload == null) return;
        try {
            SharedPreferences.Editor editor = getPrefs(context).edit();
            String todayKey = payload.optString("date", getTodayDateKey());
            editor.putString("insulin_entry_date", todayKey);

            int completed = payload.optInt("completedCount", 0);
            int total = payload.optInt("totalCount", 4);
            editor.putInt("insulin_completed_count", completed);
            editor.putInt("insulin_total_count", total);

            JSONObject slots = payload.optJSONObject("slots");
            if (slots != null) {
                String[] slotKeys = new String[]{"breakfast", "lunch", "dinner", "bedtime"};
                for (String key : slotKeys) {
                    JSONObject slot = slots.optJSONObject(key);
                    if (slot != null) {
                        editor.putString("insulin_status_" + key, slot.optString("status", "pending"));
                        editor.putString("insulin_time_" + key, slot.optString("time", getDefaultSlotTime(key)));
                        editor.putInt("insulin_units_" + key, slot.optInt("units", 0));
                    }
                }
            }

            editor.apply();
            Log.d(TAG, "saveInsulinTrackerData applied. completed=" + completed + "/" + total);
        } catch (Exception e) {
            Log.e(TAG, "Error in saveInsulinTrackerData:", e);
        }
    }

    public static String getSlotStatus(Context context, String slotKey) {
        if (context == null || slotKey == null) return "pending";
        return getPrefs(context).getString("insulin_status_" + slotKey, "pending");
    }

    public static void setSlotStatus(Context context, String slotKey, String status) {
        if (context == null || slotKey == null) return;
        SharedPreferences prefs = getPrefs(context);
        prefs.edit().putString("insulin_status_" + slotKey, status).apply();

        // Recalculate completion count
        String[] keys = new String[]{"breakfast", "lunch", "dinner", "bedtime"};
        int completed = 0;
        for (String k : keys) {
            if ("taken".equals(prefs.getString("insulin_status_" + k, "pending"))) {
                completed++;
            }
        }
        prefs.edit().putInt("insulin_completed_count", completed).apply();
    }

    public static String getSlotTime(Context context, String slotKey, String defaultTime) {
        if (context == null || slotKey == null) return defaultTime;
        return getPrefs(context).getString("insulin_time_" + slotKey, defaultTime);
    }

    public static int getSlotUnits(Context context, String slotKey) {
        if (context == null || slotKey == null) return 0;
        return getPrefs(context).getInt("insulin_units_" + slotKey, 0);
    }

    public static int getCompletedCount(Context context) {
        if (context == null) return 0;
        return getPrefs(context).getInt("insulin_completed_count", 0);
    }

    public static int getTotalCount(Context context) {
        if (context == null) return 4;
        return getPrefs(context).getInt("insulin_total_count", 4);
    }

    public static String getDefaultSlotTime(String slotKey) {
        if ("breakfast".equals(slotKey)) return "8:00 AM";
        if ("lunch".equals(slotKey)) return "1:00 PM";
        if ("dinner".equals(slotKey)) return "8:00 PM";
        if ("bedtime".equals(slotKey)) return "10:00 PM";
        return "8:00 AM";
    }

    public static String getTodayDateKey() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(new Date());
    }

    // ==========================================
    // 3. TWO-STEP CONFIRMATION TEMPORARY STATE
    // ==========================================

    public static void setConfirmingSlot(Context context, String slotKey) {
        if (context == null) return;
        getPrefs(context).edit()
                .putString("confirming_slot_key", slotKey)
                .putLong("confirming_timestamp", System.currentTimeMillis())
                .apply();
        Log.d(TAG, "setConfirmingSlot: " + slotKey);
    }

    public static String getConfirmingSlot(Context context) {
        if (context == null) return null;
        SharedPreferences prefs = getPrefs(context);
        String slotKey = prefs.getString("confirming_slot_key", null);
        if (slotKey == null) return null;

        long ts = prefs.getLong("confirming_timestamp", 0L);
        long elapsed = System.currentTimeMillis() - ts;
        if (elapsed > CONFIRMATION_TIMEOUT_MS) {
            clearConfirmingSlot(context);
            return null;
        }
        return slotKey;
    }

    public static void clearConfirmingSlot(Context context) {
        if (context == null) return;
        getPrefs(context).edit()
                .remove("confirming_slot_key")
                .remove("confirming_timestamp")
                .apply();
        Log.d(TAG, "clearConfirmingSlot");
    }

    // ==========================================
    // 4. CONFIRMED DOSES SYNC QUEUE
    // ==========================================

    public static void recordWidgetConfirmation(Context context, String slotKey) {
        if (context == null || slotKey == null) return;
        try {
            SharedPreferences prefs = getPrefs(context);
            String dateStr = prefs.getString("insulin_entry_date", getTodayDateKey());
            String queueStr = prefs.getString("pending_widget_confirmations", "[]");
            JSONArray queue;
            try {
                queue = new JSONArray(queueStr);
            } catch (Exception e) {
                queue = new JSONArray();
            }

            JSONObject item = new JSONObject();
            item.put("id", "widget_conf_" + slotKey + "_" + System.currentTimeMillis());
            item.put("slot_key", slotKey);
            item.put("entry_date", dateStr);
            item.put("status", "taken");
            item.put("timestamp", System.currentTimeMillis());

            queue.put(item);
            prefs.edit().putString("pending_widget_confirmations", queue.toString()).apply();
            Log.d(TAG, "recordWidgetConfirmation: queued confirmation for " + slotKey);
        } catch (Exception e) {
            Log.e(TAG, "Error recording widget confirmation:", e);
        }
    }

    public static String getPendingWidgetConfirmations(Context context) {
        if (context == null) return "[]";
        return getPrefs(context).getString("pending_widget_confirmations", "[]");
    }

    public static void clearPendingWidgetConfirmations(Context context) {
        if (context == null) return;
        getPrefs(context).edit().remove("pending_widget_confirmations").apply();
    }

    public static void acknowledgeWidgetConfirmations(Context context, List<String> acknowledgedIds) {
        if (context == null || acknowledgedIds == null || acknowledgedIds.isEmpty()) return;
        try {
            SharedPreferences prefs = getPrefs(context);
            String queueStr = prefs.getString("pending_widget_confirmations", "[]");
            JSONArray queue = new JSONArray(queueStr);
            JSONArray updated = new JSONArray();
            for (int i = 0; i < queue.length(); i++) {
                JSONObject item = queue.getJSONObject(i);
                String id = item.optString("id");
                if (!acknowledgedIds.contains(id)) {
                    updated.put(item);
                }
            }
            prefs.edit().putString("pending_widget_confirmations", updated.toString()).apply();
            Log.d(TAG, "Acknowledged " + acknowledgedIds.size() + " widget confirmation items.");
        } catch (Exception e) {
            Log.e(TAG, "Error acknowledging confirmations:", e);
        }
    }

    // ==========================================
    // 5. DYNAMIC CIRCULAR PROGRESS RING DRAWING
    // ==========================================

    public static Bitmap generateProgressRing(Context context, int completed, int total, int sizePx) {
        if (sizePx <= 0) sizePx = 64;
        try {
            Bitmap bitmap = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bitmap);

            float strokeWidth = sizePx * 0.12f;
            float padding = strokeWidth / 2f + 2f;
            RectF rect = new RectF(padding, padding, sizePx - padding, sizePx - padding);

            // Background track
            Paint trackPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            trackPaint.setStyle(Paint.Style.STROKE);
            trackPaint.setStrokeWidth(strokeWidth);
            trackPaint.setColor(Color.parseColor("#E2E8F0"));
            canvas.drawOval(rect, trackPaint);

            // Foreground progress arc
            int safeTotal = Math.max(1, total);
            int clampedCompleted = Math.max(0, Math.min(safeTotal, completed));
            float sweepAngle = ((float) clampedCompleted / safeTotal) * 360f;

            if (sweepAngle > 0f) {
                Paint progressPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
                progressPaint.setStyle(Paint.Style.STROKE);
                progressPaint.setStrokeWidth(strokeWidth);
                progressPaint.setStrokeCap(Paint.Cap.ROUND);
                progressPaint.setColor(clampedCompleted >= safeTotal ? Color.parseColor("#10B981") : Color.parseColor("#0284C7"));
                canvas.drawArc(rect, -90f, sweepAngle, false, progressPaint);
            }

            return bitmap;
        } catch (Throwable t) {
            Log.e(TAG, "Error generating progress ring bitmap:", t);
            return null;
        }
    }

    // ==========================================
    // 6. LEGACY PRESET COMPATIBILITY
    // ==========================================

    public static int getPreset(Context context, int index, int defaultValue) {
        if (context == null) return defaultValue;
        try {
            return getPrefs(context).getInt("preset_" + index, defaultValue);
        } catch (Exception e) {
            return defaultValue;
        }
    }

    public static void savePresets(Context context, int p1, int p2, int p3, int p4, int safetyLimit) {
        if (context == null) return;
        getPrefs(context).edit()
                .putInt("preset_1", p1)
                .putInt("preset_2", p2)
                .putInt("preset_3", p3)
                .putInt("preset_4", p4)
                .putInt("safety_limit", safetyLimit)
                .apply();
    }

    public static int getSafetyLimit(Context context) {
        if (context == null) return 20;
        return getPrefs(context).getInt("safety_limit", 20);
    }

    public static void logQuickInsulin(Context context, int units) {
        if (context == null) return;
        try {
            SharedPreferences prefs = getPrefs(context);
            String dateStr = new SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(new Date());
            String timeStr = new SimpleDateFormat("h:mm a", Locale.getDefault()).format(new Date());
            String lastSavedStr = units + " U • Today • " + timeStr;

            SharedPreferences.Editor editor = prefs.edit();
            editor.putString("last_insulin", units + " U");
            editor.putString("last_saved_insulin_str", lastSavedStr);

            String queueStr = prefs.getString("pending_insulin_queue", "[]");
            JSONArray queue;
            try {
                queue = new JSONArray(queueStr);
            } catch (Exception e) {
                queue = new JSONArray();
            }

            JSONObject entry = new JSONObject();
            entry.put("id", "widget_" + System.currentTimeMillis());
            entry.put("units", units);
            entry.put("entry_date", dateStr);
            entry.put("timestamp", System.currentTimeMillis());
            queue.put(entry);
            editor.putString("pending_insulin_queue", queue.toString());

            editor.apply();
        } catch (Exception e) {
            Log.e(TAG, "Error logging quick insulin:", e);
        }
    }

    public static String getPendingInsulinQueue(Context context) {
        if (context == null) return "[]";
        return getPrefs(context).getString("pending_insulin_queue", "[]");
    }

    public static void clearPendingInsulinQueue(Context context) {
        if (context == null) return;
        getPrefs(context).edit().remove("pending_insulin_queue").apply();
    }

    public static void acknowledgePendingInsulinItems(Context context, List<String> acknowledgedIds) {
        if (context == null || acknowledgedIds == null || acknowledgedIds.isEmpty()) return;
        try {
            SharedPreferences prefs = getPrefs(context);
            String queueStr = prefs.getString("pending_insulin_queue", "[]");
            JSONArray queue = new JSONArray(queueStr);
            JSONArray updated = new JSONArray();
            for (int i = 0; i < queue.length(); i++) {
                JSONObject item = queue.getJSONObject(i);
                String id = item.optString("id");
                if (!acknowledgedIds.contains(id)) {
                    updated.put(item);
                }
            }
            prefs.edit().putString("pending_insulin_queue", updated.toString()).apply();
        } catch (Exception e) {
            Log.e(TAG, "Error acknowledging legacy items:", e);
        }
    }

    public static int getGlucoseColor(double value) {
        if (value < 70) return Color.parseColor("#0284C7");
        if (value <= 180) return Color.parseColor("#16A34A");
        if (value <= 250) return Color.parseColor("#EA580C");
        return Color.parseColor("#DC2626");
    }

    public static Bitmap generateSparkline(Context context, List<Double> values, int width, int height) {
        if (width <= 0 || height <= 0) {
            width = 160;
            height = 60;
        }

        try {
            Bitmap bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bitmap);

            if (values == null || values.size() < 2) {
                Paint paint = new Paint();
                paint.setColor(Color.parseColor("#94A3B8"));
                paint.setStrokeWidth(3f);
                canvas.drawLine(0, height / 2f, width, height / 2f, paint);
                return bitmap;
            }

            double min = Double.MAX_VALUE;
            double max = Double.MIN_VALUE;

            for (double v : values) {
                if (v < min) min = v;
                if (v > max) max = v;
            }

            if (max == min) {
                max += 10;
                min = Math.max(0, min - 10);
            }

            Paint pathPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            pathPaint.setColor(Color.parseColor("#0284C7"));
            pathPaint.setStrokeWidth(4f);
            pathPaint.setStyle(Paint.Style.STROKE);

            Paint dotPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            dotPaint.setColor(getGlucoseColor(values.get(values.size() - 1)));
            dotPaint.setStyle(Paint.Style.FILL);

            Path path = new Path();
            float stepX = (float) width / (values.size() - 1);
            float padding = 8f;
            float drawableHeight = height - (padding * 2);

            for (int i = 0; i < values.size(); i++) {
                double val = values.get(i);
                float x = i * stepX;
                float y = (float) (height - padding - ((val - min) / (max - min) * drawableHeight));

                if (i == 0) path.moveTo(x, y);
                else path.lineTo(x, y);

                if (i == values.size() - 1) {
                    canvas.drawCircle(x - padding, y, 6f, dotPaint);
                }
            }

            canvas.drawPath(path, pathPaint);
            return bitmap;
        } catch (Throwable t) {
            Log.e(TAG, "Error generating sparkline bitmap:", t);
            return null;
        }
    }

    public static List<Double> parseSparklineData(Context context) {
        List<Double> list = new ArrayList<>();
        if (context == null) return list;
        try {
            String jsonStr = getPrefs(context).getString("glucose_sparkline_data", "[]");
            JSONArray array = new JSONArray(jsonStr);
            for (int i = 0; i < array.length(); i++) {
                list.add(array.getDouble(i));
            }
        } catch (Exception e) {
            list.add(110.0);
            list.add(135.0);
            list.add(125.0);
            list.add(142.0);
        }
        return list;
    }
}
