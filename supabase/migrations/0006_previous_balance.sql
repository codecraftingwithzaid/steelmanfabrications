-- =====================================================================
-- Steelman Billing — previous (carried-forward) balance on a document
-- ---------------------------------------------------------------------
-- Optional document-level figure for an amount the customer already owed
-- from earlier bills. It is a presentation/settlement figure only (like
-- advance_amount) — it does NOT affect the server-authoritative subtotal /
-- gst_amount / grand_total. The displayed balance due is derived as:
--     balance_due = grand_total + previous_balance - advance_amount
--
-- Backward-compatible: existing rows default to 0, so nothing changes for
-- documents created before this migration.
-- =====================================================================

alter table public.documents
  add column if not exists previous_balance numeric(14,2) not null default 0;

-- Refresh PostgREST's schema cache so the new column is usable immediately.
notify pgrst, 'reload schema';
