/**
 * GLUCOLAB INSULIN COLLECTOR — AUTHORITATIVE BACKEND SERVICE
 * Directly integrates with public.insulin_entries and Supabase authentication.
 */

import { supabase, getLocalDbService } from "@/db/client";
import { idempotencyService } from "@/backend/services/idempotencyService";
import { dashboardCacheService } from "@/frontend/services/dashboardCacheService";
import type {
  InsulinEntryRecord,
  CreateInsulinInput,
  UpdateInsulinInput,
  HistoricalInsulinOptions,
  HistoricalInsulinResult,
  InsulinServiceResult,
  InsulinSlotStatusRecord,
  UpsertSlotStatusInput,
  InsulinExtraDoseRecord,
  CreateExtraDoseInput,
  UpdateExtraDoseInput,
  DoseCompletionStatus,
  RegularDoseSlotKey,
} from "../types/insulin.types";
import {
  validateCreatePayload,
  validateUpdatePayload,
  validateDate,
  validateSlotKey,
  validateCompletionStatus,
  validateCreateExtraDosePayload,
  validateUpdateExtraDosePayload,
} from "../utils/insulinValidation";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEB_PENDING_TRACKING_PREFIX = "glucolab_insulin_tracking_pending_";

interface WebPendingTrackingQueue {
  slotStatuses: Record<string, InsulinSlotStatusRecord>;
  extraDoses: Record<string, InsulinExtraDoseRecord>;
  deletedExtraDoseIds: string[];
}

function isNetworkDisconnectError(error: any): boolean {
  const msg = String(error?.message || error || "").toLowerCase();
  return (
    (typeof navigator !== "undefined" && !navigator.onLine) ||
    msg.includes("fetch") ||
    msg.includes("network") ||
    msg.includes("aborterror") ||
    msg.includes("load failed") ||
    msg.includes("timeout")
  );
}

function isMissingTableError(error: any): boolean {
  if (!error) return false;
  const code = String(error.code || "");
  const msg = String(error.message || error || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("relation") ||
    msg.includes("does not exist") ||
    msg.includes("not found")
  );
}

function generateUuid(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function readWebPendingTracking(userId: string): WebPendingTrackingQueue {
  const empty: WebPendingTrackingQueue = { slotStatuses: {}, extraDoses: {}, deletedExtraDoseIds: [] };
  if (typeof window === "undefined" || !window.localStorage || !userId) return empty;
  try {
    const raw = window.localStorage.getItem(`${WEB_PENDING_TRACKING_PREFIX}${userId}`);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    return {
      slotStatuses: parsed?.slotStatuses && typeof parsed.slotStatuses === "object" ? parsed.slotStatuses : {},
      extraDoses: parsed?.extraDoses && typeof parsed.extraDoses === "object" ? parsed.extraDoses : {},
      deletedExtraDoseIds: Array.isArray(parsed?.deletedExtraDoseIds) ? parsed.deletedExtraDoseIds : [],
    };
  } catch {
    return empty;
  }
}

function writeWebPendingTracking(userId: string, queue: WebPendingTrackingQueue): void {
  if (typeof window === "undefined" || !window.localStorage || !userId) return;
  try {
    const hasPending =
      Object.keys(queue.slotStatuses).length > 0 ||
      Object.keys(queue.extraDoses).length > 0 ||
      queue.deletedExtraDoseIds.length > 0;
    if (hasPending) {
      window.localStorage.setItem(`${WEB_PENDING_TRACKING_PREFIX}${userId}`, JSON.stringify(queue));
    } else {
      window.localStorage.removeItem(`${WEB_PENDING_TRACKING_PREFIX}${userId}`);
    }
  } catch {
    // ignore storage quota failures
  }
}

export function clearWebPendingTracking(userId: string): void {
  if (typeof window === "undefined" || !window.localStorage || !userId) return;
  try {
    window.localStorage.removeItem(`${WEB_PENDING_TRACKING_PREFIX}${userId}`);
  } catch {}
}

export class InsulinService {
  private operationQueues = new Map<string, Promise<any>>();

  /**
   * Serialize mutations targeting the same logical record/slot so rapid swipe + undo
   * or concurrent taps execute strictly in invocation order.
   */
  private enqueueSerialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.operationQueues.get(key) || Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(fn)
      .finally(() => {
        if (this.operationQueues.get(key) === next) {
          this.operationQueues.delete(key);
        }
      });
    this.operationQueues.set(key, next);
    return next;
  }

  /**
   * Helper to retrieve and strictly verify current authenticated user session
   */
  private async getAuthenticatedUser(): Promise<{ id: string }> {
    let user: any = null;
    try {
      const { data: { session } } = await supabase.auth.getSession();
      user = session?.user;
    } catch {
      // Offline or network error
    }

    if (!user) {
      const { data: { user: fallbackUser }, error } = await supabase.auth.getUser();
      if (error || !fallbackUser) {
        throw new Error("You must be signed in to perform this insulin operation.");
      }
      user = fallbackUser;
    }

    if (!user?.id) {
      throw new Error("Invalid patient session: Missing user identifier.");
    }

    return { id: user.id };
  }

  /**
   * Dispatches a global event so UI components (dashboard, charts, history) can refresh
   */
  private notifyDataChanged(
    action: "create" | "update" | "delete",
    recordId?: string,
    date?: string,
    entity: "insulin" | "insulin_tracking" = "insulin"
  ) {
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("health-data-updated", {
          detail: { entity, action, id: recordId, date },
        })
      );
    }
  }

  /**
   * A. FETCH DAILY INSULIN RECORD
   * Queries local SQLite cache first for instant response, then Supabase with timeout.
   * Preserves NULL values and explicit 0.00 values accurately.
   */
  async fetchDailyRecord(entryDate: string): Promise<InsulinServiceResult<InsulinEntryRecord>> {
    try {
      const { cleanDate, error: dateErr } = validateDate(entryDate);
      if (dateErr || !cleanDate) {
        return { data: null, error: dateErr || "Invalid date." };
      }

      const user = await this.getAuthenticatedUser();

      // 1. Fast Path: Check local SQLite cache first (<5ms)
      try {
        const localDb = await getLocalDbService();
        const localRecords = await localDb.getInsulin(user.id);
        const match = localRecords.find((r: any) => r.entry_date?.split("T")[0] === cleanDate);
        if (match && match.sync_status === "pending_sync") {
          return { data: match as InsulinEntryRecord, error: null };
        }
      } catch (sqliteErr) {
        console.warn("[InsulinService] Local SQLite pre-lookup notice:", sqliteErr);
      }

      // 2. Query Supabase with a 3-second timeout to prevent UI hanging
      const fetchPromise = supabase
        .from("insulin_entries")
        .select("*")
        .eq("user_id", user.id)
        .eq("entry_date", cleanDate)
        .maybeSingle();

      const timeoutPromise = new Promise<{ data: any; error: any }>((_, reject) =>
        setTimeout(() => reject(new Error("Supabase fetch timeout")), 3000)
      );

      let data: any = null;
      let error: any = null;

      try {
        const res = await Promise.race([fetchPromise, timeoutPromise]);
        data = res.data;
        error = res.error;
      } catch (timeoutErr: any) {
        error = timeoutErr;
      }

      if (error) {
        console.warn("[InsulinService] Supabase fetch error/timeout, checking local cache:", error.message);
        // Fallback to local SQLite cache if offline or timed out
        try {
          const localDb = await getLocalDbService();
          const localRecords = await localDb.getInsulin(user.id);
          const match = localRecords.find((r: any) => r.entry_date?.split("T")[0] === cleanDate);
          if (match) {
            return { data: match as InsulinEntryRecord, error: null };
          }
        } catch (sqliteErr) {
          console.warn("[InsulinService] Local SQLite offline fallback notice:", sqliteErr);
        }
        if (error.message?.includes("timeout")) {
          return { data: null, error: null }; // Treat timeout gracefully as not found or offline
        }
        return { data: null, error: error.message };
      }

      if (data) {
        // Cache to local SQLite in background
        try {
          const localDb = await getLocalDbService();
          await localDb.cacheInsulin([data]);
        } catch {}
      }

      return { data: (data as InsulinEntryRecord) || null, error: null };
    } catch (err: any) {
      return { data: null, error: err?.message || "Failed to fetch daily insulin record." };
    }
  }

  /**
   * B. CREATE INSULIN RECORD
   * Inserts into public.insulin_entries using authenticated user_id.
   * Handles duplicate daily records idempotently using the (user_id, entry_date) unique constraint.
   */
  async createDailyRecord(input: CreateInsulinInput): Promise<InsulinServiceResult<InsulinEntryRecord>> {
    try {
      const { isValid, cleanPayload, error: valErr } = validateCreatePayload(input);
      if (!isValid || !cleanPayload) {
        return { data: null, error: valErr || "Validation failed for insulin record." };
      }

      const user = await this.getAuthenticatedUser();

      const localRow: any = {
        user_id: user.id,
        entry_date: cleanPayload.entry_date,
        morning: cleanPayload.morning,
        lunch: cleanPayload.lunch,
        afternoon: cleanPayload.afternoon,
        evening: cleanPayload.evening,
        night: cleanPayload.night,
        notes: cleanPayload.notes,
        revision: 1,
        updated_at: new Date().toISOString(),
        sync_status: "pending_sync",
      };

      if (cleanPayload.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanPayload.id)) {
        localRow.id = cleanPayload.id;
      } else if (typeof crypto !== "undefined" && crypto.randomUUID) {
        localRow.id = crypto.randomUUID();
      }

      // 1. Fast Local SQLite persistence (<10ms) before cloud sync
      try {
        const localDb = await getLocalDbService();
        await localDb.cacheInsulin([localRow]);
      } catch (cacheErr) {
        console.warn("[InsulinService] Fast local cache save warning:", cacheErr);
      }

      // 2. Cloud synchronization with Supabase (strictly send valid remote columns)
      const remotePayload: any = {
        user_id: user.id,
        entry_date: cleanPayload.entry_date,
        morning: cleanPayload.morning,
        lunch: cleanPayload.lunch,
        afternoon: cleanPayload.afternoon,
        evening: cleanPayload.evening,
        night: cleanPayload.night,
        notes: cleanPayload.notes,
      };

      if (cleanPayload.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanPayload.id)) {
        remotePayload.id = cleanPayload.id;
      }

      const { data, error } = await supabase
        .from("insulin_entries")
        .upsert(remotePayload, { onConflict: "user_id,entry_date" })
        .select()
        .single();

      if (error) {
        // If offline or network disconnected, return local record gracefully
        const isNetworkError =
          (typeof navigator !== "undefined" && !navigator.onLine) ||
          error.message?.includes("fetch") ||
          error.message?.includes("network") ||
          error.message?.includes("Failed to fetch");

        if (isNetworkError) {
          console.log("[InsulinService] Network unreachable: saved locally in SQLite");
          this.notifyDataChanged("create", localRow.id, localRow.entry_date);
          return { data: localRow as InsulinEntryRecord, error: null };
        }

        // Rollback local SQLite cache on validation/database error
        try {
          const localDb = await getLocalDbService();
          await localDb.deleteInsulin(localRow.entry_date);
        } catch {}

        console.error("[InsulinService] Database error creating daily record:", error);
        return { data: null, error: error.message };
      }

      const savedRecord = { ...data, sync_status: "synced" } as InsulinEntryRecord;

      // 3. Mark local SQLite record as synced
      try {
        const localDb = await getLocalDbService();
        await localDb.cacheInsulin([savedRecord]);
      } catch (cacheErr) {
        console.warn("[InsulinService] Local cache sync update warning:", cacheErr);
      }

      this.notifyDataChanged("create", savedRecord.id, savedRecord.entry_date);
      return { data: savedRecord, error: null };
    } catch (err: any) {
      return { data: null, error: err?.message || "Failed to create insulin record." };
    }
  }

  /**
   * C. UPDATE EXISTING RECORD
   * Updates an existing record for the authenticated user without overwriting untouched fields with NULL.
   */
  async updateDailyRecord(
    idOrDate: string,
    input: UpdateInsulinInput
  ): Promise<InsulinServiceResult<InsulinEntryRecord>> {
    try {
      const { isValid, cleanPayload, error: valErr } = validateUpdatePayload(input);
      if (!isValid || !cleanPayload) {
        return { data: null, error: valErr || "Validation failed for update." };
      }

      const user = await this.getAuthenticatedUser();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrDate);
      const isDate = /^\d{4}-\d{2}-\d{2}/.test(idOrDate);
      const cleanDate = cleanPayload.entry_date || (isDate ? idOrDate.split("T")[0] : undefined);

      // 1. Build partial update data preserving untouched fields (for remote Supabase)
      const remoteUpdateData: any = {};

      if (cleanPayload.morning !== undefined) remoteUpdateData.morning = cleanPayload.morning;
      if (cleanPayload.lunch !== undefined) remoteUpdateData.lunch = cleanPayload.lunch;
      if (cleanPayload.afternoon !== undefined) remoteUpdateData.afternoon = cleanPayload.afternoon;
      if (cleanPayload.evening !== undefined) remoteUpdateData.evening = cleanPayload.evening;
      if (cleanPayload.night !== undefined) remoteUpdateData.night = cleanPayload.night;
      if (cleanPayload.notes !== undefined) remoteUpdateData.notes = cleanPayload.notes;

      // Local-first durable persistence: Update local SQLite cache FIRST with pending_sync
      let localTarget: any = null;
      try {
        const localDb = await getLocalDbService();
        const localEntries = await localDb.getInsulin(user.id);
        localTarget = localEntries.find(
          (r: any) =>
            (isUuid && r.id === idOrDate) ||
            (cleanDate && r.entry_date?.split("T")[0] === cleanDate)
        );
        if (localTarget) {
          const merged = {
            ...localTarget,
            ...remoteUpdateData,
            revision: (localTarget.revision || 1) + 1,
            updated_at: new Date().toISOString(),
            sync_status: "pending_sync",
          };
          await localDb.cacheInsulin([merged]);
        }
      } catch (sqliteErr) {
        console.warn("[InsulinService] Local SQLite pre-update notice:", sqliteErr);
      }

      // 2. Direct atomic UPDATE (1 network round-trip instead of 2)
      let updateQuery = supabase
        .from("insulin_entries")
        .update(remoteUpdateData)
        .eq("user_id", user.id);

      if (isUuid) {
        updateQuery = updateQuery.eq("id", idOrDate);
      } else if (cleanDate) {
        updateQuery = updateQuery.eq("entry_date", cleanDate);
      } else {
        // If neither UUID nor date, fallback to createDailyRecord
        const createPayload: CreateInsulinInput = {
          entry_date: cleanPayload.entry_date || new Date().toISOString().split("T")[0],
          morning: cleanPayload.morning !== undefined ? cleanPayload.morning : (localTarget?.morning ?? null),
          lunch: cleanPayload.lunch !== undefined ? cleanPayload.lunch : (localTarget?.lunch ?? null),
          afternoon: cleanPayload.afternoon !== undefined ? cleanPayload.afternoon : (localTarget?.afternoon ?? null),
          evening: cleanPayload.evening !== undefined ? cleanPayload.evening : (localTarget?.evening ?? null),
          night: cleanPayload.night !== undefined ? cleanPayload.night : (localTarget?.night ?? null),
          notes: cleanPayload.notes !== undefined ? cleanPayload.notes : (localTarget?.notes ?? null),
        };
        return this.createDailyRecord(createPayload);
      }

      const { data: updated, error: updateErr } = await updateQuery.select().maybeSingle();

      if (updateErr) {
        const isNetworkError =
          (typeof navigator !== "undefined" && !navigator.onLine) ||
          updateErr.message?.includes("fetch") ||
          updateErr.message?.includes("network") ||
          updateErr.message?.includes("Failed to fetch");

        if (isNetworkError && localTarget) {
          const merged = { ...localTarget, ...remoteUpdateData, sync_status: "pending_sync" };
          this.notifyDataChanged("update", merged.id, merged.entry_date);
          return { data: merged as InsulinEntryRecord, error: null };
        }

        console.error("[InsulinService] Database error updating daily record:", updateErr);
        return { data: null, error: updateErr.message };
      }

      if (!updated) {
        // Record did not exist yet on server, seamlessly create it while preserving any existing local slots
        const createPayload: CreateInsulinInput = {
          entry_date: cleanDate || new Date().toISOString().split("T")[0],
          morning: cleanPayload.morning !== undefined ? cleanPayload.morning : (localTarget?.morning ?? null),
          lunch: cleanPayload.lunch !== undefined ? cleanPayload.lunch : (localTarget?.lunch ?? null),
          afternoon: cleanPayload.afternoon !== undefined ? cleanPayload.afternoon : (localTarget?.afternoon ?? null),
          evening: cleanPayload.evening !== undefined ? cleanPayload.evening : (localTarget?.evening ?? null),
          night: cleanPayload.night !== undefined ? cleanPayload.night : (localTarget?.night ?? null),
          notes: cleanPayload.notes !== undefined ? cleanPayload.notes : (localTarget?.notes ?? null),
          ...(isUuid ? { id: idOrDate } : {}),
        };
        return this.createDailyRecord(createPayload);
      }

      const savedRecord = { ...updated, sync_status: "synced" } as InsulinEntryRecord;

      // 3. Update local SQLite cache in background with synced status
      try {
        const localDb = await getLocalDbService();
        await localDb.cacheInsulin([savedRecord]);
      } catch (cacheErr) {
        console.warn("[InsulinService] Background cache save warning:", cacheErr);
      }

      this.notifyDataChanged("update", savedRecord.id, savedRecord.entry_date);
      return { data: savedRecord, error: null };
    } catch (err: any) {
      return { data: null, error: err?.message || "Failed to update insulin record." };
    }
  }

  /**
   * D. HISTORICAL RECORD RETRIEVAL
   * Queries historical records for the authenticated user with optional date range,
   * sorted by entry_date descending with pagination support.
   */
  async getHistoricalRecords(
    options: HistoricalInsulinOptions = {}
  ): Promise<InsulinServiceResult<HistoricalInsulinResult>> {
    try {
      const user = await this.getAuthenticatedUser();
      const limit = Math.min(200, Math.max(1, options.limit || 50));
      const offset = Math.max(0, options.offset || 0);

      let query = supabase
        .from("insulin_entries")
        .select("*", { count: "exact" })
        .eq("user_id", user.id);

      if (options.from) {
        const fromDate = options.from.split("T")[0];
        query = query.gte("entry_date", fromDate);
      }

      if (options.to) {
        const toDate = options.to.split("T")[0];
        query = query.lte("entry_date", toDate);
      }

      query = query
        .order("entry_date", { ascending: false })
        .range(offset, offset + limit - 1);

      const { data, count, error } = await query;

      if (error) {
        console.warn("[InsulinService] Historical query error, checking local cache:", error);
        try {
          const localDb = await getLocalDbService();
          const localEntries = await localDb.getInsulin(user.id);
          let filtered = localEntries;
          if (options.from) {
            filtered = filtered.filter((e: any) => e.entry_date >= options.from!.split("T")[0]);
          }
          if (options.to) {
            filtered = filtered.filter((e: any) => e.entry_date <= options.to!.split("T")[0]);
          }
          const paged = filtered.slice(offset, offset + limit);
          return {
            data: {
              entries: paged as InsulinEntryRecord[],
              totalCount: filtered.length,
              hasMore: offset + limit < filtered.length,
            },
            error: null,
          };
        } catch {
          return { data: null, error: error.message };
        }
      }

      const totalCount = count ?? (data?.length || 0);
      const entries = (data || []) as InsulinEntryRecord[];
      const hasMore = offset + limit < totalCount;

      return {
        data: {
          entries,
          totalCount,
          hasMore,
        },
        error: null,
      };
    } catch (err: any) {
      return { data: null, error: err?.message || "Failed to retrieve historical insulin records." };
    }
  }

  /**
   * E. DELETE OPERATION
   * Deletes a daily insulin record by ID or entry date for the authenticated user.
   */
  async deleteDailyRecord(idOrDate: string): Promise<InsulinServiceResult<{ success: boolean; id: string }>> {
    try {
      if (!idOrDate) {
        return { data: null, error: "Missing required record ID or date for deletion." };
      }

      const user = await this.getAuthenticatedUser();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrDate);

      let deleteQuery = supabase.from("insulin_entries").delete().eq("user_id", user.id);
      if (isUuid) {
        deleteQuery = deleteQuery.eq("id", idOrDate);
      } else {
        deleteQuery = deleteQuery.eq("entry_date", idOrDate.split("T")[0]);
      }

      const { data, error } = await deleteQuery.select().maybeSingle();

      if (error) {
        console.error("[InsulinService] Database error deleting record:", error);
        return { data: null, error: error.message };
      }

      const deletedId = data?.id || idOrDate;

      // Clean local cache
      try {
        const localDb = await getLocalDbService();
        await localDb.deleteInsulin(deletedId);
      } catch (cacheErr) {
        console.warn("[InsulinService] Local cache delete notice:", cacheErr);
      }

      this.notifyDataChanged("delete", deletedId, data?.entry_date);
      return { data: { success: true, id: deletedId }, error: null };
    } catch (err: any) {
      return { data: null, error: err?.message || "Failed to delete insulin record." };
    }
  }

  /**
   * F. REGULAR SLOT COMPLETION TRACKING (INDEPENDENT FROM ADMINISTERED UNITS)
   */
  async fetchSlotStatuses(
    options: { from?: string; to?: string } = {}
  ): Promise<InsulinServiceResult<InsulinSlotStatusRecord[]>> {
    try {
      const user = await this.getAuthenticatedUser();
      let query = supabase
        .from("insulin_slot_status")
        .select("*")
        .eq("user_id", user.id)
        .order("entry_date", { ascending: false });

      if (options.from) {
        query = query.gte("entry_date", options.from.split("T")[0]);
      }
      if (options.to) {
        query = query.lte("entry_date", options.to.split("T")[0]);
      }

      const { data, error } = await query;

      const pendingWeb = readWebPendingTracking(user.id);
      const pendingList = Object.values(pendingWeb.slotStatuses);

      if (error) {
        if (isNetworkDisconnectError(error) || isMissingTableError(error)) {
          try {
            const localDb = await getLocalDbService();
            const sqliteRows = (await localDb.getInsulinSlotStatuses(user.id)) as InsulinSlotStatusRecord[];
            const merged = new Map<string, InsulinSlotStatusRecord>();
            for (const row of sqliteRows) {
              merged.set(`${row.entry_date.split("T")[0]}_${row.slot_key}`, row);
            }
            for (const p of pendingList) {
              merged.set(`${p.entry_date.split("T")[0]}_${p.slot_key}`, p);
            }
            return { data: Array.from(merged.values()), error: null };
          } catch {
            return { data: pendingList, error: null };
          }
        }
        return { data: null, error: error.message };
      }

      const remoteList = (data || []) as InsulinSlotStatusRecord[];
      try {
        const localDb = await getLocalDbService();
        if (remoteList.length > 0) {
          await localDb.cacheInsulinSlotStatuses(remoteList.map((r) => ({ ...r, sync_status: "synced" })));
        }
      } catch {}

      const merged = new Map<string, InsulinSlotStatusRecord>();
      for (const row of remoteList) {
        merged.set(`${row.entry_date.split("T")[0]}_${row.slot_key}`, row);
      }
      for (const p of pendingList) {
        merged.set(`${p.entry_date.split("T")[0]}_${p.slot_key}`, p);
      }

      return { data: Array.from(merged.values()), error: null };
    } catch (err: any) {
      return { data: null, error: err?.message || "Failed to fetch insulin slot statuses." };
    }
  }

  /**
   * Idempotently set regular slot completion status ('taken' | 'pending')
   * Never writes or fabricates insulin unit quantities in insulin_entries.
   */
  async setSlotCompletionStatus(
    input: UpsertSlotStatusInput
  ): Promise<InsulinServiceResult<InsulinSlotStatusRecord>> {
    const dateCheck = validateDate(input.entry_date);
    if (!dateCheck.isValid || !dateCheck.cleanDate) {
      return { data: null, error: dateCheck.error || "Invalid date." };
    }

    const slotCheck = validateSlotKey(input.slot_key);
    if (!slotCheck.isValid || !slotCheck.value) {
      return { data: null, error: slotCheck.error || "Invalid slot key." };
    }

    const statusCheck = validateCompletionStatus(input.status);
    if (!statusCheck.isValid || !statusCheck.value) {
      return { data: null, error: statusCheck.error || "Invalid status." };
    }

    const cleanDate = dateCheck.cleanDate;
    const slotKey = slotCheck.value;
    const status = statusCheck.value;

    let user: { id: string };
    try {
      user = await this.getAuthenticatedUser();
    } catch (err: any) {
      return { data: null, error: err?.message || "Authentication required." };
    }

    const lockKey = `slot:${user.id}:${cleanDate}:${slotKey}`;
    return this.enqueueSerialized(lockKey, async () => {
      const nowIso = new Date().toISOString();
      const takenAt = status === "taken" ? (input.taken_at || nowIso) : null;
      const pendingKey = `${cleanDate}_${slotKey}`;

      const optimisticRow: InsulinSlotStatusRecord = {
        id: generateUuid(),
        user_id: user.id,
        entry_date: cleanDate,
        slot_key: slotKey,
        status,
        taken_at: takenAt,
        schedule_id: input.schedule_id ?? null,
        updated_at: nowIso,
        sync_status: "pending_sync",
      };

      const prevQueue = readWebPendingTracking(user.id);
      const prevPendingEntry = prevQueue.slotStatuses[pendingKey];

      // Persist pending state locally first
      try {
        const localDb = await getLocalDbService();
        await localDb.cacheInsulinSlotStatuses([optimisticRow]);
      } catch {}

      try {
        let { data, error } = await supabase
          .from("insulin_slot_status")
          .upsert(
            {
              user_id: user.id,
              entry_date: cleanDate,
              slot_key: slotKey,
              status,
              taken_at: takenAt,
              schedule_id: input.schedule_id ?? null,
            },
            { onConflict: "user_id,entry_date,slot_key" }
          )
          .select()
          .single();

        // Retry with schedule_id: null if referenced insulin_entries row doesn't exist yet on server
        if (
          error &&
          input.schedule_id &&
          (error.code === "23503" || error.message?.includes("insulin_slot_status_schedule_id_fkey"))
        ) {
          optimisticRow.schedule_id = null;
          const retryRes = await supabase
            .from("insulin_slot_status")
            .upsert(
              {
                user_id: user.id,
                entry_date: cleanDate,
                slot_key: slotKey,
                status,
                taken_at: takenAt,
                schedule_id: null,
              },
              { onConflict: "user_id,entry_date,slot_key" }
            )
            .select()
            .single();
          data = retryRes.data;
          error = retryRes.error;
        }

        if (error) {
          if (isNetworkDisconnectError(error) || isMissingTableError(error)) {
            const nextQueue = readWebPendingTracking(user.id);
            nextQueue.slotStatuses[pendingKey] = optimisticRow;
            writeWebPendingTracking(user.id, nextQueue);
            dashboardCacheService.invalidate(user.id);
            this.notifyDataChanged("update", optimisticRow.id, cleanDate, "insulin_tracking");
            return { data: optimisticRow, error: null };
          }

          // Rollback local pending state on genuine DB/RLS/validation error
          const rollbackQueue = readWebPendingTracking(user.id);
          if (prevPendingEntry) {
            rollbackQueue.slotStatuses[pendingKey] = prevPendingEntry;
          } else {
            delete rollbackQueue.slotStatuses[pendingKey];
          }
          writeWebPendingTracking(user.id, rollbackQueue);
          return { data: null, error: error.message };
        }

        const saved = { ...data, sync_status: "synced" } as InsulinSlotStatusRecord;

        // Clear any pending offline item and cache synced state
        const cleanQueue = readWebPendingTracking(user.id);
        delete cleanQueue.slotStatuses[pendingKey];
        writeWebPendingTracking(user.id, cleanQueue);

        try {
          const localDb = await getLocalDbService();
          await localDb.cacheInsulinSlotStatuses([saved]);
        } catch {}

        dashboardCacheService.invalidate(user.id);
        this.notifyDataChanged("update", saved.id, saved.entry_date, "insulin_tracking");
        return { data: saved, error: null };
      } catch (err: any) {
        if (isNetworkDisconnectError(err) || isMissingTableError(err)) {
          const nextQueue = readWebPendingTracking(user.id);
          nextQueue.slotStatuses[pendingKey] = optimisticRow;
          writeWebPendingTracking(user.id, nextQueue);
          dashboardCacheService.invalidate(user.id);
          this.notifyDataChanged("update", optimisticRow.id, cleanDate, "insulin_tracking");
          return { data: optimisticRow, error: null };
        }
        return { data: null, error: err?.message || "Failed to update slot status." };
      }
    });
  }

  /**
   * Batch-upsert multiple regular slot completion statuses in a single API call.
   * Deduplicates by (entry_date, slot_key) keeping the latest update, and safely
   * falls back to schedule_id = null on FK violation.
   */
  async setSlotCompletionStatusesBatch(
    inputs: UpsertSlotStatusInput[]
  ): Promise<InsulinServiceResult<InsulinSlotStatusRecord[]>> {
    if (!inputs || inputs.length === 0) {
      return { data: [], error: null };
    }
    if (inputs.length === 1) {
      const singleRes = await this.setSlotCompletionStatus(inputs[0]);
      return {
        data: singleRes.data ? [singleRes.data] : null,
        error: singleRes.error,
      };
    }

    let user: { id: string };
    try {
      user = await this.getAuthenticatedUser();
    } catch (err: any) {
      return { data: null, error: err?.message || "Authentication required." };
    }

    const deduped = new Map<string, { cleanDate: string; slotKey: RegularDoseSlotKey; status: DoseCompletionStatus; takenAt: string | null; scheduleId: string | null }>();
    const nowIso = new Date().toISOString();

    for (const input of inputs) {
      const dateCheck = validateDate(input.entry_date);
      if (!dateCheck.isValid || !dateCheck.cleanDate) {
        return { data: null, error: dateCheck.error || "Invalid date." };
      }
      const slotCheck = validateSlotKey(input.slot_key);
      if (!slotCheck.isValid || !slotCheck.value) {
        return { data: null, error: slotCheck.error || "Invalid slot key." };
      }
      const statusCheck = validateCompletionStatus(input.status);
      if (!statusCheck.isValid || !statusCheck.value) {
        return { data: null, error: statusCheck.error || "Invalid status." };
      }
      const cleanDate = dateCheck.cleanDate;
      const slotKey = slotCheck.value;
      const status = statusCheck.value;
      const takenAt = status === "taken" ? (input.taken_at || nowIso) : null;
      deduped.set(`${cleanDate}_${slotKey}`, {
        cleanDate,
        slotKey,
        status,
        takenAt,
        scheduleId: input.schedule_id ?? null,
      });
    }

    const entries = Array.from(deduped.entries());
    const lockKey = `slot_batch:${user.id}:${entries.map(([k]) => k).sort().join(",")}`;

    return this.enqueueSerialized(lockKey, async () => {
      const optimisticRows: InsulinSlotStatusRecord[] = entries.map(([, item]) => ({
        id: generateUuid(),
        user_id: user.id,
        entry_date: item.cleanDate,
        slot_key: item.slotKey,
        status: item.status,
        taken_at: item.takenAt,
        schedule_id: item.scheduleId,
        updated_at: nowIso,
        sync_status: "pending_sync",
      }));

      const prevQueue = readWebPendingTracking(user.id);
      const prevPendingEntries = new Map<string, InsulinSlotStatusRecord | undefined>();
      for (const [pendingKey] of entries) {
        prevPendingEntries.set(pendingKey, prevQueue.slotStatuses[pendingKey]);
      }

      try {
        const localDb = await getLocalDbService();
        await localDb.cacheInsulinSlotStatuses(optimisticRows);
      } catch {}

      const buildUpsertRows = (forceNullSchedule: boolean) =>
        entries.map(([, item]) => ({
          user_id: user.id,
          entry_date: item.cleanDate,
          slot_key: item.slotKey,
          status: item.status,
          taken_at: item.takenAt,
          schedule_id: forceNullSchedule ? null : item.scheduleId,
        }));

      try {
        let { data, error } = await supabase
          .from("insulin_slot_status")
          .upsert(buildUpsertRows(false), { onConflict: "user_id,entry_date,slot_key" })
          .select();

        if (
          error &&
          entries.some(([, item]) => Boolean(item.scheduleId)) &&
          (error.code === "23503" || error.message?.includes("insulin_slot_status_schedule_id_fkey"))
        ) {
          for (const row of optimisticRows) row.schedule_id = null;
          const retryRes = await supabase
            .from("insulin_slot_status")
            .upsert(buildUpsertRows(true), { onConflict: "user_id,entry_date,slot_key" })
            .select();
          data = retryRes.data;
          error = retryRes.error;
        }

        if (error) {
          if (isNetworkDisconnectError(error) || isMissingTableError(error)) {
            const nextQueue = readWebPendingTracking(user.id);
            entries.forEach(([pendingKey], idx) => {
              nextQueue.slotStatuses[pendingKey] = optimisticRows[idx];
            });
            writeWebPendingTracking(user.id, nextQueue);
            dashboardCacheService.invalidate(user.id);
            this.notifyDataChanged("update", optimisticRows[0]?.id, entries[0]?.[1].cleanDate, "insulin_tracking");
            return { data: optimisticRows, error: null };
          }

          const rollbackQueue = readWebPendingTracking(user.id);
          for (const [pendingKey] of entries) {
            const prev = prevPendingEntries.get(pendingKey);
            if (prev) {
              rollbackQueue.slotStatuses[pendingKey] = prev;
            } else {
              delete rollbackQueue.slotStatuses[pendingKey];
            }
          }
          writeWebPendingTracking(user.id, rollbackQueue);
          return { data: null, error: error.message };
        }

        const savedRows = ((data || []) as InsulinSlotStatusRecord[]).map((row) => ({
          ...row,
          sync_status: "synced" as const,
        }));

        const cleanQueue = readWebPendingTracking(user.id);
        for (const [pendingKey] of entries) {
          delete cleanQueue.slotStatuses[pendingKey];
        }
        writeWebPendingTracking(user.id, cleanQueue);

        try {
          const localDb = await getLocalDbService();
          await localDb.cacheInsulinSlotStatuses(savedRows);
        } catch {}

        dashboardCacheService.invalidate(user.id);
        this.notifyDataChanged("update", savedRows[0]?.id, savedRows[0]?.entry_date, "insulin_tracking");
        return { data: savedRows, error: null };
      } catch (err: any) {
        if (isNetworkDisconnectError(err) || isMissingTableError(err)) {
          const nextQueue = readWebPendingTracking(user.id);
          entries.forEach(([pendingKey], idx) => {
            nextQueue.slotStatuses[pendingKey] = optimisticRows[idx];
          });
          writeWebPendingTracking(user.id, nextQueue);
          dashboardCacheService.invalidate(user.id);
          this.notifyDataChanged("update", optimisticRows[0]?.id, entries[0]?.[1].cleanDate, "insulin_tracking");
          return { data: optimisticRows, error: null };
        }
        return { data: null, error: err?.message || "Failed to batch update slot statuses." };
      }
    });
  }

  /**
   * G. EXTRA INSULIN DOSES CRUD (MULTIPLE INDEPENDENT DOSES PER DAY)
   */
  async fetchExtraDoses(
    options: { from?: string; to?: string } = {}
  ): Promise<InsulinServiceResult<InsulinExtraDoseRecord[]>> {
    try {
      const user = await this.getAuthenticatedUser();
      let query = supabase
        .from("insulin_extra_doses")
        .select("*")
        .eq("user_id", user.id)
        .order("entry_date", { ascending: false })
        .order("dose_time", { ascending: true });

      if (options.from) {
        query = query.gte("entry_date", options.from.split("T")[0]);
      }
      if (options.to) {
        query = query.lte("entry_date", options.to.split("T")[0]);
      }

      const { data, error } = await query;
      const pendingWeb = readWebPendingTracking(user.id);
      const deletedSet = new Set(pendingWeb.deletedExtraDoseIds);
      const pendingMap = pendingWeb.extraDoses;

      if (error) {
        if (isNetworkDisconnectError(error) || isMissingTableError(error)) {
          try {
            const localDb = await getLocalDbService();
            const sqliteRows = (await localDb.getExtraDoses(user.id)) as InsulinExtraDoseRecord[];
            const merged = new Map<string, InsulinExtraDoseRecord>();
            for (const row of sqliteRows) {
              if (!deletedSet.has(row.id)) merged.set(row.id, row);
            }
            for (const p of Object.values(pendingMap)) {
              if (!deletedSet.has(p.id)) merged.set(p.id, p);
            }
            return { data: Array.from(merged.values()), error: null };
          } catch {
            return { data: Object.values(pendingMap), error: null };
          }
        }
        return { data: null, error: error.message };
      }

      const remoteList = (data || []) as InsulinExtraDoseRecord[];
      try {
        const localDb = await getLocalDbService();
        if (remoteList.length > 0) {
          await localDb.cacheExtraDoses(remoteList.map((r) => ({ ...r, sync_status: "synced" })));
        }
      } catch {}

      const merged = new Map<string, InsulinExtraDoseRecord>();
      for (const row of remoteList) {
        if (!deletedSet.has(row.id)) merged.set(row.id, row);
      }
      for (const p of Object.values(pendingMap)) {
        if (!deletedSet.has(p.id)) merged.set(p.id, p);
      }

      return { data: Array.from(merged.values()), error: null };
    } catch (err: any) {
      return { data: null, error: err?.message || "Failed to fetch extra insulin doses." };
    }
  }

  async createExtraDose(
    input: CreateExtraDoseInput
  ): Promise<InsulinServiceResult<InsulinExtraDoseRecord>> {
    const validation = validateCreateExtraDosePayload(input);
    if (!validation.isValid || !validation.cleanPayload) {
      return { data: null, error: validation.error || "Invalid extra insulin dose input." };
    }

    const clean = validation.cleanPayload;
    let user: { id: string };
    try {
      user = await this.getAuthenticatedUser();
    } catch (err: any) {
      return { data: null, error: err?.message || "Authentication required." };
    }

    const stableId = clean.id && UUID_REGEX.test(clean.id) ? clean.id : generateUuid();
    const idemKey = idempotencyService.generateKey(user.id, "insulin", `extra_create_${stableId}`);

    try {
      const { data: resultRecord } = await idempotencyService.executeIdempotent(idemKey, async () => {
        const nowIso = new Date().toISOString();
        const localRow: InsulinExtraDoseRecord = {
          id: stableId,
          user_id: user.id,
          entry_date: clean.entry_date,
          dose_time: clean.dose_time,
          units: clean.units,
          notes: clean.notes ?? null,
          status: clean.status || "pending",
          taken_at: clean.taken_at ?? null,
          created_at: nowIso,
          updated_at: nowIso,
          sync_status: "pending_sync",
        };

        try {
          const localDb = await getLocalDbService();
          await localDb.cacheExtraDoses([localRow]);
        } catch {}

        try {
          const { data, error } = await supabase
            .from("insulin_extra_doses")
            .upsert(
              {
                id: stableId,
                user_id: user.id,
                entry_date: clean.entry_date,
                dose_time: clean.dose_time,
                units: clean.units,
                notes: clean.notes ?? null,
                status: clean.status || "pending",
                taken_at: clean.taken_at ?? null,
              },
              { onConflict: "id" }
            )
            .select()
            .single();

          if (error) {
            if (isNetworkDisconnectError(error) || isMissingTableError(error)) {
              const queue = readWebPendingTracking(user.id);
              queue.extraDoses[stableId] = localRow;
              writeWebPendingTracking(user.id, queue);
              dashboardCacheService.invalidate(user.id);
              this.notifyDataChanged("create", stableId, clean.entry_date, "insulin_tracking");
              return localRow;
            }

            try {
              const localDb = await getLocalDbService();
              await localDb.deleteExtraDose(stableId);
            } catch {}
            throw new Error(error.message);
          }

          const saved = { ...data, sync_status: "synced" } as InsulinExtraDoseRecord;
          try {
            const localDb = await getLocalDbService();
            await localDb.cacheExtraDoses([saved]);
          } catch {}

          const queue = readWebPendingTracking(user.id);
          delete queue.extraDoses[stableId];
          writeWebPendingTracking(user.id, queue);

          dashboardCacheService.invalidate(user.id);
          this.notifyDataChanged("create", saved.id, saved.entry_date, "insulin_tracking");
          return saved;
        } catch (err: any) {
          if (isNetworkDisconnectError(err) || isMissingTableError(err)) {
            const queue = readWebPendingTracking(user.id);
            queue.extraDoses[stableId] = localRow;
            writeWebPendingTracking(user.id, queue);
            dashboardCacheService.invalidate(user.id);
            this.notifyDataChanged("create", stableId, clean.entry_date, "insulin_tracking");
            return localRow;
          }
          throw err;
        }
      });

      return { data: resultRecord, error: null };
    } catch (err: any) {
      return { data: null, error: err?.message || "Failed to save extra insulin dose." };
    }
  }

  async updateExtraDose(
    id: string,
    input: UpdateExtraDoseInput,
    existingSnapshot?: InsulinExtraDoseRecord
  ): Promise<InsulinServiceResult<InsulinExtraDoseRecord>> {
    if (!id || !UUID_REGEX.test(id)) {
      return { data: null, error: "Invalid extra insulin dose identifier." };
    }

    const validation = validateUpdateExtraDosePayload(input);
    if (!validation.isValid || !validation.cleanPayload) {
      return { data: null, error: validation.error || "Invalid extra dose update." };
    }

    const clean = validation.cleanPayload;
    let user: { id: string };
    try {
      user = await this.getAuthenticatedUser();
    } catch (err: any) {
      return { data: null, error: err?.message || "Authentication required." };
    }

    return this.enqueueSerialized(`extra:${user.id}:${id}`, async () => {
      const nowIso = new Date().toISOString();
      const updateFields: UpdateExtraDoseInput = {};
      if (clean.entry_date !== undefined) updateFields.entry_date = clean.entry_date;
      if (clean.dose_time !== undefined) updateFields.dose_time = clean.dose_time;
      if (clean.units !== undefined) updateFields.units = clean.units;
      if (clean.notes !== undefined) updateFields.notes = clean.notes;
      if (clean.status !== undefined) updateFields.status = clean.status;
      if (clean.taken_at !== undefined) updateFields.taken_at = clean.taken_at;

      const queue = readWebPendingTracking(user.id);
      const baseRecord = queue.extraDoses[id] || existingSnapshot;

      try {
        const { data, error } = await supabase
          .from("insulin_extra_doses")
          .update(updateFields)
          .eq("id", id)
          .eq("user_id", user.id)
          .select()
          .maybeSingle();

        if (error) {
          if ((isNetworkDisconnectError(error) || isMissingTableError(error)) && baseRecord) {
            const pendingUpdated: InsulinExtraDoseRecord = {
              ...baseRecord,
              ...updateFields,
              updated_at: nowIso,
              sync_status: "pending_sync",
            };
            queue.extraDoses[id] = pendingUpdated;
            writeWebPendingTracking(user.id, queue);
            try {
              const localDb = await getLocalDbService();
              await localDb.cacheExtraDoses([pendingUpdated]);
            } catch {}
            dashboardCacheService.invalidate(user.id);
            this.notifyDataChanged("update", id, pendingUpdated.entry_date, "insulin_tracking");
            return { data: pendingUpdated, error: null };
          }
          return { data: null, error: error.message };
        }

        if (!data) {
          // If record was created offline and hasn't synced remotely yet, upsert full record
          if (baseRecord) {
            const mergedPayload: InsulinExtraDoseRecord = {
              ...baseRecord,
              ...updateFields,
              updated_at: nowIso,
            };
            const { data: upserted, error: upsertErr } = await supabase
              .from("insulin_extra_doses")
              .upsert(
                {
                  id: mergedPayload.id,
                  user_id: user.id,
                  entry_date: mergedPayload.entry_date,
                  dose_time: mergedPayload.dose_time,
                  units: mergedPayload.units,
                  notes: mergedPayload.notes ?? null,
                  status: mergedPayload.status,
                  taken_at: mergedPayload.taken_at ?? null,
                },
                { onConflict: "id" }
              )
              .select()
              .single();

            if (upsertErr) {
              return { data: null, error: upsertErr.message };
            }

            const savedUpsert = { ...upserted, sync_status: "synced" } as InsulinExtraDoseRecord;
            delete queue.extraDoses[id];
            writeWebPendingTracking(user.id, queue);
            try {
              const localDb = await getLocalDbService();
              await localDb.cacheExtraDoses([savedUpsert]);
            } catch {}
            dashboardCacheService.invalidate(user.id);
            this.notifyDataChanged("update", savedUpsert.id, savedUpsert.entry_date, "insulin_tracking");
            return { data: savedUpsert, error: null };
          }
          return { data: null, error: "Extra insulin dose not found." };
        }

        const saved = { ...data, sync_status: "synced" } as InsulinExtraDoseRecord;
        delete queue.extraDoses[id];
        writeWebPendingTracking(user.id, queue);
        try {
          const localDb = await getLocalDbService();
          await localDb.cacheExtraDoses([saved]);
        } catch {}

        dashboardCacheService.invalidate(user.id);
        this.notifyDataChanged("update", saved.id, saved.entry_date, "insulin_tracking");
        return { data: saved, error: null };
      } catch (err: any) {
        if ((isNetworkDisconnectError(err) || isMissingTableError(err)) && baseRecord) {
          const pendingUpdated: InsulinExtraDoseRecord = {
            ...baseRecord,
            ...updateFields,
            updated_at: nowIso,
            sync_status: "pending_sync",
          };
          queue.extraDoses[id] = pendingUpdated;
          writeWebPendingTracking(user.id, queue);
          try {
            const localDb = await getLocalDbService();
            await localDb.cacheExtraDoses([pendingUpdated]);
          } catch {}
          dashboardCacheService.invalidate(user.id);
          this.notifyDataChanged("update", id, pendingUpdated.entry_date, "insulin_tracking");
          return { data: pendingUpdated, error: null };
        }
        return { data: null, error: err?.message || "Failed to update extra insulin dose." };
      }
    });
  }

  async setExtraDoseCompletionStatus(
    id: string,
    status: DoseCompletionStatus,
    existingSnapshot?: InsulinExtraDoseRecord
  ): Promise<InsulinServiceResult<InsulinExtraDoseRecord>> {
    const statusCheck = validateCompletionStatus(status);
    if (!statusCheck.isValid || !statusCheck.value) {
      return { data: null, error: statusCheck.error || "Invalid completion status." };
    }
    return this.updateExtraDose(
      id,
      {
        status: statusCheck.value,
        taken_at: statusCheck.value === "taken" ? new Date().toISOString() : null,
      },
      existingSnapshot
    );
  }

  async deleteExtraDose(id: string): Promise<InsulinServiceResult<{ success: boolean; id: string }>> {
    if (!id || !UUID_REGEX.test(id)) {
      return { data: null, error: "Invalid extra insulin dose identifier." };
    }

    let user: { id: string };
    try {
      user = await this.getAuthenticatedUser();
    } catch (err: any) {
      return { data: null, error: err?.message || "Authentication required." };
    }

    return this.enqueueSerialized(`extra:${user.id}:${id}`, async () => {
      try {
        const { data, error } = await supabase
          .from("insulin_extra_doses")
          .delete()
          .eq("id", id)
          .eq("user_id", user.id)
          .select()
          .maybeSingle();

        if (error) {
          if (isNetworkDisconnectError(error) || isMissingTableError(error)) {
            const queue = readWebPendingTracking(user.id);
            delete queue.extraDoses[id];
            if (!queue.deletedExtraDoseIds.includes(id)) {
              queue.deletedExtraDoseIds.push(id);
            }
            writeWebPendingTracking(user.id, queue);
            try {
              const localDb = await getLocalDbService();
              await localDb.deleteExtraDose(id);
            } catch {}
            dashboardCacheService.invalidate(user.id);
            this.notifyDataChanged("delete", id, undefined, "insulin_tracking");
            return { data: { success: true, id }, error: null };
          }
          return { data: null, error: error.message };
        }

        const queue = readWebPendingTracking(user.id);
        delete queue.extraDoses[id];
        queue.deletedExtraDoseIds = queue.deletedExtraDoseIds.filter((delId) => delId !== id);
        writeWebPendingTracking(user.id, queue);

        try {
          const localDb = await getLocalDbService();
          await localDb.deleteExtraDose(id);
        } catch {}

        dashboardCacheService.invalidate(user.id);
        this.notifyDataChanged("delete", id, data?.entry_date, "insulin_tracking");
        return { data: { success: true, id }, error: null };
      } catch (err: any) {
        if (isNetworkDisconnectError(err) || isMissingTableError(err)) {
          const queue = readWebPendingTracking(user.id);
          delete queue.extraDoses[id];
          if (!queue.deletedExtraDoseIds.includes(id)) {
            queue.deletedExtraDoseIds.push(id);
          }
          writeWebPendingTracking(user.id, queue);
          try {
            const localDb = await getLocalDbService();
            await localDb.deleteExtraDose(id);
          } catch {}
          dashboardCacheService.invalidate(user.id);
          this.notifyDataChanged("delete", id, undefined, "insulin_tracking");
          return { data: { success: true, id }, error: null };
        }
        return { data: null, error: err?.message || "Failed to delete extra insulin dose." };
      }
    });
  }

  /**
   * Flush offline-queued slot status updates, extra dose upserts, and extra dose deletions.
   */
  async syncPendingTrackingData(explicitUserId?: string): Promise<number> {
    let userId = explicitUserId;
    if (!userId) {
      try {
        userId = (await this.getAuthenticatedUser()).id;
      } catch {
        return 0;
      }
    }

    const queue = readWebPendingTracking(userId);
    let syncedCount = 0;

    for (const [key, st] of Object.entries(queue.slotStatuses)) {
      const { error } = await supabase
        .from("insulin_slot_status")
        .upsert(
          {
            user_id: userId,
            entry_date: st.entry_date,
            slot_key: st.slot_key,
            status: st.status,
            taken_at: st.taken_at ?? null,
            schedule_id: st.schedule_id ?? null,
          },
          { onConflict: "user_id,entry_date,slot_key" }
        );
      if (!error) {
        delete queue.slotStatuses[key];
        syncedCount++;
      }
    }

    for (const [id, ed] of Object.entries(queue.extraDoses)) {
      const { error } = await supabase
        .from("insulin_extra_doses")
        .upsert(
          {
            id: ed.id,
            user_id: userId,
            entry_date: ed.entry_date,
            dose_time: ed.dose_time,
            units: ed.units,
            notes: ed.notes ?? null,
            status: ed.status,
            taken_at: ed.taken_at ?? null,
          },
          { onConflict: "id" }
        );
      if (!error) {
        delete queue.extraDoses[id];
        syncedCount++;
      }
    }

    if (queue.deletedExtraDoseIds.length > 0) {
      const remainingDeletes: string[] = [];
      for (const delId of queue.deletedExtraDoseIds) {
        const { error } = await supabase
          .from("insulin_extra_doses")
          .delete()
          .eq("id", delId)
          .eq("user_id", userId);
        if (!error) {
          syncedCount++;
        } else {
          remainingDeletes.push(delId);
        }
      }
      queue.deletedExtraDoseIds = remainingDeletes;
    }

    writeWebPendingTracking(userId, queue);
    if (syncedCount > 0) {
      dashboardCacheService.invalidate(userId);
      this.notifyDataChanged("update", undefined, undefined, "insulin_tracking");
    }
    return syncedCount;
  }
}

export const insulinService = new InsulinService();
