/**
 * Cliente HTTP do Asaas (server-only).
 * Sandbox e produção mudam apenas de base URL; a chave define o ambiente.
 * Documentação: https://docs.asaas.com/
 */

import fs from "node:fs";
import path from "node:path";

import { centavosParaReais, parseParaCentavos } from "@/lib/moeda";

export type AmbienteAsaas = "sandbox" | "producao";

const ASAAS_TIMEOUT_MS = 25_000;
const MAX_PAGINAS_TRANSFERENCIAS = 20;
const LIMITE_POR_PAGINA_TRANSFERENCIAS = 100;

function carregarEnvLocal(): void {
  if (process.env["ASAAS_API_KEY"]) return;
  try {
    process.loadEnvFile?.();
  } catch {
    // ignora
  }
  if (!process.env["ASAAS_API_KEY"]) {
    try {
      const envPath = path.resolve(process.cwd(), ".env");
      if (fs.existsSync(envPath)) {
        const conteudo = fs.readFileSync(envPath, "utf-8");
        for (const linha of conteudo.split("\n")) {
          const match = linha.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
          if (match && match[1] && match[2] !== undefined) {
            const k = match[1];
            const v = match[2].trim().replace(/^["']|["']$/g, "");
            if (!process.env[k]) {
              process.env[k] = v;
            }
          }
        }
      }
    } catch {
      // ignora
    }
  }
}

export const ASAAS_API_URL_PRODUCAO = "https://api.asaas.com/v3";
export const ASAAS_API_URL_SANDBOX = "https://api-sandbox.asaas.com/v3";

function normalizarAmbienteAsaas(raw?: string | null): AmbienteAsaas | null {
  const amb = (raw ?? "").trim().toLowerCase();
  if (amb === "sandbox") return "sandbox";
  if (amb === "producao" || amb === "production" || amb === "prod") return "producao";
  return null;
}

/**
 * Resolve o ambiente explícito do Asaas a partir de `ASAAS_ENVIRONMENT` / `ASAAS_AMBIENTE`.
 * Política fail-closed: ambiente ausente, inválido ou conflitante bloqueia a operação
 * sem qualquer inferência silenciosa.
 */
export function resolverAmbienteAsaasConfigurado(
  env: Record<string, string | undefined> = process.env,
): AmbienteAsaas {
  const rawEnvironment = (env["ASAAS_ENVIRONMENT"] ?? "").trim();
  const rawAmbiente = (env["ASAAS_AMBIENTE"] ?? "").trim();

  if (!rawEnvironment && !rawAmbiente) {
    throw new AsaasError(
      "Ambiente do Asaas não configurado. Defina explicitamente ASAAS_AMBIENTE ou ASAAS_ENVIRONMENT como 'sandbox' ou 'producao'. Operação bloqueada.",
      500,
    );
  }

  const normEnvironment = rawEnvironment ? normalizarAmbienteAsaas(rawEnvironment) : null;
  if (rawEnvironment && !normEnvironment) {
    throw new AsaasError(
      `Valor inválido para ASAAS_ENVIRONMENT ("${rawEnvironment}"). Use exclusivamente 'sandbox' ou 'producao'. Operação bloqueada.`,
      500,
    );
  }

  const normAmbiente = rawAmbiente ? normalizarAmbienteAsaas(rawAmbiente) : null;
  if (rawAmbiente && !normAmbiente) {
    throw new AsaasError(
      `Valor inválido para ASAAS_AMBIENTE ("${rawAmbiente}"). Use exclusivamente 'sandbox' ou 'producao'. Operação bloqueada.`,
      500,
    );
  }

  if (normEnvironment && normAmbiente && normEnvironment !== normAmbiente) {
    throw new AsaasError(
      `Configuração conflitante do Asaas: ASAAS_ENVIRONMENT (${normEnvironment}) diverge de ASAAS_AMBIENTE (${normAmbiente}). Operação bloqueada.`,
      500,
    );
  }

  return (normEnvironment ?? normAmbiente)!;
}

/**
 * Valida a compatibilidade estrita entre o ambiente configurado e a credencial do Asaas,
 * de forma totalmente independente de `NODE_ENV`.
 *
 * - Bloqueia ambiente ausente ou inválido.
 * - Bloqueia credencial ausente, malformada ou placeholder.
 * - Bloqueia chave de produção (`$aact_prod_`) quando o ambiente configurado é `sandbox`.
 * - Bloqueia chave de sandbox (`$aact_hmlg_`, `hmlg`, `sandbox`) ou chave sem prefixo oficial
 *   de produção (`$aact_prod_`) quando o ambiente configurado é `producao`.
 */
export function validarAmbienteCredencialAsaas(
  chave: string,
  ambienteConfigurado?: string | null,
  _nodeEnv?: string,
): AmbienteAsaas {
  const rawAmb = (ambienteConfigurado ?? "").trim();
  if (!rawAmb) {
    throw new AsaasError(
      "Ambiente do Asaas não configurado. Defina explicitamente ASAAS_AMBIENTE ou ASAAS_ENVIRONMENT como 'sandbox' ou 'producao'. Operação bloqueada.",
      500,
    );
  }

  const ambiente = normalizarAmbienteAsaas(rawAmb);
  if (!ambiente) {
    throw new AsaasError(
      `Ambiente do Asaas inválido ("${rawAmb}"). Use exclusivamente 'sandbox' ou 'producao'. Operação bloqueada.`,
      500,
    );
  }

  const chaveLimpa = chave.trim();
  const chaveLower = chaveLimpa.toLowerCase();
  const chavePlaceholder =
    !chaveLimpa ||
    chaveLimpa.length < 10 ||
    chaveLower.includes("your-") ||
    chaveLower.includes("placeholder") ||
    chaveLower.includes("changeme") ||
    chaveLower.includes("...");

  if (chavePlaceholder) {
    throw new AsaasError("Credencial do Asaas ausente ou inválida. Operação bloqueada.", 500);
  }

  const ehChaveProducao = chaveLower.startsWith("$aact_prod_");
  const ehChaveSandbox =
    chaveLower.startsWith("$aact_hmlg_") ||
    chaveLower.includes("hmlg") ||
    chaveLower.includes("sandbox");

  if (ambiente === "producao") {
    if (ehChaveSandbox) {
      throw new AsaasError(
        "Credencial Sandbox do Asaas detectada em ambiente configurado como produção. Operação bloqueada.",
        500,
      );
    }
    if (!ehChaveProducao) {
      throw new AsaasError(
        "Credencial do Asaas inválida para ambiente de produção (prefixo oficial $aact_prod_ obrigatório). Operação bloqueada.",
        500,
      );
    }
    return "producao";
  }

  if (ehChaveProducao) {
    throw new AsaasError(
      "Credencial de produção do Asaas detectada com ambiente configurado como sandbox. Operação bloqueada.",
      500,
    );
  }
  if (!ehChaveSandbox) {
    throw new AsaasError(
      "Credencial do Asaas inválida para ambiente sandbox (use chave de homologação $aact_hmlg_ / sandbox). Operação bloqueada.",
      500,
    );
  }

  return "sandbox";
}

/**
 * Resolve a URL base oficial da API do Asaas exclusivamente a partir do ambiente validado.
 * Jamais sobrescreve o destino para produção com base apenas no prefixo da chave.
 */
export function resolverBaseUrlAsaas(
  env: Record<string, string | undefined> = process.env,
): string {
  const chave = (env["ASAAS_API_KEY"] ?? "").trim();
  if (!chave) {
    throw new AsaasError("Chave do Asaas não configurada. Operação bloqueada.", 500);
  }
  const ambiente = resolverAmbienteAsaasConfigurado(env);
  validarAmbienteCredencialAsaas(chave, ambiente);
  return ambiente === "producao" ? ASAAS_API_URL_PRODUCAO : ASAAS_API_URL_SANDBOX;
}

function baseUrl(): string {
  carregarEnvLocal();
  return resolverBaseUrlAsaas(process.env);
}

export class AsaasError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "AsaasError";
  }

  /**
   * Indica se o Asaas confirmou rejeição de negócio antes de executar a operação
   * (4xx exceto 408 timeout e 429 rate-limit).
   */
  get isConfirmedRejection(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

async function chamar<T>(
  caminho: string,
  init: { method: "GET" | "POST"; body?: unknown } = { method: "GET" },
): Promise<T> {
  carregarEnvLocal();
  const chave = (process.env["ASAAS_API_KEY"] ?? "").trim();
  if (!chave) throw new AsaasError("Chave do Asaas não configurada.", 500);

  // Valida ambiente e credencial ANTES de qualquer tentativa de requisição externa
  const urlBase = baseUrl();

  let resposta: Response;
  try {
    resposta = await fetch(`${urlBase}${caminho}`, {
      method: init.method,
      headers: {
        access_token: chave,
        "Content-Type": "application/json",
        "User-Agent": "Ja-Gestao-Equipes-Pagamentos",
      },
      signal: AbortSignal.timeout(ASAAS_TIMEOUT_MS),
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    throw new AsaasError(
      isTimeout
        ? "Tempo limite excedido ao comunicar com o Asaas."
        : `Falha de rede ao comunicar com o Asaas: ${err instanceof Error ? err.message : "erro desconhecido"}`,
      isTimeout ? 504 : 503,
    );
  }

  const texto = await resposta.text();
  let corpo: unknown = {};
  try {
    corpo = texto ? JSON.parse(texto) : {};
  } catch {
    corpo = { raw: texto };
  }

  if (!resposta.ok) {
    const asaasResponse = corpo as {
      errors?: { description?: string }[];
      message?: string;
      error?: string;
    };
    const descricao =
      asaasResponse.errors
        ?.map((e) => e.description)
        .filter(Boolean)
        .join("; ") ||
      asaasResponse.message ||
      asaasResponse.error ||
      (texto ? `Asaas erro: ${texto.slice(0, 150)}` : "");
    throw new AsaasError(descricao || `Asaas respondeu status ${resposta.status}`, resposta.status);
  }
  return corpo as T;
}

export type ClienteAsaas = { id: string };

export async function garantirClienteAsaas(dados: {
  nome: string;
  cpfCnpj?: string | null;
  email?: string | null;
  telefone?: string | null;
  referenciaExterna: string;
}): Promise<string> {
  const docLimpo = (dados.cpfCnpj || "").replace(/\D/g, "");
  const docValido = docLimpo.length === 11 || docLimpo.length === 14 ? docLimpo : undefined;

  if (docValido) {
    try {
      const existentes = await chamar<{ data: ClienteAsaas[] }>(
        `/customers?cpfCnpj=${encodeURIComponent(docValido)}&limit=1`,
      );
      const achado = existentes.data?.[0]?.id;
      if (achado) return achado;
    } catch {
      // prossegue
    }
  }

  try {
    const existentesPorRef = await chamar<{ data: ClienteAsaas[] }>(
      `/customers?externalReference=${encodeURIComponent(dados.referenciaExterna)}&limit=1`,
    );
    const achadoRef = existentesPorRef.data?.[0]?.id;
    if (achadoRef) return achadoRef;
  } catch {
    // prossegue
  }

  const criado = await chamar<ClienteAsaas>("/customers", {
    method: "POST",
    body: {
      name: dados.nome,
      ...(docValido ? { cpfCnpj: docValido } : {}),
      email: dados.email ?? undefined,
      mobilePhone: dados.telefone ?? undefined,
      externalReference: dados.referenciaExterna,
      notificationDisabled: true,
    },
  });
  return criado.id;
}

export type CobrancaAsaas = {
  id: string;
  status: string;
  invoiceUrl?: string;
  bankSlipUrl?: string;
};

export async function criarCobrancaAsaas(dados: {
  clienteAsaasId: string;
  valor: number;
  forma: "pix" | "boleto" | "cartao";
  vencimento: string;
  descricao: string;
  referenciaExterna: string;
  split?: { walletId: string; percentualValue?: number; fixedValue?: number }[];
}): Promise<CobrancaAsaas> {
  const valorCentavos = parseParaCentavos(dados.valor);
  if (valorCentavos < 1) {
    throw new AsaasError("Valor da cobrança deve ser maior ou igual a R$ 0,01.", 400);
  }
  // "cartao" vai como UNDEFINED para a fatura do Asaas aceitar crédito e débito.
  const billingType =
    dados.forma === "pix" ? "PIX" : dados.forma === "boleto" ? "BOLETO" : "UNDEFINED";

  return chamar<CobrancaAsaas>("/payments", {
    method: "POST",
    body: {
      customer: dados.clienteAsaasId,
      billingType,
      value: centavosParaReais(valorCentavos),
      dueDate: dados.vencimento,
      description: dados.descricao,
      externalReference: dados.referenciaExterna,
      ...(dados.split?.length ? { split: dados.split } : {}),
    },
  });
}

export async function obterPixQrCode(
  cobrancaId: string,
): Promise<{ payload: string | null; imagem: string | null }> {
  try {
    const r = await chamar<{ payload?: string; encodedImage?: string }>(
      `/payments/${encodeURIComponent(cobrancaId)}/pixQrCode`,
    );
    return { payload: r.payload ?? null, imagem: r.encodedImage ?? null };
  } catch {
    return { payload: null, imagem: null };
  }
}

export async function obterPixCopiaCola(cobrancaId: string): Promise<string | null> {
  return (await obterPixQrCode(cobrancaId)).payload;
}

export type CobrancaOficialAsaas = {
  id: string;
  status: string;
  paymentDate?: string;
  value?: number;
  externalReference?: string | null;
  invoiceUrl?: string;
};

export type PaginaCobrancasAsaas = {
  data: CobrancaOficialAsaas[];
  hasMore: boolean;
  totalCount?: number;
  limit?: number;
  offset?: number;
};

export async function obterCobrancaAsaas(cobrancaId: string): Promise<CobrancaOficialAsaas> {
  return chamar<CobrancaOficialAsaas>(`/payments/${encodeURIComponent(cobrancaId)}`);
}

export async function buscarCobrancaPorReferencia(
  referenciaExterna: string,
  limit = 10,
): Promise<PaginaCobrancasAsaas> {
  const limiteSeguro = Math.max(2, Math.min(100, Math.trunc(limit)));
  const res = await chamar<Partial<PaginaCobrancasAsaas>>(
    `/payments?externalReference=${encodeURIComponent(referenciaExterna)}&limit=${limiteSeguro}`,
  );
  if (!res || !Array.isArray(res.data)) {
    throw new AsaasError(
      "Resposta inválida ao consultar cobranças por referência externa no Asaas.",
      502,
    );
  }

  const pagina: PaginaCobrancasAsaas = {
    data: res.data,
    hasMore: Boolean(res.hasMore),
  };
  if (typeof res.totalCount === "number") pagina.totalCount = res.totalCount;
  if (typeof res.limit === "number") pagina.limit = res.limit;
  if (typeof res.offset === "number") pagina.offset = res.offset;
  return pagina;
}

/** Tipo da chave Pix inferido pelo formato, como o Asaas espera. */
export function tipoChavePix(chave: string): "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP" {
  const digitos = chave.replace(/\D+/g, "");
  if (chave.includes("@") && !/^\d/.test(chave)) return "EMAIL";
  if (digitos.length === 11 && digitos === chave.replace(/\D+/g, "") && !chave.startsWith("+"))
    return "CPF";
  if (digitos.length === 14) return "CNPJ";
  if (
    digitos.length === 10 ||
    digitos.length === 11 ||
    digitos.length === 12 ||
    digitos.length === 13 ||
    chave.startsWith("+")
  )
    return "PHONE";
  return "EVP";
}

export function normalizarChavePix(chave: string): {
  chave: string;
  tipo: "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP";
} {
  const chaveLimpa = chave.trim();
  const tipo = tipoChavePix(chaveLimpa);
  let chaveFormatada = chaveLimpa;

  if (tipo === "CPF" || tipo === "CNPJ") {
    chaveFormatada = chaveLimpa.replace(/\D+/g, "");
  } else if (tipo === "PHONE") {
    const digitos = chaveLimpa.replace(/\D+/g, "");
    chaveFormatada = chaveLimpa.startsWith("+")
      ? chaveLimpa
      : digitos.startsWith("55")
        ? `+${digitos}`
        : `+55${digitos}`;
  } else if (tipo === "EMAIL") {
    chaveFormatada = chaveLimpa.toLowerCase();
  }

  return { chave: chaveFormatada, tipo };
}

/**
 * Status oficiais atuais de transferências na API v3 do Asaas
 * (`GET /v3/transfers/{id}` — https://docs.asaas.com/reference/recuperar-uma-unica-transferencia
 * e https://docs.asaas.com/docs/transferencias).
 *
 * Não mistura nomes de eventos de webhook (ex.: `TRANSFER_IN_BANK_PROCESSING`),
 * valores legados de compatibilidade nem marcadores internos do banco (ex.: `UNKNOWN`).
 */
export const STATUS_TRANSFERENCIA_OFICIAL_ASAAS = [
  "PENDING",
  "SCHEDULED",
  "BANK_PROCESSING",
  "BLOCKED",
  "DONE",
  "CANCELLED",
  "FAILED",
] as const;

export type StatusTransferenciaOficialAsaas = (typeof STATUS_TRANSFERENCIA_OFICIAL_ASAAS)[number];

/**
 * Camada separada de compatibilidade defensiva e autorização crítica de segurança:
 * - `AWAITING_CRITICAL_ACTION_AUTHORIZATION`: autorização de ação crítica (2FA/Token)
 *   documentada no Asaas, fora do enum base de 7 status de `GET /v3/transfers/{id}`.
 * - `IN_PROCESSING`, `CONFIRMED`, `REVERSED`, `REFUNDED`: compatibilidade legada para
 *   preservar rastreabilidade de registros/payloads históricos sem declará-los parte
 *   do enum oficial atual de transferências.
 */
export const STATUS_TRANSFERENCIA_COMPATIBILIDADE_ASAAS = [
  "AWAITING_CRITICAL_ACTION_AUTHORIZATION",
  "IN_PROCESSING",
  "CONFIRMED",
  "REVERSED",
  "REFUNDED",
] as const;

export type StatusTransferenciaCompatibilidadeAsaas =
  (typeof STATUS_TRANSFERENCIA_COMPATIBILIDADE_ASAAS)[number];

export type StatusTransferenciaSuportadoAsaas =
  StatusTransferenciaOficialAsaas | StatusTransferenciaCompatibilidadeAsaas;

/**
 * Marcador interno exclusivo da camada de persistência (`tentativas_transferencia_pix`)
 * quando o status oficial no Asaas ainda não pôde ser confirmado.
 * NUNCA é considerado um status oficial do Asaas.
 */
export const STATUS_TENTATIVA_INTERNO_DESCONHECIDO = "UNKNOWN" as const;

export type StatusTentativaInternoDesconhecido = typeof STATUS_TENTATIVA_INTERNO_DESCONHECIDO;

export const STATUS_TENTATIVA_TRANSFERENCIA_PIX = [
  ...STATUS_TRANSFERENCIA_OFICIAL_ASAAS,
  ...STATUS_TRANSFERENCIA_COMPATIBILIDADE_ASAAS,
  STATUS_TENTATIVA_INTERNO_DESCONHECIDO,
] as const;

export type StatusTentativaTransferenciaPix = (typeof STATUS_TENTATIVA_TRANSFERENCIA_PIX)[number];

/**
 * Eventos oficiais atuais de webhook para transferências do Asaas
 * (https://docs.asaas.com/docs/webhook-para-transferencias).
 * Observação da documentação oficial: a ordem de entrega não é garantida e a entrega
 * segue semântica at-least-once.
 */
export const EVENTOS_WEBHOOK_TRANSFERENCIA_OFICIAL_ASAAS = [
  "TRANSFER_CREATED",
  "TRANSFER_PENDING",
  "TRANSFER_IN_BANK_PROCESSING",
  "TRANSFER_BLOCKED",
  "TRANSFER_DONE",
  "TRANSFER_FAILED",
  "TRANSFER_CANCELLED",
] as const;

export type EventoWebhookTransferenciaOficialAsaas =
  (typeof EVENTOS_WEBHOOK_TRANSFERENCIA_OFICIAL_ASAAS)[number];

/** Subconjunto de eventos intermediários oficiais de transferência (nunca geram débito/crédito/estorno). */
export const EVENTOS_WEBHOOK_TRANSFERENCIA_INTERMEDIARIOS_ASAAS = [
  "TRANSFER_CREATED",
  "TRANSFER_PENDING",
  "TRANSFER_IN_BANK_PROCESSING",
  "TRANSFER_BLOCKED",
] as const;

export type EventoWebhookTransferenciaIntermediarioAsaas =
  (typeof EVENTOS_WEBHOOK_TRANSFERENCIA_INTERMEDIARIOS_ASAAS)[number];

/**
 * Eventos legados de transferência mantidos exclusivamente em camada separada de
 * compatibilidade defensiva (não integram a lista oficial atual dos 7 eventos de transferência).
 */
export const EVENTOS_WEBHOOK_TRANSFERENCIA_LEGADO_ASAAS = [
  "TRANSFER_CONFIRMED",
  "TRANSFER_REVERSED",
] as const;

export type EventoWebhookTransferenciaLegadoAsaas =
  (typeof EVENTOS_WEBHOOK_TRANSFERENCIA_LEGADO_ASAAS)[number];

const SET_STATUS_TRANSFERENCIA_OFICIAL = new Set<string>(STATUS_TRANSFERENCIA_OFICIAL_ASAAS);
const SET_STATUS_TRANSFERENCIA_COMPATIBILIDADE = new Set<string>(
  STATUS_TRANSFERENCIA_COMPATIBILIDADE_ASAAS,
);
const SET_EVENTOS_TRANSFERENCIA_OFICIAL = new Set<string>(
  EVENTOS_WEBHOOK_TRANSFERENCIA_OFICIAL_ASAAS,
);
const SET_EVENTOS_TRANSFERENCIA_INTERMEDIARIOS = new Set<string>(
  EVENTOS_WEBHOOK_TRANSFERENCIA_INTERMEDIARIOS_ASAAS,
);
const SET_EVENTOS_TRANSFERENCIA_LEGADO = new Set<string>(
  EVENTOS_WEBHOOK_TRANSFERENCIA_LEGADO_ASAAS,
);

export function ehStatusTransferenciaOficialAsaas(
  status: string,
): status is StatusTransferenciaOficialAsaas {
  return SET_STATUS_TRANSFERENCIA_OFICIAL.has(status);
}

export function ehStatusTransferenciaCompatibilidadeAsaas(
  status: string,
): status is StatusTransferenciaCompatibilidadeAsaas {
  return SET_STATUS_TRANSFERENCIA_COMPATIBILIDADE.has(status);
}

export function ehStatusTransferenciaSuportadoAsaas(
  status: string,
): status is StatusTransferenciaSuportadoAsaas {
  return (
    SET_STATUS_TRANSFERENCIA_OFICIAL.has(status) ||
    SET_STATUS_TRANSFERENCIA_COMPATIBILIDADE.has(status)
  );
}

export function ehEventoTransferenciaOficialAsaas(
  evento: string,
): evento is EventoWebhookTransferenciaOficialAsaas {
  return SET_EVENTOS_TRANSFERENCIA_OFICIAL.has(evento);
}

export function ehEventoTransferenciaIntermediarioAsaas(
  evento: string,
): evento is EventoWebhookTransferenciaIntermediarioAsaas {
  return SET_EVENTOS_TRANSFERENCIA_INTERMEDIARIOS.has(evento);
}

export function ehEventoTransferenciaLegadoAsaas(
  evento: string,
): evento is EventoWebhookTransferenciaLegadoAsaas {
  return SET_EVENTOS_TRANSFERENCIA_LEGADO.has(evento);
}

export type TransferenciaAsaas = {
  id: string;
  status: string;
  value?: number;
  externalReference?: string | null;
  failReason?: string | null;
  dateCreated?: string | null;
  operationType?: string | null;
  pixAddressKey?: string | null;
  bankAccount?: {
    pixAddressKey?: string | null;
    ownerName?: string | null;
    cpfCnpj?: string | null;
  } | null;
};

export type PaginaTransferenciasAsaas = {
  data: TransferenciaAsaas[];
  hasMore: boolean;
  totalCount?: number;
  limit?: number;
  offset?: number;
};

export type ResultadoBuscaTransferenciaAsaas =
  | {
      status: "encontrada";
      transferencia: TransferenciaAsaas;
      valorCentavos: number;
      consultaCompleta: true;
    }
  | {
      status: "inexistente";
      consultaCompleta: true;
      paginasVerificadas: number;
    }
  | {
      status: "ambigua";
      motivo: string;
      candidatas: TransferenciaAsaas[];
      consultaCompleta: boolean;
    }
  | {
      status: "incompleta";
      motivo: string;
      consultaCompleta: false;
    };

export async function obterTransferenciaAsaas(
  transferenciaId: string,
): Promise<TransferenciaAsaas> {
  return chamar<TransferenciaAsaas>(`/transfers/${encodeURIComponent(transferenciaId)}`);
}

/**
 * Listagem paginada oficial do Asaas (`GET /v3/transfers`), respeitando offset/limit/hasMore
 * e filtros documentados (`dateCreated[ge]`, `type`).
 */
export async function listarTransferenciasAsaasPaginado(opcoes?: {
  offset?: number;
  limit?: number;
  dateCreatedGe?: string;
  type?: string;
}): Promise<PaginaTransferenciasAsaas> {
  const params = new URLSearchParams();
  params.set("limit", String(opcoes?.limit ?? LIMITE_POR_PAGINA_TRANSFERENCIAS));
  params.set("offset", String(opcoes?.offset ?? 0));
  if (opcoes?.dateCreatedGe) {
    params.set("dateCreated[ge]", opcoes.dateCreatedGe);
  }
  if (opcoes?.type) {
    params.set("type", opcoes.type);
  }

  const res = await chamar<Partial<PaginaTransferenciasAsaas>>(`/transfers?${params.toString()}`);
  if (!Array.isArray(res.data)) {
    throw new AsaasError("Resposta inválida da listagem paginada de transferências do Asaas.", 502);
  }

  const resultado: PaginaTransferenciasAsaas = {
    data: res.data,
    hasMore: Boolean(res.hasMore),
  };
  if (typeof res.totalCount === "number") resultado.totalCount = res.totalCount;
  if (typeof res.limit === "number") resultado.limit = res.limit;
  if (typeof res.offset === "number") resultado.offset = res.offset;
  return resultado;
}

function extrairChavePixTransferencia(t: TransferenciaAsaas): string | null {
  const bruta = t.pixAddressKey ?? t.bankAccount?.pixAddressKey ?? null;
  if (!bruta || !bruta.trim()) return null;
  return normalizarChavePix(bruta).chave;
}

/**
 * Valida correspondência estrita de uma transferência do Asaas com o pagamento esperado:
 * - externalReference exatamente igual ao pagamentoId
 * - valor exato em centavos inteiros
 * - destinatário Pix compatível quando retornado pelo Asaas
 */
export function validarCorrespondenciaTransferencia(
  transferencia: TransferenciaAsaas,
  esperado: {
    pagamentoId: string;
    valorEsperadoCentavos: number;
    chavePixEsperada?: string | null;
  },
): { ok: true; valorCentavos: number } | { ok: false; motivo: string } {
  const refRecebida = (transferencia.externalReference ?? "").trim();
  if (!refRecebida || refRecebida !== esperado.pagamentoId) {
    return {
      ok: false,
      motivo: `Referência externa divergente (${refRecebida || "ausente"} !== ${esperado.pagamentoId}).`,
    };
  }

  if (typeof transferencia.value !== "number" || !Number.isFinite(transferencia.value)) {
    return { ok: false, motivo: "Transferência sem valor numérico confirmado no Asaas." };
  }

  let valorCentavos: number;
  try {
    valorCentavos = parseParaCentavos(transferencia.value);
  } catch {
    return { ok: false, motivo: "Valor da transferência no Asaas possui precisão inválida." };
  }

  if (valorCentavos !== esperado.valorEsperadoCentavos) {
    return {
      ok: false,
      motivo: `Valor da transferência no Asaas (${centavosParaReais(valorCentavos).toFixed(2)}) diverge do pagamento (${centavosParaReais(esperado.valorEsperadoCentavos).toFixed(2)}).`,
    };
  }

  if (esperado.chavePixEsperada) {
    const chaveRetornada = extrairChavePixTransferencia(transferencia);
    if (chaveRetornada) {
      const chaveEsperadaNorm = normalizarChavePix(esperado.chavePixEsperada).chave;
      if (chaveRetornada !== chaveEsperadaNorm) {
        return {
          ok: false,
          motivo: "Destinatário Pix da transferência no Asaas diverge da chave do colaborador.",
        };
      }
    }
  }

  return { ok: true, valorCentavos };
}

function calcularDataInicialBusca(criadoEm?: string | null): string | undefined {
  if (!criadoEm) return undefined;
  const dt = new Date(criadoEm);
  if (Number.isNaN(dt.getTime())) return undefined;
  // Janela com 1 dia de folga antes da criação do pagamento para evitar desvios de fuso horário
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

/**
 * Estratégia segura de reconciliação de transferências no Asaas (Etapa 2):
 * 1. Se `transferenciaId` já foi persistido, consulta individualmente `GET /v3/transfers/{id}`.
 * 2. Sem `transferenciaId`, executa varredura completa e paginada em `GET /v3/transfers`
 *    filtrando localmente por `externalReference === pagamentoId`, valor exato em centavos e destinatário.
 * 3. Jamais retorna `inexistente` se a consulta for incompleta, falhar ou houver ambiguidade.
 */
export async function buscarTransferenciaConfirmadaNoAsaas(
  parametros: {
    pagamentoId: string;
    valorEsperadoCentavos: number;
    chavePixEsperada?: string | null;
    transferenciaId?: string | null;
    criadoEm?: string | null;
    maxPaginas?: number;
  },
  deps?: {
    obterTransferenciaAsaas?: (id: string) => Promise<TransferenciaAsaas>;
    listarTransferenciasAsaasPaginado?: typeof listarTransferenciasAsaasPaginado;
  },
): Promise<ResultadoBuscaTransferenciaAsaas> {
  const obterPorId = deps?.obterTransferenciaAsaas ?? obterTransferenciaAsaas;
  const listarPaginado =
    deps?.listarTransferenciasAsaasPaginado ?? listarTransferenciasAsaasPaginado;
  const maxPaginas = parametros.maxPaginas ?? MAX_PAGINAS_TRANSFERENCIAS;

  // 1. Consulta direta por ID persistido (caminho preferencial e exato)
  const txid = parametros.transferenciaId?.trim();
  if (txid) {
    try {
      const transferencia = await obterPorId(txid);
      if (!transferencia || !transferencia.id) {
        return {
          status: "incompleta",
          consultaCompleta: false,
          motivo: "Resposta inválida ao consultar a transferência por ID no Asaas.",
        };
      }

      if (transferencia.id.trim() !== txid) {
        return {
          status: "ambigua",
          consultaCompleta: true,
          candidatas: [transferencia],
          motivo: `ID da transferência retornado pela API do Asaas (${transferencia.id}) diverge do ID consultado (${txid}).`,
        };
      }

      const validacao = validarCorrespondenciaTransferencia(transferencia, parametros);
      if (!validacao.ok) {
        return {
          status: "ambigua",
          consultaCompleta: true,
          candidatas: [transferencia],
          motivo: validacao.motivo,
        };
      }

      return {
        status: "encontrada",
        transferencia,
        valorCentavos: validacao.valorCentavos,
        consultaCompleta: true,
      };
    } catch (err) {
      if (err instanceof AsaasError && err.status === 404) {
        return {
          status: "incompleta",
          consultaCompleta: false,
          motivo: `Transferência com ID persistido ${txid} não foi localizada no Asaas (404); requer revisão manual.`,
        };
      }
      return {
        status: "incompleta",
        consultaCompleta: false,
        motivo:
          err instanceof Error
            ? `Falha ao consultar transferência ${txid} no Asaas: ${err.message}`
            : "Falha ao consultar transferência por ID no Asaas.",
      };
    }
  }

  // 2. Varredura paginada completa (documentada) comparando localmente externalReference + valor + destinatário
  const dateCreatedGe = calcularDataInicialBusca(parametros.criadoEm);
  const candidatasRefExata: TransferenciaAsaas[] = [];
  let offset = 0;
  let paginasVerificadas = 0;
  let hasMore = true;

  try {
    while (hasMore && paginasVerificadas < maxPaginas) {
      const opcoesListagem: {
        offset: number;
        limit: number;
        dateCreatedGe?: string;
      } = {
        offset,
        limit: LIMITE_POR_PAGINA_TRANSFERENCIAS,
      };
      if (dateCreatedGe) {
        opcoesListagem.dateCreatedGe = dateCreatedGe;
      }
      const pagina = await listarPaginado(opcoesListagem);

      paginasVerificadas += 1;

      for (const item of pagina.data) {
        if ((item.externalReference ?? "").trim() === parametros.pagamentoId) {
          candidatasRefExata.push(item);
        }
      }

      hasMore = pagina.hasMore;
      if (hasMore) {
        const avanco =
          pagina.data.length > 0 ? pagina.data.length : LIMITE_POR_PAGINA_TRANSFERENCIAS;
        offset += avanco;
      }
    }
  } catch (err) {
    return {
      status: "incompleta",
      consultaCompleta: false,
      motivo:
        err instanceof Error
          ? `Consulta paginada de transferências interrompida: ${err.message}`
          : "Consulta paginada de transferências interrompida.",
    };
  }

  // Se ainda havia mais páginas além do limite seguro, a consulta é incompleta → nunca liberar para pendente!
  if (hasMore) {
    return {
      status: "incompleta",
      consultaCompleta: false,
      motivo: `Consulta paginada atingiu o teto de ${maxPaginas} páginas com registros restantes no Asaas; reconciliação manual necessária.`,
    };
  }

  if (candidatasRefExata.length === 0) {
    return {
      status: "inexistente",
      consultaCompleta: true,
      paginasVerificadas,
    };
  }

  // Valida todas as candidatas com externalReference exata
  const validas: Array<{ transferencia: TransferenciaAsaas; valorCentavos: number }> = [];
  const invalidas: Array<{ transferencia: TransferenciaAsaas; motivo: string }> = [];

  for (const cand of candidatasRefExata) {
    const resVal = validarCorrespondenciaTransferencia(cand, parametros);
    if (resVal.ok) {
      validas.push({ transferencia: cand, valorCentavos: resVal.valorCentavos });
    } else {
      invalidas.push({ transferencia: cand, motivo: resVal.motivo });
    }
  }

  if (invalidas.length > 0) {
    return {
      status: "ambigua",
      consultaCompleta: true,
      candidatas: candidatasRefExata,
      motivo: invalidas[0]!.motivo,
    };
  }

  // Verifica se há múltiplas transferências ativas/concluídas para o mesmo pagamento (ambiguidade real)
  const ativasOuConcluidas = validas.filter(({ transferencia }) => {
    const s = (transferencia.status ?? "").toUpperCase();
    return !["FAILED", "CANCELLED"].includes(s);
  });

  if (ativasOuConcluidas.length > 1) {
    return {
      status: "ambigua",
      consultaCompleta: true,
      candidatas: ativasOuConcluidas.map((v) => v.transferencia),
      motivo: `Múltiplas transferências ativas/concluídas (${ativasOuConcluidas.length}) encontradas para o mesmo pagamento.`,
    };
  }

  if (ativasOuConcluidas.length === 1) {
    const unica = ativasOuConcluidas[0]!;
    return {
      status: "encontrada",
      transferencia: unica.transferencia,
      valorCentavos: unica.valorCentavos,
      consultaCompleta: true,
    };
  }

  // Apenas tentativas falhas/canceladas com referência/valor/destinatário válidos: retorna a mais recente
  const escolhida = validas[0]!;
  return {
    status: "encontrada",
    transferencia: escolhida.transferencia,
    valorCentavos: escolhida.valorCentavos,
    consultaCompleta: true,
  };
}

/**
 * Dispara transferência Pix no Asaas (`POST /v3/transfers`).
 * Observação de idempotência (Etapa 2.2): o Asaas v3 não documenta `idempotencyKey` no corpo
 * de `POST /v3/transfers`. A prevenção contra duplicidade é garantida por:
 * 1) trava atômica e reserva financeira por agência no PostgreSQL (`iniciar_processamento_pagamento_pix`);
 * 2) vínculo estável em `externalReference = pagamento.id`;
 * 3) verificação completa via `buscarTransferenciaConfirmadaNoAsaas` em retentativas/reconciliação.
 */
export async function transferirPix(dados: {
  valorCentavos: number;
  chavePix: string;
  descricao: string;
  referenciaExterna: string;
}): Promise<TransferenciaAsaas> {
  if (!Number.isSafeInteger(dados.valorCentavos) || dados.valorCentavos < 1) {
    throw new AsaasError("Valor em centavos inválido para transferência Pix.", 400);
  }
  const { chave: pixAddressKey, tipo: pixAddressKeyType } = normalizarChavePix(dados.chavePix);
  const transferencia = await chamar<TransferenciaAsaas>("/transfers", {
    method: "POST",
    body: {
      value: centavosParaReais(dados.valorCentavos),
      operationType: "PIX",
      pixAddressKey,
      pixAddressKeyType,
      description: dados.descricao,
      externalReference: dados.referenciaExterna,
    },
  });

  const statusNormalizado = (transferencia.status ?? "").trim().toUpperCase();
  if (
    statusNormalizado === "FAILED" ||
    statusNormalizado === "CANCELLED" ||
    (transferencia.failReason && statusNormalizado !== "BLOCKED")
  ) {
    throw new AsaasError(
      `Pix recusado pelo parceiro: ${transferencia.failReason || "Falha na transferência"}`,
      400,
    );
  }

  return transferencia;
}
