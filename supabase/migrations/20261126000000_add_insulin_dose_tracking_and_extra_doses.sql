-- Migration: 20261126000000_add_insulin_dose_tracking_and_extra_doses.sql
-- Description:
--   1. public.insulin_slot_status: Tracks per-slot completion status ('pending' | 'taken')
--      independently from administered insulin unit amounts in public.insulin_entries.
--   2. public.insulin_extra_doses: Supports multiple independent extra insulin doses per date
--      with time, units, notes, and independent swipe-to-complete status.

-- 1. Regular slot completion status table
CREATE TABLE IF NOT EXISTS public.insulin_slot_status (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  entry_date DATE NOT NULL,
  slot_key TEXT NOT NULL CHECK (slot_key IN ('breakfast', 'lunch', 'dinner', 'bedtime')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'taken')),
  taken_at TIMESTAMPTZ,
  schedule_id UUID REFERENCES public.insulin_entries(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_insulin_slot_status_user_date_slot UNIQUE (user_id, entry_date, slot_key)
);

CREATE INDEX IF NOT EXISTS idx_insulin_slot_status_user_date
  ON public.insulin_slot_status(user_id, entry_date DESC);

ALTER TABLE public.insulin_slot_status ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.insulin_slot_status FROM anon;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'insulin_slot_status' AND policyname = 'Users select own insulin slot status') THEN
    CREATE POLICY "Users select own insulin slot status" ON public.insulin_slot_status
      FOR SELECT TO authenticated USING (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'insulin_slot_status' AND policyname = 'Users insert own insulin slot status') THEN
    CREATE POLICY "Users insert own insulin slot status" ON public.insulin_slot_status
      FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'insulin_slot_status' AND policyname = 'Users update own insulin slot status') THEN
    CREATE POLICY "Users update own insulin slot status" ON public.insulin_slot_status
      FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'insulin_slot_status' AND policyname = 'Users delete own insulin slot status') THEN
    CREATE POLICY "Users delete own insulin slot status" ON public.insulin_slot_status
      FOR DELETE TO authenticated USING (auth.uid() = user_id);
  END IF;
END $$;

DROP TRIGGER IF EXISTS trg_insulin_slot_status_updated ON public.insulin_slot_status;
CREATE TRIGGER trg_insulin_slot_status_updated
  BEFORE UPDATE ON public.insulin_slot_status
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- 2. Independent extra insulin doses table
CREATE TABLE IF NOT EXISTS public.insulin_extra_doses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  entry_date DATE NOT NULL,
  dose_time TEXT NOT NULL CHECK (dose_time ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  units NUMERIC(5,2) NOT NULL CHECK (units > 0 AND units <= 200),
  notes TEXT CHECK (notes IS NULL OR char_length(notes) <= 500),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'taken')),
  taken_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_insulin_extra_doses_user_date
  ON public.insulin_extra_doses(user_id, entry_date DESC, dose_time ASC);

ALTER TABLE public.insulin_extra_doses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.insulin_extra_doses FROM anon;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'insulin_extra_doses' AND policyname = 'Users select own extra insulin doses') THEN
    CREATE POLICY "Users select own extra insulin doses" ON public.insulin_extra_doses
      FOR SELECT TO authenticated USING (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'insulin_extra_doses' AND policyname = 'Users insert own extra insulin doses') THEN
    CREATE POLICY "Users insert own extra insulin doses" ON public.insulin_extra_doses
      FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'insulin_extra_doses' AND policyname = 'Users update own extra insulin doses') THEN
    CREATE POLICY "Users update own extra insulin doses" ON public.insulin_extra_doses
      FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'insulin_extra_doses' AND policyname = 'Users delete own extra insulin doses') THEN
    CREATE POLICY "Users delete own extra insulin doses" ON public.insulin_extra_doses
      FOR DELETE TO authenticated USING (auth.uid() = user_id);
  END IF;
END $$;

DROP TRIGGER IF EXISTS trg_insulin_extra_doses_updated ON public.insulin_extra_doses;
CREATE TRIGGER trg_insulin_extra_doses_updated
  BEFORE UPDATE ON public.insulin_extra_doses
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- 3. Future-date protection consistent with insulin_entries (UTC + 1 day timezone tolerance)
CREATE OR REPLACE FUNCTION public.check_insulin_tracking_future_date()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.entry_date > (CURRENT_DATE + 1) THEN
    RAISE EXCEPTION 'Future dates are not allowed for insulin tracking.'
      USING ERRCODE = '23501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_insulin_slot_status_check_future ON public.insulin_slot_status;
CREATE TRIGGER trg_insulin_slot_status_check_future
  BEFORE INSERT OR UPDATE ON public.insulin_slot_status
  FOR EACH ROW EXECUTE FUNCTION public.check_insulin_tracking_future_date();

DROP TRIGGER IF EXISTS trg_insulin_extra_doses_check_future ON public.insulin_extra_doses;
CREATE TRIGGER trg_insulin_extra_doses_check_future
  BEFORE INSERT OR UPDATE ON public.insulin_extra_doses
  FOR EACH ROW EXECUTE FUNCTION public.check_insulin_tracking_future_date();
