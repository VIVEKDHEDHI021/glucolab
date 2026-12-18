import React, { useMemo, useState, useRef, useEffect, useCallback } from "react";
import { Syringe, Plus } from "lucide-react";
import { toast } from "sonner";
import { formatLocalDate, getLocalDateKey } from "@/frontend/lib/date-utils";
import { useAuth } from "@/frontend/lib/auth-context";
import { useHealthData } from "@/frontend/providers/data-context";
import { Button } from "@/frontend/components/ui/button";
import { insulinService } from "../services/insulinService";
import {
  computeDailyInsulinSummary,
  formatTime12h,
  readUserScheduleSourcesFromStorage,
  type ResolvedRegularDoseCardData,
} from "../utils/insulinDoseTracking";
import {
  REGULAR_DOSE_SLOTS,
  type InsulinExtraDoseRecord,
  type InsulinSlotStatusRecord,
  type RegularDoseSlotKey,
} from "../types/insulin.types";
import { DoseProgressIndicator } from "./DoseProgressIndicator";
import { InsulinDoseCard } from "./InsulinDoseCard";
import { ExtraDoseSheet, type ExtraDoseFormValues } from "./ExtraDoseSheet";
import { InsulinDoseWheel } from "@/features/pending-insulin";
import { widgetService } from "@/services/widgetService";
import type { InsulinEntry } from "@/frontend/lib/types";

interface InsulinDoseTrackerProps {
  onConfirmRegularUnits?: (slotDbColumn: "morning" | "lunch" | "evening" | "night", date: string) => void;
}

const UNDO_VISIBILITY_MS = 8000;
const BATCH_DEBOUNCE_MS = 6000;

interface PendingSlotBatchItem {
  slotKey: RegularDoseSlotKey;
  label: string;
  status: "taken" | "pending";
  takenAt: string | null;
  prevStatusRow: InsulinSlotStatusRecord | null;
}

interface PendingDateBatch {
  entryDate: string;
  dailyColumns: Partial<Record<"morning" | "lunch" | "evening" | "night", number>>;
  slotUpdates: Map<RegularDoseSlotKey, PendingSlotBatchItem>;
  originalEntrySnapshot: InsulinEntry | null;
}

export function InsulinDoseTracker({ onConfirmRegularUnits }: InsulinDoseTrackerProps) {
  const { user } = useAuth();
  const {
    insulin,
    insulinSlotStatuses,
    extraInsulinDoses,
    optimisticUpsertSlotStatus,
    rollbackOptimisticSlotStatus,
    optimisticAddOrUpdateInsulin,
    rollbackOptimisticInsulin,
    optimisticAddOrUpdateExtraDose,
    rollbackOptimisticExtraDose,
    optimisticDeleteExtraDose,
  } = useHealthData();

  const todayKey = getLocalDateKey();

  const [extraSheetOpen, setExtraSheetOpen] = useState(false);
  const [editingExtraDose, setEditingExtraDose] = useState<InsulinExtraDoseRecord | null>(null);
  const [wheelModalSlot, setWheelModalSlot] = useState<{
    slot: ResolvedRegularDoseCardData;
    suggestedUnits: number;
  } | null>(null);
  const [undoableRegularSlots, setUndoableRegularSlots] = useState<Record<string, boolean>>({});
  const [undoableExtraIds, setUndoableExtraIds] = useState<Record<string, boolean>>({});

  const undoTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingBatchRef = useRef<Map<string, PendingDateBatch>>(new Map());
  const batchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleUndoHide = useCallback((key: string, setter: React.Dispatch<React.SetStateAction<Record<string, boolean>>>) => {
    const existing = undoTimersRef.current.get(key);
    if (existing) clearTimeout(existing);

    setter((prev) => ({ ...prev, [key]: true }));
    const timer = setTimeout(() => {
      setter((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      undoTimersRef.current.delete(key);
    }, UNDO_VISIBILITY_MS);
    undoTimersRef.current.set(key, timer);
  }, []);

  const clearUndoKey = useCallback((key: string, setter: React.Dispatch<React.SetStateAction<Record<string, boolean>>>) => {
    const existing = undoTimersRef.current.get(key);
    if (existing) {
      clearTimeout(existing);
      undoTimersRef.current.delete(key);
    }
    setter((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const flushPendingBatch = useCallback(async () => {
    if (batchTimerRef.current) {
      clearTimeout(batchTimerRef.current);
      batchTimerRef.current = null;
    }

    if (pendingBatchRef.current.size === 0) return;

    const batches = Array.from(pendingBatchRef.current.values());
    pendingBatchRef.current.clear();

    for (const batch of batches) {
      const { entryDate, dailyColumns, slotUpdates, originalEntrySnapshot } = batch;
      const slotItems = Array.from(slotUpdates.values());
      if (slotItems.length === 0 && Object.keys(dailyColumns).length === 0) continue;

      try {
        let confirmedScheduleId: string | null = null;

        // 1. Update/create the daily insulin_entries row FIRST so its server UUID exists
        if (Object.keys(dailyColumns).length > 0) {
          const dailyRes = await insulinService.updateDailyRecord(entryDate, {
            entry_date: entryDate,
            ...dailyColumns,
          });

          if (dailyRes.data) {
            const formatted: InsulinEntry = {
              id: dailyRes.data.id,
              user_id: dailyRes.data.user_id,
              entry_date: dailyRes.data.entry_date,
              morning: Number(dailyRes.data.morning) || 0,
              lunch: Number(dailyRes.data.lunch) || 0,
              afternoon: Number(dailyRes.data.afternoon) || 0,
              evening: Number(dailyRes.data.evening) || 0,
              night: Number(dailyRes.data.night) || 0,
              notes: dailyRes.data.notes ?? null,
              created_at: dailyRes.data.created_at,
              updated_at: dailyRes.data.updated_at,
            };
            optimisticAddOrUpdateInsulin(formatted);
            if ((dailyRes.data as any).sync_status !== "pending_sync" && !String(dailyRes.data.id).startsWith("temp_")) {
              confirmedScheduleId = dailyRes.data.id;
            }
          }
        }

        // 2. Batch-upsert all changed regular slot statuses in a single API call
        if (slotItems.length > 0) {
          const statusRes = await insulinService.setSlotCompletionStatusesBatch(
            slotItems.map((item) => ({
              entry_date: entryDate,
              slot_key: item.slotKey,
              status: item.status,
              taken_at: item.takenAt,
              schedule_id: confirmedScheduleId,
            }))
          );

          if (statusRes.error && !statusRes.data) {
            for (const item of slotItems) {
              rollbackOptimisticSlotStatus(item.prevStatusRow, entryDate, item.slotKey);
              clearUndoKey(`reg:${item.slotKey}`, setUndoableRegularSlots);
            }
            if (originalEntrySnapshot) {
              rollbackOptimisticInsulin(originalEntrySnapshot, entryDate);
            }
            toast.error(statusRes.error || "Could not save insulin doses. Reverted.");
            continue;
          }

          if (statusRes.data) {
            for (const savedRow of statusRes.data) {
              optimisticUpsertSlotStatus(savedRow);
            }
          }
        }
      } catch (err: any) {
        console.error("[InsulinDoseTracker] Batch flush error:", err);
      }
    }
  }, [
    optimisticAddOrUpdateInsulin,
    optimisticUpsertSlotStatus,
    rollbackOptimisticSlotStatus,
    rollbackOptimisticInsulin,
    clearUndoKey,
  ]);

  const enqueueBatchUpdate = useCallback(
    (params: {
      entryDate: string;
      dbColumn?: "morning" | "lunch" | "evening" | "night";
      units?: number;
      slotItem: PendingSlotBatchItem;
      originalEntrySnapshot: InsulinEntry | null;
    }) => {
      const existing = pendingBatchRef.current.get(params.entryDate) || {
        entryDate: params.entryDate,
        dailyColumns: {},
        slotUpdates: new Map<RegularDoseSlotKey, PendingSlotBatchItem>(),
        originalEntrySnapshot: params.originalEntrySnapshot,
      };

      if (params.dbColumn && params.units !== undefined) {
        existing.dailyColumns[params.dbColumn] = params.units;
      }

      // Preserve the earliest pre-batch snapshot for this slot so rollback restores cleanly
      const prevQueuedSlot = existing.slotUpdates.get(params.slotItem.slotKey);
      existing.slotUpdates.set(params.slotItem.slotKey, {
        ...params.slotItem,
        prevStatusRow: prevQueuedSlot ? prevQueuedSlot.prevStatusRow : params.slotItem.prevStatusRow,
      });

      pendingBatchRef.current.set(params.entryDate, existing);

      if (batchTimerRef.current) {
        clearTimeout(batchTimerRef.current);
      }
      batchTimerRef.current = setTimeout(() => {
        flushPendingBatch();
      }, BATCH_DEBOUNCE_MS);
    },
    [flushPendingBatch]
  );

  useEffect(() => {
    const handleVisibilityOrUnload = () => {
      if (document.visibilityState === "hidden") {
        flushPendingBatch();
      }
    };
    const handlePageHide = () => {
      flushPendingBatch();
    };

    document.addEventListener("visibilitychange", handleVisibilityOrUnload);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("beforeunload", handlePageHide);

    const timers = undoTimersRef.current;
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityOrUnload);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("beforeunload", handlePageHide);
      flushPendingBatch();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };
  }, [flushPendingBatch]);

  const scheduleSources = useMemo(
    () => readUserScheduleSourcesFromStorage(user?.id),
    [user?.id]
  );

  const summary = useMemo(
    () =>
      computeDailyInsulinSummary({
        entryDate: todayKey,
        insulinEntries: insulin,
        slotStatuses: insulinSlotStatuses,
        extraDoses: extraInsulinDoses,
        scheduleSources,
      }),
    [todayKey, insulin, insulinSlotStatuses, extraInsulinDoses, scheduleSources]
  );

  // 1. Sync Native Android Home Screen Widget whenever daily summary changes
  useEffect(() => {
    if (!summary) return;
    widgetService.syncInsulinTrackerWidget(summary);
  }, [summary]);

  // 2. Poll and sync any dose confirmations executed on the native widget
  useEffect(() => {
    if (!user?.id) return;

    const syncWidgetConfirmations = async () => {
      await widgetService.checkAndSyncWidgetConfirmations(async (slotKey, entryDate) => {
        const targetSlot = summary.regularSlots.find((s) => s.slotKey === slotKey);
        const units = targetSlot?.recordedUnits || 0;
        const nowIso = new Date().toISOString();

        optimisticUpsertSlotStatus({
          id: `widget_${entryDate}_${slotKey}`,
          user_id: user.id,
          entry_date: entryDate,
          slot_key: slotKey as RegularDoseSlotKey,
          status: "taken",
          taken_at: nowIso,
          schedule_id: targetSlot?.scheduleId || null,
          sync_status: "pending_sync",
        });

        if (targetSlot?.dbColumn && units > 0) {
          const existingDayEntry = insulin.find((i) => i.entry_date?.split("T")[0] === entryDate);
          const optimisticDayEntry: InsulinEntry = {
            id:
              existingDayEntry?.id ||
              (typeof crypto !== "undefined" && crypto.randomUUID
                ? crypto.randomUUID()
                : `temp_ins_${Date.now()}`),
            user_id: user.id,
            entry_date: entryDate,
            morning: Number(existingDayEntry?.morning) || 0,
            lunch: Number(existingDayEntry?.lunch) || 0,
            afternoon: Number(existingDayEntry?.afternoon) || 0,
            evening: Number(existingDayEntry?.evening) || 0,
            night: Number(existingDayEntry?.night) || 0,
            notes: existingDayEntry?.notes ?? null,
            created_at: existingDayEntry?.created_at || nowIso,
            updated_at: nowIso,
            [targetSlot.dbColumn]: units,
          };
          optimisticAddOrUpdateInsulin(optimisticDayEntry);
        }

        let confirmedScheduleId: string | null = null;
        if (targetSlot?.dbColumn && units > 0) {
          const dailyRes = await insulinService.updateDailyRecord(entryDate, {
            entry_date: entryDate,
            [targetSlot.dbColumn]: units,
          });
          if (dailyRes.data && (dailyRes.data as any).sync_status !== "pending_sync" && !String(dailyRes.data.id).startsWith("temp_")) {
            confirmedScheduleId = dailyRes.data.id;
          }
        }

        await insulinService.setSlotCompletionStatus({
          entry_date: entryDate,
          slot_key: slotKey as RegularDoseSlotKey,
          status: "taken",
          taken_at: nowIso,
          schedule_id: confirmedScheduleId,
        });
      });
    };

    syncWidgetConfirmations();

    const handleFocus = () => {
      syncWidgetConfirmations();
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleFocus);
    };
  }, [user?.id, summary, insulin, optimisticUpsertSlotStatus, optimisticAddOrUpdateInsulin]);

  // 3. Listen for Extra Dose deep link shortcut triggered from Native Widget
  useEffect(() => {
    const handleOpenExtra = () => {
      setEditingExtraDose(null);
      setExtraSheetOpen(true);
    };

    window.addEventListener("glucolab:open-extra-dose", handleOpenExtra);

    if (typeof window !== "undefined" && window.location.href.includes("open=extra-dose")) {
      handleOpenExtra();
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete("open");
        window.history.replaceState({}, document.title, url.toString());
      } catch {}
    }

    return () => {
      window.removeEventListener("glucolab:open-extra-dose", handleOpenExtra);
    };
  }, []);

  // Regular slot Undo -> restore pending state and clear dose from database & dashboard
  const handleUndoRegularTaken = useCallback(
    async (
      slotKey: RegularDoseSlotKey,
      label: string,
      scheduleId: string | null,
      dbColumnOverride?: "morning" | "lunch" | "evening" | "night"
    ) => {
      if (!user?.id) return;

      const targetSlotDef = REGULAR_DOSE_SLOTS.find((s) => s.slotKey === slotKey);
      const dbCol = dbColumnOverride || targetSlotDef?.dbColumn;

      const prevStatusRow =
        insulinSlotStatuses.find(
          (s) => s.entry_date?.split("T")[0] === todayKey && s.slot_key === slotKey
        ) || null;

      const existingDayEntry = insulin.find((i) => i.entry_date?.split("T")[0] === todayKey);
      const originalEntrySnapshot = existingDayEntry ? { ...existingDayEntry } : null;

      clearUndoKey(`reg:${slotKey}`, setUndoableRegularSlots);

      // 1. Optimistically restore slot to pending
      optimisticUpsertSlotStatus({
        id: prevStatusRow?.id || `temp_${todayKey}_${slotKey}`,
        user_id: user.id,
        entry_date: todayKey,
        slot_key: slotKey,
        status: "pending",
        taken_at: null,
        schedule_id: scheduleId,
        sync_status: "pending_sync",
      });

      // 2. Optimistically clear the slot dose units in the dashboard daily entry
      if (dbCol) {
        const optimisticDayEntry: InsulinEntry = {
          id:
            existingDayEntry?.id ||
            (typeof crypto !== "undefined" && crypto.randomUUID
              ? crypto.randomUUID()
              : `temp_ins_${Date.now()}`),
          user_id: user.id,
          entry_date: todayKey,
          morning: Number(existingDayEntry?.morning) || 0,
          lunch: Number(existingDayEntry?.lunch) || 0,
          afternoon: Number(existingDayEntry?.afternoon) || 0,
          evening: Number(existingDayEntry?.evening) || 0,
          night: Number(existingDayEntry?.night) || 0,
          notes: existingDayEntry?.notes ?? null,
          created_at: existingDayEntry?.created_at || new Date().toISOString(),
          updated_at: new Date().toISOString(),
          [dbCol]: 0,
        };
        optimisticAddOrUpdateInsulin(optimisticDayEntry);
      }

      // 3. Queue debounced batch update (combines rapid edits within 6s into 1 daily + 1 slot batch call)
      enqueueBatchUpdate({
        entryDate: todayKey,
        dbColumn: dbCol,
        units: dbCol ? 0 : undefined,
        slotItem: {
          slotKey,
          label,
          status: "pending",
          takenAt: null,
          prevStatusRow,
        },
        originalEntrySnapshot,
      });
      toast.info(`${label} restored to pending`);
    },
    [
      user?.id,
      todayKey,
      insulin,
      insulinSlotStatuses,
      optimisticUpsertSlotStatus,
      optimisticAddOrUpdateInsulin,
      clearUndoKey,
      enqueueBatchUpdate,
    ]
  );

  // Mark regular slot taken with explicit dose units -> updates both DB & Dashboard immediately
  const completeMarkRegularTaken = useCallback(
    async (slot: ResolvedRegularDoseCardData, units: number) => {
      if (!user?.id) return;

      const prevStatusRow =
        insulinSlotStatuses.find(
          (s) => s.entry_date?.split("T")[0] === todayKey && s.slot_key === slot.slotKey
        ) || null;

      const optimisticId = prevStatusRow?.id || `temp_${todayKey}_${slot.slotKey}`;
      const nowIso = new Date().toISOString();

      // 1. Optimistically mark slot taken
      optimisticUpsertSlotStatus({
        id: optimisticId,
        user_id: user.id,
        entry_date: todayKey,
        slot_key: slot.slotKey,
        status: "taken",
        taken_at: nowIso,
        schedule_id: slot.scheduleId,
        sync_status: "pending_sync",
      });

      // 2. Optimistically update daily insulin entry so top dashboard cards update at the same time
      const existingDayEntry = insulin.find((i) => i.entry_date?.split("T")[0] === todayKey);
      const originalEntrySnapshot = existingDayEntry ? { ...existingDayEntry } : null;

      const optimisticDayEntry: InsulinEntry = {
        id:
          existingDayEntry?.id ||
          (typeof crypto !== "undefined" && crypto.randomUUID
            ? crypto.randomUUID()
            : `temp_ins_${Date.now()}`),
        user_id: user.id,
        entry_date: todayKey,
        morning: Number(existingDayEntry?.morning) || 0,
        lunch: Number(existingDayEntry?.lunch) || 0,
        afternoon: Number(existingDayEntry?.afternoon) || 0,
        evening: Number(existingDayEntry?.evening) || 0,
        night: Number(existingDayEntry?.night) || 0,
        notes: existingDayEntry?.notes ?? null,
        created_at: existingDayEntry?.created_at || nowIso,
        updated_at: nowIso,
        [slot.dbColumn]: units,
      };

      optimisticAddOrUpdateInsulin(optimisticDayEntry);
      scheduleUndoHide(`reg:${slot.slotKey}`, setUndoableRegularSlots);

      toast.success(`${slot.label} marked as taken (${units} units)`, {
        action: {
          label: "Undo",
          onClick: () => {
            handleUndoRegularTaken(slot.slotKey, slot.label, slot.scheduleId, slot.dbColumn);
          },
        },
      });

      // 3. Queue debounced batch update (waits 6s to combine multiple slot updates into one API batch)
      enqueueBatchUpdate({
        entryDate: todayKey,
        dbColumn: slot.dbColumn,
        units,
        slotItem: {
          slotKey: slot.slotKey,
          label: slot.label,
          status: "taken",
          takenAt: nowIso,
          prevStatusRow,
        },
        originalEntrySnapshot,
      });
    },
    [
      user?.id,
      todayKey,
      insulin,
      insulinSlotStatuses,
      optimisticUpsertSlotStatus,
      optimisticAddOrUpdateInsulin,
      scheduleUndoHide,
      handleUndoRegularTaken,
      enqueueBatchUpdate,
    ]
  );

  // Regular slot swipe -> mark taken (if units present, saves directly; if missing, opens quick wheel)
  const handleMarkRegularTaken = useCallback(
    async (slot: ResolvedRegularDoseCardData) => {
      if (!user?.id) return;

      const dayRecord = insulin.find((i) => i.entry_date?.split("T")[0] === todayKey);
      const existingUnits = dayRecord ? Number(dayRecord[slot.dbColumn]) : null;

      const unitsAvailable =
        slot.recordedUnits && slot.recordedUnits > 0
          ? slot.recordedUnits
          : existingUnits && existingUnits > 0
            ? existingUnits
            : null;

      if (unitsAvailable !== null) {
        // Dose units already present: immediately record and update dashboard & database
        await completeMarkRegularTaken(slot, unitsAvailable);
        return;
      }

      // No units recorded yet: open quick dose wheel modal
      const recentEntryWithDose = insulin.find(
        (e) => e[slot.dbColumn] && Number(e[slot.dbColumn]) > 0
      );
      const suggestedUnits = recentEntryWithDose ? Number(recentEntryWithDose[slot.dbColumn]) : 4;

      setWheelModalSlot({
        slot,
        suggestedUnits,
      });
    },
    [user?.id, todayKey, insulin, completeMarkRegularTaken]
  );

  // Extra dose Undo -> restore pending state
  const handleUndoExtraTaken = useCallback(
    async (dose: InsulinExtraDoseRecord) => {
      if (!user?.id) return;

      const snapshot = { ...dose };
      clearUndoKey(`extra:${dose.id}`, setUndoableExtraIds);

      optimisticAddOrUpdateExtraDose({
        ...dose,
        status: "pending",
        taken_at: null,
        sync_status: "pending_sync",
      });

      const res = await insulinService.setExtraDoseCompletionStatus(dose.id, "pending", snapshot);
      if (res.error || !res.data) {
        rollbackOptimisticExtraDose(snapshot, dose.id);
        toast.error(res.error || "Failed to undo extra dose completion.");
        return;
      }

      optimisticAddOrUpdateExtraDose(res.data);
      toast.info(`Extra dose (${dose.units}u) restored to pending`);
    },
    [user?.id, optimisticAddOrUpdateExtraDose, rollbackOptimisticExtraDose, clearUndoKey]
  );

  // Extra dose swipe -> mark taken
  const handleMarkExtraTaken = useCallback(
    async (dose: InsulinExtraDoseRecord) => {
      if (!user?.id) return;

      const nowIso = new Date().toISOString();
      const snapshot = { ...dose };

      optimisticAddOrUpdateExtraDose({
        ...dose,
        status: "taken",
        taken_at: nowIso,
        sync_status: "pending_sync",
      });

      scheduleUndoHide(`extra:${dose.id}`, setUndoableExtraIds);

      const res = await insulinService.setExtraDoseCompletionStatus(dose.id, "taken", snapshot);
      if (res.error || !res.data) {
        rollbackOptimisticExtraDose(snapshot, dose.id);
        clearUndoKey(`extra:${dose.id}`, setUndoableExtraIds);
        toast.error(res.error || "Could not mark extra dose as taken. Reverted.");
        return;
      }

      optimisticAddOrUpdateExtraDose(res.data);

      toast.success(`Extra dose (${dose.units}u) marked as taken`, {
        action: {
          label: "Undo",
          onClick: () => {
            handleUndoExtraTaken(res.data!);
          },
        },
      });
    },
    [
      user?.id,
      optimisticAddOrUpdateExtraDose,
      rollbackOptimisticExtraDose,
      scheduleUndoHide,
      clearUndoKey,
      handleUndoExtraTaken,
    ]
  );

  // Create or update extra dose from ExtraDoseSheet
  const handleSaveExtraDose = useCallback(
    async (values: ExtraDoseFormValues, editingId?: string): Promise<boolean> => {
      if (!user?.id) return false;

      if (editingId) {
        const existing = extraInsulinDoses.find((d) => d.id === editingId) || null;
        if (existing) {
          optimisticAddOrUpdateExtraDose({
            ...existing,
            ...values,
            sync_status: "pending_sync",
          });
        }

        const res = await insulinService.updateExtraDose(editingId, values, existing || undefined);
        if (res.error || !res.data) {
          rollbackOptimisticExtraDose(existing, editingId);
          toast.error(res.error || "Failed to update extra dose.");
          return false;
        }

        optimisticAddOrUpdateExtraDose(res.data);
        toast.success("Extra insulin dose updated");
        return true;
      }

      const generatedId =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : undefined;

      const optimisticNew: InsulinExtraDoseRecord | null = generatedId
        ? {
          id: generatedId,
          user_id: user.id,
          entry_date: values.entry_date,
          dose_time: values.dose_time,
          units: values.units,
          notes: values.notes,
          status: "pending",
          taken_at: null,
          sync_status: "pending_sync",
        }
        : null;

      if (optimisticNew) {
        optimisticAddOrUpdateExtraDose(optimisticNew);
      }

      const res = await insulinService.createExtraDose({
        id: generatedId,
        ...values,
      });

      if (res.error || !res.data) {
        if (generatedId) rollbackOptimisticExtraDose(null, generatedId);
        toast.error(res.error || "Failed to save extra dose.");
        return false;
      }

      optimisticAddOrUpdateExtraDose(res.data);
      if (values.entry_date === todayKey) {
        toast.success(`Added ${values.units}u extra dose — swipe to mark taken`);
      } else {
        toast.success(
          `Added ${values.units}u extra dose for ${formatLocalDate(values.entry_date, "MMM d, yyyy")}`
        );
      }
      return true;
    },
    [
      user?.id,
      todayKey,
      extraInsulinDoses,
      optimisticAddOrUpdateExtraDose,
      rollbackOptimisticExtraDose,
    ]
  );

  // Delete extra dose
  const handleDeleteExtraDose = useCallback(
    async (dose: InsulinExtraDoseRecord) => {
      if (!confirm(`Delete ${dose.units} unit extra dose at ${formatTime12h(dose.dose_time)}?`)) {
        return;
      }

      const snapshot = { ...dose };
      optimisticDeleteExtraDose(dose.id);

      const res = await insulinService.deleteExtraDose(dose.id);
      if (res.error) {
        rollbackOptimisticExtraDose(snapshot, dose.id);
        toast.error(res.error || "Failed to delete extra dose.");
        return;
      }

      toast.success("Extra dose deleted");
    },
    [optimisticDeleteExtraDose, rollbackOptimisticExtraDose]
  );

  return (
    <section
      aria-label="Today's Insulin Doses"
      className="rounded-2xl border border-border bg-card p-4 sm:p-5 shadow-soft space-y-3.5"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Syringe className="h-4.5 w-4.5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="font-display text-base sm:text-lg font-bold text-foreground leading-tight">
                Today&apos;s Insulin Doses
              </h2>
              {summary.totalAdministeredUnits > 0 && (
                <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-xs font-bold text-primary">
                  {summary.totalAdministeredUnits} u
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">
              Swipe left to mark · Swipe right to undo
            </p>
          </div>
        </div>

        <DoseProgressIndicator
          completed={summary.completedRegularCount}
          total={summary.totalRegularCount}
          size={44}
        />
      </div>

      {/* 4 Regular Daily Dose Cards */}
      <div className="space-y-2 sm:space-y-2.5">
        {summary.regularSlots.map((slot) => (
          <InsulinDoseCard
            key={slot.slotKey}
            variant="regular"
            slotKey={slot.slotKey}
            title={slot.label}
            displayTime={slot.displayTime}
            units={slot.recordedUnits}
            status={slot.status}
            isSyncPending={slot.isSyncPending}
            showUndo={true}
            onComplete={() => handleMarkRegularTaken(slot)}
            onUndo={() => handleUndoRegularTaken(slot.slotKey, slot.label, slot.scheduleId, slot.dbColumn)}
            onConfirmUnits={
              onConfirmRegularUnits
                ? () => onConfirmRegularUnits(slot.dbColumn, todayKey)
                : undefined
            }
          />
        ))}
      </div>

      {/* Extra Doses Subheading & Cards (Smooth expansion when present) */}
      {summary.extraDoses.length > 0 && (
        <div className="space-y-2 pt-2 border-t border-border/60 animate-fade-in">
          <div className="flex items-center justify-between px-0.5">
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              Extra Doses
            </h3>
            <span className="text-xs font-semibold text-muted-foreground">
              {summary.extraDoses.filter((d) => d.status === "taken").length}/{summary.extraDoses.length} taken
              {summary.extraAdministeredUnits > 0 ? ` · ${summary.extraAdministeredUnits} u` : ""}
            </span>
          </div>

          <div className="space-y-2 sm:space-y-2.5">
            {summary.extraDoses.map((dose) => (
              <InsulinDoseCard
                key={dose.id}
                variant="extra"
                title="Extra Dose"
                displayTime={formatTime12h(dose.dose_time)}
                units={Number(dose.units)}
                note={dose.notes}
                status={dose.status}
                isSyncPending={dose.sync_status === "pending_sync"}
                showUndo={false}
                onComplete={() => handleMarkExtraTaken(dose)}
                onUndo={() => handleUndoExtraTaken(dose)}
                onEditExtra={() => {
                  setEditingExtraDose(dose);
                  setExtraSheetOpen(true);
                }}
                onDeleteExtra={() => handleDeleteExtraDose(dose)}
              />
            ))}
          </div>
        </div>
      )}

      {/* + Add Extra Dose button (Distinct Emerald theme & comfortable height) */}
      <Button
        type="button"
        variant="outline"
        onClick={() => {
          setEditingExtraDose(null);
          setExtraSheetOpen(true);
        }}
        className="w-full h-10 sm:h-11 rounded-xl border border-dashed border-emerald-500/40 bg-emerald-500/5 hover:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-bold text-xs sm:text-sm gap-1.5 transition-all active:scale-[0.99]"
      >
        <Plus className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
        <span>Add Extra Dose</span>
      </Button>

      {/* Extra Dose Add/Edit Bottom Sheet */}
      <ExtraDoseSheet
        open={extraSheetOpen}
        onOpenChange={(o) => {
          setExtraSheetOpen(o);
          if (!o) setEditingExtraDose(null);
        }}
        editingDose={editingExtraDose}
        defaultDate={todayKey}
        onSave={handleSaveExtraDose}
      />

      {/* Quick Wheel Modal when swiping a slot without existing units */}
      {wheelModalSlot && (
        <InsulinDoseWheel
          open={Boolean(wheelModalSlot)}
          onOpenChange={(o) => {
            if (!o) setWheelModalSlot(null);
          }}
          title={`Confirm ${wheelModalSlot.slot.label} Dose`}
          description={`Select the number of units administered for ${wheelModalSlot.slot.label} to add to database.`}
          initialValue={wheelModalSlot.suggestedUnits}
          confirmButtonText="Confirm & Mark Taken"
          onConfirm={(selectedUnits) => {
            const target = wheelModalSlot.slot;
            setWheelModalSlot(null);
            completeMarkRegularTaken(target, selectedUnits);
          }}
          onCancel={() => setWheelModalSlot(null)}
        />
      )}
    </section>
  );
}
