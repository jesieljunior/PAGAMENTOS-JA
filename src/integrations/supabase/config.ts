const RETIRED_SUPABASE_PROJECT_REFS = ["rutmjtmirwcyoroyjqdy"] as const;

export const DEFAULT_SUPABASE_URL = "https://vqkpirqipvigyqxdanau.supabase.co";
export const DEFAULT_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_kSrIm2-vOW0quRfq-3KMRQ_s7sBRze9";

export function cleanEnvValue(value?: string | null): string {
  return (value ?? "").trim().replace(/^["']|["']$/g, "");
}

export function isRetiredSupabaseUrl(value?: string | null): boolean {
  const clean = cleanEnvValue(value).toLowerCase();
  if (!clean) return false;
  return RETIRED_SUPABASE_PROJECT_REFS.some((ref) => clean.includes(ref));
}

export function isPlaceholderSupabaseValue(value?: string | null): boolean {
  const clean = cleanEnvValue(value);
  if (!clean) return true;
  return (
    clean.includes("your-project") ||
    clean.includes("...") ||
    clean === "your-anon-key" ||
    isRetiredSupabaseUrl(clean)
  );
}

export function isJwtForRetiredProject(token?: string | null): boolean {
  const clean = cleanEnvValue(token);
  const parts = clean.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !payload) return false;
  try {
    const json =
      typeof Buffer !== "undefined"
        ? Buffer.from(payload, "base64url").toString("utf8")
        : atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(json) as { ref?: unknown };
    return (
      typeof claims.ref === "string" &&
      (RETIRED_SUPABASE_PROJECT_REFS as readonly string[]).includes(claims.ref)
    );
  } catch {
    return false;
  }
}

export function resolveSupabasePublicConfig(
  rawUrl?: string | null,
  rawKey?: string | null,
): { url: string; publishableKey: string; usedFallback: boolean } {
  const cleanUrl = cleanEnvValue(rawUrl);
  const cleanKey = cleanEnvValue(rawKey);

  // If the runtime environment still points to a retired/deleted project,
  // both URL and paired publishable key must fall back together.
  if (isRetiredSupabaseUrl(cleanUrl)) {
    return {
      url: DEFAULT_SUPABASE_URL,
      publishableKey: DEFAULT_SUPABASE_PUBLISHABLE_KEY,
      usedFallback: true,
    };
  }

  const url = !isPlaceholderSupabaseValue(cleanUrl) ? cleanUrl : DEFAULT_SUPABASE_URL;
  const keyInvalid = isPlaceholderSupabaseValue(cleanKey) || isJwtForRetiredProject(cleanKey);
  const publishableKey = !keyInvalid ? cleanKey : DEFAULT_SUPABASE_PUBLISHABLE_KEY;

  return {
    url,
    publishableKey,
    usedFallback:
      url === DEFAULT_SUPABASE_URL && cleanUrl !== "" && cleanUrl !== DEFAULT_SUPABASE_URL,
  };
}
