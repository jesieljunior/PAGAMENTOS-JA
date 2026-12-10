/**
 * Processador endurecido do webhook oficial do Asaas (server-only).
 * Mitiga ACH-01 a ACH-10, Pós-ACH Etapas 1–5 e Rodada Final (P0/P1):
 * - Autenticação timing-safe no cabeçalho `asaas-access-token` (ACH-06)
 * - Lease atômico por token exclusivo via RPC `adquirir_lease_webhook` / `concluir_lease_webhook` (ACH-07, ACH-10)
 * - Identidade estrita em transferências e cobranças: ID oficial === ID consultado,
 *   `externalReference` obrigatória não vazia === registro interno, status compatível e valor exato em centavos
 * - Tratamento persistente e idempotente de divergências (`registrar_divergencia_financeira` +
 *   `marcar_pagamento_reconciliacao_pendente` + lease `revisao_manual`), sem loops silenciosos
 * - Consolidação contábil unificada (`efetivar_pagamento_pix_db`) e estorno verificado (`reverter_transferencia_pagamento_pix`)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { createHash, timingSafeEqual } from "node:crypto";

import {
  ehEventoTransferenciaIntermediarioAsaas,
  EVENTOS_WEBHOOK_TRANSFERENCIA_LEGADO_ASAAS,
  EVENTOS_WEBHOOK_TRANSFERENCIA_OFICIAL_ASAAS,
  type CobrancaOficialAsaas,
  type TransferenciaAsaas,
} from "@/lib/asaas.server";
import { centavosParaReais, parseParaCentavos } from "@/lib/moeda";
import { gerarChaveWebhookAsaas, type EventoAsaasWebhook } from "@/lib/webhook-idempotencia";

export type { CobrancaOficialAsaas };

const PAGAS = new Set(["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED", "PAYMENT_RECEIVED_IN_CASH"]);
const STATUS_COBRANCA_PAGA_ASAAS = new Set(["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"]);
// Status oficiais (PENDING, SCHEDULED, BANK_PROCESSING, BLOCKED) + compatibilidade (IN_PROCESSING)
const STATUS_TRANSFERENCIA_INTERMEDIARIA_PROCESSANDO_ASAAS = new Set([
  "PENDING",
  "SCHEDULED",
  "BANK_PROCESSING",
  "IN_PROCESSING",
  "BLOCKED",
]);
// Status de autorização de ação crítica (2FA)
const STATUS_TRANSFERENCIA_INTERMEDIARIA_APROVACAO_ASAAS = new Set([
  "AWAITING_CRITICAL_ACTION_AUTHORIZATION",
]);
// Oficial: DONE | Compatibilidade legada: CONFIRMED
const STATUS_TRANSFERENCIA_CONCLUIDA_ASAAS = new Set(["DONE", "CONFIRMED"]);
// Oficiais: FAILED, CANCELLED
const STATUS_TRANSFERENCIA_FALHA_ASAAS = new Set(["FAILED", "CANCELLED"]);
// Compatibilidade legada: REVERSED, REFUNDED
const STATUS_TRANSFERENCIA_ESTORNO_ASAAS = new Set(["REVERSED", "REFUNDED"]);
const EVENTOS_RECONHECIDOS_WEBHOOK_ASAAS = new Set<string>([
  ...PAGAS,
  "PAYMENT_CREATED",
  "PAYMENT_OVERDUE",
  ...EVENTOS_WEBHOOK_TRANSFERENCIA_OFICIAL_ASAAS,
  ...EVENTOS_WEBHOOK_TRANSFERENCIA_LEGADO_ASAAS,
]);
const MOTIVOS_REJEICAO_AUDITADA = new Set([
  "nao_encontrada",
  "valor_divergente",
  "valor_confirmado_obrigatorio",
  "valor_confirmado_invalido",
  "referencia_ausente",
  "referencia_divergente",
  "txid_ausente",
  "txid_divergente",
  "txid_tentativa_encerrada",
  "txid_outro_pagamento",
  "status_oficial_incompativel",
  "status_terminal",
  "transicao_invalida",
  "cobranca_cancelada",
  "taxa_superior_cobranca",
]);
const MOTIVOS_CONFLITO_TENTATIVA_ANTIGA = new Set([
  "txid_divergente",
  "txid_tentativa_encerrada",
  "txid_outro_pagamento",
]);

function ehTransferIdValido(transferId: string): boolean {
  if (transferId.length === 0 || /\s/.test(transferId)) return false;
  for (let i = 0; i < transferId.length; i++) {
    const code = transferId.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export interface WebhookAsaasDeps {
  supabaseAdmin: any;
  obterCobrancaAsaas: (cobrancaId: string) => Promise<CobrancaOficialAsaas>;
  obterTransferenciaAsaas: (transferenciaId: string) => Promise<TransferenciaAsaas>;
  webhookToken?: string;
  asaasApiKey?: string;
}

/**
 * Comparação em tempo constante do token do webhook Asaas (ACH-06).
 * Bloqueia tokens vazios ou iguais à chave principal da API Asaas.
 */
export function validarTokenWebhookAsaas(
  recebido: string | null | undefined,
  esperado: string | null | undefined,
  apiKey?: string | null,
): boolean {
  const tokenRecebido = (recebido ?? "").trim();
  const tokenEsperado = (esperado ?? "").trim();
  if (!tokenRecebido || !tokenEsperado) return false;

  if (apiKey && tokenEsperado === apiKey.trim()) {
    console.error(
      "[webhook asaas] Configuração inválida: ASAAS_WEBHOOK_TOKEN não pode ser igual à ASAAS_API_KEY.",
    );
    return false;
  }

  const hashRecebido = createHash("sha256").update(tokenRecebido, "utf8").digest();
  const hashEsperado = createHash("sha256").update(tokenEsperado, "utf8").digest();
  return timingSafeEqual(hashRecebido, hashEsperado);
}

function exigirSemErro(error: { message?: string } | null | undefined, contexto: string): void {
  if (error) {
    throw new Error(`[webhook asaas] ${contexto}: ${error.message ?? "erro de persistência"}`);
  }
}

async function registrarAlertaAuditoria(
  supabaseAdmin: any,
  dados: {
    empresaId: string;
    acao: string;
    recursoTipo: string;
    recursoId: string;
    detalhes: Record<string, unknown>;
  },
): Promise<void> {
  const { error } = await supabaseAdmin.from("logs_auditoria").insert({
    empresa_id: dados.empresaId,
    ator_id: "00000000-0000-0000-0000-000000000000",
    ator_contexto: "sistema",
    acao: dados.acao,
    recurso_tipo: dados.recursoTipo,
    recurso_id: dados.recursoId,
    resultado: "alerta",
    detalhes: dados.detalhes,
  });
  if (error) {
    throw new Error(
      `[webhook asaas] Falha ao gravar alerta de auditoria (${dados.acao}): ${error.message ?? "erro"}`,
    );
  }
}

/**
 * Persiste divergência financeira de forma durável e idempotente (`auditoria_inconsistencias_financeiras`
 * + `logs_auditoria`) e, quando houver pagamento interno identificável, mantém-no protegido em
 * `reconciliacao_pendente` sem liberar a reserva financeira.
 */
async function registrarDivergenciaPersistente(
  supabaseAdmin: any,
  dados: {
    tipoInconsistencia: string;
    recursoTipo: string;
    recursoId: string;
    detalhes: Record<string, unknown>;
    empresaId?: string | null;
    acaoAuditoria?: string | null;
    pagamentoIdParaProteger?: string | null;
    motivoProtecao?: string;
    txidParaPreservar?: string | null;
  },
): Promise<void> {
  const { data: resDiv, error: errDiv } = await supabaseAdmin.rpc(
    "registrar_divergencia_financeira",
    {
      _tipo_inconsistencia: dados.tipoInconsistencia,
      _recurso_tipo: dados.recursoTipo,
      _recurso_id: dados.recursoId,
      _detalhes: dados.detalhes,
      _empresa_id: dados.empresaId ?? null,
      _acao_auditoria: dados.acaoAuditoria ?? null,
    },
  );
  exigirSemErro(errDiv, `registrar_divergencia_financeira(${dados.tipoInconsistencia})`);
  if (!resDiv || typeof resDiv !== "object" || (resDiv as { ok?: boolean }).ok !== true) {
    throw new Error(
      `[webhook asaas] registrar_divergencia_financeira(${dados.tipoInconsistencia}) não confirmou persistência.`,
    );
  }

  if (dados.pagamentoIdParaProteger) {
    const { data: resRec, error: errRec } = await supabaseAdmin.rpc(
      "marcar_pagamento_reconciliacao_pendente",
      {
        _pagamento_id: dados.pagamentoIdParaProteger,
        _motivo:
          dados.motivoProtecao ??
          `Divergência detectada no webhook Asaas (${dados.tipoInconsistencia}); requer revisão manual.`,
        _txid: dados.txidParaPreservar ?? null,
      },
    );
    exigirSemErro(errRec, "marcar_pagamento_reconciliacao_pendente (divergência webhook)");

    const resultadoRec = resRec as {
      ok?: boolean;
      conflito_txid?: boolean;
      motivo?: string;
      erro?: string;
    } | null;
    if (
      resultadoRec &&
      (resultadoRec.conflito_txid === true ||
        resultadoRec.motivo === "txid_divergente" ||
        resultadoRec.motivo === "txid_tentativa_encerrada" ||
        resultadoRec.motivo === "txid_outro_pagamento")
    ) {
      // PostgreSQL preservou o TXID original, manteve a reserva ativa e auditou o conflito
      console.warn(
        `[webhook asaas] Conflito de TXID protegido pelo banco para pagamento ${dados.pagamentoIdParaProteger}:`,
        resultadoRec,
      );
      return;
    }
    if (!resultadoRec || resultadoRec.ok !== true) {
      throw new Error(
        resultadoRec?.erro ??
          "[webhook asaas] Falha ao proteger pagamento em reconciliacao_pendente.",
      );
    }
  }
}

async function localizarPagamentoPorTxidOuRef(
  supabaseAdmin: any,
  opcoes: { txid?: string | null; referencia?: string | null },
): Promise<{ id: string; valor: number; status: string; txid_parceiro: string | null } | null> {
  const ref = opcoes.referencia?.trim();
  if (ref) {
    const { data, error } = await supabaseAdmin
      .from("pagamentos")
      .select("id, valor, status, txid_parceiro")
      .eq("id", ref)
      .maybeSingle();
    if (!error && data) return data;
  }

  const txid = opcoes.txid?.trim();
  if (txid) {
    const { data, error } = await supabaseAdmin
      .from("pagamentos")
      .select("id, valor, status, txid_parceiro")
      .eq("txid_parceiro", txid)
      .maybeSingle();
    if (!error && data) return data;
  }

  return null;
}

export async function processarWebhookAsaasRequest(
  request: Request,
  deps?: Partial<WebhookAsaasDeps>,
): Promise<Response> {
  const esperado = deps?.webhookToken ?? process.env["ASAAS_WEBHOOK_TOKEN"];
  const apiKey = deps?.asaasApiKey ?? process.env["ASAAS_API_KEY"];
  const recebido = request.headers.get("asaas-access-token");

  if (!validarTokenWebhookAsaas(recebido, esperado, apiKey)) {
    return new Response("Unauthorized", { status: 401 });
  }

  let corpo: EventoAsaasWebhook;
  try {
    corpo = (await request.json()) as EventoAsaasWebhook;
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  const supabaseAdmin =
    deps?.supabaseAdmin ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;
  const obterCobrancaAsaas =
    deps?.obterCobrancaAsaas ?? (await import("@/lib/asaas.server")).obterCobrancaAsaas;
  const obterTransferenciaAsaas =
    deps?.obterTransferenciaAsaas ?? (await import("@/lib/asaas.server")).obterTransferenciaAsaas;

  const evento = corpo.event ?? "";
  const chaveIdempotencia = gerarChaveWebhookAsaas(corpo);

  // 1. Aquisição atômica de lease exclusivo no PostgreSQL ANTES de qualquer efeito financeiro (ACH-07)
  const { data: lease, error: erroLease } = await supabaseAdmin.rpc("adquirir_lease_webhook", {
    _chave_idempotencia: chaveIdempotencia,
    _evento: evento,
    _payload: corpo,
    _lease_segundos: 300,
    _max_tentativas: 5,
    _evento_provedor_id: typeof corpo.id === "string" ? corpo.id : null,
  });

  if (erroLease || !lease || typeof lease !== "object") {
    console.error("[webhook asaas] Falha ao adquirir lease atômico:", erroLease);
    return new Response("Erro interno de concorrência", { status: 500 });
  }

  const acaoLease = (lease as { acao?: string }).acao;
  const leaseToken = (lease as { lease_token?: string }).lease_token;

  if (acaoLease === "ja_processado" || acaoLease === "em_processamento") {
    return new Response("ok", { status: 200 });
  }

  if (acaoLease === "limite_excedido") {
    console.error(
      `[webhook asaas] Evento ${chaveIdempotencia} atingiu limite de tentativas. Requer reconciliação manual.`,
    );
    return new Response(
      "Limite de tentativas excedido para o evento. Requer reconciliação manual.",
      {
        status: 500,
      },
    );
  }

  if (acaoLease !== "processar" || !leaseToken) {
    return new Response("Erro ao adquirir lease do evento", { status: 500 });
  }

  // Controle persistente de eventos encaminhados para revisão manual (evita loops infinitos e liquidação indevida)
  let motivoRevisaoManual: string | null = null;

  // Cache por requisição da consulta oficial ao Asaas para evitar chamadas duplicadas
  let cobrancaOficialCache: CobrancaOficialAsaas | null | undefined;
  const consultarCobrancaOficial = async (parceiroId: string): Promise<CobrancaOficialAsaas> => {
    if (cobrancaOficialCache !== undefined && cobrancaOficialCache !== null) {
      return cobrancaOficialCache;
    }
    const oficial = await obterCobrancaAsaas(parceiroId);
    if (!oficial || !oficial.id) {
      throw new Error(`API do Asaas retornou resposta inválida para cobrança ${parceiroId}.`);
    }
    cobrancaOficialCache = oficial;
    return oficial;
  };

  try {
    // 2. Confirmação de fatura SaaS da plataforma (ACH-01, ACH-04)
    if (PAGAS.has(evento) && (corpo.payment?.id || corpo.payment?.externalReference)) {
      const faturaIdRef = corpo.payment.externalReference;
      const parceiroId = corpo.payment.id?.trim();

      let faturaPlataforma: {
        id: string;
        status: string;
        total: number;
        empresa_id: string;
        referencia_provedor?: string | null;
      } | null = null;

      if (faturaIdRef) {
        const { data: f, error: errF } = await supabaseAdmin
          .from("faturas_plataforma")
          .select("id, status, total, empresa_id, referencia_provedor")
          .eq("id", faturaIdRef)
          .maybeSingle();
        exigirSemErro(errF, "consultar fatura_plataforma por id");
        if (f) faturaPlataforma = f;
      }

      if (!faturaPlataforma && parceiroId) {
        const { data: f, error: errF } = await supabaseAdmin
          .from("faturas_plataforma")
          .select("id, status, total, empresa_id, referencia_provedor")
          .eq("referencia_provedor", parceiroId)
          .maybeSingle();
        exigirSemErro(errF, "consultar fatura_plataforma por referencia_provedor");
        if (f) faturaPlataforma = f;
      }

      if (
        faturaPlataforma &&
        (faturaPlataforma.status === "pago" || faturaPlataforma.status === "paga")
      ) {
        if (
          faturaPlataforma.referencia_provedor &&
          parceiroId &&
          faturaPlataforma.referencia_provedor !== parceiroId
        ) {
          await registrarAlertaAuditoria(supabaseAdmin, {
            empresaId: faturaPlataforma.empresa_id,
            acao: "fatura_plataforma_pagamento_duplicado_alerta",
            recursoTipo: "fatura_plataforma",
            recursoId: faturaPlataforma.id,
            detalhes: {
              fatura_id: faturaPlataforma.id,
              cobranca_original_id: faturaPlataforma.referencia_provedor,
              cobranca_duplicada_id: parceiroId,
              valor_recebido: corpo.payment?.value,
              evento,
            },
          });
        }
      } else if (faturaPlataforma) {
        if (!parceiroId) {
          throw new Error(
            `Fatura ${faturaPlataforma.id} sem identificador de cobrança no Asaas para confirmação oficial.`,
          );
        }

        const cobrancaOficial = await consultarCobrancaOficial(parceiroId);

        let cobrancaConfirmada = true;
        const refOficialFatura = (cobrancaOficial.externalReference ?? "").trim();

        if (cobrancaOficial.id.trim() !== parceiroId) {
          const motivo = `ID da cobrança retornado pelo Asaas (${cobrancaOficial.id}) diverge do consultado (${parceiroId}).`;
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "fatura_plataforma_id_divergente",
            recursoTipo: "fatura_plataforma",
            recursoId: faturaPlataforma.id,
            empresaId: faturaPlataforma.empresa_id,
            detalhes: {
              parceiro_id_consultado: parceiroId,
              parceiro_id_retornado: cobrancaOficial.id,
              evento,
            },
          });
          motivoRevisaoManual = motivo;
          cobrancaConfirmada = false;
        } else if (!STATUS_COBRANCA_PAGA_ASAAS.has(cobrancaOficial.status)) {
          cobrancaConfirmada = false;
        } else if (!refOficialFatura || refOficialFatura !== faturaPlataforma.id) {
          const motivo = `Referência externa da fatura ${faturaPlataforma.id} ausente ou divergente (${refOficialFatura || "ausente"}).`;
          await registrarAlertaAuditoria(supabaseAdmin, {
            empresaId: faturaPlataforma.empresa_id,
            acao: "fatura_plataforma_referencia_divergente_alerta",
            recursoTipo: "fatura_plataforma",
            recursoId: faturaPlataforma.id,
            detalhes: {
              parceiro_id: parceiroId,
              referencia_esperada: faturaPlataforma.id,
              referencia_recebida: cobrancaOficial.externalReference ?? null,
            },
          });
          motivoRevisaoManual = motivo;
          cobrancaConfirmada = false;
        }

        if (cobrancaConfirmada) {
          if (
            typeof cobrancaOficial.value !== "number" ||
            !Number.isFinite(cobrancaOficial.value) ||
            cobrancaOficial.value <= 0
          ) {
            throw new Error(`Cobrança ${parceiroId} sem valor numérico confirmado na API Asaas.`);
          }

          const valorOficialCentavos = parseParaCentavos(cobrancaOficial.value);

          const { data: resRpc, error: errRpc } = await supabaseAdmin.rpc(
            "liquidar_fatura_plataforma_asaas",
            {
              _fatura_id: faturaPlataforma.id,
              _parceiro_id: parceiroId,
              _valor: centavosParaReais(valorOficialCentavos),
              _referencia_externa: refOficialFatura,
            },
          );

          if (errRpc) {
            const msg = errRpc.message ?? "Falha na liquidação transacional da fatura SaaS";
            if (msg.includes("diverge do total da fatura")) {
              await registrarAlertaAuditoria(supabaseAdmin, {
                empresaId: faturaPlataforma.empresa_id,
                acao: "fatura_plataforma_valor_divergente_alerta",
                recursoTipo: "fatura_plataforma",
                recursoId: faturaPlataforma.id,
                detalhes: {
                  parceiro_id: parceiroId,
                  valor_esperado: faturaPlataforma.total,
                  valor_confirmado_centavos: valorOficialCentavos,
                  erro: msg,
                },
              });
              motivoRevisaoManual = msg;
            } else {
              throw new Error(msg);
            }
          } else {
            const resultadoFatura = resRpc as {
              ok?: boolean;
              motivo?: string;
              erro?: string;
            } | null;
            if (!resultadoFatura?.ok) {
              if (
                resultadoFatura?.motivo &&
                MOTIVOS_REJEICAO_AUDITADA.has(resultadoFatura.motivo)
              ) {
                motivoRevisaoManual =
                  resultadoFatura.erro ??
                  `Liquidação de fatura SaaS bloqueada (${resultadoFatura.motivo}).`;
              } else {
                throw new Error(
                  resultadoFatura?.erro ??
                    "RPC liquidar_fatura_plataforma_asaas recusou a liquidação.",
                );
              }
            }
          }
        }
      }
    }

    // 2.1 Confirmação atômica de cobrança de funding/cliente (ACH-02, ACH-03, ACH-08 e P0 Referência Obrigatória)
    if (PAGAS.has(evento) && corpo.payment?.id) {
      const parceiroId = corpo.payment.id.trim();
      const { data: cobrancaExistente, error: errBuscaCobranca } = await supabaseAdmin
        .from("cobrancas")
        .select("id, empresa_id, status, valor, parceiro_cobranca_id")
        .eq("parceiro_cobranca_id", parceiroId)
        .maybeSingle();
      exigirSemErro(errBuscaCobranca, "consultar cobranca por parceiro_cobranca_id");

      if (cobrancaExistente) {
        const cobrancaOficial = await consultarCobrancaOficial(parceiroId);

        if (cobrancaOficial.id.trim() !== parceiroId) {
          const motivo = `ID remoto da cobrança (${cobrancaOficial.id}) diverge do ID consultado (${parceiroId}).`;
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "cobranca_id_remoto_divergente",
            recursoTipo: "cobranca",
            recursoId: cobrancaExistente.id,
            empresaId: cobrancaExistente.empresa_id ?? null,
            detalhes: {
              parceiro_id_consultado: parceiroId,
              parceiro_id_retornado: cobrancaOficial.id,
              evento,
            },
          });
          motivoRevisaoManual = motivo;
        } else if (!STATUS_COBRANCA_PAGA_ASAAS.has(cobrancaOficial.status)) {
          console.warn(
            `[webhook asaas] Cobrança de funding ${parceiroId} ainda não está paga no Asaas (${cobrancaOficial.status}).`,
          );
        } else {
          const refOficial = (cobrancaOficial.externalReference ?? "").trim();

          if (!refOficial) {
            const motivo = `Cobrança de funding ${parceiroId} sem externalReference na API oficial do Asaas.`;
            await registrarDivergenciaPersistente(supabaseAdmin, {
              tipoInconsistencia: "cobranca_referencia_ausente",
              recursoTipo: "cobranca",
              recursoId: cobrancaExistente.id,
              empresaId: cobrancaExistente.empresa_id ?? null,
              detalhes: {
                parceiro_cobranca_id: parceiroId,
                referencia_esperada: cobrancaExistente.id,
                referencia_recebida: cobrancaOficial.externalReference ?? null,
                evento,
              },
            });
            motivoRevisaoManual = motivo;
          } else if (refOficial !== cobrancaExistente.id) {
            const motivo = `externalReference da cobrança ${parceiroId} (${refOficial}) diverge da cobrança interna (${cobrancaExistente.id}).`;
            await registrarDivergenciaPersistente(supabaseAdmin, {
              tipoInconsistencia: "cobranca_referencia_divergente",
              recursoTipo: "cobranca",
              recursoId: cobrancaExistente.id,
              empresaId: cobrancaExistente.empresa_id ?? null,
              detalhes: {
                parceiro_cobranca_id: parceiroId,
                referencia_esperada: cobrancaExistente.id,
                referencia_recebida: refOficial,
                evento,
              },
            });
            motivoRevisaoManual = motivo;
          } else if (
            typeof cobrancaOficial.value !== "number" ||
            !Number.isFinite(cobrancaOficial.value) ||
            cobrancaOficial.value <= 0
          ) {
            const motivo = `Cobrança de funding ${parceiroId} retornou valor oficial inválido/ausente na API Asaas.`;
            await registrarDivergenciaPersistente(supabaseAdmin, {
              tipoInconsistencia: "cobranca_valor_invalido_api",
              recursoTipo: "cobranca",
              recursoId: cobrancaExistente.id,
              empresaId: cobrancaExistente.empresa_id ?? null,
              detalhes: {
                parceiro_cobranca_id: parceiroId,
                valor_recebido: cobrancaOficial.value ?? null,
                evento,
              },
            });
            motivoRevisaoManual = motivo;
          } else {
            const valorOficialCentavos = parseParaCentavos(cobrancaOficial.value);

            const { data: resFunding, error: errFunding } = await supabaseAdmin.rpc(
              "liquidar_cobranca_funding_asaas",
              {
                _parceiro_cobranca_id: parceiroId,
                _valor_confirmado: centavosParaReais(valorOficialCentavos),
                _referencia_externa: refOficial,
              },
            );

            exigirSemErro(errFunding, "liquidar_cobranca_funding_asaas");

            const resultado = resFunding as { ok?: boolean; motivo?: string; erro?: string } | null;
            if (!resultado?.ok) {
              if (resultado?.motivo && MOTIVOS_REJEICAO_AUDITADA.has(resultado.motivo)) {
                motivoRevisaoManual =
                  resultado.erro ?? `Liquidação de funding bloqueada (${resultado.motivo}).`;
              } else {
                throw new Error(
                  resultado?.erro ?? "Falha na liquidação transacional de cobrança de funding.",
                );
              }
            }
          }
        }
      }
    }

    // 2.2 Eventos de vencimento — nunca rebaixam cobranças ou faturas já pagas/canceladas (ACH-05)
    if (evento === "PAYMENT_OVERDUE" && corpo.payment?.id) {
      const paymentIdLimpo = corpo.payment.id.trim();
      const paymentIdSeguro = /^[a-zA-Z0-9_-]{1,120}$/.test(paymentIdLimpo);
      if (paymentIdSeguro) {
        const { error: errVencCobranca } = await supabaseAdmin
          .from("cobrancas")
          .update({ status: "vencido" })
          .eq("parceiro_cobranca_id", paymentIdLimpo)
          .not("status", "in", "(pago,cancelado)");
        exigirSemErro(errVencCobranca, "atualizar vencimento de cobranca");

        const refLimpa = (corpo.payment.externalReference ?? "").trim();
        const refEhUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          refLimpa,
        );
        const filtroFatura = refEhUuid
          ? `referencia_provedor.eq.${paymentIdLimpo},id.eq.${refLimpa}`
          : `referencia_provedor.eq.${paymentIdLimpo}`;

        const { error: errVencFatura } = await supabaseAdmin
          .from("faturas_plataforma")
          .update({ status: "vencida", atualizado_em: new Date().toISOString() })
          .or(filtroFatura)
          .not("status", "in", "(pago,paga,cancelada)");
        exigirSemErro(errVencFatura, "atualizar vencimento de fatura_plataforma");
      }
    }

    // 2.5 Eventos intermediários oficiais de transferência Asaas:
    //     TRANSFER_CREATED, TRANSFER_PENDING, TRANSFER_IN_BANK_PROCESSING, TRANSFER_BLOCKED
    //     Regras obrigatórias: consulta GET /v3/transfers/{id}, identidade/valor validados,
    //     persistência do status oficial real (inclusive BLOCKED), ZERO débito/crédito/estorno/
    //     liberação de reserva/rotação e proteção contra eventos atrasados ou de tentativas antigas.
    if (ehEventoTransferenciaIntermediarioAsaas(evento)) {
      const transferId = (corpo.transfer?.id ?? "").trim();
      const refWebhook = (corpo.transfer?.externalReference ?? "").trim();

      if (!ehTransferIdValido(transferId)) {
        const motivo = `Evento ${evento} recebido sem identificador válido da transferência no Asaas.`;
        await registrarDivergenciaPersistente(supabaseAdmin, {
          tipoInconsistencia: "transferencia_intermediaria_webhook_sem_id",
          recursoTipo: refWebhook ? "pagamento" : "webhook_evento",
          recursoId: refWebhook || chaveIdempotencia,
          detalhes: { evento, chave_idempotencia: chaveIdempotencia, transfer: corpo.transfer },
          pagamentoIdParaProteger: refWebhook || null,
          motivoProtecao: motivo,
        });
        motivoRevisaoManual = motivo;
      } else {
        const transferenciaOficial = await obterTransferenciaAsaas(transferId);

        const idOficial = (transferenciaOficial?.id ?? "").trim();
        const refOficial = (transferenciaOficial?.externalReference ?? "").trim();
        const statusOficial = (transferenciaOficial?.status ?? "").trim().toUpperCase();

        const podeProtegerPagamento = (
          pag: { id: string; status: string } | null,
        ): string | null => {
          if (!pag) return null;
          if (pag.status === "executado" || pag.status === "estornado") return null;
          return pag.id;
        };

        if (!transferenciaOficial || !idOficial) {
          const motivo = `API oficial do Asaas retornou resposta incompleta para transferência ${transferId} em ${evento}.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_intermediaria_resposta_incompleta_api",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id_consultado: transferId,
              resposta: transferenciaOficial,
            },
            pagamentoIdParaProteger: podeProtegerPagamento(pagAlvo),
            motivoProtecao: motivo,
            txidParaPreservar: transferId,
          });
          motivoRevisaoManual = motivo;
        } else if (idOficial !== transferId) {
          const motivo = `ID da transferência retornado pela API (${idOficial}) diverge do ID consultado (${transferId}) em ${evento}.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook || refOficial,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_intermediaria_id_divergente",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id_consultado: transferId,
              transfer_id_retornado: idOficial,
              referencia_webhook: refWebhook || null,
              referencia_oficial: refOficial || null,
            },
            pagamentoIdParaProteger: podeProtegerPagamento(pagAlvo),
            motivoProtecao: motivo,
          });
          motivoRevisaoManual = motivo;
        } else if (!refOficial) {
          const motivo = `Transferência ${transferId} em ${evento} retornada pelo Asaas sem externalReference obrigatória.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_intermediaria_referencia_ausente",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id: transferId,
              referencia_webhook: refWebhook || null,
              referencia_oficial: transferenciaOficial.externalReference ?? null,
            },
            pagamentoIdParaProteger: podeProtegerPagamento(pagAlvo),
            motivoProtecao: motivo,
            txidParaPreservar: transferId,
          });
          motivoRevisaoManual = motivo;
        } else if (refWebhook && refOficial !== refWebhook) {
          const motivo = `Referência externa oficial (${refOficial}) diverge da referência do webhook (${refWebhook}) em ${evento}.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_intermediaria_referencia_divergente",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id: transferId,
              referencia_webhook: refWebhook,
              referencia_oficial: refOficial,
            },
            pagamentoIdParaProteger: podeProtegerPagamento(pagAlvo),
            motivoProtecao: motivo,
          });
          motivoRevisaoManual = motivo;
        } else if (
          typeof transferenciaOficial.value !== "number" ||
          !Number.isFinite(transferenciaOficial.value) ||
          transferenciaOficial.value <= 0
        ) {
          const motivo = `Transferência ${transferId} em ${evento} sem valor numérico válido na API oficial do Asaas.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            referencia: refOficial,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_intermediaria_valor_ausente_api",
            recursoTipo: "pagamento",
            recursoId: refOficial,
            detalhes: {
              evento,
              transfer_id: transferId,
              valor_recebido: transferenciaOficial.value ?? null,
            },
            pagamentoIdParaProteger: podeProtegerPagamento(pagAlvo) ?? refOficial,
            motivoProtecao: motivo,
            txidParaPreservar: transferId,
          });
          motivoRevisaoManual = motivo;
        } else {
          let valorConfirmadoCentavos: number | null = null;
          let prosseguir = true;
          const pagInterno = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            referencia: refOficial,
          });

          try {
            valorConfirmadoCentavos = parseParaCentavos(transferenciaOficial.value);
          } catch {
            const motivo = `Valor da transferência ${transferId} possui precisão monetária inválida (${transferenciaOficial.value}) em ${evento}.`;
            await registrarDivergenciaPersistente(supabaseAdmin, {
              tipoInconsistencia: "transferencia_intermediaria_valor_precisao_invalida",
              recursoTipo: "pagamento",
              recursoId: refOficial,
              detalhes: {
                evento,
                transfer_id: transferId,
                valor_recebido: transferenciaOficial.value,
              },
              pagamentoIdParaProteger: podeProtegerPagamento(pagInterno),
              motivoProtecao: motivo,
              txidParaPreservar: transferId,
            });
            motivoRevisaoManual = motivo;
            prosseguir = false;
          }

          if (prosseguir && valorConfirmadoCentavos !== null) {
            const txidAtualInterno = pagInterno?.txid_parceiro?.trim() || null;

            if (txidAtualInterno && txidAtualInterno !== idOficial) {
              // Evento atrasado/conflitante referente a tentativa anterior já rotacionada:
              // audita divergência SEM alterar tentativa atual, TXID, reserva ou razão contábil
              const motivo = `Evento intermediário ${evento} para transferência ${idOficial} diverge do TXID atual (${txidAtualInterno}) do pagamento ${refOficial}; tentativa atual preservada.`;
              await registrarDivergenciaPersistente(supabaseAdmin, {
                tipoInconsistencia: "transferencia_intermediaria_txid_tentativa_antiga",
                recursoTipo: "pagamento",
                recursoId: refOficial,
                detalhes: {
                  evento,
                  transfer_id_recebido: idOficial,
                  txid_atual_pagamento: txidAtualInterno,
                  status_oficial: statusOficial || null,
                },
              });
              motivoRevisaoManual = motivo;
              prosseguir = false;
            } else if (pagInterno && typeof pagInterno.valor === "number") {
              const valorCentavosInterno = parseParaCentavos(pagInterno.valor);
              if (valorConfirmadoCentavos !== valorCentavosInterno) {
                const motivo = `Valor da transferência ${transferId} (${centavosParaReais(valorConfirmadoCentavos).toFixed(2)}) diverge do pagamento ${refOficial} (${centavosParaReais(valorCentavosInterno).toFixed(2)}) em ${evento}.`;
                await registrarDivergenciaPersistente(supabaseAdmin, {
                  tipoInconsistencia: "transferencia_intermediaria_valor_divergente",
                  recursoTipo: "pagamento",
                  recursoId: refOficial,
                  detalhes: {
                    evento,
                    transfer_id: transferId,
                    valor_esperado_centavos: valorCentavosInterno,
                    valor_confirmado_centavos: valorConfirmadoCentavos,
                    status_oficial: statusOficial || null,
                  },
                  pagamentoIdParaProteger: podeProtegerPagamento(pagInterno),
                  motivoProtecao: motivo,
                });
                motivoRevisaoManual = motivo;
                prosseguir = false;
              }
            }
          }

          if (prosseguir && valorConfirmadoCentavos !== null) {
            const ehProcessando =
              STATUS_TRANSFERENCIA_INTERMEDIARIA_PROCESSANDO_ASAAS.has(statusOficial);
            const ehAprovacao =
              STATUS_TRANSFERENCIA_INTERMEDIARIA_APROVACAO_ASAAS.has(statusOficial);

            if (ehProcessando || ehAprovacao) {
              const statusFinalIntermediario: "processando" | "aguardando_aprovacao" = ehAprovacao
                ? "aguardando_aprovacao"
                : "processando";
              const erroIntermediario =
                statusOficial === "BLOCKED"
                  ? transferenciaOficial.failReason ||
                    corpo.transfer?.failReason ||
                    "Transferência bloqueada no Asaas (BLOCKED); aguardando resolução oficial com reserva financeira preservada."
                  : ehAprovacao
                    ? "Aguardando autorização de segurança 2FA no Asaas."
                    : null;

              const { data: resInterm, error: errInterm } = await supabaseAdmin.rpc(
                "efetivar_pagamento_pix_db",
                {
                  _pagamento_id: refOficial,
                  _empresa_id: null,
                  _status_final: statusFinalIntermediario,
                  _txid: idOficial,
                  _executado_em: null,
                  _erro: erroIntermediario,
                  _chave_pix: null,
                  _descricao_debito: null,
                  _valor_confirmado_centavos: valorConfirmadoCentavos,
                  _status_oficial_asaas: statusOficial,
                },
              );
              exigirSemErro(errInterm, `efetivar_pagamento_pix_db (webhook ${evento})`);

              const resultado = resInterm as {
                ok?: boolean;
                motivo?: string;
                erro?: string;
              } | null;

              if (!resultado?.ok) {
                if (resultado?.motivo && MOTIVOS_REJEICAO_AUDITADA.has(resultado.motivo)) {
                  const motivo =
                    resultado.erro ??
                    `Atualização intermediária (${evento}) bloqueada com auditoria (${resultado.motivo}).`;
                  if (MOTIVOS_CONFLITO_TENTATIVA_ANTIGA.has(resultado.motivo)) {
                    await registrarDivergenciaPersistente(supabaseAdmin, {
                      tipoInconsistencia: `webhook_transfer_intermediario_${resultado.motivo}`,
                      recursoTipo: "pagamento",
                      recursoId: refOficial,
                      detalhes: {
                        evento,
                        transfer_id: idOficial,
                        valor_confirmado_centavos: valorConfirmadoCentavos,
                        status_oficial: statusOficial,
                        motivo: resultado.motivo,
                        erro: resultado.erro ?? null,
                      },
                    });
                  } else if (
                    resultado.motivo === "nao_encontrada" ||
                    resultado.motivo === "status_terminal" ||
                    resultado.motivo === "transicao_invalida"
                  ) {
                    await registrarDivergenciaPersistente(supabaseAdmin, {
                      tipoInconsistencia: `webhook_transfer_intermediario_${resultado.motivo}`,
                      recursoTipo:
                        resultado.motivo === "nao_encontrada" ? "transferencia" : "pagamento",
                      recursoId: resultado.motivo === "nao_encontrada" ? idOficial : refOficial,
                      detalhes: {
                        evento,
                        transfer_id: idOficial,
                        referencia_oficial: refOficial,
                        status_oficial: statusOficial,
                        motivo: resultado.motivo,
                        erro: resultado.erro ?? null,
                      },
                    });
                  } else {
                    await registrarDivergenciaPersistente(supabaseAdmin, {
                      tipoInconsistencia: `webhook_transfer_intermediario_${resultado.motivo}`,
                      recursoTipo: "pagamento",
                      recursoId: refOficial,
                      detalhes: {
                        evento,
                        transfer_id: idOficial,
                        valor_confirmado_centavos: valorConfirmadoCentavos,
                        status_oficial: statusOficial,
                        motivo: resultado.motivo,
                        erro: resultado.erro ?? null,
                      },
                      pagamentoIdParaProteger: podeProtegerPagamento(pagInterno),
                      motivoProtecao: motivo,
                      txidParaPreservar: idOficial,
                    });
                  }
                  motivoRevisaoManual = motivo;
                } else {
                  throw new Error(
                    resultado?.erro ??
                      `Falha ao persistir status intermediário (${evento}) via RPC transacional.`,
                  );
                }
              }
            } else if (
              STATUS_TRANSFERENCIA_CONCLUIDA_ASAAS.has(statusOficial) ||
              STATUS_TRANSFERENCIA_FALHA_ASAAS.has(statusOficial) ||
              STATUS_TRANSFERENCIA_ESTORNO_ASAAS.has(statusOficial)
            ) {
              // Evento intermediário chegou atrasado quando a transferência já está em estado terminal no Asaas.
              // NUNCA debitar, creditar, estornar ou liberar reserva a partir de evento intermediário.
              const jaTerminalCompativel =
                (STATUS_TRANSFERENCIA_CONCLUIDA_ASAAS.has(statusOficial) &&
                  pagInterno?.status === "executado") ||
                (STATUS_TRANSFERENCIA_FALHA_ASAAS.has(statusOficial) &&
                  pagInterno?.status === "falhou") ||
                (STATUS_TRANSFERENCIA_ESTORNO_ASAAS.has(statusOficial) &&
                  pagInterno?.status === "estornado");

              if (!jaTerminalCompativel) {
                const motivo = `Evento intermediário ${evento} recebeu status terminal ${statusOficial} na consulta oficial do Asaas para transferência ${idOficial}; nenhum efeito financeiro foi aplicado fora do evento terminal/reconciliação.`;
                await registrarDivergenciaPersistente(supabaseAdmin, {
                  tipoInconsistencia: "transferencia_intermediaria_status_terminal_divergente",
                  recursoTipo: "pagamento",
                  recursoId: refOficial,
                  detalhes: {
                    evento,
                    transfer_id: idOficial,
                    status_oficial: statusOficial,
                    status_pagamento_interno: pagInterno?.status ?? null,
                  },
                });
                motivoRevisaoManual = motivo;
              }
            } else {
              // Status desconhecido/ausente no Asaas durante evento intermediário:
              // zero efeito financeiro, auditoria persistente e reserva protegida em reconciliacao_pendente.
              const motivo = `Status oficial desconhecido (${statusOficial || "ausente"}) retornado pelo Asaas durante evento ${evento} para transferência ${idOficial}.`;
              await registrarDivergenciaPersistente(supabaseAdmin, {
                tipoInconsistencia: "transferencia_intermediaria_status_desconhecido",
                recursoTipo: "pagamento",
                recursoId: refOficial,
                detalhes: {
                  evento,
                  transfer_id: idOficial,
                  status_oficial: statusOficial || null,
                },
                pagamentoIdParaProteger: podeProtegerPagamento(pagInterno) ?? refOficial,
                motivoProtecao: motivo,
                txidParaPreservar: idOficial,
              });
              motivoRevisaoManual = motivo;
            }
          }
        }
      }
    }

    // 3. P0 & Etapa 4 — Transferências Pix aos Freelancers: Confirmação com identidade exata (fail-closed)
    //    Oficial: TRANSFER_DONE | Compatibilidade legada: TRANSFER_CONFIRMED
    if (evento === "TRANSFER_DONE" || evento === "TRANSFER_CONFIRMED") {
      const transferId = (corpo.transfer?.id ?? "").trim();
      const refWebhook = (corpo.transfer?.externalReference ?? "").trim();

      if (!ehTransferIdValido(transferId)) {
        const motivo = `Evento ${evento} recebido sem identificador válido da transferência no Asaas.`;
        await registrarDivergenciaPersistente(supabaseAdmin, {
          tipoInconsistencia: "transferencia_webhook_sem_id",
          recursoTipo: refWebhook ? "pagamento" : "webhook_evento",
          recursoId: refWebhook || chaveIdempotencia,
          detalhes: { evento, chave_idempotencia: chaveIdempotencia, transfer: corpo.transfer },
          pagamentoIdParaProteger: refWebhook || null,
          motivoProtecao: motivo,
        });
        motivoRevisaoManual = motivo;
      } else {
        // Consulta obrigatória GET /transfers/{id} na API oficial do Asaas
        const transferenciaOficial = await obterTransferenciaAsaas(transferId);

        const idOficial = (transferenciaOficial?.id ?? "").trim();
        const refOficial = (transferenciaOficial?.externalReference ?? "").trim();
        const statusOficial = (transferenciaOficial?.status ?? "").trim().toUpperCase();

        if (!transferenciaOficial || !idOficial) {
          const motivo = `API oficial do Asaas retornou resposta incompleta para transferência ${transferId}.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_resposta_incompleta_api",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id_consultado: transferId,
              resposta: transferenciaOficial,
            },
            pagamentoIdParaProteger: pagAlvo?.id ?? null,
            motivoProtecao: motivo,
            txidParaPreservar: transferId,
          });
          motivoRevisaoManual = motivo;
        } else if (idOficial !== transferId) {
          const motivo = `ID da transferência retornado pela API (${idOficial}) diverge do ID consultado (${transferId}).`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook || refOficial,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_id_divergente",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id_consultado: transferId,
              transfer_id_retornado: idOficial,
              referencia_webhook: refWebhook || null,
              referencia_oficial: refOficial || null,
            },
            pagamentoIdParaProteger: pagAlvo?.id ?? null,
            motivoProtecao: motivo,
          });
          motivoRevisaoManual = motivo;
        } else if (!refOficial) {
          // P0: NUNCA aceitar externalReference nula ou vazia!
          const motivo = `Transferência ${transferId} retornada pelo Asaas sem externalReference obrigatória.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_referencia_ausente",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id: transferId,
              referencia_webhook: refWebhook || null,
              referencia_oficial: transferenciaOficial.externalReference ?? null,
            },
            pagamentoIdParaProteger: pagAlvo?.id ?? null,
            motivoProtecao: motivo,
            txidParaPreservar: transferId,
          });
          motivoRevisaoManual = motivo;
        } else if (refWebhook && refOficial !== refWebhook) {
          const motivo = `Referência externa oficial (${refOficial}) diverge da referência recebida no webhook (${refWebhook}).`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_referencia_divergente",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id: transferId,
              referencia_webhook: refWebhook,
              referencia_oficial: refOficial,
            },
            pagamentoIdParaProteger: pagAlvo?.id ?? null,
            motivoProtecao: motivo,
          });
          motivoRevisaoManual = motivo;
        } else if (!STATUS_TRANSFERENCIA_CONCLUIDA_ASAAS.has(statusOficial)) {
          const motivo = `Transferência ${transferId} não está concluída na API oficial do Asaas (status=${statusOficial || "ausente"}).`;
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_status_nao_concluido",
            recursoTipo: "pagamento",
            recursoId: refOficial,
            detalhes: {
              evento,
              transfer_id: transferId,
              status_oficial: statusOficial || null,
            },
          });
          motivoRevisaoManual = motivo;
        } else if (
          typeof transferenciaOficial.value !== "number" ||
          !Number.isFinite(transferenciaOficial.value) ||
          transferenciaOficial.value <= 0
        ) {
          const motivo = `Transferência ${transferId} sem valor numérico válido na API oficial do Asaas.`;
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "transferencia_valor_ausente_api",
            recursoTipo: "pagamento",
            recursoId: refOficial,
            detalhes: {
              evento,
              transfer_id: transferId,
              valor_recebido: transferenciaOficial.value ?? null,
            },
            pagamentoIdParaProteger: refOficial,
            motivoProtecao: motivo,
            txidParaPreservar: transferId,
          });
          motivoRevisaoManual = motivo;
        } else {
          let valorConfirmadoCentavos: number | null = null;
          try {
            valorConfirmadoCentavos = parseParaCentavos(transferenciaOficial.value);
          } catch {
            const motivo = `Valor da transferência ${transferId} possui precisão monetária inválida (${transferenciaOficial.value}).`;
            await registrarDivergenciaPersistente(supabaseAdmin, {
              tipoInconsistencia: "transferencia_valor_precisao_invalida",
              recursoTipo: "pagamento",
              recursoId: refOficial,
              detalhes: {
                evento,
                transfer_id: transferId,
                valor_recebido: transferenciaOficial.value,
              },
              pagamentoIdParaProteger: refOficial,
              motivoProtecao: motivo,
              txidParaPreservar: transferId,
            });
            motivoRevisaoManual = motivo;
          }

          if (valorConfirmadoCentavos !== null) {
            // Consolidação contábil unificada via RPC service_role com valor confirmado e status oficial obrigatórios
            const { data: resCons, error: errCons } = await supabaseAdmin.rpc(
              "efetivar_pagamento_pix_db",
              {
                _pagamento_id: refOficial,
                _empresa_id: null,
                _status_final: "executado",
                _txid: idOficial,
                _executado_em: new Date().toISOString(),
                _erro: null,
                _chave_pix: null,
                _descricao_debito: "Pix confirmado via Asaas",
                _valor_confirmado_centavos: valorConfirmadoCentavos,
                _status_oficial_asaas: statusOficial,
              },
            );
            exigirSemErro(errCons, "efetivar_pagamento_pix_db (webhook TRANSFER_DONE)");

            const resultado = resCons as { ok?: boolean; motivo?: string; erro?: string } | null;
            if (!resultado?.ok) {
              if (resultado?.motivo && MOTIVOS_REJEICAO_AUDITADA.has(resultado.motivo)) {
                const motivo =
                  resultado.erro ??
                  `Consolidação de transferência bloqueada (${resultado.motivo}).`;
                if (MOTIVOS_CONFLITO_TENTATIVA_ANTIGA.has(resultado.motivo)) {
                  // Seção 6: evento atrasado/conflitante de tentativa antiga — registra auditoria SEM alterar estado/TXID/reserva da tentativa atual
                  await registrarDivergenciaPersistente(supabaseAdmin, {
                    tipoInconsistencia: `webhook_transfer_done_${resultado.motivo}`,
                    recursoTipo: "pagamento",
                    recursoId: refOficial,
                    detalhes: {
                      evento,
                      transfer_id: idOficial,
                      valor_confirmado_centavos: valorConfirmadoCentavos,
                      status_oficial: statusOficial,
                      motivo: resultado.motivo,
                      erro: resultado.erro ?? null,
                    },
                  });
                } else if (resultado.motivo !== "nao_encontrada") {
                  await registrarDivergenciaPersistente(supabaseAdmin, {
                    tipoInconsistencia: `webhook_transfer_done_${resultado.motivo}`,
                    recursoTipo: "pagamento",
                    recursoId: refOficial,
                    detalhes: {
                      evento,
                      transfer_id: idOficial,
                      valor_confirmado_centavos: valorConfirmadoCentavos,
                      status_oficial: statusOficial,
                      motivo: resultado.motivo,
                      erro: resultado.erro ?? null,
                    },
                    pagamentoIdParaProteger: refOficial,
                    motivoProtecao: motivo,
                    txidParaPreservar: idOficial,
                  });
                } else {
                  await registrarDivergenciaPersistente(supabaseAdmin, {
                    tipoInconsistencia: "transferencia_pagamento_inexistente",
                    recursoTipo: "transferencia",
                    recursoId: idOficial,
                    detalhes: {
                      evento,
                      transfer_id: idOficial,
                      referencia_oficial: refOficial,
                      valor_confirmado_centavos: valorConfirmadoCentavos,
                    },
                  });
                }
                motivoRevisaoManual = motivo;
              } else {
                throw new Error(
                  resultado?.erro ?? "Falha ao consolidar transferência Pix via RPC transacional.",
                );
              }
            }
          }
        }
      }
    }

    // 4. P0 & Etapa 4 — Transferências Pix: Falhas, cancelamentos e estornos com identidade obrigatória
    //    Oficiais: TRANSFER_FAILED, TRANSFER_CANCELLED | Compatibilidade legada: TRANSFER_REVERSED
    if (
      evento === "TRANSFER_FAILED" ||
      evento === "TRANSFER_CANCELLED" ||
      evento === "TRANSFER_REVERSED"
    ) {
      const transferId = (corpo.transfer?.id ?? "").trim();
      const refWebhook = (corpo.transfer?.externalReference ?? "").trim();
      const ehEventoEstorno = evento === "TRANSFER_REVERSED";

      if (!ehTransferIdValido(transferId)) {
        const motivo = `Evento ${evento} recebido sem identificador válido da transferência no Asaas; reversão bloqueada.`;
        await registrarDivergenciaPersistente(supabaseAdmin, {
          tipoInconsistencia: "reversao_webhook_sem_id",
          recursoTipo: refWebhook ? "pagamento" : "webhook_evento",
          recursoId: refWebhook || chaveIdempotencia,
          detalhes: { evento, chave_idempotencia: chaveIdempotencia, transfer: corpo.transfer },
          pagamentoIdParaProteger: refWebhook || null,
          motivoProtecao: motivo,
        });
        motivoRevisaoManual = motivo;
      } else {
        // Consulta OBRIGATÓRIA GET /transfers/{id} antes de qualquer estorno ou liberação de reserva
        const transferenciaOficial = await obterTransferenciaAsaas(transferId);

        const idOficial = (transferenciaOficial?.id ?? "").trim();
        const refOficial = (transferenciaOficial?.externalReference ?? "").trim();
        const statusOficial = (transferenciaOficial?.status ?? "").trim().toUpperCase();

        const statusCompativel = ehEventoEstorno
          ? STATUS_TRANSFERENCIA_ESTORNO_ASAAS.has(statusOficial)
          : STATUS_TRANSFERENCIA_FALHA_ASAAS.has(statusOficial);

        if (!transferenciaOficial || !idOficial) {
          const motivo = `API oficial do Asaas retornou resposta incompleta na reversão ${transferId}.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "reversao_resposta_incompleta_api",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: { evento, transfer_id: transferId, resposta: transferenciaOficial },
            pagamentoIdParaProteger: pagAlvo?.id ?? null,
            motivoProtecao: motivo,
            txidParaPreservar: transferId,
          });
          motivoRevisaoManual = motivo;
        } else if (idOficial !== transferId) {
          const motivo = `ID da transferência retornado na reversão (${idOficial}) diverge do consultado (${transferId}).`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook || refOficial,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "reversao_id_divergente",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id_consultado: transferId,
              transfer_id_retornado: idOficial,
              referencia_webhook: refWebhook || null,
              referencia_oficial: refOficial || null,
            },
            pagamentoIdParaProteger: pagAlvo?.id ?? null,
            motivoProtecao: motivo,
          });
          motivoRevisaoManual = motivo;
        } else if (!refOficial) {
          const motivo = `Transferência ${transferId} em ${evento} sem externalReference obrigatória na API do Asaas.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "reversao_referencia_ausente",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id: transferId,
              referencia_webhook: refWebhook || null,
              referencia_oficial: transferenciaOficial.externalReference ?? null,
            },
            pagamentoIdParaProteger: pagAlvo?.id ?? null,
            motivoProtecao: motivo,
            txidParaPreservar: transferId,
          });
          motivoRevisaoManual = motivo;
        } else if (refWebhook && refOficial !== refWebhook) {
          const motivo = `Referência externa oficial (${refOficial}) diverge da referência do webhook (${refWebhook}) em ${evento}.`;
          const pagAlvo = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
            txid: transferId,
            referencia: refWebhook,
          });
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "reversao_referencia_divergente",
            recursoTipo: pagAlvo ? "pagamento" : "transferencia",
            recursoId: pagAlvo?.id ?? transferId,
            detalhes: {
              evento,
              transfer_id: transferId,
              referencia_webhook: refWebhook,
              referencia_oficial: refOficial,
            },
            pagamentoIdParaProteger: pagAlvo?.id ?? null,
            motivoProtecao: motivo,
          });
          motivoRevisaoManual = motivo;
        } else if (!statusCompativel) {
          const motivo = `Status oficial no Asaas (${statusOficial || "ausente"}) incompatível com o evento ${evento} para transferência ${transferId}.`;
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "reversao_status_incompativel",
            recursoTipo: "pagamento",
            recursoId: refOficial,
            detalhes: {
              evento,
              transfer_id: transferId,
              status_oficial: statusOficial || null,
            },
            pagamentoIdParaProteger: refOficial,
            motivoProtecao: motivo,
          });
          motivoRevisaoManual = motivo;
        } else if (
          typeof transferenciaOficial.value !== "number" ||
          !Number.isFinite(transferenciaOficial.value) ||
          transferenciaOficial.value <= 0
        ) {
          const motivo = `Transferência ${transferId} em ${evento} sem valor numérico confirmado na API do Asaas.`;
          await registrarDivergenciaPersistente(supabaseAdmin, {
            tipoInconsistencia: "reversao_valor_ausente_api",
            recursoTipo: "pagamento",
            recursoId: refOficial,
            detalhes: {
              evento,
              transfer_id: transferId,
              valor_recebido: transferenciaOficial.value ?? null,
            },
            pagamentoIdParaProteger: refOficial,
            motivoProtecao: motivo,
            txidParaPreservar: transferId,
          });
          motivoRevisaoManual = motivo;
        } else {
          // Valida precisão monetária em centavos inteiros e confere identidade/valor contra o pagamento quando consultável
          let valorValido = true;
          try {
            const valorCentavosOficial = parseParaCentavos(transferenciaOficial.value);
            const pagInterno = await localizarPagamentoPorTxidOuRef(supabaseAdmin, {
              referencia: refOficial,
            });
            const txidAtualInterno = pagInterno?.txid_parceiro?.trim() || null;

            if (txidAtualInterno && txidAtualInterno !== idOficial) {
              // Seção 6: webhook atrasado/conflitante referente a outro TXID — registra divergência SEM tocar na tentativa atual
              const motivo = `Evento ${evento} para transferência ${idOficial} diverge do TXID atual (${txidAtualInterno}) do pagamento ${refOficial}; tentativa atual preservada.`;
              await registrarDivergenciaPersistente(supabaseAdmin, {
                tipoInconsistencia: "reversao_txid_tentativa_antiga",
                recursoTipo: "pagamento",
                recursoId: refOficial,
                detalhes: {
                  evento,
                  transfer_id_recebido: idOficial,
                  txid_atual_pagamento: txidAtualInterno,
                  status_oficial: statusOficial,
                },
              });
              motivoRevisaoManual = motivo;
              valorValido = false;
            } else if (pagInterno && typeof pagInterno.valor === "number") {
              const valorCentavosInterno = parseParaCentavos(pagInterno.valor);
              if (valorCentavosOficial !== valorCentavosInterno) {
                const motivo = `Valor da transferência ${transferId} (${centavosParaReais(valorCentavosOficial).toFixed(2)}) diverge do pagamento ${refOficial} (${centavosParaReais(valorCentavosInterno).toFixed(2)}) em ${evento}.`;
                await registrarDivergenciaPersistente(supabaseAdmin, {
                  tipoInconsistencia: "reversao_valor_divergente",
                  recursoTipo: "pagamento",
                  recursoId: refOficial,
                  detalhes: {
                    evento,
                    transfer_id: transferId,
                    valor_esperado_centavos: valorCentavosInterno,
                    valor_confirmado_centavos: valorCentavosOficial,
                  },
                  pagamentoIdParaProteger: refOficial,
                  motivoProtecao: motivo,
                });
                motivoRevisaoManual = motivo;
                valorValido = false;
              }
            }
          } catch {
            const motivo = `Valor da transferência ${transferId} possui precisão inválida em ${evento}.`;
            await registrarDivergenciaPersistente(supabaseAdmin, {
              tipoInconsistencia: "reversao_valor_precisao_invalida",
              recursoTipo: "pagamento",
              recursoId: refOficial,
              detalhes: { evento, transfer_id: transferId, valor: transferenciaOficial.value },
              pagamentoIdParaProteger: refOficial,
              motivoProtecao: motivo,
            });
            motivoRevisaoManual = motivo;
            valorValido = false;
          }

          if (valorValido) {
            const statusFinal: "estornado" | "falhou" = ehEventoEstorno ? "estornado" : "falhou";
            const motivo =
              transferenciaOficial.failReason ||
              corpo.transfer?.failReason ||
              (statusFinal === "estornado"
                ? "Transferência estornada pelo banco recebedor."
                : "Transferência cancelada/recusada pelo banco.");
            const descricaoCredito = `Estorno de Pix (${statusFinal === "estornado" ? "estornado" : "recusado"})`;

            const { data: resRpc, error: errRpc } = await supabaseAdmin.rpc(
              "reverter_transferencia_pagamento_pix",
              {
                _pagamento_id: refOficial,
                _status_final: statusFinal,
                _motivo: motivo,
                _descricao_credito: descricaoCredito,
                _txid_confirmado: idOficial,
                _referencia_externa: refOficial,
                _status_oficial_asaas: statusOficial,
              },
            );

            exigirSemErro(errRpc, "reverter_transferencia_pagamento_pix");
            const resultado = resRpc as { ok?: boolean; motivo?: string; erro?: string } | null;
            if (!resultado?.ok) {
              if (resultado?.motivo && MOTIVOS_REJEICAO_AUDITADA.has(resultado.motivo)) {
                if (MOTIVOS_CONFLITO_TENTATIVA_ANTIGA.has(resultado.motivo)) {
                  await registrarDivergenciaPersistente(supabaseAdmin, {
                    tipoInconsistencia: `webhook_reversao_${resultado.motivo}`,
                    recursoTipo: "pagamento",
                    recursoId: refOficial,
                    detalhes: {
                      evento,
                      transfer_id: idOficial,
                      status_oficial: statusOficial,
                      motivo: resultado.motivo,
                      erro: resultado.erro ?? null,
                    },
                  });
                }
                motivoRevisaoManual =
                  resultado.erro ?? `Reversão bloqueada com auditoria (${resultado.motivo}).`;
              } else {
                throw new Error(
                  resultado?.erro ?? "Falha ao reverter transferência Pix via RPC transacional.",
                );
              }
            }
          }
        }
      }
    }

    // 4.5 Eventos não reconhecidos:
    //     Zero efeito financeiro (sem débito, crédito, estorno, liberação de reserva ou rotação),
    //     sem exceção não tratada que trave a fila, com auditoria persistente obrigatória e
    //     encaminhamento para revisão manual quando afetar operação financeira.
    if (!EVENTOS_RECONHECIDOS_WEBHOOK_ASAAS.has(evento)) {
      const transferId = (corpo.transfer?.id ?? "").trim();
      const transferRef = (corpo.transfer?.externalReference ?? "").trim();
      const paymentId = (corpo.payment?.id ?? "").trim();
      const paymentRef = (corpo.payment?.externalReference ?? "").trim();
      const afetaOperacaoFinanceira =
        evento.startsWith("TRANSFER_") ||
        evento.startsWith("PAYMENT_") ||
        Boolean(transferId || transferRef || paymentId || paymentRef);

      const recursoTipo = transferId
        ? "transferencia"
        : paymentId
          ? "cobranca"
          : transferRef || paymentRef
            ? "pagamento"
            : "webhook_evento";
      const recursoId = transferId || paymentId || transferRef || paymentRef || chaveIdempotencia;

      await registrarDivergenciaPersistente(supabaseAdmin, {
        tipoInconsistencia: "webhook_evento_nao_reconhecido",
        recursoTipo,
        recursoId,
        detalhes: {
          evento: evento || null,
          chave_idempotencia: chaveIdempotencia,
          afeta_operacao_financeira: afetaOperacaoFinanceira,
          transfer_id: transferId || null,
          transfer_external_reference: transferRef || null,
          transfer_status: corpo.transfer?.status ?? null,
          payment_id: paymentId || null,
          payment_external_reference: paymentRef || null,
          payment_status: corpo.payment?.status ?? null,
        },
      });

      if (afetaOperacaoFinanceira) {
        motivoRevisaoManual = `Evento de webhook não reconhecido (${evento || "ausente"}) associado a operação financeira; encaminhado para revisão manual sem efeitos financeiros.`;
      }
    }

    // 5. Conclui o lease verificando posse do token ('revisao_manual' para divergências auditadas, 'processado' para sucesso)
    const statusLeaseFinal = motivoRevisaoManual ? "revisao_manual" : "processado";
    const { data: resConclusao, error: errConclusao } = await supabaseAdmin.rpc(
      "concluir_lease_webhook",
      {
        _chave_idempotencia: chaveIdempotencia,
        _lease_token: leaseToken,
        _status: statusLeaseFinal,
        _erro: motivoRevisaoManual,
      },
    );
    exigirSemErro(errConclusao, `concluir_lease_webhook(${statusLeaseFinal})`);
    if (!resConclusao || !(resConclusao as { ok?: boolean }).ok) {
      throw new Error("Lease do webhook foi perdido antes da conclusão.");
    }

    return new Response(motivoRevisaoManual ? "revisao_manual" : "ok", { status: 200 });
  } catch (procErr) {
    const msgErro = procErr instanceof Error ? procErr.message : "Erro no processamento do webhook";
    console.error("[webhook asaas] Erro ao processar evento:", procErr);

    const { error: errFalha } = await supabaseAdmin.rpc("concluir_lease_webhook", {
      _chave_idempotencia: chaveIdempotencia,
      _lease_token: leaseToken,
      _status: "falhou",
      _erro: msgErro,
    });
    if (errFalha) {
      console.error("[webhook asaas] Erro ao liberar lease após falha:", errFalha);
    }

    return new Response("Erro no processamento do webhook", { status: 500 });
  }
}
