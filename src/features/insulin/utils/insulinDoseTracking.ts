/**
 * Pure domain calculations and schedule resolution for daily insulin dose tracking.
 */

import type { InsulinEntry } from "@/frontend/lib/types";
import type {
  DoseCompletionStatus,
  InsulinExtraDoseRecord,
  InsulinSlotStatusRecord,
  RegularDoseSlotKey,
} from "../types/insulin.types";
import { REGULAR_DOSE_SLOTS } from "../types/insulin.types";
import { getLocalDateKey } from "@/frontend/lib/date-utils";

export interface ResolvedRegularDoseCardData {
  slotKey: RegularDoseSlotKey;
  dbColumn: "morning" | "lunch" | "evening" | "night";
  label: string;
  time: string; // HH:mm
  displayTime: string; // e.g. 8:00 AM
  recordedUnits: number | null; // null if unrecorded / 0
  status: DoseCompletionStatus;
  takenAt: string | null;
  hasExplicitStatus: boolean;
  scheduleId: string | null;
  isSyncPending: boolean;
}

export interface DailyInsulinSummary {
  entryDate: string;
  regularSlots: ResolvedRegularDoseCardData[];
  extraDoses: InsulinExtraDoseRecord[];
  completedRegularCount: number;
  totalRegularCount: number; // Always 4 regular slots
  progressPercent: number;
  regularAdministeredUnits: number;
  legacyAfternoonUnits: number;
  extraAdministeredUnits: number;
  totalAdministeredUnits: number;
}

/**
 * Format 24-hour "HH:mm" into 12-hour "h:mm AM/PM"
 */
export function formatTime12h(timeStr: string): string {
  if (!timeStr) return "";
  const [hStr, mStr] = timeStr.split(":");
  const hoursRaw = parseInt(hStr, 10);
  const minutes = (mStr || "00").slice(0, 2).padStart(2, "0");
  if (!Number.isFinite(hoursRaw)) return timeStr;
  const ampm = hoursRaw >= 12 ? "PM" : "AM";
  const hours12 = hoursRaw % 12 || 12;
  return `${hours12}:${minutes} ${ampm}`;
}

/**
 * Return local current time as "HH:mm"
 */
export function getCurrentLocalTimeHHmm(date: Date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Round insulin units to 2 decimal places without floating-point drift
 */
export function roundUnits(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

function normalizeTimeString(raw?: string | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(trimmed)) return null;
  return trimmed;
}

function mapRawSlotIdToRegularKey(id?: string): RegularDoseSlotKey | null {
  switch (id) {
    case "breakfast":
    case "morning":
      return "breakfast";
    case "lunch":
      return "lunch";
    case "dinner":
    case "evening":
      return "dinner";
    case "bedtime":
    case "night":
      return "bedtime";
    default:
      return null;
  }
}

export interface UserScheduleOverrideSource {
  clinicalSchedules?: Array<{ id?: string; label?: string; time?: string; enabled?: boolean }> | null;
  notificationMedicationSlots?: Array<{ id?: string; label?: string; time?: string; enabled?: boolean }> | null;
}

/**
 * Resolve the 4 regular slots by respecting the user's configured schedules/settings
 * without overwriting them, falling back cleanly to defaults if missing.
 */
export function resolveRegularScheduleSlots(
  sources?: UserScheduleOverrideSource
): Array<{
  slotKey: RegularDoseSlotKey;
  dbColumn: "morning" | "lunch" | "evening" | "night";
  label: string;
  time: string;
}> {
  const clinicalMap = new Map<RegularDoseSlotKey, { label?: string; time?: string }>();
  if (Array.isArray(sources?.clinicalSchedules)) {
    for (const item of sources.clinicalSchedules) {
      const key = mapRawSlotIdToRegularKey(item?.id);
      if (!key) continue;
      clinicalMap.set(key, {
        label: item.label,
        time: normalizeTimeString(item.time) ?? undefined,
      });
    }
  }

  const notifMap = new Map<RegularDoseSlotKey, { label?: string; time?: string }>();
  if (Array.isArray(sources?.notificationMedicationSlots)) {
    for (const item of sources.notificationMedicationSlots) {
      const key = mapRawSlotIdToRegularKey(item?.id);
      if (!key) continue;
      notifMap.set(key, {
        label: item.label,
        time: normalizeTimeString(item.time) ?? undefined,
      });
    }
  }

  return REGULAR_DOSE_SLOTS.map((def) => {
    const clinical = clinicalMap.get(def.slotKey);
    const notif = notifMap.get(def.slotKey);

    // Respect user-customized time from notification settings or clinical schedules if present
    const time = clinical?.time || notif?.time || def.defaultTime;

    // Keep clean meal slot names unless the user customized something non-generic
    const rawLabel = clinical?.label?.trim();
    const label =
      rawLabel &&
      rawLabel !== "Morning" &&
      rawLabel !== "Evening" &&
      rawLabel !== "Night"
        ? rawLabel
        : def.label;

    return {
      slotKey: def.slotKey,
      dbColumn: def.dbColumn,
      label,
      time,
    };
  });
}

/**
 * Read user schedule preferences synchronously from localStorage without mutating them.
 */
export function readUserScheduleSourcesFromStorage(userId?: string): UserScheduleOverrideSource {
  if (typeof window === "undefined" || !window.localStorage || !userId) {
    return {};
  }

  let clinicalSchedules: UserScheduleOverrideSource["clinicalSchedules"] = null;
  let notificationMedicationSlots: UserScheduleOverrideSource["notificationMedicationSlots"] = null;

  try {
    const rawSched = window.localStorage.getItem(`glucolab_insulin_schedules_${userId}`);
    if (rawSched) {
      const parsed = JSON.parse(rawSched);
      if (Array.isArray(parsed)) clinicalSchedules = parsed;
    }
  } catch {
    // ignore malformed storage
  }

  try {
    const rawNotif = window.localStorage.getItem(`glucolab_notif_settings_${userId}`);
    if (rawNotif) {
      const parsed = JSON.parse(rawNotif);
      if (Array.isArray(parsed?.medication?.slots)) {
        notificationMedicationSlots = parsed.medication.slots;
      }
    }
  } catch {
    // ignore malformed storage
  }

  return { clinicalSchedules, notificationMedicationSlots };
}

/**
 * Compute daily completion progress (strictly out of 4 regular slots) and
 * daily administered insulin total (actual recorded units from non-pending regular
 * slots + legacy afternoon + taken extra doses, never counting pending doses).
 */
export function computeDailyInsulinSummary(params: {
  entryDate?: string;
  insulinEntries: InsulinEntry[];
  slotStatuses: InsulinSlotStatusRecord[];
  extraDoses: InsulinExtraDoseRecord[];
  scheduleSources?: UserScheduleOverrideSource;
}): DailyInsulinSummary {
  const entryDate = (params.entryDate || getLocalDateKey()).split("T")[0];
  const dayEntry = params.insulinEntries.find(
    (entry) => entry.entry_date?.split("T")[0] === entryDate
  );

  const resolvedSchedule = resolveRegularScheduleSlots(params.scheduleSources);
  const statusBySlot = new Map<RegularDoseSlotKey, InsulinSlotStatusRecord>();
  for (const st of params.slotStatuses) {
    if (st.entry_date?.split("T")[0] === entryDate) {
      statusBySlot.set(st.slot_key, st);
    }
  }

  let regularAdministeredUnits = 0;

  const regularSlots: ResolvedRegularDoseCardData[] = resolvedSchedule.map((sched) => {
    const rawUnit = dayEntry ? dayEntry[sched.dbColumn] : null;
    const numericUnit =
      rawUnit !== null && rawUnit !== undefined && Number.isFinite(Number(rawUnit))
        ? Number(rawUnit)
        : 0;
    const recordedUnits = numericUnit > 0 ? roundUnits(numericUnit) : null;

    const explicit = statusBySlot.get(sched.slotKey);
    const hasExplicitStatus = Boolean(explicit);

    // If explicit status exists, use it directly.
    // Otherwise (legacy/back-compat), a positive unit amount in insulin_entries counts as taken.
    const status: DoseCompletionStatus = explicit
      ? explicit.status
      : recordedUnits !== null && recordedUnits > 0
      ? "taken"
      : "pending";

    if (status === "taken" && recordedUnits !== null && recordedUnits > 0) {
      regularAdministeredUnits += recordedUnits;
    }

    return {
      slotKey: sched.slotKey,
      dbColumn: sched.dbColumn,
      label: sched.label,
      time: sched.time,
      displayTime: formatTime12h(sched.time),
      recordedUnits,
      status,
      takenAt: explicit?.taken_at ?? null,
      hasExplicitStatus,
      scheduleId: explicit?.schedule_id ?? dayEntry?.id ?? null,
      isSyncPending: explicit?.sync_status === "pending_sync",
    };
  });

  const legacyAfternoonRaw = dayEntry?.afternoon ? Number(dayEntry.afternoon) : 0;
  const legacyAfternoonUnits =
    Number.isFinite(legacyAfternoonRaw) && legacyAfternoonRaw > 0
      ? roundUnits(legacyAfternoonRaw)
      : 0;

  const dayExtraDoses = params.extraDoses
    .filter((d) => d.entry_date?.split("T")[0] === entryDate)
    .sort((a, b) => (a.dose_time || "").localeCompare(b.dose_time || ""));

  let extraAdministeredUnits = 0;
  for (const extra of dayExtraDoses) {
    if (extra.status === "taken") {
      const unitsNum = Number(extra.units);
      if (Number.isFinite(unitsNum) && unitsNum > 0) {
        extraAdministeredUnits += roundUnits(unitsNum);
      }
    }
  }

  const completedRegularCount = regularSlots.filter((s) => s.status === "taken").length;
  const totalRegularCount = regularSlots.length; // Always 4
  const progressPercent =
    totalRegularCount > 0 ? Math.round((completedRegularCount / totalRegularCount) * 100) : 0;

  const totalAdministeredUnits = roundUnits(
    regularAdministeredUnits + legacyAfternoonUnits + extraAdministeredUnits
  );

  return {
    entryDate,
    regularSlots,
    extraDoses: dayExtraDoses,
    completedRegularCount,
    totalRegularCount,
    progressPercent,
    regularAdministeredUnits: roundUnits(regularAdministeredUnits),
    legacyAfternoonUnits,
    extraAdministeredUnits: roundUnits(extraAdministeredUnits),
    totalAdministeredUnits,
  };
}
