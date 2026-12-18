package com.vioraa.glucolab;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.vioraa.glucolab.widgets.GlucoseDashboardWidget;
import com.vioraa.glucolab.widgets.QuickInsulinWidget;
import com.vioraa.glucolab.widgets.WidgetDataStore;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.List;

@CapacitorPlugin(name = "WidgetPlugin")
public class WidgetPlugin extends Plugin {

    @PluginMethod
    public void updateWidgetData(PluginCall call) {
        try {
            JSObject data = call.getData();
            if (data != null) {
                WidgetDataStore.saveWidgetData(getContext(), data);
                GlucoseDashboardWidget.refreshAllWidgets(getContext());
                QuickInsulinWidget.refreshAllWidgets(getContext());
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to update widget data: " + e.getMessage());
        }
    }

    @PluginMethod
    public void syncInsulinWidgetData(PluginCall call) {
        try {
            JSObject data = call.getData();
            if (data != null) {
                WidgetDataStore.saveInsulinTrackerData(getContext(), data);
                QuickInsulinWidget.refreshAllWidgets(getContext());
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to sync insulin widget data: " + e.getMessage());
        }
    }

    @PluginMethod
    public void getPendingInsulinConfirmations(PluginCall call) {
        try {
            String pendingStr = WidgetDataStore.getPendingWidgetConfirmations(getContext());
            JSONArray array = new JSONArray(pendingStr);
            JSObject ret = new JSObject();
            ret.put("confirmations", array);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to fetch pending confirmations: " + e.getMessage());
        }
    }

    @PluginMethod
    public void clearPendingInsulinConfirmations(PluginCall call) {
        try {
            WidgetDataStore.clearPendingWidgetConfirmations(getContext());
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to clear pending confirmations: " + e.getMessage());
        }
    }

    @PluginMethod
    public void acknowledgeInsulinConfirmations(PluginCall call) {
        try {
            JSArray ids = call.getArray("ids");
            if (ids != null) {
                List<String> idList = ids.toList();
                WidgetDataStore.acknowledgeWidgetConfirmations(getContext(), idList);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to acknowledge confirmations: " + e.getMessage());
        }
    }

    @PluginMethod
    public void saveQuickInsulinPresets(PluginCall call) {
        try {
            int p1 = call.getInt("preset1", 4);
            int p2 = call.getInt("preset2", 6);
            int p3 = call.getInt("preset3", 8);
            int p4 = call.getInt("preset4", 10);
            int safetyLimit = call.getInt("safetyLimit", 20);

            WidgetDataStore.savePresets(getContext(), p1, p2, p3, p4, safetyLimit);
            QuickInsulinWidget.refreshAllWidgets(getContext());

            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to save presets: " + e.getMessage());
        }
    }

    @PluginMethod
    public void getPendingQuickInsulin(PluginCall call) {
        try {
            String pendingStr = WidgetDataStore.getPendingInsulinQueue(getContext());
            JSONArray array = new JSONArray(pendingStr);
            JSObject ret = new JSObject();
            ret.put("pending", array);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to fetch pending quick insulin: " + e.getMessage());
        }
    }

    @PluginMethod
    public void clearPendingQuickInsulin(PluginCall call) {
        try {
            WidgetDataStore.clearPendingInsulinQueue(getContext());
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to clear pending queue: " + e.getMessage());
        }
    }

    @PluginMethod
    public void acknowledgePendingQuickInsulin(PluginCall call) {
        try {
            JSArray ids = call.getArray("ids");
            if (ids != null) {
                List<String> idList = ids.toList();
                WidgetDataStore.acknowledgePendingInsulinItems(getContext(), idList);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Failed to acknowledge pending queue: " + e.getMessage());
        }
    }
}
