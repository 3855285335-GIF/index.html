-- Isolated, additive, reversible migration for strict backend Moments publish idempotency.
-- Status: NOT executed against production Supabase. Review & approve before running.

ALTER TABLE public.moments
  ADD COLUMN IF NOT EXISTS client_op_id text;

CREATE UNIQUE INDEX IF NOT EXISTS moments_author_client_op_id_uidx
  ON public.moments (author_acc, client_op_id)
  WHERE client_op_id IS NOT NULL;

-- Rollback (if ever needed):
-- DROP INDEX IF EXISTS public.moments_author_client_op_id_uidx;
-- ALTER TABLE public.moments DROP COLUMN IF EXISTS client_op_id;
