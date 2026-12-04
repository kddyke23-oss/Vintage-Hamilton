-- Budget Tracker: allow multiple receipts per ledger entry.
-- Run in the Supabase SQL Editor BEFORE deploying the matching front-end change.
-- Safe to run more than once.

-- List of receipts for an entry: [{"url": "...", "filename": "..."}, ...]
ALTER TABLE budget_entries
  ADD COLUMN IF NOT EXISTS receipts jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Carry existing single receipts over into the new list.
UPDATE budget_entries
SET receipts = jsonb_build_array(
      jsonb_build_object('url', receipt_url, 'filename', COALESCE(receipt_filename, 'Receipt'))
    )
WHERE receipt_url IS NOT NULL
  AND receipts = '[]'::jsonb;

-- receipt_url / receipt_filename are kept (mirroring the first receipt) so
-- nothing that still reads them breaks.
