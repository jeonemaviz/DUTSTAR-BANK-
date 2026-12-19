-- DUTSTAR monthly budget tracker and internal loan application workflow.
-- Additive schema; no existing customer, wallet or transaction records are changed.
CREATE TABLE IF NOT EXISTS public.customer_budgets (
 id bigserial PRIMARY KEY,
 user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
 currency text NOT NULL CHECK(currency IN ('USD','EUR','GBP')),
 budget_month date NOT NULL,
 total_limit_cents bigint NOT NULL CHECK(total_limit_cents>0),
 category_limits jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(user_id,currency,budget_month)
);
CREATE INDEX IF NOT EXISTS customer_budgets_user_month_idx ON public.customer_budgets(user_id,budget_month DESC);
CREATE TABLE IF NOT EXISTS public.loan_applications (
 id bigserial PRIMARY KEY,
 reference text NOT NULL UNIQUE,
 user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
 currency text NOT NULL CHECK(currency IN ('USD','EUR','GBP')),
 requested_amount_cents bigint NOT NULL CHECK(requested_amount_cents>0),
 monthly_income_cents bigint NOT NULL DEFAULT 0 CHECK(monthly_income_cents>=0),
 purpose text NOT NULL,
 term_months integer NOT NULL CHECK(term_months BETWEEN 1 AND 60),
 employment_status text NOT NULL,
 notes text NOT NULL DEFAULT '',
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','under_review','approved','declined')),
 review_note text,
 reviewed_by bigint REFERENCES public.users(id),
 reviewed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS loan_applications_user_created_idx ON public.loan_applications(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS loan_applications_status_created_idx ON public.loan_applications(status,created_at DESC);
