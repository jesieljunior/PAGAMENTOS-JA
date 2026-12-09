/**
 * Processador endurecido do webhook oficial do Asaas (server-only).
 * Mitiga ACH-01 a ACH-10:
 * - Autenticação timing-safe no cabeçalho `asaas-access-token` (ACH-06)
 * - Lease atômico por token exclusivo via RPC `adquirir_lease_webhook` / `concluir_lease_webhook` (ACH-07, ACH-10)
 * - Confirmação obrigatória fail-closed na API oficial do Asaas para faturas SaaS e funding (ACH-03, ACH-04, ACH-08)
 * - Remoção total de fallbacks não transacionais (ACH-01, ACH-02)
 * - Bloqueio de transições fora de ordem como PAYMENT_OVERDUE sobre cobrança/fatura paga (ACH-05)
 * - Verificação explícita de erros em todas as operações de banco (ACH-10)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { createHash, timingSafeEqual } from "node:crypto";

import { gerarChaveWebhookAsaas, type EventoAsaasWebhook } from "@/lib/webhook-idempotencia";

const PAGAS = new Set(["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED", "PAYMENT_RECEIVED_IN_CASH"]);
const STATUS_COBRANCA_PAGA_ASAAS = new Set(["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"]);
const MOTIVOS_REJEICAO_AUDITADA = new Set([
  "nao_encontrada",
  "valor_divergente",
  "referencia_divergente",
  "cobranca_cancelada",
  "taxa_superior_cobranca",
]);

export type CobrancaOficialAsaas = {
  id: string;
  status: string;
  paymentDate?: string;
  value?: number;
  externalReference?: string;
  invoiceUrl?: string;
};

export interface WebhookAsaasDeps {
  supabaseAdmin: any;
  obterCobrancaAsaas: (cobrancaId: string) => Promise<CobrancaOficialAsaas>;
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
    console.error(`[webhook asaas] Falha ao gravar alerta de auditoria (${dados.acao}):`, error);
  }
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
      const parceiroId = corpo.payment.id;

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
          console.warn(
            `[webhook asaas] ALERTA: Cobrança duplicada detectada para a fatura ${faturaPlataforma.id}. Original: ${faturaPlataforma.referencia_provedor}, Nova: ${parceiroId}`,
          );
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
        // ACH-04: fail-closed — exige confirmação positiva da API oficial do Asaas
        if (!parceiroId) {
          throw new Error(
            `Fatura ${faturaPlataforma.id} sem identificador de cobrança no Asaas para confirmação oficial.`,
          );
        }

        const cobrancaOficial = await consultarCobrancaOficial(parceiroId);

        let cobrancaConfirmada = true;
        if (!STATUS_COBRANCA_PAGA_ASAAS.has(cobrancaOficial.status)) {
          console.warn(
            `[webhook asaas] Cobrança ${parceiroId} não está em estado pago no Asaas (${cobrancaOficial.status}).`,
          );
          cobrancaConfirmada = false;
        }
        if (
          cobrancaOficial.externalReference &&
          cobrancaOficial.externalReference !== faturaPlataforma.id
        ) {
          console.error(
            `[webhook asaas] Discrepância de referência externa na fatura ${faturaPlataforma.id}: ${cobrancaOficial.externalReference}`,
          );
          await registrarAlertaAuditoria(supabaseAdmin, {
            empresaId: faturaPlataforma.empresa_id,
            acao: "fatura_plataforma_referencia_divergente_alerta",
            recursoTipo: "fatura_plataforma",
            recursoId: faturaPlataforma.id,
            detalhes: {
              parceiro_id: parceiroId,
              referencia_esperada: faturaPlataforma.id,
              referencia_recebida: cobrancaOficial.externalReference,
            },
          });
          cobrancaConfirmada = false;
        }
        if (typeof cobrancaOficial.value !== "number" || !Number.isFinite(cobrancaOficial.value)) {
          throw new Error(`Cobrança ${parceiroId} sem valor numérico confirmado na API Asaas.`);
        }

        if (cobrancaConfirmada) {
          // ACH-01: Liquidação exclusivamente via RPC transacional (ZERO fallback parcial)
          const { data: resRpc, error: errRpc } = await supabaseAdmin.rpc(
            "liquidar_fatura_plataforma_asaas",
            {
              _fatura_id: faturaPlataforma.id,
              _parceiro_id: parceiroId,
              _valor: cobrancaOficial.value,
            },
          );

          if (errRpc) {
            const msg = errRpc.message ?? "Falha na liquidação transacional da fatura SaaS";
            // Divergência de valor confirmada pela RPC é registrada para auditoria sem liquidação
            if (msg.includes("diverge do total da fatura")) {
              await registrarAlertaAuditoria(supabaseAdmin, {
                empresaId: faturaPlataforma.empresa_id,
                acao: "fatura_plataforma_valor_divergente_alerta",
                recursoTipo: "fatura_plataforma",
                recursoId: faturaPlataforma.id,
                detalhes: {
                  parceiro_id: parceiroId,
                  valor_esperado: faturaPlataforma.total,
                  valor_confirmado: cobrancaOficial.value,
                  erro: msg,
                },
              });
            } else {
              throw new Error(msg);
            }
          } else if (!resRpc || !(resRpc as { ok?: boolean }).ok) {
            throw new Error(
              (resRpc as { erro?: string } | null)?.erro ??
                "RPC liquidar_fatura_plataforma_asaas recusou a liquidação.",
            );
          }
        }
      }
    }

    // 2.1 Confirmação atômica de cobrança de funding/cliente (ACH-02, ACH-03, ACH-08)
    if (PAGAS.has(evento) && corpo.payment?.id) {
      const parceiroId = corpo.payment.id;
      const { data: cobrancaExistente, error: errBuscaCobranca } = await supabaseAdmin
        .from("cobrancas")
        .select("id, status")
        .eq("parceiro_cobranca_id", parceiroId)
        .maybeSingle();
      exigirSemErro(errBuscaCobranca, "consultar cobranca por parceiro_cobranca_id");

      if (cobrancaExistente && cobrancaExistente.status !== "pago") {
        // Consulta obrigatória na API oficial do Asaas (fail-closed)
        const cobrancaOficial = await consultarCobrancaOficial(parceiroId);

        if (STATUS_COBRANCA_PAGA_ASAAS.has(cobrancaOficial.status)) {
          if (
            typeof cobrancaOficial.value !== "number" ||
            !Number.isFinite(cobrancaOficial.value)
          ) {
            throw new Error(`Cobrança de funding ${parceiroId} sem valor oficial no Asaas.`);
          }

          const { data: resFunding, error: errFunding } = await supabaseAdmin.rpc(
            "liquidar_cobranca_funding_asaas",
            {
              _parceiro_cobranca_id: parceiroId,
              _valor_confirmado: cobrancaOficial.value,
              _referencia_externa: cobrancaOficial.externalReference ?? null,
            },
          );

          exigirSemErro(errFunding, "liquidar_cobranca_funding_asaas");

          const resultado = resFunding as { ok?: boolean; motivo?: string; erro?: string } | null;
          if (!resultado?.ok) {
            if (resultado?.motivo && MOTIVOS_REJEICAO_AUDITADA.has(resultado.motivo)) {
              console.warn(
                `[webhook asaas] Liquidação de funding bloqueada com auditoria (${resultado.motivo}): ${resultado.erro ?? ""}`,
              );
            } else {
              throw new Error(
                resultado?.erro ?? "Falha na liquidação transacional de cobrança de funding.",
              );
            }
          }
        } else {
          console.warn(
            `[webhook asaas] Cobrança de funding ${parceiroId} ainda não está paga no Asaas (${cobrancaOficial.status}).`,
          );
        }
      }
    }

    // 2.2 Eventos de vencimento — nunca rebaixam cobranças ou faturas já pagas/canceladas (ACH-05)
    if (evento === "PAYMENT_OVERDUE" && corpo.payment?.id) {
      const { error: errVencCobranca } = await supabaseAdmin
        .from("cobrancas")
        .update({ status: "vencido" })
        .eq("parceiro_cobranca_id", corpo.payment.id)
        .not("status", "in", "(pago,cancelado)");
      exigirSemErro(errVencCobranca, "atualizar vencimento de cobranca");

      const filtroFatura = corpo.payment.externalReference
        ? `referencia_provedor.eq.${corpo.payment.id},id.eq.${corpo.payment.externalReference}`
        : `referencia_provedor.eq.${corpo.payment.id}`;

      const { error: errVencFatura } = await supabaseAdmin
        .from("faturas_plataforma")
        .update({ status: "vencida", atualizado_em: new Date().toISOString() })
        .or(filtroFatura)
        .not("status", "in", "(pago,paga,cancelada)");
      exigirSemErro(errVencFatura, "atualizar vencimento de fatura_plataforma");
    }

    // 3. Transferências Pix aos Freelancers: Sucesso terminal confirmado (ACH-05, ACH-10)
    if (
      (evento === "TRANSFER_DONE" || evento === "TRANSFER_CONFIRMED") &&
      corpo.transfer?.externalReference
    ) {
      const pagamentoId = corpo.transfer.externalReference;
      const { error: errDone } = await supabaseAdmin
        .from("pagamentos")
        .update({
          status: "executado",
          executado_em: new Date().toISOString(),
          txid_parceiro: corpo.transfer.id ?? null,
          parceiro_transferencia_id: corpo.transfer.id ?? null,
          erro: null,
        })
        .eq("id", pagamentoId)
        .not("status", "in", "(executado,estornado)");
      exigirSemErro(errDone, "confirmar transferencia Pix executada");
    }

    // 4. Transferências Pix aos Freelancers: Falhas, cancelamentos e estornos (ACH-01, ACH-10)
    if (
      (evento === "TRANSFER_FAILED" ||
        evento === "TRANSFER_CANCELLED" ||
        evento === "TRANSFER_REVERSED") &&
      corpo.transfer?.externalReference
    ) {
      const pagamentoId = corpo.transfer.externalReference;
      const statusFinal = evento === "TRANSFER_REVERSED" ? "estornado" : "falhou";
      const motivo =
        corpo.transfer.failReason ||
        (evento === "TRANSFER_REVERSED"
          ? "Transferência estornada pelo banco recebedor."
          : "Transferência cancelada/recusada pelo banco.");
      const descricaoCredito = `Estorno de Pix (${evento === "TRANSFER_REVERSED" ? "estornado" : "recusado"})`;

      // Exclusivamente via RPC transacional (ZERO fallback split-write)
      const { data: resRpc, error: errRpc } = await supabaseAdmin.rpc(
        "reverter_transferencia_pagamento_pix",
        {
          _pagamento_id: pagamentoId,
          _status_final: statusFinal,
          _motivo: motivo,
          _descricao_credito: descricaoCredito,
        },
      );

      exigirSemErro(errRpc, "reverter_transferencia_pagamento_pix");
      if (!resRpc || typeof resRpc !== "object" || !(resRpc as { ok?: boolean }).ok) {
        throw new Error(
          (resRpc as { erro?: string } | null)?.erro ??
            "Falha ao reverter transferência Pix via RPC transacional.",
        );
      }
    }

    // 5. Conclui o lease verificando posse do token (ACH-07, ACH-10)
    const { data: resConclusao, error: errConclusao } = await supabaseAdmin.rpc(
      "concluir_lease_webhook",
      {
        _chave_idempotencia: chaveIdempotencia,
        _lease_token: leaseToken,
        _status: "processado",
        _erro: null,
      },
    );
    exigirSemErro(errConclusao, "concluir_lease_webhook(processado)");
    if (!resConclusao || !(resConclusao as { ok?: boolean }).ok) {
      throw new Error("Lease do webhook foi perdido antes da conclusão.");
    }

    return new Response("ok", { status: 200 });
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
