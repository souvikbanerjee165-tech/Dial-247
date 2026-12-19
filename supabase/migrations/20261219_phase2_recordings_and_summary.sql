-- Phase 2: Add post-call AI action items, IST callback slot, and recording URL to cti_call_logs

ALTER TABLE cti_call_logs
  ADD COLUMN IF NOT EXISTS next_action TEXT,
  ADD COLUMN IF NOT EXISTS callback_time_ist TEXT,
  ADD COLUMN IF NOT EXISTS recording_url TEXT;
