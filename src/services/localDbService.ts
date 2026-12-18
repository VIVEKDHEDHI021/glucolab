import { Capacitor } from "@capacitor/core";

// We use dynamic imports for native Capacitor SQLite to avoid breaking Web builds
let sqliteConnection: any = null;
let database: any = null;

const isMobile = Capacitor.isNativePlatform();

export const localDbService = {
  // Initialize connection and tables on mobile
  async initDb() {
    if (!isMobile) return;

    try {
      console.log("[SQLITE] Initializing database...");
      const { CapacitorSQLite, SQLiteConnection } = await import("@capacitor-community/sqlite");
      
      sqliteConnection = new SQLiteConnection(CapacitorSQLite);
      
      // Check if connection already exists
      const isConn = await sqliteConnection.isConnection("glucolab_local", false);
      
      if (isConn.result) {
        database = await sqliteConnection.retrieveConnection("glucolab_local", false);
      } else {
        database = await sqliteConnection.createConnection(
          "glucolab_local",
          false,
          "no-encryption",
          1,
          false
        );
      }

      await database.open();
      console.log("[SQLITE] Database opened successfully.");

      // Run DDL scripts
      const tablesSchema = `
        CREATE TABLE IF NOT EXISTS glucose_entries (
          id TEXT PRIMARY KEY,
          user_id TEXT,
          glucose REAL,
          reading_type TEXT,
          notes TEXT,
          date_time TEXT,
          sync_status TEXT DEFAULT 'synced'
        );
        CREATE TABLE IF NOT EXISTS insulin_entries (
          id TEXT PRIMARY KEY,
          user_id TEXT,
          morning INTEGER,
          lunch INTEGER,
          afternoon INTEGER DEFAULT 0,
          evening INTEGER,
          night INTEGER,
          entry_date TEXT,
          sync_status TEXT DEFAULT 'synced'
        );
        CREATE TABLE IF NOT EXISTS insulin_slots (
          id TEXT PRIMARY KEY,
          schedule_id TEXT,
          user_id TEXT,
          slot_type TEXT,
          units INTEGER,
          notes TEXT,
          recorded_at TEXT,
          sync_status TEXT DEFAULT 'synced'
        );
        CREATE TABLE IF NOT EXISTS insulin_slot_status (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          entry_date TEXT NOT NULL,
          slot_key TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          taken_at TEXT,
          schedule_id TEXT,
          created_at TEXT,
          updated_at TEXT,
          sync_status TEXT DEFAULT 'synced'
        );
        CREATE TABLE IF NOT EXISTS insulin_extra_doses (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          entry_date TEXT NOT NULL,
          dose_time TEXT NOT NULL,
          units REAL NOT NULL,
          notes TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          taken_at TEXT,
          created_at TEXT,
          updated_at TEXT,
          sync_status TEXT DEFAULT 'synced'
        );
        CREATE TABLE IF NOT EXISTS weight_entries (
          id TEXT PRIMARY KEY,
          user_id TEXT,
          weight_kg REAL,
          notes TEXT,
          entry_date TEXT,
          sync_status TEXT DEFAULT 'synced'
        );
        CREATE TABLE IF NOT EXISTS profiles (
          user_id TEXT PRIMARY KEY,
          name TEXT,
          phone TEXT,
          sync_status TEXT DEFAULT 'synced'
        );
        CREATE TABLE IF NOT EXISTS smart_scan_readings (
          id TEXT PRIMARY KEY,
          user_id TEXT,
          device_type TEXT,
          reading_date TEXT,
          reading_time TEXT,
          confidence REAL,
          ocr_source TEXT,
          image_url TEXT,
          notes TEXT,
          data TEXT,
          sync_status TEXT DEFAULT 'synced'
        );
        CREATE TABLE IF NOT EXISTS food_entries (
          id TEXT PRIMARY KEY,
          user_id TEXT,
          food_categories TEXT,
          portion_category TEXT,
          meal_period TEXT,
          date_time TEXT,
          notes TEXT,
          is_uncertain INTEGER DEFAULT 0,
          glucose_entry_id TEXT,
          sync_status TEXT DEFAULT 'synced'
        );
        CREATE INDEX IF NOT EXISTS idx_local_glucose_user_date ON glucose_entries(user_id, date_time DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_local_insulin_user_entry_date ON insulin_entries(user_id, entry_date);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_local_insulin_slots_sched_slot ON insulin_slots(schedule_id, slot_type);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_local_insulin_slot_status_unique ON insulin_slot_status(user_id, entry_date, slot_key);
        CREATE INDEX IF NOT EXISTS idx_local_insulin_extra_doses_user_date ON insulin_extra_doses(user_id, entry_date DESC, dose_time ASC);
        CREATE INDEX IF NOT EXISTS idx_local_weight_user_date ON weight_entries(user_id, entry_date DESC);
        CREATE INDEX IF NOT EXISTS idx_local_food_user_date ON food_entries(user_id, date_time DESC);
      `;
      
      // Clean up any historical duplicate insulin rows before creating unique index (keep newest row per user/date)
      try {
        await database.execute(`
          DELETE FROM insulin_entries 
          WHERE rowid NOT IN (
            SELECT MAX(rowid) FROM insulin_entries GROUP BY user_id, entry_date
          );
        `);
      } catch (cleanErr) {
        console.warn("[SQLITE] Pre-index insulin duplicate cleanup notice:", cleanErr);
      }

      await database.execute(tablesSchema);
      console.log("[SQLITE] Database schema verified.");

      // Migration: Add afternoon column if not exists
      try {
        await database.execute("ALTER TABLE insulin_entries ADD COLUMN afternoon INTEGER DEFAULT 0");
        console.log("[SQLITE] Successfully added afternoon column to insulin_entries table.");
      } catch (e) {
        // Will fail if the column already exists, which is expected on subsequent runs
      }

      // Insulin V3 Migrations: Add revision, collection_status, timezone, last_synced_at, notes to insulin_entries
      try { await database.execute("ALTER TABLE insulin_entries ADD COLUMN revision INTEGER DEFAULT 1"); } catch {}
      try { await database.execute("ALTER TABLE insulin_entries ADD COLUMN collection_status TEXT DEFAULT 'EMPTY'"); } catch {}
      try { await database.execute("ALTER TABLE insulin_entries ADD COLUMN timezone TEXT DEFAULT 'UTC'"); } catch {}
      try { await database.execute("ALTER TABLE insulin_entries ADD COLUMN last_synced_at TEXT"); } catch {}
      try { await database.execute("ALTER TABLE insulin_entries ADD COLUMN updated_at TEXT"); } catch {}
      try { await database.execute("ALTER TABLE insulin_entries ADD COLUMN notes TEXT"); } catch {}

      // Insulin V3 Migrations: Add slot_version, entry_status, insulin_type, updated_at to insulin_slots
      try { await database.execute("ALTER TABLE insulin_slots ADD COLUMN slot_version INTEGER DEFAULT 1"); } catch {}
      try { await database.execute("ALTER TABLE insulin_slots ADD COLUMN entry_status TEXT DEFAULT 'COMPLETED'"); } catch {}
      try { await database.execute("ALTER TABLE insulin_slots ADD COLUMN insulin_type TEXT"); } catch {}
      try { await database.execute("ALTER TABLE insulin_slots ADD COLUMN updated_at TEXT"); } catch {}

      // Insulin V3 Tables: Sync operations and slot audit history
      const v3Schema = `
        CREATE TABLE IF NOT EXISTS insulin_sync_operations (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          daily_record_id TEXT NOT NULL,
          captured_revision INTEGER NOT NULL,
          operation_type TEXT NOT NULL,
          operation_status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          completed_at TEXT,
          failure_details TEXT,
          payload TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_sync_ops_user_status ON insulin_sync_operations(user_id, operation_status);

        CREATE TABLE IF NOT EXISTS insulin_slot_history (
          id TEXT PRIMARY KEY,
          record_id TEXT NOT NULL,
          slot_key TEXT NOT NULL,
          previous_value REAL,
          new_value REAL,
          change_timestamp TEXT NOT NULL,
          operation_id TEXT,
          change_source TEXT DEFAULT 'LOCAL_EDIT',
          slot_version INTEGER DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_slot_hist_record ON insulin_slot_history(record_id, slot_key);
      `;
      try {
        await database.execute(v3Schema);
        console.log("[SQLITE] Insulin V3 schema and operations tables verified.");
      } catch (v3Err) {
        console.error("[SQLITE] Failed to initialize Insulin V3 schema:", v3Err);
      }
    } catch (err) {
      console.error("[SQLITE] Failed to initialize local SQLite database:", err);
    }
  },

  // Generic write execution
  async runQuery(query: string, values: any[] = []) {
    if (!isMobile || !database) return null;
    try {
      return await database.run(query, values);
    } catch (err) {
      console.error(`[SQLITE] Run query failed: ${query}`, err);
      throw err;
    }
  },

  // Generic read query
  async selectQuery(query: string, values: any[] = []) {
    if (!isMobile || !database) return [];
    try {
      const res = await database.query(query, values);
      return res.values || [];
    } catch (err) {
      console.error(`[SQLITE] Select query failed: ${query}`, err);
      return [];
    }
  },

  // Cache glucose entries
  // Cache glucose entries (transaction-batched for ultra-fast native execution)
  async cacheGlucose(entries: any[]) {
    if (!isMobile || !database || !entries || entries.length === 0) return;
    try {
      await database.execute("BEGIN TRANSACTION;");
      for (const entry of entries) {
        await database.run(
          `INSERT OR REPLACE INTO glucose_entries (id, user_id, glucose, reading_type, notes, date_time, sync_status) 
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [entry.id, entry.user_id, entry.glucose, entry.reading_type, entry.notes, entry.date_time, entry.sync_status || "synced"]
        );
      }
      await database.execute("COMMIT;");
    } catch (err) {
      try { await database.execute("ROLLBACK;"); } catch {}
      console.error("[SQLITE] Error caching glucose:", err);
    }
  },

  // Get glucose entries
  async getGlucose(userId: string, limit?: number) {
    const limitClause = limit ? ` LIMIT ${Number(limit)}` : "";
    return this.selectQuery(
      `SELECT * FROM glucose_entries WHERE user_id = ? ORDER BY date_time DESC${limitClause}`,
      [userId]
    );
  },

  // Cache insulin entries (transaction-batched with strict uniqueness on user_id + entry_date and conflict safety)
  async cacheInsulin(entries: any[]) {
    if (!isMobile || !database || !entries || entries.length === 0) return;
    try {
      await database.execute("BEGIN TRANSACTION;");
      for (const entry of entries) {
        const entryId = entry.id || `${entry.user_id}_${entry.entry_date}`;
        const parseDose = (v: any) => {
          if (v === null || v === undefined) return null;
          const num = Number(v);
          return Number.isFinite(num) ? Math.round((num + Number.EPSILON) * 100) / 100 : null;
        };
        const rev = Number(entry.revision) || 1;
        const updatedAt = entry.updated_at || new Date().toISOString();
        const syncStatus = entry.sync_status || "synced";

        await database.run(
          `INSERT INTO insulin_entries (id, user_id, morning, lunch, afternoon, evening, night, notes, entry_date, sync_status, revision, updated_at) 
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, entry_date) DO UPDATE SET
             id = CASE
               WHEN insulin_entries.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_entries.id
               ELSE excluded.id
             END,
             morning = CASE 
               WHEN COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.morning
               WHEN insulin_entries.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' AND COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.morning
               ELSE excluded.morning
             END,
             lunch = CASE 
               WHEN COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.lunch
               WHEN insulin_entries.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' AND COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.lunch
               ELSE excluded.lunch
             END,
             afternoon = CASE 
               WHEN COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.afternoon
               WHEN insulin_entries.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' AND COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.afternoon
               ELSE excluded.afternoon
             END,
             evening = CASE 
               WHEN COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.evening
               WHEN insulin_entries.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' AND COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.evening
               ELSE excluded.evening
             END,
             night = CASE 
               WHEN COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.night
               WHEN insulin_entries.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' AND COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.night
               ELSE excluded.night
             END,
             notes = CASE 
               WHEN COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.notes
               WHEN insulin_entries.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' AND COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.notes
               ELSE excluded.notes
             END,
             sync_status = CASE 
               WHEN COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.sync_status
               WHEN insulin_entries.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' AND COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN 'pending_sync'
               ELSE excluded.sync_status
             END,
             revision = MAX(COALESCE(insulin_entries.revision, 1), COALESCE(excluded.revision, 1)),
             updated_at = CASE
               WHEN COALESCE(excluded.revision, 1) < COALESCE(insulin_entries.revision, 1) THEN insulin_entries.updated_at
               ELSE COALESCE(excluded.updated_at, CURRENT_TIMESTAMP)
             END`,
          [
            entryId,
            entry.user_id,
            parseDose(entry.morning),
            parseDose(entry.lunch),
            parseDose(entry.afternoon),
            parseDose(entry.evening),
            parseDose(entry.night),
            entry.notes || null,
            entry.entry_date,
            syncStatus,
            rev,
            updatedAt,
          ]
        );
      }
      await database.execute("COMMIT;");
    } catch (err) {
      try { await database.execute("ROLLBACK;"); } catch {}
      console.error("[SQLITE] Error caching insulin:", err);
    }
  },

  // Get insulin entries
  async getInsulin(userId: string, limit?: number) {
    const limitClause = limit ? ` LIMIT ${Number(limit)}` : "";
    const rows = await this.selectQuery(
      `SELECT * FROM insulin_entries WHERE user_id = ? ORDER BY entry_date DESC${limitClause}`,
      [userId]
    );
    // Deduplicate by entry_date to guarantee clean single daily schedule
    const seenDates = new Set<string>();
    return rows.filter((r: any) => {
      const dateKey = r.entry_date?.split("T")[0];
      if (!dateKey || seenDates.has(dateKey)) return false;
      seenDates.add(dateKey);
      return true;
    });
  },

  // Delete insulin entry from local SQLite
  async deleteInsulin(idOrDate: string) {
    if (!isMobile || !database || !idOrDate) return;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrDate);
    if (isUuid) {
      await this.runQuery(`DELETE FROM insulin_entries WHERE id = ?`, [idOrDate]);
    } else {
      await this.runQuery(`DELETE FROM insulin_entries WHERE entry_date = ?`, [idOrDate.split("T")[0]]);
    }
  },

  // Cache individual insulin slots
  async cacheInsulinSlots(slots: any[]) {
    if (!isMobile || !database || !slots?.length) return;
    try {
      await database.execute("BEGIN TRANSACTION;");
      for (const s of slots) {
        if (!s?.id || !s?.schedule_id) continue;
        await database.run(
          `INSERT INTO insulin_slots (id, schedule_id, user_id, slot_type, units, notes, recorded_at, sync_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'synced')
           ON CONFLICT(schedule_id, slot_type) DO UPDATE SET
             units = excluded.units,
             notes = excluded.notes,
             recorded_at = excluded.recorded_at,
             sync_status = 'synced'`,
          [
            s.id,
            s.schedule_id,
            s.user_id,
            s.slot_type,
            s.units || 0,
            s.notes || null,
            s.recorded_at || new Date().toISOString(),
          ]
        );
      }
      await database.execute("COMMIT;");
    } catch (err) {
      try { await database.execute("ROLLBACK;"); } catch {}
      console.error("[SQLITE] Error caching insulin slots:", err);
    }
  },

  // Get individual insulin slots
  async getInsulinSlots(userId: string, scheduleId?: string) {
    if (!isMobile || !database) return [];
    if (scheduleId) {
      return this.selectQuery(
        `SELECT * FROM insulin_slots WHERE user_id = ? AND schedule_id = ? ORDER BY recorded_at ASC`,
        [userId, scheduleId]
      );
    }
    return this.selectQuery(
      `SELECT * FROM insulin_slots WHERE user_id = ? ORDER BY recorded_at ASC`,
      [userId]
    );
  },

  // Cache regular slot completion statuses
  async cacheInsulinSlotStatuses(statuses: any[]) {
    if (!isMobile || !database || !statuses?.length) return;
    try {
      await database.execute("BEGIN TRANSACTION;");
      for (const s of statuses) {
        if (!s?.user_id || !s?.entry_date || !s?.slot_key) continue;
        const cleanDate = String(s.entry_date).split("T")[0];
        const rowId = s.id || `${s.user_id}_${cleanDate}_${s.slot_key}`;
        const nowIso = new Date().toISOString();
        await database.run(
          `INSERT INTO insulin_slot_status (id, user_id, entry_date, slot_key, status, taken_at, schedule_id, created_at, updated_at, sync_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, entry_date, slot_key) DO UPDATE SET
             id = CASE
               WHEN insulin_slot_status.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_slot_status.id
               ELSE excluded.id
             END,
             status = CASE
               WHEN insulin_slot_status.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_slot_status.status
               ELSE excluded.status
             END,
             taken_at = CASE
               WHEN insulin_slot_status.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_slot_status.taken_at
               ELSE excluded.taken_at
             END,
             schedule_id = COALESCE(excluded.schedule_id, insulin_slot_status.schedule_id),
             updated_at = excluded.updated_at,
             sync_status = CASE
               WHEN insulin_slot_status.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN 'pending_sync'
               ELSE excluded.sync_status
             END`,
          [
            rowId,
            s.user_id,
            cleanDate,
            s.slot_key,
            s.status || "pending",
            s.taken_at || null,
            s.schedule_id || null,
            s.created_at || nowIso,
            s.updated_at || nowIso,
            s.sync_status || "synced",
          ]
        );
      }
      await database.execute("COMMIT;");
    } catch (err) {
      try { await database.execute("ROLLBACK;"); } catch {}
      console.error("[SQLITE] Error caching insulin slot statuses:", err);
    }
  },

  async getInsulinSlotStatuses(userId: string) {
    if (!isMobile || !database) return [];
    return this.selectQuery(
      `SELECT * FROM insulin_slot_status WHERE user_id = ? ORDER BY entry_date DESC`,
      [userId]
    );
  },

  // Cache extra insulin doses
  async cacheExtraDoses(doses: any[]) {
    if (!isMobile || !database || !doses?.length) return;
    try {
      await database.execute("BEGIN TRANSACTION;");
      for (const d of doses) {
        if (!d?.id || !d?.user_id || !d?.entry_date) continue;
        const cleanDate = String(d.entry_date).split("T")[0];
        const nowIso = new Date().toISOString();
        await database.run(
          `INSERT INTO insulin_extra_doses (id, user_id, entry_date, dose_time, units, notes, status, taken_at, created_at, updated_at, sync_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             entry_date = CASE
               WHEN insulin_extra_doses.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_extra_doses.entry_date
               ELSE excluded.entry_date
             END,
             dose_time = CASE
               WHEN insulin_extra_doses.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_extra_doses.dose_time
               ELSE excluded.dose_time
             END,
             units = CASE
               WHEN insulin_extra_doses.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_extra_doses.units
               ELSE excluded.units
             END,
             notes = CASE
               WHEN insulin_extra_doses.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_extra_doses.notes
               ELSE excluded.notes
             END,
             status = CASE
               WHEN insulin_extra_doses.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_extra_doses.status
               ELSE excluded.status
             END,
             taken_at = CASE
               WHEN insulin_extra_doses.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN insulin_extra_doses.taken_at
               ELSE excluded.taken_at
             END,
             updated_at = excluded.updated_at,
             sync_status = CASE
               WHEN insulin_extra_doses.sync_status = 'pending_sync' AND excluded.sync_status = 'synced' THEN 'pending_sync'
               ELSE excluded.sync_status
             END`,
          [
            d.id,
            d.user_id,
            cleanDate,
            d.dose_time || "12:00",
            Number(d.units),
            d.notes || null,
            d.status || "pending",
            d.taken_at || null,
            d.created_at || nowIso,
            d.updated_at || nowIso,
            d.sync_status || "synced",
          ]
        );
      }
      await database.execute("COMMIT;");
    } catch (err) {
      try { await database.execute("ROLLBACK;"); } catch {}
      console.error("[SQLITE] Error caching extra insulin doses:", err);
    }
  },

  async getExtraDoses(userId: string) {
    if (!isMobile || !database) return [];
    return this.selectQuery(
      `SELECT * FROM insulin_extra_doses WHERE user_id = ? ORDER BY entry_date DESC, dose_time ASC`,
      [userId]
    );
  },

  async deleteExtraDose(id: string) {
    if (!isMobile || !database || !id) return;
    await this.runQuery(`DELETE FROM insulin_extra_doses WHERE id = ?`, [id]);
  },


  // Cache weight entries (transaction-batched)
  async cacheWeight(entries: any[]) {
    if (!isMobile || !database || !entries || entries.length === 0) return;
    try {
      await database.execute("BEGIN TRANSACTION;");
      for (const entry of entries) {
        await database.run(
          `INSERT OR REPLACE INTO weight_entries (id, user_id, weight_kg, notes, entry_date, sync_status) 
           VALUES (?, ?, ?, ?, ?, ?)`,
          [entry.id, entry.user_id, entry.weight_kg, entry.notes, entry.entry_date, entry.sync_status || "synced"]
        );
      }
      await database.execute("COMMIT;");
    } catch (err) {
      try { await database.execute("ROLLBACK;"); } catch {}
      console.error("[SQLITE] Error caching weight:", err);
    }
  },

  // Get weight entries
  async getWeight(userId: string, limit?: number) {
    const limitClause = limit ? ` LIMIT ${Number(limit)}` : "";
    return this.selectQuery(
      `SELECT * FROM weight_entries WHERE user_id = ? ORDER BY entry_date DESC${limitClause}`,
      [userId]
    );
  },

  // Cache profile
  async cacheProfile(userId: string, profile: any) {
    if (!isMobile || !database || !profile) return;
    try {
      await database.run(
        `INSERT OR REPLACE INTO profiles (user_id, name, phone, sync_status) VALUES (?, ?, ?, ?)`,
        [userId, profile.name || "", profile.phone || "", profile.sync_status || "synced"]
      );
    } catch (err) {
      console.error("[SQLITE] Error caching profile:", err);
    }
  },

  // Get profile
  async getProfile(userId: string) {
    const rows = await this.selectQuery(`SELECT * FROM profiles WHERE user_id = ?`, [userId]);
    return rows.length > 0 ? rows[0] : null;
  },

  // Cache smart scan readings (transaction-batched)
  async cacheScanReadings(readings: any[]) {
    if (!isMobile || !database || !readings || readings.length === 0) return;
    try {
      await database.execute("BEGIN TRANSACTION;");
      for (const r of readings) {
        await database.run(
          `INSERT OR REPLACE INTO smart_scan_readings (id, user_id, device_type, reading_date, reading_time, confidence, ocr_source, image_url, notes, data, sync_status) 
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            r.id,
            r.user_id,
            r.device_type,
            r.reading_date,
            r.reading_time,
            r.confidence,
            r.ocr_source,
            r.image_url || "",
            r.notes || "",
            typeof r.data === "string" ? r.data : JSON.stringify(r.data),
            r.sync_status || "synced",
          ]
        );
      }
      await database.execute("COMMIT;");
    } catch (err) {
      try { await database.execute("ROLLBACK;"); } catch {}
      console.error("[SQLITE] Error caching scan readings:", err);
    }
  },

  // Get smart scan readings
  async getScanReadings(userId: string) {
    const rows = await this.selectQuery(
      `SELECT * FROM smart_scan_readings WHERE user_id = ? ORDER BY reading_date DESC, reading_time DESC`,
      [userId]
    );
    return rows.map((r: any) => ({
      ...r,
      data: typeof r.data === "string" ? JSON.parse(r.data) : r.data,
    }));
  },

  // Cache food entries (transaction-batched)
  async cacheFood(entries: any[]) {
    if (!isMobile || !database || !entries || entries.length === 0) return;
    try {
      await database.execute("BEGIN TRANSACTION;");
      for (const f of entries) {
        const catStr = Array.isArray(f.food_categories)
          ? JSON.stringify(f.food_categories)
          : typeof f.food_categories === "string"
          ? f.food_categories
          : "[]";
        await database.run(
          `INSERT OR REPLACE INTO food_entries (id, user_id, food_categories, portion_category, meal_period, date_time, notes, is_uncertain, glucose_entry_id, sync_status) 
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            f.id,
            f.user_id,
            catStr,
            f.portion_category || "unspecified",
            f.meal_period || "Other time",
            f.date_time,
            f.notes || "",
            f.is_uncertain ? 1 : 0,
            f.glucose_entry_id || null,
            f.sync_status || "synced",
          ]
        );
      }
      await database.execute("COMMIT;");
    } catch (err) {
      try { await database.execute("ROLLBACK;"); } catch {}
      console.error("[SQLITE] Error caching food:", err);
    }
  },

  // Get food entries
  async getFood(userId: string, limit?: number) {
    const limitClause = limit ? ` LIMIT ${Number(limit)}` : "";
    const rows = await this.selectQuery(
      `SELECT * FROM food_entries WHERE user_id = ? ORDER BY date_time DESC${limitClause}`,
      [userId]
    );
    return rows.map((r: any) => {
      let cats: string[] = [];
      try {
        cats = typeof r.food_categories === "string" ? JSON.parse(r.food_categories) : r.food_categories || [];
      } catch {
        cats = r.food_categories ? [r.food_categories] : [];
      }
      return {
        ...r,
        food_categories: cats,
        is_uncertain: Boolean(r.is_uncertain),
      };
    });
  },

  // Delete food entry
  async deleteFood(id: string) {
    return this.runQuery(`DELETE FROM food_entries WHERE id = ?`, [id]);
  },

  // Fetch all pending sync rows across all health tables
  async getPendingSyncRows() {
    const pendingGlucose = await this.selectQuery(`SELECT * FROM glucose_entries WHERE sync_status = 'pending_sync'`);
    const pendingInsulin = await this.selectQuery(`SELECT * FROM insulin_entries WHERE sync_status = 'pending_sync'`);
    const pendingSlotStatuses = await this.selectQuery(`SELECT * FROM insulin_slot_status WHERE sync_status = 'pending_sync'`);
    const pendingExtraDoses = await this.selectQuery(`SELECT * FROM insulin_extra_doses WHERE sync_status = 'pending_sync'`);
    const pendingWeight = await this.selectQuery(`SELECT * FROM weight_entries WHERE sync_status = 'pending_sync'`);
    const pendingFood = await this.selectQuery(`SELECT * FROM food_entries WHERE sync_status = 'pending_sync'`);
    const pendingProfile = await this.selectQuery(`SELECT * FROM profiles WHERE sync_status = 'pending_sync'`);
    const pendingScans = await this.selectQuery(`SELECT * FROM smart_scan_readings WHERE sync_status = 'pending_sync'`);

    return {
      glucose: pendingGlucose,
      insulin: pendingInsulin,
      slotStatuses: pendingSlotStatuses,
      extraDoses: pendingExtraDoses,
      weight: pendingWeight,
      food: pendingFood.map((f: any) => {
        let cats: string[] = [];
        try {
          cats = typeof f.food_categories === "string" ? JSON.parse(f.food_categories) : f.food_categories || [];
        } catch {
          cats = f.food_categories ? [f.food_categories] : [];
        }
        return {
          ...f,
          food_categories: cats,
          is_uncertain: Boolean(f.is_uncertain),
        };
      }),
      profile: pendingProfile,
      scans: pendingScans.map((r: any) => ({
        ...r,
        data: typeof r.data === "string" ? JSON.parse(r.data) : r.data,
      })),
    };
  },

  // Clear user-specific cache on logout or user switch
  async clearUserCache(userId: string) {
    if (!isMobile || !database || !userId) return;
    try {
      await database.execute("BEGIN TRANSACTION;");
      await database.run("DELETE FROM glucose_entries WHERE user_id = ?", [userId]);
      await database.run("DELETE FROM insulin_entries WHERE user_id = ?", [userId]);
      await database.run("DELETE FROM insulin_slot_status WHERE user_id = ?", [userId]);
      await database.run("DELETE FROM insulin_extra_doses WHERE user_id = ?", [userId]);
      await database.run("DELETE FROM weight_entries WHERE user_id = ?", [userId]);
      await database.run("DELETE FROM food_entries WHERE user_id = ?", [userId]);
      await database.run("DELETE FROM profiles WHERE user_id = ?", [userId]);
      await database.run("DELETE FROM smart_scan_readings WHERE user_id = ?", [userId]);
      await database.execute("COMMIT;");
      console.log(`[SQLITE] User cache cleared for: ${userId}`);
    } catch (err) {
      try { await database.execute("ROLLBACK;"); } catch {}
      console.error("[SQLITE] Failed to clear user cache:", err);
    }
  },

  // Clear all local caches
  async clearAllCaches() {
    if (!isMobile || !database) return;
    try {
      await database.execute(`
        DELETE FROM glucose_entries;
        DELETE FROM insulin_entries;
        DELETE FROM insulin_slot_status;
        DELETE FROM insulin_extra_doses;
        DELETE FROM weight_entries;
        DELETE FROM food_entries;
        DELETE FROM profiles;
        DELETE FROM smart_scan_readings;
      `);
      console.log("[SQLITE] Local caches cleared.");
    } catch (err) {
      console.error("[SQLITE] Failed to clear local caches:", err);
    }
  }
};
