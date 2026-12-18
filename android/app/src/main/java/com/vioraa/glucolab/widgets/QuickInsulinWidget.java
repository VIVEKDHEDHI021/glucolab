package com.vioraa.glucolab.widgets;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.util.Log;
import android.view.View;
import android.widget.RemoteViews;
import com.vioraa.glucolab.MainActivity;
import com.vioraa.glucolab.R;

public class QuickInsulinWidget extends AppWidgetProvider {

    private static final String TAG = "GlucoLabWidget_Insulin";

    private static final String[] SLOTS = new String[]{"breakfast", "lunch", "dinner", "bedtime"};

    @Override
    public void onEnabled(Context context) {
        super.onEnabled(context);
        Log.d(TAG, "onEnabled: QuickInsulinWidget added to home screen.");
    }

    @Override
    public void onDisabled(Context context) {
        super.onDisabled(context);
        Log.d(TAG, "onDisabled: QuickInsulinWidget removed from home screen.");
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        String action = intent != null ? intent.getAction() : "null";
        Log.d(TAG, "onReceive action: " + action);

        if (Intent.ACTION_BOOT_COMPLETED.equals(action) ||
            Intent.ACTION_DATE_CHANGED.equals(action) ||
            Intent.ACTION_TIME_CHANGED.equals(action) ||
            Intent.ACTION_TIMEZONE_CHANGED.equals(action)) {
            refreshAllWidgets(context);
        }
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        Log.d(TAG, "onUpdate called for " + (appWidgetIds != null ? appWidgetIds.length : 0) + " widget instances.");
        for (int appWidgetId : appWidgetIds) {
            updateWidget(context, appWidgetManager, appWidgetId);
        }
    }

    public static void updateWidget(Context context, AppWidgetManager appWidgetManager, int appWidgetId) {
        Log.d(TAG, "Updating QuickInsulinWidget ID: " + appWidgetId);

        try {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_quick_insulin);

            // 1. Completion count & Circular Progress Ring
            int completedCount = WidgetDataStore.getCompletedCount(context);
            int totalCount = WidgetDataStore.getTotalCount(context);
            views.setTextViewText(R.id.tv_progress_count, completedCount + "/" + totalCount);

            Bitmap ringBitmap = WidgetDataStore.generateProgressRing(context, completedCount, totalCount, 72);
            if (ringBitmap != null) {
                views.setImageViewBitmap(R.id.iv_progress_ring, ringBitmap);
            }

            // 2. Active confirming slot check (with 10-second auto-expiration)
            String confirmingSlot = WidgetDataStore.getConfirmingSlot(context);

            // 3. Render each of the 4 regular dose slots
            for (int i = 0; i < SLOTS.length; i++) {
                String slotKey = SLOTS[i];
                bindSlotCard(context, views, slotKey, confirmingSlot, i);
            }

            // 4. Bind Extra Dose (In-Widget Direct Logging)
            boolean isExtraConfirming = "extra_dose".equals(confirmingSlot);
            if (isExtraConfirming) {
                views.setViewVisibility(R.id.btn_extra_dose, View.GONE);
                views.setViewVisibility(R.id.row_confirm_extra_dose, View.VISIBLE);
                bindAction(context, views, R.id.btn_confirm_extra_dose, QuickInsulinReceiver.ACTION_CONFIRM_EXTRA_DOSE, "extra_dose", 311);
                bindAction(context, views, R.id.btn_cancel_extra_dose, QuickInsulinReceiver.ACTION_CANCEL_EXTRA_DOSE, "extra_dose", 312);
            } else {
                views.setViewVisibility(R.id.btn_extra_dose, View.VISIBLE);
                views.setViewVisibility(R.id.row_confirm_extra_dose, View.GONE);
                bindAction(context, views, R.id.btn_extra_dose, QuickInsulinReceiver.ACTION_EXTRA_DOSE, "extra_dose", 310);
            }

            // 5. Explicit Brand Header Tap (ONLY tapping app logo/title opens app, widget body/cards do NOT)
            try {
                Intent mainIntent = new Intent(Intent.ACTION_VIEW, Uri.parse("com.vioraa.glucolab://dashboard"), context, MainActivity.class);
                mainIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                PendingIntent mainPending = PendingIntent.getActivity(
                        context, 300, mainIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );
                views.setOnClickPendingIntent(R.id.ll_brand_header, mainPending);
            } catch (Exception e) {
                Log.e(TAG, "Error binding brand header intent:", e);
            }

            appWidgetManager.updateAppWidget(appWidgetId, views);
            Log.d(TAG, "Successfully updated QuickInsulinWidget ID: " + appWidgetId);
        } catch (Throwable t) {
            Log.e(TAG, "Critical error updating QuickInsulinWidget ID: " + appWidgetId, t);
        }
    }

    private static void bindSlotCard(Context context, RemoteViews views, String slotKey, String confirmingSlot, int index) {
        int pendingRowId = getPendingRowId(slotKey);
        int takenRowId = getTakenRowId(slotKey);
        int confirmRowId = getConfirmRowId(slotKey);

        int timePendingId = getTimePendingViewId(slotKey);
        int timeTakenId = getTimeTakenViewId(slotKey);

        int takeBtnId = getTakeBtnId(slotKey);
        int confirmBtnId = getConfirmBtnId(slotKey);
        int cancelBtnId = getCancelBtnId(slotKey);
        int segId = getSegmentId(slotKey);

        String status = WidgetDataStore.getSlotStatus(context, slotKey);
        String defaultTime = WidgetDataStore.getDefaultSlotTime(slotKey);
        String time = WidgetDataStore.getSlotTime(context, slotKey, defaultTime);
        boolean isTaken = "taken".equals(status);
        boolean isConfirming = slotKey.equals(confirmingSlot);

        // Update time on both pending and taken views
        views.setTextViewText(timePendingId, time);
        views.setTextViewText(timeTakenId, time);

        // Update segment progress strip via setImageViewResource (100% native RemoteViews)
        views.setImageViewResource(segId,
                isTaken ? R.drawable.widget_progress_seg_completed : R.drawable.widget_progress_seg_pending);

        // Determine view states by toggling row visibility
        if (isConfirming) {
            // STEP 2: In-Widget Confirmation State
            views.setViewVisibility(pendingRowId, View.GONE);
            views.setViewVisibility(takenRowId, View.GONE);
            views.setViewVisibility(confirmRowId, View.VISIBLE);

            // Bind Confirm Button
            bindAction(context, views, confirmBtnId, QuickInsulinReceiver.ACTION_CONFIRM_DOSE, slotKey, 400 + index * 10 + 1);

            // Bind Cancel Button
            bindAction(context, views, cancelBtnId, QuickInsulinReceiver.ACTION_CANCEL_DOSE, slotKey, 400 + index * 10 + 2);
        } else if (isTaken) {
            // Completed State
            views.setViewVisibility(pendingRowId, View.GONE);
            views.setViewVisibility(takenRowId, View.VISIBLE);
            views.setViewVisibility(confirmRowId, View.GONE);
        } else {
            // Pending State
            views.setViewVisibility(pendingRowId, View.VISIBLE);
            views.setViewVisibility(takenRowId, View.GONE);
            views.setViewVisibility(confirmRowId, View.GONE);

            // Bind Take Actions to the card, the row, and the button
            int cardId = getCardId(slotKey);
            bindAction(context, views, cardId, QuickInsulinReceiver.ACTION_TAKE_DOSE, slotKey, 400 + index * 10);
            bindAction(context, views, pendingRowId, QuickInsulinReceiver.ACTION_TAKE_DOSE, slotKey, 400 + index * 10);
            bindAction(context, views, takeBtnId, QuickInsulinReceiver.ACTION_TAKE_DOSE, slotKey, 400 + index * 10);
        }
    }

    private static int getCardId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.card_breakfast;
        if ("lunch".equals(slotKey)) return R.id.card_lunch;
        if ("dinner".equals(slotKey)) return R.id.card_dinner;
        return R.id.card_bedtime;
    }

    private static void bindAction(Context context, RemoteViews views, int viewId, String action, String slotKey, int requestCode) {
        try {
            Intent intent = new Intent(context, QuickInsulinReceiver.class);
            intent.setAction(action);
            intent.putExtra(QuickInsulinReceiver.EXTRA_SLOT_KEY, slotKey);

            PendingIntent pendingIntent = PendingIntent.getBroadcast(
                    context, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
            views.setOnClickPendingIntent(viewId, pendingIntent);
        } catch (Exception e) {
            Log.e(TAG, "Failed to bind action: " + action + " for " + slotKey, e);
        }
    }

    public static void refreshAllWidgets(Context context) {
        try {
            AppWidgetManager manager = AppWidgetManager.getInstance(context);
            int[] ids = manager.getAppWidgetIds(new ComponentName(context, QuickInsulinWidget.class));
            if (ids != null && ids.length > 0) {
                Log.d(TAG, "Refreshing " + ids.length + " QuickInsulinWidget instances.");
                for (int id : ids) {
                    updateWidget(context, manager, id);
                }
            }
        } catch (Exception e) {
            Log.e(TAG, "Error in refreshAllWidgets:", e);
        }
    }

    private static int getPendingRowId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.row_pending_breakfast;
        if ("lunch".equals(slotKey)) return R.id.row_pending_lunch;
        if ("dinner".equals(slotKey)) return R.id.row_pending_dinner;
        return R.id.row_pending_bedtime;
    }

    private static int getTakenRowId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.row_taken_breakfast;
        if ("lunch".equals(slotKey)) return R.id.row_taken_lunch;
        if ("dinner".equals(slotKey)) return R.id.row_taken_dinner;
        return R.id.row_taken_bedtime;
    }

    private static int getConfirmRowId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.row_confirm_breakfast;
        if ("lunch".equals(slotKey)) return R.id.row_confirm_lunch;
        if ("dinner".equals(slotKey)) return R.id.row_confirm_dinner;
        return R.id.row_confirm_bedtime;
    }

    private static int getTimePendingViewId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.tv_time_pending_breakfast;
        if ("lunch".equals(slotKey)) return R.id.tv_time_pending_lunch;
        if ("dinner".equals(slotKey)) return R.id.tv_time_pending_dinner;
        return R.id.tv_time_pending_bedtime;
    }

    private static int getTimeTakenViewId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.tv_time_taken_breakfast;
        if ("lunch".equals(slotKey)) return R.id.tv_time_taken_lunch;
        if ("dinner".equals(slotKey)) return R.id.tv_time_taken_dinner;
        return R.id.tv_time_taken_bedtime;
    }

    private static int getTakeBtnId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.btn_take_breakfast;
        if ("lunch".equals(slotKey)) return R.id.btn_take_lunch;
        if ("dinner".equals(slotKey)) return R.id.btn_take_dinner;
        return R.id.btn_take_bedtime;
    }

    private static int getConfirmBtnId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.btn_confirm_breakfast;
        if ("lunch".equals(slotKey)) return R.id.btn_confirm_lunch;
        if ("dinner".equals(slotKey)) return R.id.btn_confirm_dinner;
        return R.id.btn_confirm_bedtime;
    }

    private static int getCancelBtnId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.btn_cancel_breakfast;
        if ("lunch".equals(slotKey)) return R.id.btn_cancel_lunch;
        if ("dinner".equals(slotKey)) return R.id.btn_cancel_dinner;
        return R.id.btn_cancel_bedtime;
    }

    private static int getSegmentId(String slotKey) {
        if ("breakfast".equals(slotKey)) return R.id.seg_breakfast;
        if ("lunch".equals(slotKey)) return R.id.seg_lunch;
        if ("dinner".equals(slotKey)) return R.id.seg_dinner;
        return R.id.seg_bedtime;
    }
}
