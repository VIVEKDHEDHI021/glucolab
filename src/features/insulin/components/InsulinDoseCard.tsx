import React from "react";
import {
  Sunrise,
  Utensils,
  Sunset,
  Moon,
  Syringe,
  Clock,
  Pencil,
  Trash2,
  Plus,
} from "lucide-react";
import { cn } from "@/frontend/lib/utils";
import { SwipeToComplete } from "./SwipeToComplete";
import type { RegularDoseSlotKey } from "../types/insulin.types";

export interface InsulinDoseCardProps {
  variant: "regular" | "extra";
  slotKey?: RegularDoseSlotKey;
  title: string;
  displayTime: string;
  units: number | null;
  note?: string | null;
  status: "pending" | "taken";
  showUndo?: boolean;
  isSyncPending?: boolean;
  disabled?: boolean;
  onComplete: () => void | Promise<void>;
  onUndo?: () => void | Promise<void>;
  onConfirmUnits?: () => void;
  onEditExtra?: () => void;
  onDeleteExtra?: () => void;
}

function getSlotIcon(variant: "regular" | "extra", slotKey?: RegularDoseSlotKey) {
  if (variant === "extra") return <Syringe className="h-4 w-4" />;
  switch (slotKey) {
    case "breakfast":
      return <Sunrise className="h-4 w-4" />;
    case "lunch":
      return <Utensils className="h-4 w-4" />;
    case "dinner":
      return <Sunset className="h-4 w-4" />;
    case "bedtime":
      return <Moon className="h-4 w-4" />;
    default:
      return <Syringe className="h-4 w-4" />;
  }
}

export const InsulinDoseCard = React.memo(function InsulinDoseCard({
  variant,
  slotKey,
  title,
  displayTime,
  units,
  note,
  status,
  showUndo = false,
  isSyncPending = false,
  disabled = false,
  onComplete,
  onUndo,
  onConfirmUnits,
  onEditExtra,
  onDeleteExtra,
}: InsulinDoseCardProps) {
  const isTaken = status === "taken";
  const hasRecordedUnits = units !== null && units !== undefined && Number(units) > 0;

  return (
    <SwipeToComplete
      status={status}
      onComplete={onComplete}
      onUndo={onUndo}
      showUndo={variant === "extra" ? false : showUndo}
      disabled={disabled}
      ariaLabel={`Swipe left to mark ${title} (${displayTime}) as taken`}
      pendingTrailing={
        variant === "extra" ? (
          <div className="flex items-center gap-1 shrink-0" data-no-swipe="true">
            {onEditExtra && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onEditExtra();
                }}
                aria-label={`Edit ${title}`}
                title="Edit extra dose"
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-primary transition-colors"
              >
                <Pencil className="h-3 w-3" />
              </button>
            )}
            {onDeleteExtra && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteExtra();
                }}
                aria-label={`Delete ${title}`}
                title="Delete extra dose"
                className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            )}
          </div>
        ) : undefined
      }
      completedTrailing={
        <div className="flex items-center gap-1 shrink-0" data-no-swipe="true">
          {variant === "regular" && !hasRecordedUnits && onConfirmUnits && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onConfirmUnits();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-bold text-primary hover:bg-primary/15 active:scale-95 transition-all"
              title="Record actual administered insulin units"
            >
              <Plus className="h-2.5 w-2.5" />
              <span>Log units</span>
            </button>
          )}
          {variant === "extra" && (
            <div className="flex items-center gap-1 shrink-0">
              {onEditExtra && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onEditExtra();
                  }}
                  aria-label={`Edit ${title}`}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-primary transition-colors"
                >
                  <Pencil className="h-3 w-3" />
                </button>
              )}
              {onDeleteExtra && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteExtra();
                  }}
                  aria-label={`Delete ${title}`}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              )}
            </div>
          )}
        </div>
      }
    >
      <div className="flex items-center gap-3 min-w-0 flex-1">
        {/* Meal / Slot Icon */}
        <div
          className={cn(
            "flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl transition-colors duration-300",
            isTaken
              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
              : "bg-primary-soft text-primary"
          )}
        >
          {getSlotIcon(variant, slotKey)}
        </div>

        {/* Slot Details */}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-display text-sm sm:text-base font-bold text-foreground shrink-0">
              {title}
            </span>
            {hasRecordedUnits && (
              <span
                className={cn(
                  "inline-flex items-center rounded-lg px-2 py-0.5 text-xs font-bold leading-tight shrink-0",
                  isTaken
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-primary/10 text-primary"
                )}
              >
                {units} {units === 1 ? "u" : "units"}
              </span>
            )}
            {isSyncPending && (
              <span className="text-[9px] font-semibold text-amber-600 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded-full shrink-0">
                Offline
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 text-xs text-muted-foreground leading-none mt-1">
            <span className="inline-flex items-center gap-1 font-medium shrink-0">
              <Clock className="h-3 w-3 shrink-0" />
              {displayTime}
            </span>
            {note && (
              <span className="truncate italic text-muted-foreground/80">
                · {note}
              </span>
            )}
          </div>
        </div>
      </div>
    </SwipeToComplete>
  );
});
