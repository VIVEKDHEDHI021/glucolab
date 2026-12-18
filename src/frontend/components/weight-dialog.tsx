import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { format } from "date-fns";
import { toast } from "sonner";
import { getUserFriendlyError, getSuccessMessage, logDiagnostic } from "@/frontend/lib/user-messages";
import { supabase } from "@/db/client";
import { healthService } from "@/backend/services/healthService";
import { useAuth } from "@/frontend/lib/auth-context";
import { Button } from "@/frontend/components/ui/button";
import { Input } from "@/frontend/components/ui/input";
import { Label } from "@/frontend/components/ui/label";
import { Textarea } from "@/frontend/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/frontend/components/ui/dialog";
import { type WeightEntry } from "@/frontend/lib/types";

const schema = z.object({
  entry_date: z
    .string()
    .min(1)
    .refine((val) => {
      return val <= format(new Date(), "yyyy-MM-dd");
    }, "Future dates are not allowed"),
  weight_kg: z.coerce.number().min(20).max(400),
  notes: z.string().max(500).optional(),
});
type FormData = z.output<typeof schema>;
type FormInput = z.input<typeof schema>;

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  entry?: WeightEntry | null;
  onSaved?: () => void;
}

export function WeightDialog({
  open,
  onOpenChange,
  entry,
  onSaved,
}: Props) {
  const { user } = useAuth();
  const [saving, setSaving] = useState(false);

  const form = useForm<FormInput, unknown, FormData>({
    resolver: zodResolver(schema),
    values: {
      entry_date: entry?.entry_date ?? format(new Date(), "yyyy-MM-dd"),
      weight_kg: entry?.weight_kg ?? ("" as unknown as number),
      notes: entry?.notes ?? "",
    },
  });

  const onSubmit = async (data: FormData) => {
    if (!user) return;
    setSaving(true);
    try {
      const payload = {
        ...(entry ? { id: entry.id } : {}),
        user_id: user.id,
        entry_date: data.entry_date,
        weight_kg: data.weight_kg,
        notes: data.notes || null,
      };

      const { error } = await supabase.from("weight_entries").upsert(
        payload,
        { onConflict: "user_id,entry_date" },
      );
      if (error) throw error;

      // Invalidate server Redis cache
      healthService.invalidateServerCache("weight");
      window.dispatchEvent(new Event("health-data-updated"));

      const isUpdate = Boolean(entry);
      toast.success(getSuccessMessage(isUpdate ? "weight_updated" : "weight_saved"));

      onOpenChange(false);
      onSaved?.();
    } catch (e) {
      logDiagnostic("weight-dialog", e);
      toast.error(getUserFriendlyError(e, "weight"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-xl">
            {entry ? "Edit Weight Entry" : "Log Weight"}
          </DialogTitle>
        </DialogHeader>
        <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="entry_date">Date</Label>
            <Input
              id="entry_date"
              type="date"
              max={format(new Date(), "yyyy-MM-dd")}
              {...form.register("entry_date")}
            />
            {form.formState.errors.entry_date && (
              <p className="text-xs text-destructive">{form.formState.errors.entry_date.message}</p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="weight_kg">Weight (kg)</Label>
            <Input
              id="weight_kg"
              type="number"
              inputMode="decimal"
              step="0.1"
              {...form.register("weight_kg")}
            />
            {form.formState.errors.weight_kg && (
              <p className="text-xs text-destructive">{form.formState.errors.weight_kg.message}</p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="notes">Notes</Label>
            <Textarea id="notes" rows={2} placeholder="Optional notes" {...form.register("notes")} />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="rounded-xl border border-border/70 bg-muted/60 hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
            >
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
