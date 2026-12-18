package com.vioraa.glucolab.widgets;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.widget.Toast;

public class QuickInsulinReceiver extends BroadcastReceiver {

    private static final String TAG = "GlucoLabWidget_Receiver";

    public static final String ACTION_TAKE_DOSE = "com.vioraa.glucolab.ACTION_TAKE_DOSE";
    public static final String ACTION_CONFIRM_DOSE = "com.vioraa.glucolab.ACTION_CONFIRM_DOSE";
    public static final String ACTION_CANCEL_DOSE = "com.vioraa.glucolab.ACTION_CANCEL_DOSE";
    public static final String ACTION_EXTRA_DOSE = "com.vioraa.glucolab.ACTION_EXTRA_DOSE";
    public static final String ACTION_CONFIRM_EXTRA_DOSE = "com.vioraa.glucolab.ACTION_CONFIRM_EXTRA_DOSE";
    public static final String ACTION_CANCEL_EXTRA_DOSE = "com.vioraa.glucolab.ACTION_CANCEL_EXTRA_DOSE";
    public static final String ACTION_TIMEOUT_CONFIRMATION = "com.vioraa.glucolab.ACTION_TIMEOUT_CONFIRMATION";
    public static final String EXTRA_SLOT_KEY = "extra_slot_key";

    // Legacy action support
    public static final String ACTION_LOG_INSULIN = "com.vioraa.glucolab.ACTION_LOG_INSULIN";
    public static final String EXTRA_UNITS = "extra_units";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;

        String action = intent.getAction();
        Log.d(TAG, "QuickInsulinReceiver received action: " + action);

        if (ACTION_TAKE_DOSE.equals(action)) {
            handleTakeDose(context, intent);
        } else if (ACTION_CONFIRM_DOSE.equals(action)) {
            handleConfirmDose(context, intent);
        } else if (ACTION_CANCEL_DOSE.equals(action)) {
            handleCancelDose(context, intent);
        } else if (ACTION_EXTRA_DOSE.equals(action)) {
            handleExtraDose(context);
        } else if (ACTION_CONFIRM_EXTRA_DOSE.equals(action)) {
            handleConfirmExtraDose(context);
        } else if (ACTION_CANCEL_EXTRA_DOSE.equals(action)) {
            handleCancelExtraDose(context);
        } else if (ACTION_TIMEOUT_CONFIRMATION.equals(action)) {
            handleTimeoutConfirmation(context, intent);
        } else if (ACTION_LOG_INSULIN.equals(action)) {
            handleLegacyLogInsulin(context, intent);
        }
    }

    private void handleExtraDose(Context context) {
        Log.d(TAG, "handleExtraDose: Extra dose confirmation requested.");
        WidgetDataStore.setConfirmingSlot(context, "extra_dose");
        QuickInsulinWidget.refreshAllWidgets(context);
        scheduleTimeout(context, "extra_dose");
    }

    private void handleConfirmExtraDose(Context context) {
        Log.d(TAG, "handleConfirmExtraDose: User confirmed extra dose.");
        WidgetDataStore.clearConfirmingSlot(context);
        WidgetDataStore.logQuickInsulin(context, 2);
        Toast.makeText(context, "2 Units Extra Dose Logged", Toast.LENGTH_SHORT).show();
        QuickInsulinWidget.refreshAllWidgets(context);
        GlucoseDashboardWidget.refreshAllWidgets(context);
    }

    private void handleCancelExtraDose(Context context) {
        Log.d(TAG, "handleCancelExtraDose: Extra dose cancelled.");
        WidgetDataStore.clearConfirmingSlot(context);
        QuickInsulinWidget.refreshAllWidgets(context);
    }

    private void handleTakeDose(Context context, Intent intent) {
        String slotKey = intent.getStringExtra(EXTRA_SLOT_KEY);
        if (slotKey == null) return;

        Log.d(TAG, "handleTakeDose: User tapped Take for " + slotKey + ". Entering confirmation state.");
        WidgetDataStore.setConfirmingSlot(context, slotKey);
        QuickInsulinWidget.refreshAllWidgets(context);

        // Schedule 10-second automatic timeout revert
        scheduleTimeout(context, slotKey);
    }

    private void handleConfirmDose(Context context, Intent intent) {
        String slotKey = intent.getStringExtra(EXTRA_SLOT_KEY);
        if (slotKey == null) return;

        Log.d(TAG, "handleConfirmDose: User confirmed " + slotKey);

        // Idempotency: check if already taken
        String currentStatus = WidgetDataStore.getSlotStatus(context, slotKey);
        WidgetDataStore.clearConfirmingSlot(context);

        if (!"taken".equals(currentStatus)) {
            WidgetDataStore.setSlotStatus(context, slotKey, "taken");
            WidgetDataStore.recordWidgetConfirmation(context, slotKey);

            String displayName = slotKey.substring(0, 1).toUpperCase() + slotKey.substring(1);
            Toast.makeText(context, displayName + " dose confirmed", Toast.LENGTH_SHORT).show();
        }

        QuickInsulinWidget.refreshAllWidgets(context);
        GlucoseDashboardWidget.refreshAllWidgets(context);
    }

    private void handleCancelDose(Context context, Intent intent) {
        String slotKey = intent.getStringExtra(EXTRA_SLOT_KEY);
        Log.d(TAG, "handleCancelDose: Cancelled for " + slotKey);

        WidgetDataStore.clearConfirmingSlot(context);
        QuickInsulinWidget.refreshAllWidgets(context);
    }

    private void handleTimeoutConfirmation(Context context, Intent intent) {
        String slotKey = intent.getStringExtra(EXTRA_SLOT_KEY);
        Log.d(TAG, "handleTimeoutConfirmation: Timeout trigger for " + slotKey);

        String activeSlot = WidgetDataStore.getConfirmingSlot(context);
        if (activeSlot != null && (slotKey == null || slotKey.equals(activeSlot))) {
            WidgetDataStore.clearConfirmingSlot(context);
            QuickInsulinWidget.refreshAllWidgets(context);
            Log.d(TAG, "handleTimeoutConfirmation: Reverted " + activeSlot + " back to pending.");
        }
    }

    private void scheduleTimeout(Context context, String slotKey) {
        try {
            // In-process postDelayed for immediate responsiveness
            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                try {
                    String active = WidgetDataStore.getConfirmingSlot(context);
                    if (slotKey.equals(active)) {
                        WidgetDataStore.clearConfirmingSlot(context);
                        QuickInsulinWidget.refreshAllWidgets(context);
                    }
                } catch (Exception e) {
                    Log.w(TAG, "Handler timeout exception:", e);
                }
            }, WidgetDataStore.CONFIRMATION_TIMEOUT_MS);

            // Persistent AlarmManager for background / process-sleep resilience
            AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (alarmManager != null) {
                Intent timeoutIntent = new Intent(context, QuickInsulinReceiver.class);
                timeoutIntent.setAction(ACTION_TIMEOUT_CONFIRMATION);
                timeoutIntent.putExtra(EXTRA_SLOT_KEY, slotKey);

                PendingIntent pi = PendingIntent.getBroadcast(
                        context, 990, timeoutIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );

                long triggerAt = System.currentTimeMillis() + WidgetDataStore.CONFIRMATION_TIMEOUT_MS + 200L;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                } else {
                    alarmManager.set(AlarmManager.RTC_WAKEUP, triggerAt, pi);
                }
            }
        } catch (Exception e) {
            Log.e(TAG, "Error scheduling timeout:", e);
        }
    }

    public static void performInsulinSave(Context context, int units) {
        if (context == null || units <= 0) return;
        try {
            WidgetDataStore.logQuickInsulin(context, units);
            Toast.makeText(context, units + " Units Saved", Toast.LENGTH_SHORT).show();
            QuickInsulinWidget.refreshAllWidgets(context);
            GlucoseDashboardWidget.refreshAllWidgets(context);
        } catch (Exception e) {
            Log.e(TAG, "Error in performInsulinSave:", e);
        }
    }

    private void handleLegacyLogInsulin(Context context, Intent intent) {
        int units = intent.getIntExtra(EXTRA_UNITS, 0);
        performInsulinSave(context, units);
    }
}
