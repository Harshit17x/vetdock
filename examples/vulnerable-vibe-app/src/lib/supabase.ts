// Synthetic VetDock test fixture — intentionally insecure client-side service role usage.

export interface SupabaseLikeClient {
  url: string;
  key: string;
}

function createClient(url: string, key: string): SupabaseLikeClient {
  return { url, key };
}

const supabaseUrl =
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? "https://synthetic-canary.supabase.co";

// Intentionally client-exposed service role key + synthetic fallback string for scanner testing.
const serviceRoleKey =
  process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE ??
  "vetdock_test_secret_9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c";

export const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);
