import { describe, expect, it } from "vitest";

import {
  DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  DEFAULT_SUPABASE_URL,
  isJwtForRetiredProject,
  isRetiredSupabaseUrl,
  resolveSupabasePublicConfig,
} from "./config";

describe("resolveSupabasePublicConfig", () => {
  it("redireciona projeto aposentado (URL e chave pareada) para o projeto ativo", () => {
    const res = resolveSupabasePublicConfig(
      "https://rutmjtmirwcyoroyjqdy.supabase.co",
      "sb_publishable_old_project_key",
    );
    expect(res.url).toBe(DEFAULT_SUPABASE_URL);
    expect(res.publishableKey).toBe(DEFAULT_SUPABASE_PUBLISHABLE_KEY);
    expect(res.usedFallback).toBe(true);
    expect(isRetiredSupabaseUrl("https://rutmjtmirwcyoroyjqdy.supabase.co")).toBe(true);
  });

  it("usa o projeto ativo quando as variáveis estão ausentes ou com placeholders", () => {
    const res = resolveSupabasePublicConfig("https://your-project.supabase.co", "your-anon-key");
    expect(res.url).toBe(DEFAULT_SUPABASE_URL);
    expect(res.publishableKey).toBe(DEFAULT_SUPABASE_PUBLISHABLE_KEY);
  });

  it("preserva URL e chave válidas de produção", () => {
    const res = resolveSupabasePublicConfig(
      "https://customproject123.supabase.co",
      "sb_publishable_custom_key",
    );
    expect(res.url).toBe("https://customproject123.supabase.co");
    expect(res.publishableKey).toBe("sb_publishable_custom_key");
    expect(res.usedFallback).toBe(false);
  });

  it("detecta JWT emitido para o projeto aposentado", () => {
    const payload = Buffer.from(
      JSON.stringify({ ref: "rutmjtmirwcyoroyjqdy", role: "service_role" }),
    ).toString("base64url");
    const fakeRetiredJwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
    expect(isJwtForRetiredProject(fakeRetiredJwt)).toBe(true);

    const activePayload = Buffer.from(
      JSON.stringify({ ref: "vqkpirqipvigyqxdanau", role: "service_role" }),
    ).toString("base64url");
    const fakeActiveJwt = `eyJhbGciOiJIUzI1NiJ9.${activePayload}.sig`;
    expect(isJwtForRetiredProject(fakeActiveJwt)).toBe(false);
  });
});
