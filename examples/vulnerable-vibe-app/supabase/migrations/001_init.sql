-- Synthetic VetDock test fixture — intentional Supabase RLS misconfigurations.

-- Flaw 1: Table created in public schema without ENABLE ROW LEVEL SECURITY.
CREATE TABLE IF NOT EXISTS public.invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_email text NOT NULL,
  amount_cents integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Flaw 2: RLS enabled, but overly permissive policy grants full access to anon role.
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL,
  role text NOT NULL DEFAULT 'member',
  billing_notes text
);

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

CREATE POLICY "allow_anon_all_profiles"
  ON public.profiles
  FOR ALL
  TO anon
  USING (true)
  WITH CHECK (true);
