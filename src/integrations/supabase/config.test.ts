import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getAdminClientSafe, hasAdminKey, supabaseAdmin } from "./client.server";
import {
  DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  DEFAULT_SUPABASE_URL,
  isJwtForRetiredProject,
  isRetiredSupabaseUrl,
  isStrictSupabaseEnv,
  resolveSupabaseAdminConfig,
  resolveSupabasePublicConfig,
} from "./config";

function createFakeJwt(claims: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
}

describe("resolveSupabasePublicConfig", () => {
  it("redireciona projeto aposentado (URL e chave pareada) para o projeto ativo em dev/preview", () => {
    const res = resolveSupabasePublicConfig(
      "https://rutmjtmirwcyoroyjqdy.supabase.co",
      "sb_publishable_old_project_key",
      { strict: false },
    );
    expect(res.url).toBe(DEFAULT_SUPABASE_URL);
    expect(res.publishableKey).toBe(DEFAULT_SUPABASE_PUBLISHABLE_KEY);
    expect(res.usedFallback).toBe(true);
    expect(isRetiredSupabaseUrl("https://rutmjtmirwcyoroyjqdy.supabase.co")).toBe(true);
  });

  it("usa o projeto ativo quando as variáveis estão ausentes ou com placeholders em dev/preview", () => {
    const res = resolveSupabasePublicConfig("https://your-project.supabase.co", "your-anon-key", {
      strict: false,
    });
    expect(res.url).toBe(DEFAULT_SUPABASE_URL);
    expect(res.publishableKey).toBe(DEFAULT_SUPABASE_PUBLISHABLE_KEY);
  });

  it("preserva URL e chave válidas de produção", () => {
    const res = resolveSupabasePublicConfig(
      "https://customproject123.supabase.co",
      "sb_publishable_custom_key",
      { strict: true },
    );
    expect(res.url).toBe("https://customproject123.supabase.co");
    expect(res.publishableKey).toBe("sb_publishable_custom_key");
    expect(res.usedFallback).toBe(false);
  });

  it("detecta JWT emitido para o projeto aposentado", () => {
    const fakeRetiredJwt = createFakeJwt({ ref: "rutmjtmirwcyoroyjqdy", role: "service_role" });
    expect(isJwtForRetiredProject(fakeRetiredJwt)).toBe(true);

    const fakeActiveJwt = createFakeJwt({ ref: "vqkpirqipvigyqxdanau", role: "service_role" });
    expect(isJwtForRetiredProject(fakeActiveJwt)).toBe(false);
  });

  it("bloqueia fallback silencioso em ambientes estritos (staging e production)", () => {
    expect(isStrictSupabaseEnv({ APP_ENV: "staging", NODE_ENV: "development" })).toBe(true);
    expect(isStrictSupabaseEnv({ APP_ENV: "production", NODE_ENV: "development" })).toBe(true);
    expect(isStrictSupabaseEnv({ VERCEL_ENV: "production" })).toBe(true);
    expect(isStrictSupabaseEnv({ NODE_ENV: "production" })).toBe(true);
    expect(isStrictSupabaseEnv({ APP_ENV: "preview", NODE_ENV: "production" })).toBe(false);
    expect(isStrictSupabaseEnv({ NODE_ENV: "test" })).toBe(false);

    expect(() => resolveSupabasePublicConfig("", "", { env: { APP_ENV: "staging" } })).toThrow(
      /fallback silencioso bloqueado/i,
    );
    expect(() =>
      resolveSupabasePublicConfig("https://your-project.supabase.co", "your-anon-key", {
        env: { NODE_ENV: "production" },
      }),
    ).toThrow(/fallback silencioso bloqueado/i);
    expect(() =>
      resolveSupabasePublicConfig(
        "https://rutmjtmirwcyoroyjqdy.supabase.co",
        "sb_publishable_valid_key",
        { env: { APP_ENV: "production" } },
      ),
    ).toThrow(/projeto aposentado/i);
  });

  it("bloqueia uso de chave administrativa (service_role / sb_secret) como chave pública", () => {
    const serviceJwt = createFakeJwt({ ref: "stagingproj123", role: "service_role" });
    expect(() =>
      resolveSupabasePublicConfig("https://stagingproj123.supabase.co", serviceJwt, {
        strict: false,
      }),
    ).toThrow(/chave administrativa/i);

    expect(() =>
      resolveSupabasePublicConfig(
        "https://stagingproj123.supabase.co",
        "sb_secret_super_secret_token_12345",
        { strict: false },
      ),
    ).toThrow(/chave administrativa/i);
  });

  it("bloqueia divergência entre projeto da URL e claim ref do JWT público", () => {
    const jwtOutroProjeto = createFakeJwt({ ref: "outroprojeto999", role: "anon" });
    expect(() =>
      resolveSupabasePublicConfig("https://stagingproj123.supabase.co", jwtOutroProjeto, {
        strict: true,
      }),
    ).toThrow(/Inconsistência de configuração/i);
  });
});

describe("P1: resolveSupabaseAdminConfig e client.server.ts (zero fallback silencioso no servidor)", () => {
  const envOriginal = { ...process.env };

  beforeEach(() => {
    delete process.env["SUPABASE_URL"];
    delete process.env["VITE_SUPABASE_URL"];
    delete process.env["SUPABASE_SERVICE_ROLE_KEY"];
    delete process.env["SUPABASE_SERVICE_KEY"];
    delete process.env["SUPABASE_KEY"];
    delete process.env["SERVICE_ROLE_KEY"];
    delete process.env["SUPABASE_PROJECT_ID"];
    delete process.env["VITE_SUPABASE_PROJECT_ID"];
    delete process.env["APP_ENV"];
    delete process.env["NODE_ENV"];
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in envOriginal)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, envOriginal);
  });

  it("nunca faz fallback para DEFAULT_SUPABASE_URL quando SUPABASE_URL está ausente ou placeholder (mesmo em dev/test)", () => {
    const validKey = "sb_secret_staging_admin_key_1234567890";

    expect(() =>
      resolveSupabaseAdminConfig({
        NODE_ENV: "development",
        SUPABASE_SERVICE_ROLE_KEY: validKey,
      }),
    ).toThrow(/Fallback silencioso.*proibido/i);

    expect(() =>
      resolveSupabaseAdminConfig({
        NODE_ENV: "test",
        SUPABASE_URL: "https://your-project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: validKey,
      }),
    ).toThrow(/SUPABASE_URL administrativa ausente ou inválida/i);
  });

  it("rejeita projeto aposentado, chave ausente ou chave pública (anon/publishable)", () => {
    const anonJwt = createFakeJwt({ ref: "stagingproj123", role: "anon" });
    const retiredServiceJwt = createFakeJwt({ ref: "rutmjtmirwcyoroyjqdy", role: "service_role" });

    expect(() =>
      resolveSupabaseAdminConfig({
        SUPABASE_URL: "https://rutmjtmirwcyoroyjqdy.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "sb_secret_staging_admin_key_1234567890",
      }),
    ).toThrow(/projeto aposentado/i);

    expect(() =>
      resolveSupabaseAdminConfig({
        SUPABASE_URL: "https://stagingproj123.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: retiredServiceJwt,
      }),
    ).toThrow(/Chave administrativa/i);

    expect(() =>
      resolveSupabaseAdminConfig({
        SUPABASE_URL: "https://stagingproj123.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: anonJwt,
      }),
    ).toThrow(/Chave administrativa/i);

    expect(() =>
      resolveSupabaseAdminConfig({
        SUPABASE_URL: "https://stagingproj123.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "sb_publishable_not_an_admin_key",
      }),
    ).toThrow(/Chave administrativa/i);
  });

  it("bloqueia divergência entre SUPABASE_URL, VITE_SUPABASE_URL, JWT ref e SUPABASE_PROJECT_ID", () => {
    const jwtProjetoB = createFakeJwt({ ref: "projetob456", role: "service_role" });

    expect(() =>
      resolveSupabaseAdminConfig({
        SUPABASE_URL: "https://projetoa123.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: jwtProjetoB,
      }),
    ).toThrow(/Inconsistência de configuração/i);

    expect(() =>
      resolveSupabaseAdminConfig({
        SUPABASE_URL: "https://projetoa123.supabase.co",
        VITE_SUPABASE_URL: "https://projetob456.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "sb_secret_staging_admin_key_1234567890",
      }),
    ).toThrow(/Configuração conflitante/i);

    expect(() =>
      resolveSupabaseAdminConfig({
        SUPABASE_URL: "https://projetoa123.supabase.co",
        SUPABASE_PROJECT_ID: "projetob456",
        SUPABASE_SERVICE_ROLE_KEY: "sb_secret_staging_admin_key_1234567890",
      }),
    ).toThrow(/SUPABASE_PROJECT_ID.*diverge/i);
  });

  it("aceita configuração explícita e coerente sem depender de DEFAULT_SUPABASE_URL", () => {
    const jwtStaging = createFakeJwt({ ref: "stagingproj123", role: "service_role" });
    const cfg = resolveSupabaseAdminConfig({
      SUPABASE_URL: "https://stagingproj123.supabase.co",
      SUPABASE_PROJECT_ID: "stagingproj123",
      SUPABASE_SERVICE_ROLE_KEY: jwtStaging,
    });

    expect(cfg.url).toBe("https://stagingproj123.supabase.co");
    expect(cfg.url).not.toBe(DEFAULT_SUPABASE_URL);
    expect(cfg.projectRef).toBe("stagingproj123");
    expect(cfg.serviceRoleKey).toBe(jwtStaging);
  });

  it("client.server.ts falha fechado (hasAdminKey=false, getAdminClientSafe=null, supabaseAdmin lança) sem SUPABASE_URL explícita", () => {
    process.env["SUPABASE_SERVICE_ROLE_KEY"] = "sb_secret_staging_admin_key_1234567890";

    expect(hasAdminKey()).toBe(false);
    expect(getAdminClientSafe()).toBeNull();
    expect(() => supabaseAdmin.from("pagamentos")).toThrow(/SUPABASE_URL administrativa ausente/i);
  });

  it("client.server.ts habilita cliente administrativo apenas com URL e service_role coerentes", () => {
    const jwtStaging = createFakeJwt({ ref: "stagingproj123", role: "service_role" });
    process.env["SUPABASE_URL"] = "https://stagingproj123.supabase.co";
    process.env["SUPABASE_PROJECT_ID"] = "stagingproj123";
    process.env["SUPABASE_SERVICE_ROLE_KEY"] = jwtStaging;

    expect(hasAdminKey()).toBe(true);
    const admin = getAdminClientSafe();
    expect(admin).not.toBeNull();
    expect(typeof admin?.from).toBe("function");
    expect(typeof supabaseAdmin.from).toBe("function");
  });
});
