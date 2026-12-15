-- DUTSTAR preview: internal savings goals and investment allocations.
CREATE TABLE IF NOT EXISTS public.finance_accounts (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  account_type text NOT NULL CHECK (account_type IN ('savings','investment')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  currency text NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
  target_cents bigint CHECK (target_cents IS NULL OR target_cents > 0),
  target_date date,
  balance_cents bigint NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS finance_accounts_user_idx ON public.finance_accounts(user_id, status, created_at DESC);
CREATE TABLE IF NOT EXISTS public.finance_entries (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  account_id bigint NOT NULL REFERENCES public.finance_accounts(id) ON DELETE RESTRICT,
  wallet_id bigint NOT NULL REFERENCES public.wallets(id) ON DELETE RESTRICT,
  reference text NOT NULL UNIQUE,
  entry_type text NOT NULL CHECK (entry_type IN ('contribution','withdrawal')),
  currency text NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  description text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{"channel":"dutstar_internal_ledger","external_settlement":false}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS finance_entries_user_created_idx ON public.finance_entries(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS finance_entries_account_created_idx ON public.finance_entries(account_id, created_at DESC);
ALTER TABLE public.finance_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_entries ENABLE ROW LEVEL SECURITY;
