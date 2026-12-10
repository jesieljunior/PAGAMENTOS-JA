import { createClient } from "@supabase/supabase-js";
import type { Database } from "./types";

import { resolveSupabasePublicConfig } from "./config";

export function criarSupabaseClientComAuth(authHeader: string) {
  const rawUrl = process.env["SUPABASE_URL"] || process.env["VITE_SUPABASE_URL"];
  const rawKey =
    process.env["SUPABASE_PUBLISHABLE_KEY"] || process.env["VITE_SUPABASE_PUBLISHABLE_KEY"];
  const { url, publishableKey: apiKey } = resolveSupabasePublicConfig(rawUrl, rawKey, {
    env: process.env,
  });

  return createClient<Database>(url, apiKey, {
    global: {
      headers: {
        Authorization: authHeader.startsWith("Bearer ") ? authHeader : `Bearer ${authHeader}`,
        apikey: apiKey,
      },
    },
    auth: {
      storage: undefined,
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
