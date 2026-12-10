const RETIRED_SUPABASE_PROJECT_REFS = ["rutmjtmirwcyoroyjqdy"] as const;

/**
 * Fallback exclusivo para preview/desenvolvimento local do cliente PÚBLICO (anon/publishable).
 * JAMAIS deve ser utilizado pelo cliente administrativo de servidor (`client.server.ts`)
 * nem em ambientes estritos (`staging` / `production`).
 */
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
  const lower = clean.toLowerCase();
  return (
    lower.includes("your-project") ||
    lower.includes("your-supabase") ||
    lower.includes("...") ||
    lower === "your-anon-key" ||
    lower === "your-service-role-key" ||
    lower === "changeme" ||
    isRetiredSupabaseUrl(clean)
  );
}

export function extractSupabaseProjectRefFromUrl(value?: string | null): string | null {
  const clean = cleanEnvValue(value);
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.toLowerCase();
    const match = /^([a-z0-9-]+)\.supabase\.co$/.exec(host);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function isValidSupabaseUrl(value?: string | null): boolean {
  const clean = cleanEnvValue(value);
  if (!clean || isPlaceholderSupabaseValue(clean) || isRetiredSupabaseUrl(clean)) {
    return false;
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol === "https:") {
      return Boolean(parsed.hostname);
    }
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function extractSupabaseJwtClaims(
  token?: string | null,
): { ref?: string; role?: string } | null {
  const clean = cleanEnvValue(token);
  const parts = clean.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !payload) return null;
  try {
    const json =
      typeof Buffer !== "undefined"
        ? Buffer.from(payload, "base64url").toString("utf8")
        : atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(json) as { ref?: unknown; role?: unknown };
    const result: { ref?: string; role?: string } = {};
    if (typeof claims.ref === "string") result.ref = claims.ref;
    if (typeof claims.role === "string") result.role = claims.role;
    return result;
  } catch {
    return null;
  }
}

export function isJwtForRetiredProject(token?: string | null): boolean {
  const claims = extractSupabaseJwtClaims(token);
  if (!claims?.ref) return false;
  return (RETIRED_SUPABASE_PROJECT_REFS as readonly string[]).includes(claims.ref);
}

export function isSecretSupabaseKey(value?: string | null): boolean {
  const clean = cleanEnvValue(value);
  if (!clean) return false;
  if (clean.startsWith("sb_secret_")) return true;
  const claims = extractSupabaseJwtClaims(clean);
  return claims?.role === "service_role";
}

export function isServiceRoleSupabaseKey(value?: string | null): boolean {
  const clean = cleanEnvValue(value);
  if (!clean || isPlaceholderSupabaseValue(clean) || isJwtForRetiredProject(clean)) {
    return false;
  }
  if (clean.startsWith("sb_secret_")) {
    return clean.length > "sb_secret_".length + 6;
  }
  const claims = extractSupabaseJwtClaims(clean);
  return claims?.role === "service_role";
}

/**
 * Determina se o ambiente exige configuração explícita do Supabase (sem fallback silencioso).
 * Retorna `true` para staging/homologação/produção (`APP_ENV`, `VERCEL_ENV`, `VITE_APP_ENV`,
 * `ENVIRONMENT` ou `NODE_ENV === "production"`).
 */
export function isStrictSupabaseEnv(env?: Record<string, string | undefined>): boolean {
  const source = env ?? (typeof process !== "undefined" ? process.env : undefined);
  if (!source) return false;

  const explicitEnv = cleanEnvValue(
    source["APP_ENV"] ||
      source["VERCEL_ENV"] ||
      source["VITE_APP_ENV"] ||
      source["ENVIRONMENT"] ||
      "",
  ).toLowerCase();

  if (explicitEnv) {
    if (
      explicitEnv === "staging" ||
      explicitEnv === "homologacao" ||
      explicitEnv === "homolog" ||
      explicitEnv === "production" ||
      explicitEnv === "producao" ||
      explicitEnv === "prod"
    ) {
      return true;
    }
    if (
      explicitEnv === "development" ||
      explicitEnv === "dev" ||
      explicitEnv === "preview" ||
      explicitEnv === "local" ||
      explicitEnv === "test"
    ) {
      return false;
    }
  }

  return cleanEnvValue(source["NODE_ENV"]).toLowerCase() === "production";
}

function assertSupabaseUrlAndJwtCoherence(url: string, key: string): void {
  const urlRef = extractSupabaseProjectRefFromUrl(url);
  const claims = extractSupabaseJwtClaims(key);
  if (urlRef && claims?.ref && claims.ref !== urlRef) {
    throw new Error(
      `Inconsistência de configuração do Supabase: a chave JWT pertence ao projeto "${claims.ref}", mas a URL aponta para "${urlRef}". Operação bloqueada.`,
    );
  }
}

export function resolveSupabasePublicConfig(
  rawUrl?: string | null,
  rawKey?: string | null,
  options?: { strict?: boolean; env?: Record<string, string | undefined> },
): { url: string; publishableKey: string; usedFallback: boolean } {
  const cleanUrl = cleanEnvValue(rawUrl);
  const cleanKey = cleanEnvValue(rawKey);
  const strict = options?.strict ?? isStrictSupabaseEnv(options?.env);

  if (isSecretSupabaseKey(cleanKey)) {
    throw new Error(
      "Configuração insegura detectada: chave administrativa (service_role/sb_secret) não pode ser usada como chave pública do Supabase.",
    );
  }

  if (strict) {
    if (isRetiredSupabaseUrl(cleanUrl) || isJwtForRetiredProject(cleanKey)) {
      throw new Error(
        "Configuração do Supabase aponta para projeto aposentado. Configure SUPABASE_URL e SUPABASE_PUBLISHABLE_KEY válidos para o ambiente atual.",
      );
    }
    if (!isValidSupabaseUrl(cleanUrl)) {
      throw new Error(
        "SUPABASE_URL ausente ou inválida para o ambiente atual (fallback silencioso bloqueado em staging/produção).",
      );
    }
    if (isPlaceholderSupabaseValue(cleanKey)) {
      throw new Error(
        "SUPABASE_PUBLISHABLE_KEY ausente ou inválida para o ambiente atual (fallback silencioso bloqueado em staging/produção).",
      );
    }
    assertSupabaseUrlAndJwtCoherence(cleanUrl, cleanKey);
    return {
      url: cleanUrl,
      publishableKey: cleanKey,
      usedFallback: false,
    };
  }

  // Em desenvolvimento/preview local, se a URL apontar para projeto aposentado,
  // URL e chave pareada caem juntas no projeto padrão de preview.
  if (isRetiredSupabaseUrl(cleanUrl)) {
    return {
      url: DEFAULT_SUPABASE_URL,
      publishableKey: DEFAULT_SUPABASE_PUBLISHABLE_KEY,
      usedFallback: true,
    };
  }

  const urlValida = isValidSupabaseUrl(cleanUrl);
  const url = urlValida ? cleanUrl : DEFAULT_SUPABASE_URL;
  const keyInvalid = isPlaceholderSupabaseValue(cleanKey) || isJwtForRetiredProject(cleanKey);
  const publishableKey = !keyInvalid ? cleanKey : DEFAULT_SUPABASE_PUBLISHABLE_KEY;

  if (urlValida && !keyInvalid) {
    assertSupabaseUrlAndJwtCoherence(url, publishableKey);
  }

  return {
    url,
    publishableKey,
    usedFallback:
      url === DEFAULT_SUPABASE_URL && cleanUrl !== "" && cleanUrl !== DEFAULT_SUPABASE_URL,
  };
}

/**
 * Resolve e valida a configuração administrativa (server-only / service_role) do Supabase.
 *
 * Política estritamente fail-closed em TODOS os ambientes (dev, test, staging e produção):
 * - JAMAIS faz fallback silencioso para `DEFAULT_SUPABASE_URL`.
 * - Exige URL válida e não aposentada (`SUPABASE_URL`, ou `VITE_SUPABASE_URL` se `SUPABASE_URL`
 *   não estiver definida — rejeitando se ambas estiverem definidas para projetos distintos).
 * - Exige chave `service_role` válida (`sb_secret_*` ou JWT `role === "service_role"`).
 * - Valida coerência entre URL, claim `ref` do JWT e `SUPABASE_PROJECT_ID` (quando configurado).
 */
export function resolveSupabaseAdminConfig(env: Record<string, string | undefined> = process.env): {
  url: string;
  serviceRoleKey: string;
  projectRef: string | null;
} {
  const rawServerUrl = cleanEnvValue(env["SUPABASE_URL"]);
  const rawViteUrl = cleanEnvValue(env["VITE_SUPABASE_URL"]);

  if (isRetiredSupabaseUrl(rawServerUrl) || isRetiredSupabaseUrl(rawViteUrl)) {
    throw new Error(
      "Configuração administrativa do Supabase aponta para um projeto aposentado. Atualize SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY para o projeto ativo.",
    );
  }

  if (
    rawServerUrl &&
    rawViteUrl &&
    isValidSupabaseUrl(rawServerUrl) &&
    isValidSupabaseUrl(rawViteUrl)
  ) {
    const serverOrigin = new URL(rawServerUrl).origin.toLowerCase();
    const viteOrigin = new URL(rawViteUrl).origin.toLowerCase();
    if (serverOrigin !== viteOrigin) {
      throw new Error(
        `Configuração conflitante do Supabase no servidor: SUPABASE_URL (${serverOrigin}) diverge de VITE_SUPABASE_URL (${viteOrigin}). Operação administrativa bloqueada.`,
      );
    }
  }

  const resolvedUrl = rawServerUrl || rawViteUrl;
  if (!isValidSupabaseUrl(resolvedUrl)) {
    throw new Error(
      "SUPABASE_URL administrativa ausente ou inválida. Fallback silencioso para projeto fixo é proibido no servidor; configure SUPABASE_URL explicitamente.",
    );
  }

  const rawKey = cleanEnvValue(
    env["SUPABASE_SERVICE_ROLE_KEY"] ||
      env["SUPABASE_SERVICE_KEY"] ||
      env["SUPABASE_KEY"] ||
      env["SERVICE_ROLE_KEY"] ||
      "",
  );

  if (!isServiceRoleSupabaseKey(rawKey)) {
    throw new Error(
      "Chave administrativa do Supabase (SUPABASE_SERVICE_ROLE_KEY) ausente, inválida ou vinculada a um projeto antigo. Operação administrativa bloqueada.",
    );
  }

  assertSupabaseUrlAndJwtCoherence(resolvedUrl, rawKey);

  const urlRef = extractSupabaseProjectRefFromUrl(resolvedUrl);
  const jwtClaims = extractSupabaseJwtClaims(rawKey);
  const configuredProjectId = cleanEnvValue(
    env["SUPABASE_PROJECT_ID"] || env["VITE_SUPABASE_PROJECT_ID"] || "",
  );

  if (configuredProjectId && !isPlaceholderSupabaseValue(configuredProjectId)) {
    if (urlRef && configuredProjectId !== urlRef) {
      throw new Error(
        `Inconsistência de configuração do Supabase: SUPABASE_PROJECT_ID ("${configuredProjectId}") diverge da URL configurada ("${urlRef}"). Operação administrativa bloqueada.`,
      );
    }
    if (jwtClaims?.ref && configuredProjectId !== jwtClaims.ref) {
      throw new Error(
        `Inconsistência de configuração do Supabase: SUPABASE_PROJECT_ID ("${configuredProjectId}") diverge da chave JWT ("${jwtClaims.ref}"). Operação administrativa bloqueada.`,
      );
    }
  }

  return {
    url: resolvedUrl,
    serviceRoleKey: rawKey,
    projectRef: urlRef ?? jwtClaims?.ref ?? null,
  };
}
