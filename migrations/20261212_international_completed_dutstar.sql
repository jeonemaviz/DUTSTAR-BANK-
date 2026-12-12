ALTER TABLE public.international_transfer_requests
  ALTER COLUMN status SET DEFAULT 'completed';

ALTER TABLE public.international_transfer_requests
  DROP CONSTRAINT IF EXISTS international_transfer_requests_status_check;

ALTER TABLE public.international_transfer_requests
  ADD CONSTRAINT international_transfer_requests_status_check
  CHECK (status IN ('completed','pending_review','quoted','approved','rejected','cancelled'));

COMMENT ON COLUMN public.international_transfer_requests.status IS
  'DUTSTAR workflow status. completed means recorded as completed in DUTSTAR only; it does not represent external bank settlement.';
