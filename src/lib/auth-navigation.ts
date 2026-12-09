import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/integrations/supabase/types";
import type { ContextoResolvido, PapelUsuario } from "@/lib/dominio";
import { resolverContextoLegacy } from "@/lib/dominio";

export type DestinoAcesso =
  "/auth" | "/onboarding" | "/painel" | "/admin" | "/suporte" | "/acessos-teste";

export interface DadosUsuarioAcesso {
  usuarioId: string;
  ativo: boolean;
  empresaId: string | null;
  contexto: ContextoResolvido;
}

/**
 * Carrega de forma unificada os dados de perfil, papéis de agência e papéis de plataforma.
 */
export async function carregarDadosAcesso(
  supabase: SupabaseClient<Database>,
  userId: string,
): Promise<DadosUsuarioAcesso> {
  const [{ data: usuario }, { data: roles }, { data: papeisPlataforma }] = await Promise.all([
    supabase.from("usuarios").select("empresa_id, ativo").eq("id", userId).maybeSingle(),
    supabase.from("user_roles").select("role").eq("user_id", userId),
    supabase.from("plataforma_usuarios").select("papel").eq("user_id", userId),
  ]);

  const contexto = resolverContextoLegacy({
    usuarioId: userId,
    empresaId: usuario?.empresa_id ?? null,
    papeis: (roles ?? []).map((r) => r.role as PapelUsuario),
    papeisPlataforma: (papeisPlataforma ?? []).map((r) => r.papel as string),
  });

  return {
    usuarioId: userId,
    ativo: usuario ? usuario.ativo : true,
    empresaId: usuario?.empresa_id ?? null,
    contexto,
  };
}

/**
 * Determina a rota permitida / destino para o usuário autenticado de acordo com seus privilégios.
 */
export function resolverDestinoAcesso(
  dados: {
    ativo: boolean;
    contexto: ContextoResolvido;
  },
  caminhoAtual?: string,
): string {
  // 1. Usuário desativado é bloqueado
  if (!dados.ativo) {
    return "/auth";
  }

  // 2. Contexto de plataforma (Master / Suporte)
  if (dados.contexto.hasPlatformContext) {
    const isMaster = dados.contexto.papeisPlataforma.includes("admin_master");
    if (isMaster) {
      if (
        caminhoAtual &&
        (caminhoAtual.startsWith("/admin") ||
          caminhoAtual.startsWith("/acessos-teste") ||
          caminhoAtual.startsWith("/suporte"))
      ) {
        return caminhoAtual;
      }
      return "/admin";
    }

    // Suporte
    if (caminhoAtual && caminhoAtual.startsWith("/suporte")) {
      return caminhoAtual;
    }
    return "/suporte";
  }

  // 3. Usuário de agência acessando rotas restritas de plataforma
  if (
    caminhoAtual &&
    (caminhoAtual.startsWith("/admin") ||
      caminhoAtual.startsWith("/suporte") ||
      caminhoAtual.startsWith("/acessos-teste"))
  ) {
    return "/painel";
  }

  // 4. Usuário sem empresa (precisa cadastrar agência no onboarding)
  const semEmpresa = !dados.contexto.organizationContext;
  const estaNoOnboarding = caminhoAtual?.startsWith("/onboarding");

  if (semEmpresa) {
    return estaNoOnboarding && caminhoAtual ? caminhoAtual : "/onboarding";
  }

  // 5. Usuário com empresa que tenta voltar para onboarding vai para o painel
  if (estaNoOnboarding) {
    return "/painel";
  }

  return caminhoAtual && caminhoAtual !== "/auth" && caminhoAtual !== "/"
    ? caminhoAtual
    : "/painel";
}

export interface ExtracaoToken {
  tipo: "tokens_hash" | "token_param" | "token_hash_param" | "code_param" | "codigo_puro";
  accessToken?: string;
  refreshToken?: string;
  token?: string;
  tokenHash?: string;
  code?: string;
  tokenType?: "email" | "magiclink" | "signup";
}

/**
 * Extrai token, link de autenticação ou código puro inserido pelo usuário.
 */
export function extrairTokenOuLink(input: string): ExtracaoToken {
  const limpo = input.trim();

  // Caso 1: URL contendo hash #access_token=...&refresh_token=...
  if (limpo.includes("#access_token=")) {
    const hash = limpo.split("#")[1];
    const params = new URLSearchParams(hash);
    const accessToken = params.get("access_token");
    const refreshToken = params.get("refresh_token");
    if (accessToken && refreshToken) {
      return {
        tipo: "tokens_hash",
        accessToken,
        refreshToken,
      };
    }
  }

  // Caso 2: URL ou string com parâmetros de consulta
  if (
    limpo.includes("token_hash=") ||
    limpo.includes("token=") ||
    limpo.includes("code=") ||
    limpo.startsWith("http://") ||
    limpo.startsWith("https://")
  ) {
    try {
      // Se não for URL completa, cria uma pseudo-URL para extrair query params
      const parsedUrl =
        limpo.startsWith("http://") || limpo.startsWith("https://")
          ? new URL(limpo)
          : new URL(`https://app.local/?${limpo.replace(/^\?/, "")}`);

      const tokenHash = parsedUrl.searchParams.get("token_hash");
      const token = parsedUrl.searchParams.get("token");
      const code = parsedUrl.searchParams.get("code");
      const rawType = parsedUrl.searchParams.get("type");
      const tokenType =
        rawType === "signup" || rawType === "magiclink" || rawType === "email" ? rawType : "email";

      if (tokenHash) {
        return {
          tipo: "token_hash_param",
          tokenHash,
          tokenType,
        };
      }

      if (code) {
        return {
          tipo: "code_param",
          code,
        };
      }

      if (token) {
        return {
          tipo: "token_param",
          token,
          tokenType,
        };
      }
    } catch {
      // url inválida, cai no formato de token puro
    }
  }

  return {
    tipo: "codigo_puro",
    token: limpo,
    tokenType: "email",
  };
}

export const RECOVERY_SESSION_FLAG = "ja_password_recovery_pending";

function parseHashParams(hash: string): URLSearchParams {
  const limpo = hash.startsWith("#") ? hash.slice(1) : hash;
  return new URLSearchParams(limpo);
}

/**
 * Detecta se a URL atual representa o retorno de um link de redefinição de senha do Supabase
 * (seja via hash implícito `#type=recovery`, query `?type=recovery` ou `?modo=redefinir`).
 */
export function detectarFluxoRecuperacaoUrl(search: string, hash: string): boolean {
  const searchParams = new URLSearchParams(search);
  const hashParams = parseHashParams(hash);

  return (
    hashParams.get("type") === "recovery" ||
    searchParams.get("type") === "recovery" ||
    searchParams.get("modo") === "redefinir"
  );
}

/**
 * Extrai erro retornado no callback de autenticação do Supabase (ex.: link expirado ou já utilizado).
 */
export function extrairErroAuthUrl(
  search: string,
  hash: string,
): { code: string | null; description: string | null } | null {
  const searchParams = new URLSearchParams(search);
  const hashParams = parseHashParams(hash);

  const error = hashParams.get("error") || searchParams.get("error");
  const errorCode = hashParams.get("error_code") || searchParams.get("error_code");
  const errorDescription =
    hashParams.get("error_description") || searchParams.get("error_description");

  if (!error && !errorCode && !errorDescription) {
    return null;
  }

  return {
    code: errorCode || error,
    description: errorDescription,
  };
}

/**
 * Verifica se a URL contém parâmetros de callback de autenticação/recuperação do Supabase
 * que devem ser encaminhados para `/auth`.
 */
export function temCallbackAuthUrl(search: string, hash: string): boolean {
  if (detectarFluxoRecuperacaoUrl(search, hash) || extrairErroAuthUrl(search, hash) !== null) {
    return true;
  }

  const searchParams = new URLSearchParams(search);
  const hashParams = parseHashParams(hash);

  return (
    searchParams.has("code") || searchParams.has("token_hash") || hashParams.has("access_token")
  );
}
