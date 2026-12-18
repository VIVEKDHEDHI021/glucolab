import { Capacitor, registerPlugin } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import type { GlucoseEntry, InsulinEntry } from "@/frontend/lib/types";
import { getLocalDateKey } from "@/frontend/lib/date-utils";
import type { DailyInsulinSummary } from "@/features/insulin";

interface WidgetPluginInterface {
  updateWidgetData(data: {
    glucose: string;
    unit: string;
    lastInsulin: string;
    todayCount: number;
    sparkline: number[];
  }): Promise<void>;

  syncInsulinWidgetData(data: {
    date: string;
    completedCount: number;
    totalCount: number;
    slots: Record<string, { status: string; time: string; units: number }>;
  }): Promise<void>;

  getPendingInsulinConfirmations(): Promise<{
    confirmations: Array<{
      id: string;
      slot_key: string;
      entry_date: string;
      status: string;
      timestamp: number;
    }>;
  }>;
  clearPendingInsulinConfirmations(): Promise<void>;
  acknowledgeInsulinConfirmations?(options: { ids: string[] }): Promise<void>;

  saveQuickInsulinPresets(data: {
    preset1: number;
    preset2: number;
    preset3: number;
    preset4: number;
    safetyLimit: number;
  }): Promise<void>;
  getPendingQuickInsulin(): Promise<{ pending: Array<{ id: string; units: number; entry_date: string; timestamp: number }> }>;
  clearPendingQuickInsulin(): Promise<void>;
  acknowledgePendingQuickInsulin?(options: { ids: string[] }): Promise<void>;
}

const WidgetPlugin = registerPlugin<WidgetPluginInterface>("WidgetPlugin");

export interface QuickInsulinPresets {
  preset1: number;
  preset2: number;
  preset3: number;
  preset4: number;
  safetyLimit: number;
}

const DEFAULT_PRESETS: QuickInsulinPresets = {
  preset1: 4,
  preset2: 6,
  preset3: 8,
  preset4: 10,
  safetyLimit: 20,
};

export const widgetService = {
  async getPresets(): Promise<QuickInsulinPresets> {
    try {
      const { value } = await Preferences.get({ key: "quick_insulin_presets" });
      if (value) {
        return JSON.parse(value);
      }
    } catch (e) {
      console.warn("[widgetService] Failed to load preset preferences:", e);
    }
    return DEFAULT_PRESETS;
  },

  async savePresets(presets: QuickInsulinPresets): Promise<void> {
    try {
      await Preferences.set({
        key: "quick_insulin_presets",
        value: JSON.stringify(presets),
      });

      if (Capacitor.isNativePlatform()) {
        await WidgetPlugin.saveQuickInsulinPresets(presets);
      }
    } catch (e) {
      console.error("[widgetService] Error saving presets:", e);
    }
  },

  async updateWidgets(
    glucoseEntries: GlucoseEntry[],
    insulinEntries: InsulinEntry[],
    unit: string = "mg/dL"
  ): Promise<void> {
    if (!Capacitor.isNativePlatform()) return;

    try {
      // 1. Latest Glucose
      const latestGlucose = glucoseEntries.length > 0 ? glucoseEntries[0] : null;
      const glucoseValStr = latestGlucose ? String(Math.round(latestGlucose.glucose)) : "--";

      // 2. Last Insulin Dose
      let lastInsulinStr = "-- Units";
      if (insulinEntries.length > 0) {
        const lastI = insulinEntries[0];
        const total = (lastI.morning || 0) + (lastI.lunch || 0) + (lastI.afternoon || 0) + (lastI.evening || 0) + (lastI.night || 0);
        lastInsulinStr = `${total} U`;
      }

      // 3. Count of readings logged today
      const todayStr = getLocalDateKey();
      const todayCount = glucoseEntries.filter((g) => {
        if (!g.date_time) return false;
        return g.date_time.startsWith(todayStr);
      }).length;

      // 4. Sparkline trend values (latest 7-10 readings, reversed for chronological display)
      const sparklineData = glucoseEntries
        .slice(0, 8)
        .map((g) => g.glucose)
        .reverse();

      await WidgetPlugin.updateWidgetData({
        glucose: glucoseValStr,
        unit: unit,
        lastInsulin: lastInsulinStr,
        todayCount: todayCount,
        sparkline: sparklineData.length > 0 ? sparklineData : [110, 135, 125, 142],
      });
    } catch (e) {
      console.error("[widgetService] Error updating native widgets:", e);
    }
  },

  /**
   * Sync daily insulin dose tracking state to native Android 4x2 widget
   */
  async syncInsulinTrackerWidget(summary: DailyInsulinSummary): Promise<void> {
    if (!Capacitor.isNativePlatform()) return;

    try {
      const slotMap: Record<string, { status: string; time: string; units: number }> = {};
      for (const slot of summary.regularSlots) {
        slotMap[slot.slotKey] = {
          status: slot.status,
          time: slot.displayTime,
          units: slot.recordedUnits || 0,
        };
      }

      await WidgetPlugin.syncInsulinWidgetData({
        date: summary.entryDate,
        completedCount: summary.completedRegularCount,
        totalCount: summary.totalRegularCount,
        slots: slotMap,
      });
    } catch (e) {
      console.error("[widgetService] Error syncing insulin tracker to widget:", e);
    }
  },

  /**
   * Check and sync any dose confirmations made directly on the native widget
   */
  async checkAndSyncWidgetConfirmations(
    onConfirmSlot: (slotKey: string, entryDate: string) => Promise<void>
  ): Promise<void> {
    if (!Capacitor.isNativePlatform()) return;

    try {
      const res = await WidgetPlugin.getPendingInsulinConfirmations();
      if (res && res.confirmations && res.confirmations.length > 0) {
        console.log(`[widgetService] Syncing ${res.confirmations.length} widget dose confirmations...`);
        const processedIds: string[] = [];
        for (const conf of res.confirmations) {
          try {
            await onConfirmSlot(conf.slot_key, conf.entry_date);
            processedIds.push(conf.id);
          } catch (err) {
            console.error(`[widgetService] Failed to sync widget confirmation for ${conf.slot_key}:`, err);
          }
        }
        if (typeof WidgetPlugin.acknowledgeInsulinConfirmations === "function" && processedIds.length > 0) {
          await WidgetPlugin.acknowledgeInsulinConfirmations({ ids: processedIds });
        } else {
          await WidgetPlugin.clearPendingInsulinConfirmations();
        }
      }
    } catch (e) {
      console.error("[widgetService] Error checking pending widget confirmations:", e);
    }
  },

  async checkAndSyncPendingQuickInsulin(
    onSaveInsulin: (units: number, entryDate: string) => Promise<void>
  ): Promise<void> {
    if (!Capacitor.isNativePlatform()) return;

    try {
      const res = await WidgetPlugin.getPendingQuickInsulin();
      if (res && res.pending && res.pending.length > 0) {
        console.log(`[widgetService] Syncing ${res.pending.length} quick insulin logs from widget...`);
        const processedIds: string[] = [];
        for (const item of res.pending) {
          await onSaveInsulin(item.units, item.entry_date);
          if (item.id) processedIds.push(item.id);
        }
        if (typeof WidgetPlugin.acknowledgePendingQuickInsulin === "function" && processedIds.length > 0) {
          await WidgetPlugin.acknowledgePendingQuickInsulin({ ids: processedIds });
        } else {
          await WidgetPlugin.clearPendingQuickInsulin();
        }
      }
    } catch (e) {
      console.error("[widgetService] Error checking pending quick insulin:", e);
    }
  },
};
