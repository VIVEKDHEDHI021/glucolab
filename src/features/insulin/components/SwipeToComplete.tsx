import React, { useRef, useEffect, useState, useCallback } from "react";
import { Capacitor } from "@capacitor/core";
import { Haptics, ImpactStyle } from "@capacitor/haptics";
import { Check, ChevronLeft, Undo2 } from "lucide-react";
import { cn } from "@/frontend/lib/utils";

export interface SwipeToCompleteProps {
  status: "pending" | "taken";
  onComplete: () => void | Promise<void>;
  onUndo?: () => void | Promise<void>;
  showUndo?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  children: React.ReactNode;
  completedTrailing?: React.ReactNode;
  pendingTrailing?: React.ReactNode;
  className?: string;
}

const GESTURE_LOCK_PX = 6;
const MIN_TRIGGER_DISTANCE_PX = 46;
const VELOCITY_FLICK_MIN_DISTANCE_PX = 28;
const VELOCITY_FLICK_THRESHOLD = 0.32; // px/ms

/**
 * Native-feeling horizontal swipe card with bidirectional gesture support:
 * 1. Pending -> Swipe Left to mark as taken.
 * 2. Taken -> Swipe Right to UNDO back to pending.
 *
 * Uses direct DOM transforms during active drags to ensure smooth 60fps interaction on Android WebView.
 */
export function SwipeToComplete({
  status,
  onComplete,
  onUndo,
  showUndo = true,
  disabled = false,
  ariaLabel,
  children,
  completedTrailing,
  pendingTrailing,
  className,
}: SwipeToCompleteProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLButtonElement>(null);
  const greenOverlayRef = useRef<HTMLDivElement>(null);
  const undoOverlayRef = useRef<HTMLDivElement>(null);
  const hintLabelRef = useRef<HTMLSpanElement>(null);
  const undoHintLabelRef = useRef<HTMLSpanElement>(null);

  const [justCompleted, setJustCompleted] = useState(false);
  const prevStatusRef = useRef(status);

  // Gesture state stored in ref for 60fps performance without React re-render overhead
  const gestureRef = useRef<{
    active: boolean;
    mode: "touch" | "mouse" | null;
    axisLocked: "horizontal" | "vertical" | null;
    startX: number;
    startY: number;
    startTime: number;
    currentDx: number;
    maxTravel: number;
    threshold: number;
    hapticFired: boolean;
    lastTouchTime: number;
  }>({
    active: false,
    mode: null,
    axisLocked: null,
    startX: 0,
    startY: 0,
    startTime: 0,
    currentDx: 0,
    maxTravel: 140,
    threshold: MIN_TRIGGER_DISTANCE_PX,
    hapticFired: false,
    lastTouchTime: 0,
  });

  useEffect(() => {
    if (prevStatusRef.current === "pending" && status === "taken") {
      setJustCompleted(true);
      const timer = setTimeout(() => setJustCompleted(false), 380);
      return () => clearTimeout(timer);
    }
    prevStatusRef.current = status;
  }, [status]);

  const applyDragVisuals = useCallback(
    (dx: number, threshold: number, immediate: boolean) => {
      const handle = handleRef.current;
      const content = contentRef.current;
      const greenOverlay = greenOverlayRef.current;
      const undoOverlay = undoOverlayRef.current;
      const hint = hintLabelRef.current;
      const undoHint = undoHintLabelRef.current;

      const ease = immediate ? "none" : "transform 240ms cubic-bezier(0.2, 0.9, 0.3, 1), opacity 240ms ease-out";

      if (status === "pending") {
        // Dragging left (negative dx) to mark taken
        const progress = Math.max(0, Math.min(1, Math.abs(dx) / Math.max(1, threshold)));

        if (handle) {
          handle.style.transition = ease;
          handle.style.transform = `translate3d(${dx}px, 0, 0)`;
        }
        if (content) {
          content.style.transition = ease;
          content.style.transform = `translate3d(${dx * 0.2}px, 0, 0)`;
        }
        if (greenOverlay) {
          greenOverlay.style.transition = ease;
          greenOverlay.style.opacity = String(progress * 0.95);
        }
        if (hint) {
          hint.textContent = progress >= 1 ? "Release to mark" : "Swipe to mark";
        }
      } else {
        // Dragging right (positive dx) to UNDO
        const progress = Math.max(0, Math.min(1, dx / Math.max(1, threshold)));

        if (content) {
          content.style.transition = ease;
          content.style.transform = `translate3d(${dx}px, 0, 0)`;
        }
        if (undoOverlay) {
          undoOverlay.style.transition = ease;
          undoOverlay.style.opacity = String(progress * 0.95);
        }
        if (undoHint) {
          undoHint.textContent = progress >= 1 ? "Release to undo" : "Swipe right to undo";
        }
      }
    },
    [status]
  );

  const resetVisuals = useCallback(() => {
    applyDragVisuals(0, gestureRef.current.threshold, false);
  }, [applyDragVisuals]);

  // Reset visuals whenever status transitions
  useEffect(() => {
    resetVisuals();
  }, [status, resetVisuals]);

  const triggerComplete = useCallback(() => {
    if (disabled || status === "taken") return;
    if (Capacitor.isNativePlatform()) {
      Haptics.impact({ style: ImpactStyle.Medium }).catch(() => {});
    }
    applyDragVisuals(0, gestureRef.current.threshold, true);
    onComplete();
  }, [disabled, status, applyDragVisuals, onComplete]);

  const triggerUndo = useCallback(() => {
    if (disabled || status !== "taken" || !onUndo) return;
    if (Capacitor.isNativePlatform()) {
      Haptics.impact({ style: ImpactStyle.Medium }).catch(() => {});
    }
    applyDragVisuals(0, gestureRef.current.threshold, true);
    onUndo();
  }, [disabled, status, onUndo, applyDragVisuals]);

  const beginGesture = useCallback(
    (clientX: number, clientY: number, mode: "touch" | "mouse") => {
      if (disabled) return;
      if (status === "taken" && !onUndo) return;

      const containerWidth = containerRef.current?.getBoundingClientRect().width || 320;
      const maxTravel = Math.max(80, Math.min(180, containerWidth * 0.45));
      const threshold = MIN_TRIGGER_DISTANCE_PX;

      gestureRef.current.active = true;
      gestureRef.current.mode = mode;
      gestureRef.current.axisLocked = null;
      gestureRef.current.startX = clientX;
      gestureRef.current.startY = clientY;
      gestureRef.current.startTime = performance.now();
      gestureRef.current.currentDx = 0;
      gestureRef.current.maxTravel = maxTravel;
      gestureRef.current.threshold = threshold;
      gestureRef.current.hapticFired = false;
    },
    [disabled, status, onUndo]
  );

  const moveGesture = useCallback(
    (clientX: number, clientY: number): boolean => {
      const g = gestureRef.current;
      if (!g.active) return false;

      const rawDx = clientX - g.startX;
      const rawDy = clientY - g.startY;

      if (!g.axisLocked) {
        const absX = Math.abs(rawDx);
        const absY = Math.abs(rawDy);
        if (absX < GESTURE_LOCK_PX && absY < GESTURE_LOCK_PX) {
          return false;
        }
        // If movement is predominantly vertical, allow normal page scrolling
        if (absY > absX * 1.35) {
          g.axisLocked = "vertical";
          g.active = false;
          resetVisuals();
          return false;
        }
        g.axisLocked = "horizontal";
      }

      if (g.axisLocked === "horizontal") {
        let clampedDx = 0;
        if (status === "pending") {
          // Swipe left (negative dx) to complete
          clampedDx = rawDx <= 0 ? Math.max(-g.maxTravel, rawDx) : Math.min(6, rawDx * 0.15);
        } else {
          // Swipe right (positive dx) to undo
          clampedDx = rawDx >= 0 ? Math.min(g.maxTravel, rawDx) : Math.max(-6, rawDx * 0.15);
        }

        g.currentDx = clampedDx;
        applyDragVisuals(clampedDx, g.threshold, true);

        // Haptic feedback tick when crossing trigger threshold
        const isPast =
          status === "pending"
            ? clampedDx <= -g.threshold
            : clampedDx >= g.threshold;

        if (isPast && !g.hapticFired) {
          g.hapticFired = true;
          if (Capacitor.isNativePlatform()) {
            Haptics.impact({ style: ImpactStyle.Light }).catch(() => {});
          }
        } else if (!isPast && g.hapticFired) {
          g.hapticFired = false;
        }

        return true;
      }

      return false;
    },
    [status, applyDragVisuals, resetVisuals]
  );

  const endGesture = useCallback(() => {
    const g = gestureRef.current;
    if (!g.active) return;

    const dx = g.currentDx;
    const elapsed = Math.max(1, performance.now() - g.startTime);
    const velocity = Math.abs(dx) / elapsed;

    g.active = false;
    g.mode = null;
    g.axisLocked = null;
    g.currentDx = 0;

    if (status === "pending") {
      const shouldComplete =
        dx <= -g.threshold ||
        (dx <= -VELOCITY_FLICK_MIN_DISTANCE_PX && velocity >= VELOCITY_FLICK_THRESHOLD);

      if (shouldComplete) {
        triggerComplete();
      } else {
        resetVisuals();
      }
    } else if (status === "taken" && onUndo) {
      const shouldUndo =
        dx >= g.threshold ||
        (dx >= VELOCITY_FLICK_MIN_DISTANCE_PX && velocity >= VELOCITY_FLICK_THRESHOLD);

      if (shouldUndo) {
        triggerUndo();
      } else {
        resetVisuals();
      }
    } else {
      resetVisuals();
    }
  }, [status, onUndo, resetVisuals, triggerComplete, triggerUndo]);

  // Touch listener setup
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-no-swipe='true']")) return;
      gestureRef.current.lastTouchTime = Date.now();
      beginGesture(e.touches[0].clientX, e.touches[0].clientY, "touch");
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!gestureRef.current.active || gestureRef.current.mode !== "touch") return;
      if (e.touches.length !== 1) return;
      const lockedHorizontal = moveGesture(e.touches[0].clientX, e.touches[0].clientY);
      if (lockedHorizontal && e.cancelable) {
        e.preventDefault();
      }
    };

    const onTouchEnd = () => {
      if (gestureRef.current.mode === "touch") {
        endGesture();
      }
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });

    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [beginGesture, moveGesture, endGesture]);

  // Desktop mouse drag support
  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      if (!gestureRef.current.active || gestureRef.current.mode !== "mouse") return;
      moveGesture(e.clientX, e.clientY);
    };

    const onMouseUp = () => {
      if (gestureRef.current.mode === "mouse") {
        endGesture();
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [moveGesture, endGesture]);

  const handleMouseDown = (e: React.MouseEvent) => {
    if (Date.now() - gestureRef.current.lastTouchTime < 500) return;
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("[data-no-swipe='true']")) return;
    beginGesture(e.clientX, e.clientY, "mouse");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (status === "pending" && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      triggerComplete();
    } else if (status === "taken" && onUndo && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      triggerUndo();
    }
  };

  const isTaken = status === "taken";

  return (
    <div
      ref={containerRef}
      onMouseDown={handleMouseDown}
      data-slot-status={status}
      className={cn(
        "relative overflow-hidden rounded-2xl border select-none touch-pan-y transition-colors duration-300 motion-reduce:transition-none cursor-grab active:cursor-grabbing",
        isTaken
          ? "border-emerald-500/35 bg-emerald-500/10 dark:bg-emerald-500/15"
          : "border-primary/20 bg-gradient-to-r from-card via-card to-primary-soft/75 dark:from-card dark:via-card dark:to-primary/15",
        justCompleted && "animate-card-confirm",
        disabled && "opacity-70 pointer-events-none",
        className
      )}
    >
      {/* 1. Dynamic light-green swipe fill overlay (Swipe left to complete) */}
      {!isTaken && (
        <div
          ref={greenOverlayRef}
          aria-hidden="true"
          style={{ opacity: 0 }}
          className="pointer-events-none absolute inset-0 bg-gradient-to-l from-emerald-500/25 via-emerald-500/15 to-transparent"
        />
      )}

      {/* 2. Dynamic amber swipe-to-undo overlay (Swipe right to undo) */}
      {isTaken && (
        <div
          ref={undoOverlayRef}
          aria-hidden="true"
          style={{ opacity: 0 }}
          className="pointer-events-none absolute inset-0 bg-gradient-to-r from-amber-500/25 via-amber-500/15 to-transparent flex items-center px-4 gap-2 z-0"
        >
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-500 text-white shadow-xs">
            <Undo2 className="h-4 w-4" />
          </div>
          <span
            ref={undoHintLabelRef}
            className="text-xs font-bold text-amber-700 dark:text-amber-300 tracking-wide"
          >
            Swipe right to undo
          </span>
        </div>
      )}

      {/* Card Content Row */}
      <div
        ref={contentRef}
        className="relative z-10 flex items-center justify-between gap-3 p-3 px-3.5 sm:p-3.5 sm:px-4"
      >
        {/* Left: Dose & Slot info */}
        <div className="min-w-0 flex-1">{children}</div>

        {/* Right: Swipe control (pending) or Taken badge + Undo button (completed) */}
        {isTaken ? (
          <div className="flex items-center gap-1.5 shrink-0" data-no-swipe="true">
            {completedTrailing}
            {showUndo && onUndo && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onUndo();
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-border/80 bg-card/90 px-2.5 py-1 text-xs font-bold text-foreground shadow-xs hover:bg-muted active:scale-95 transition-all"
                aria-label="Undo mark taken"
                title="Tap or swipe right to undo"
              >
                <Undo2 className="h-3.5 w-3.5 text-muted-foreground" />
                <span>Undo</span>
              </button>
            )}
            <div className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500/15 border border-emerald-500/30 px-2.5 py-1 text-emerald-700 dark:text-emerald-300">
              <span
                className={cn(
                  "flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-white",
                  justCompleted && "animate-check-pop"
                )}
              >
                <Check className="h-2.5 w-2.5" strokeWidth={3} />
              </span>
              <span className="text-xs font-bold tracking-wide">Taken</span>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 shrink-0">
            {pendingTrailing}
            <div className="flex items-center gap-2">
              <span
                ref={hintLabelRef}
                className="hidden xs:inline-block sm:inline-block text-xs font-semibold text-primary/85 whitespace-nowrap"
              >
                Swipe to mark
              </span>
              <button
                ref={handleRef}
                type="button"
                aria-label={ariaLabel}
                onKeyDown={handleKeyDown}
                onClick={() => {
                  // Nudge animation on tap
                  applyDragVisuals(-16, gestureRef.current.threshold, false);
                  setTimeout(() => resetVisuals(), 200);
                }}
                className="flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-xl gradient-primary text-primary-foreground shadow-soft shrink-0 active:scale-95 transition-transform"
              >
                <ChevronLeft className="h-4 w-4 animate-swipe-arrow" strokeWidth={2.75} />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
