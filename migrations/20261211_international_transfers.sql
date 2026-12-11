CREATE TABLE IF NOT EXISTS public.international_transfer_requests (
  id bigserial PRIMARY KEY,
  reference text NOT NULL UNIQUE,
  user_id bigint NOT NULL REFERENCES public.users(id),
  source_currency text NOT NULL CHECK (source_currency IN ('USD','EUR','GBP')),
  source_amount_cents bigint NOT NULL CHECK (source_amount_cents > 0),
  destination_currency text NOT NULL CHECK (destination_currency IN ('USD','EUR','GBP')),
  beneficiary_name text NOT NULL,
  beneficiary_country text NOT NULL,
  beneficiary_bank text NOT NULL,
  beneficiary_account text NOT NULL,
  swift_bic text NOT NULL,
  iban text,
  purpose text NOT NULL,
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','quoted','approved','rejected','cancelled')),
  quoted_rate numeric(20,10),
  fee_cents bigint,
  recipient_amount_cents bigint,
  admin_note text,
  reviewed_by bigint REFERENCES public.users(id),
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS international_transfer_requests_user_created_idx ON public.international_transfer_requests(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS international_transfer_requests_status_created_idx ON public.international_transfer_requests(status,created_at DESC);
ALTER TABLE public.international_transfer_requests ENABLE ROW LEVEL SECURITY;
