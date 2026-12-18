import React, { useState, useEffect } from "react";
import { Syringe, Calendar, Clock, Loader2 } from "lucide-react";
import { Button } from "@/frontend/components/ui/button";
import { Input } from "@/frontend/components/ui/input";
import { Label } from "@/frontend/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/frontend/components/ui/sheet";
import { InsulinDoseWheel } from "@/features/pending-insulin";
import { getLocalDateKey } from "@/frontend/lib/date-utils";
import { getCurrentLocalTimeHHmm } from "../utils/insulinDoseTracking";
import { MAX_NOTES_LENGTH } from "../utils/insulinValidation";
import type { InsulinExtraDoseRecord } from "../types/insulin.types";

export interface ExtraDoseFormValues {
  entry_date: string;
  dose_time: string;
  units: number;
  notes: string | null;
}

interface ExtraDoseSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingDose?: InsulinExtraDoseRecord | null;
  defaultDate?: string;
  onSave: (values: ExtraDoseFormValues, editingId?: string) => Promise<boolean>;
}

export function ExtraDoseSheet({
  open,
  onOpenChange,
  editingDose,
  defaultDate,
  onSave,
}: ExtraDoseSheetProps) {
  const todayKey = getLocalDateKey();
  const [units, setUnits] = useState<number>(0);
  const [entryDate, setEntryDate] = useState<string>(defaultDate || todayKey);
  const [doseTime, setDoseTime] = useState<string>(getCurrentLocalTimeHHmm());
  const [notes, setNotes] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setSaving(false);

    if (editingDose) {
      setUnits(Math.round(Number(editingDose.units) || 0));
      setEntryDate(editingDose.entry_date?.split("T")[0] || todayKey);
      setDoseTime(editingDose.dose_time || getCurrentLocalTimeHHmm());
      setNotes(editingDose.notes || "");
    } else {
      setUnits(0);
      setEntryDate(defaultDate || todayKey);
      setDoseTime(getCurrentLocalTimeHHmm());
      setNotes("");
    }
  }, [open, editingDose, defaultDate, todayKey]);

  const isValid = units > 0 && units <= 200 && Boolean(entryDate) && Boolean(doseTime);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (units <= 0) {
      setErrorMsg("Please select at least 1 insulin unit.");
      return;
    }
    if (!entryDate || entryDate > todayKey) {
      setErrorMsg("Please select today or a valid past date.");
      return;
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(doseTime)) {
      setErrorMsg("Please enter a valid local time.");
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      const ok = await onSave(
        {
          entry_date: entryDate,
          dose_time: doseTime,
          units,
          notes: notes.trim() ? notes.trim() : null,
        },
        editingDose?.id
      );
      if (ok) {
        onOpenChange(false);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        className="w-full max-w-lg mx-auto rounded-t-3xl border-t border-x border-border bg-card p-4 sm:p-6 max-h-[92dvh] overflow-y-auto"
      >
        <SheetHeader className="text-left pb-3 border-b border-border/60 pr-8">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary-soft text-primary shrink-0">
              <Syringe className="h-4.5 w-4.5" />
            </div>
            <div>
              <SheetTitle className="font-display text-base sm:text-lg font-bold">
                {editingDose ? "Edit Extra Dose" : "Add Extra Dose"}
              </SheetTitle>
              <SheetDescription className="text-xs text-muted-foreground">
                Record an extra insulin dose independently from your regular meal slots.
              </SheetDescription>
            </div>
          </div>
        </SheetHeader>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          {/* 1. Insulin units (reusing InsulinDoseWheel) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                Insulin Units
              </Label>
              <span className="text-xs font-bold text-primary">
                {units > 0 ? `${units} ${units === 1 ? "unit" : "units"}` : "Select units"}
              </span>
            </div>
            <div className="flex justify-center">
              <InsulinDoseWheel
                value={units}
                onChange={setUnits}
                min={0}
                max={Math.max(50, units)}
                height={180}
                quickPresets={[2, 4, 6, 8, 10, 12, 16, 20]}
                disabled={saving}
              />
            </div>
          </div>

          {/* 2. Date & 3. Time */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label
                htmlFor="extra_dose_date"
                className="text-xs font-semibold flex items-center gap-1.5 text-muted-foreground"
              >
                <Calendar className="h-3.5 w-3.5 text-primary" />
                <span>Date</span>
              </Label>
              <Input
                id="extra_dose_date"
                type="date"
                max={todayKey}
                value={entryDate}
                onChange={(e) => setEntryDate(e.target.value)}
                disabled={saving}
                className="h-10 rounded-xl text-xs font-semibold bg-background"
              />
            </div>

            <div className="space-y-1.5">
              <Label
                htmlFor="extra_dose_time"
                className="text-xs font-semibold flex items-center gap-1.5 text-muted-foreground"
              >
                <Clock className="h-3.5 w-3.5 text-primary" />
                <span>Time</span>
              </Label>
              <Input
                id="extra_dose_time"
                type="time"
                value={doseTime}
                onChange={(e) => setDoseTime(e.target.value)}
                disabled={saving}
                className="h-10 rounded-xl text-xs font-semibold bg-background"
              />
            </div>
          </div>

          {/* 4. Optional note */}
          <div className="space-y-1.5">
            <Label htmlFor="extra_dose_note" className="text-xs font-semibold text-muted-foreground">
              Note (optional)
            </Label>
            <Input
              id="extra_dose_note"
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value.slice(0, MAX_NOTES_LENGTH))}
              placeholder="e.g., Correction dose after snack"
              maxLength={MAX_NOTES_LENGTH}
              disabled={saving}
              className="h-10 rounded-xl text-xs bg-background"
            />
          </div>

          {errorMsg && (
            <p className="text-xs font-medium text-destructive" role="alert">
              {errorMsg}
            </p>
          )}

          {/* 5. Save & 6. Cancel buttons */}
          <div className="flex gap-2.5 pt-1">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={saving}
              className="flex-1 h-11 rounded-xl text-xs font-semibold bg-muted/60 hover:bg-muted border border-border/70 text-muted-foreground hover:text-foreground transition-colors"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={!isValid || saving}
              className="flex-1 h-11 rounded-xl text-xs font-bold gradient-primary text-primary-foreground shadow-sm"
            >
              {saving ? (
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Saving...
                </span>
              ) : editingDose ? (
                "Update Dose"
              ) : (
                "Save Extra Dose"
              )}
            </Button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}
