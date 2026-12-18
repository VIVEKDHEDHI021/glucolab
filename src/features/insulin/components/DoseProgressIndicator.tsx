import React from "react";
import { cn } from "@/frontend/lib/utils";

interface DoseProgressIndicatorProps {
  completed: number;
  total: number;
  size?: number;
  strokeWidth?: number;
  className?: string;
}

/**
 * Circular SVG progress indicator displaying daily regular slot completion (e.g. 3/4).
 */
export const DoseProgressIndicator = React.memo(function DoseProgressIndicator({
  completed,
  total,
  size = 46,
  strokeWidth = 4,
  className,
}: DoseProgressIndicatorProps) {
  const safeTotal = Math.max(1, total);
  const clampedCompleted = Math.max(0, Math.min(safeTotal, completed));
  const ratio = clampedCompleted / safeTotal;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - ratio);
  const isAllComplete = clampedCompleted >= safeTotal;

  return (
    <div
      className={cn("relative inline-flex items-center justify-center shrink-0", className)}
      style={{ width: size, height: size }}
      role="progressbar"
      aria-valuenow={clampedCompleted}
      aria-valuemin={0}
      aria-valuemax={safeTotal}
      aria-label={`${clampedCompleted} of ${safeTotal} regular insulin doses taken`}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          className="text-muted/70"
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          className={cn(
            "transition-[stroke-dashoffset,color] duration-500 ease-out motion-reduce:transition-none",
            isAllComplete ? "text-emerald-500" : "text-primary"
          )}
        />
      </svg>
      <span
        className={cn(
          "absolute font-display text-xs font-extrabold tracking-tight transition-colors duration-300",
          isAllComplete ? "text-emerald-600 dark:text-emerald-400" : "text-foreground"
        )}
      >
        {clampedCompleted}/{safeTotal}
      </span>
    </div>
  );
});
