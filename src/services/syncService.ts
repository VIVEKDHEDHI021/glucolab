import { Capacitor } from "@capacitor/core";
import { supabase } from "@/db/client";
import { localDbService } from "./localDbService";

const isMobile = Capacitor.isNativePlatform();
let isSyncing = false;

export const syncService = {
  // Setup listener for network reconnection
  async setupNetworkSyncListener() {
    if (!isMobile) return;

    try {
      const { Network } = await import("@capacitor/network");

      // Check current status on load
      const status = await Network.getStatus();
      if (status.connected) {
        this.syncPendingData();
      }

      // Add reconnection listener
      Network.addListener("networkStatusChange", (change) => {
        console.log("[SYNC] Network status change detected:", change);
        if (change.connected) {
          // Silent sync - no toast message shown to user
          this.syncPendingData();
        }
      });
    } catch (err) {
      console.error("[SYNC] Failed to initialize Network connection listener:", err);
    }
  },

  // Read SQLite pending rows and upload them to Supabase
  async syncPendingData() {
    if (!isMobile || isSyncing) return;
    isSyncing = true;

    try {
      console.log("[SYNC] Querying pending records from SQLite...");
      const {
        glucose,
        insulin,
        slotStatuses = [],
        extraDoses = [],
        weight,
        food,
        profile,
        scans,
      } = await localDbService.getPendingSyncRows();

      let syncedCount = 0;

      // 1. Sync Glucose Entries
      if (glucose.length > 0) {
        console.log(`[SYNC] Syncing ${glucose.length} glucose entries...`);
        for (const g of glucose) {
          const { error } = await supabase.from("glucose_entries").insert({
            id: g.id,
            user_id: g.user_id,
            glucose: g.glucose,
            reading_type: g.reading_type,
            notes: g.notes,
            date_time: g.date_time,
          });

          // Treat 23505 (unique primary key already present on remote) as success
          if (!error || error.code === "23505") {
            await localDbService.runQuery(
              `UPDATE glucose_entries SET sync_status = 'synced' WHERE id = ?`,
              [g.id]
            );
            syncedCount++;
          } else {
            console.error(`[SYNC] Failed to sync glucose ID ${g.id}:`, error);
          }
        }
      }

      // 2. Sync Insulin Entries via Authoritative Insulin Service
      if (insulin.length > 0) {
        console.log(`[SYNC] Syncing ${insulin.length} insulin entries...`);
        const { insulinService } = await import("@/features/insulin/services/insulinService");
        for (const ins of insulin) {
          const res = await insulinService.createDailyRecord({
            entry_date: ins.entry_date,
            morning: ins.morning,
            lunch: ins.lunch,
            afternoon: ins.afternoon,
            evening: ins.evening,
            night: ins.night,
            notes: ins.notes,
            id: ins.id,
          });

          if (!res.error) {
            await localDbService.runQuery(
              `UPDATE insulin_entries SET sync_status = 'synced' WHERE id = ?`,
              [ins.id]
            );
            syncedCount++;
          } else {
            console.error(`[SYNC] Failed to sync insulin ID ${ins.id}:`, res.error);
          }
        }
      }

      // 2b. Sync Insulin Slot Completion Statuses
      if (slotStatuses.length > 0) {
        console.log(`[SYNC] Syncing ${slotStatuses.length} insulin slot statuses...`);
        for (const st of slotStatuses) {
          const { error } = await supabase
            .from("insulin_slot_status")
            .upsert(
              {
                user_id: st.user_id,
                entry_date: st.entry_date,
                slot_key: st.slot_key,
                status: st.status,
                taken_at: st.taken_at || null,
                schedule_id: st.schedule_id || null,
              },
              { onConflict: "user_id,entry_date,slot_key" }
            );

          if (!error) {
            await localDbService.runQuery(
              `UPDATE insulin_slot_status SET sync_status = 'synced' WHERE id = ?`,
              [st.id]
            );
            syncedCount++;
          } else {
            console.error(`[SYNC] Failed to sync insulin slot status ${st.id}:`, error);
          }
        }
      }

      // 2c. Sync Extra Insulin Doses & Pending Deletions
      if (extraDoses.length > 0) {
        console.log(`[SYNC] Syncing ${extraDoses.length} extra insulin doses...`);
        for (const ed of extraDoses) {
          const { error } = await supabase
            .from("insulin_extra_doses")
            .upsert(
              {
                id: ed.id,
                user_id: ed.user_id,
                entry_date: ed.entry_date,
                dose_time: ed.dose_time,
                units: ed.units,
                notes: ed.notes || null,
                status: ed.status,
                taken_at: ed.taken_at || null,
              },
              { onConflict: "id" }
            );

          if (!error) {
            await localDbService.runQuery(
              `UPDATE insulin_extra_doses SET sync_status = 'synced' WHERE id = ?`,
              [ed.id]
            );
            syncedCount++;
          } else {
            console.error(`[SYNC] Failed to sync extra dose ${ed.id}:`, error);
          }
        }
      }

      try {
        const { insulinService } = await import("@/features/insulin/services/insulinService");
        await insulinService.syncPendingTrackingData();
      } catch (trackSyncErr) {
        console.warn("[SYNC] Tracking pending queue sync notice:", trackSyncErr);
      }

      // 3. Sync Weight Entries
      if (weight.length > 0) {
        console.log(`[SYNC] Syncing ${weight.length} weight entries...`);
        for (const w of weight) {
          const { error } = await supabase.from("weight_entries").insert({
            id: w.id,
            user_id: w.user_id,
            weight_kg: w.weight_kg,
            notes: w.notes,
            entry_date: w.entry_date,
          });

          if (!error) {
            await localDbService.runQuery(
              `UPDATE weight_entries SET sync_status = 'synced' WHERE id = ?`,
              [w.id]
            );
            syncedCount++;
          } else {
            console.error(`[SYNC] Failed to sync weight ID ${w.id}:`, error);
          }
        }
      }

      // 4. Sync Food Entries
      if (food && food.length > 0) {
        console.log(`[SYNC] Syncing ${food.length} food entries...`);
        for (const f of food) {
          const { error } = await supabase.from("food_entries").insert({
            id: f.id,
            user_id: f.user_id,
            food_categories: f.food_categories,
            portion_category: f.portion_category,
            meal_period: f.meal_period,
            date_time: f.date_time,
            notes: f.notes || null,
            is_uncertain: Boolean(f.is_uncertain),
            glucose_entry_id: f.glucose_entry_id || null,
          });

          if (!error) {
            await localDbService.runQuery(
              `UPDATE food_entries SET sync_status = 'synced' WHERE id = ?`,
              [f.id]
            );
            syncedCount++;
          } else {
            console.error(`[SYNC] Failed to sync food ID ${f.id}:`, error);
          }
        }
      }

      // 5. Sync Profiles
      if (profile && profile.length > 0) {
        console.log(`[SYNC] Syncing ${profile.length} profiles...`);
        for (const p of profile) {
          const { error } = await supabase.from("profiles").upsert({
            user_id: p.user_id,
            name: p.name,
            phone: p.phone,
          });

          if (!error) {
            await localDbService.runQuery(
              `UPDATE profiles SET sync_status = 'synced' WHERE user_id = ?`,
              [p.user_id]
            );
            syncedCount++;
          } else {
            console.error(`[SYNC] Failed to sync profile for user ${p.user_id}:`, error);
          }
        }
      }

      // 5. Sync Smart Scan Readings
      if (scans && scans.length > 0) {
        console.log(`[SYNC] Syncing ${scans.length} scan readings...`);
        for (const s of scans) {
          const { error } = await supabase.from("smart_scan_readings").insert({
            id: s.id,
            user_id: s.user_id,
            device_type: s.device_type,
            reading_date: s.reading_date,
            reading_time: s.reading_time,
            confidence: s.confidence,
            ocr_source: s.ocr_source,
            image_url: s.image_url || null,
            notes: s.notes || null,
            sync_status: "synced",
            data: s.data,
          });

          if (!error) {
            await localDbService.runQuery(
              `UPDATE smart_scan_readings SET sync_status = 'synced' WHERE id = ?`,
              [s.id]
            );
            syncedCount++;
          } else {
            console.error(`[SYNC] Failed to sync scan ID ${s.id}:`, error);
          }
        }
      }

      // Silent sync complete
    } catch (err) {
      console.error("[SYNC] Sync execution failed:", err);
    } finally {
      isSyncing = false;
    }
  },
};
