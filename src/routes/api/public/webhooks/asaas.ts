/**
 * Webhook do Asaas. Confirma cobranças pagas (credita o saldo da agência) e
 * o resultado das transferências Pix aos freelancers.
 *
 * O Asaas envia o cabeçalho `asaas-access-token` com o valor configurado no
 * painel; ele é a autenticação desta rota pública.
 */

import { createFileRoute } from "@tanstack/react-router";

import {
  extrairPagamentoDaReferenciaTransferencia,
  gerarChaveWebhookAsaas,
  tokenWebhookAsaasConfiguracaoValida,
  validarTokenWebhookAsaas,
  type EventoAsaasWebhook,
} from "@/lib/webhook-idempotencia";
import {
  validarCobrancaAsaasRecebida,
  valoresMonetariosIguaisEmCentavos,
} from "@/lib/validacao-asaas";

type EventoAsaas = EventoAsaasWebhook;
type ResultadoRpcWebhook = {
  ok?: boolean;
  erro?: string;
  status?: string;
  [key: string]: unknown;
};
type RpcAdminWebhook = (
  nome: string,
  argumentos: Record<string, unknown>,
) => Promise<{
  data: ResultadoRpcWebhook | null;
  error: { message: string } | null;
}>;

// PAYMENT_CONFIRMED fica fora: o Asaas informa que o saldo ainda não está disponível nesse estado.
const PAGAS = new Set(["PAYMENT_RECEIVED"]);

export const Route = createFileRoute("/api/public/webhooks/asaas")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const esperado = process.env["ASAAS_WEBHOOK_TOKEN"];
        const recebido = request.headers.get("asaas-access-token");

        // O Asaas recomenda authToken aleatório de 32 a 255 caracteres,
        // sem espaços e diferente da API Key. Configuração inválida é erro
        // do servidor; token ausente/incorreto é rejeitado como não autorizado.
        if (!tokenWebhookAsaasConfiguracaoValida(esperado)) {
          console.error("[webhook asaas] ASAAS_WEBHOOK_TOKEN ausente ou fora do padrão seguro.");
          return new Response("Webhook authentication is misconfigured", { status: 500 });
        }
        if (!validarTokenWebhookAsaas(esperado, recebido)) {
          return new Response("Unauthorized", { status: 401 });
        }

        let corpo: EventoAsaas;
        try {
          const payload: unknown = await request.json();
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
            return new Response("Bad Request", { status: 400 });
          }
          corpo = payload as EventoAsaas;
        } catch {
          return new Response("Bad Request", { status: 400 });
        }

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const rpcAdmin = supabaseAdmin.rpc as unknown as RpcAdminWebhook;
        const evento = corpo.event ?? "";
        let chaveIdempotencia: string;
        try {
          chaveIdempotencia = gerarChaveWebhookAsaas(corpo);
        } catch {
          return new Response("Webhook sem ID único do evento", { status: 400 });
        }

        // 1. Aquisição atômica da chave de idempotência no banco ANTES de qualquer efeito financeiro.
        let eventoExistente: {
          id: string;
          status: string;
          tentativas?: number | null;
          atualizado_em?: string | null;
        } | null = null;
        let eventoProcessando: {
          id: string;
          tentativas: number;
          atualizado_em: string;
        } | null = null;

        const { data: eventoInserido, error: erroIdempotencia } = await supabaseAdmin
          .from("webhook_eventos")
          .insert({
            chave_idempotencia: chaveIdempotencia,
            evento: evento,
            payload: corpo,
            status: "processando",
            tentativas: 1,
            atualizado_em: new Date().toISOString(),
          })
          .select("id, tentativas, atualizado_em")
          .single();

        if (erroIdempotencia) {
          // Erro 23505 = chave de idempotência já adquirida/processada
          if (erroIdempotencia.code === "23505") {
            const { data: eventoDb, error: erroBuscaEvento } = await supabaseAdmin
              .from("webhook_eventos")
              .select("id, status, tentativas, atualizado_em")
              .eq("chave_idempotencia", chaveIdempotencia)
              .maybeSingle();

            if (erroBuscaEvento) {
              console.error(
                "[webhook asaas] Falha ao consultar evento existente:",
                erroBuscaEvento,
              );
              return new Response("Erro ao consultar idempotência", { status: 500 });
            }
            if (eventoDb) {
              eventoExistente = eventoDb;
            } else {
              return new Response("Evento duplicado sem registro recuperável", { status: 500 });
            }
          } else {
            console.error(
              "[webhook asaas] Erro ao registrar chave de idempotência:",
              erroIdempotencia,
            );
            return new Response("Erro interno de concorrência", { status: 500 });
          }
        } else if (eventoInserido) {
          eventoProcessando = eventoInserido;
        } else {
          return new Response("Não foi possível adquirir o evento", { status: 500 });
        }

        // Política de recuperação e retomada segura para eventos previamente registrados
        if (eventoExistente) {
          // Se já foi processado com sucesso, é terminal -> 200 OK
          if (eventoExistente.status === "processado") {
            return new Response("ok", { status: 200 });
          }

          const agoraMs = Date.now();
          const atualizadoMs = new Date(eventoExistente.atualizado_em || Date.now()).getTime();
          const timedOut = agoraMs - atualizadoMs > 5 * 60_000; // bloqueio preso há mais de 5 minutos
          const tentativas = eventoExistente.tentativas ?? 1;

          // Se falhou ou ficou preso em processando há muito tempo, retoma com limite de tentativas
          if (
            eventoExistente.status === "falhou" ||
            eventoExistente.status === "falha" ||
            timedOut
          ) {
            if (tentativas >= 5) {
              console.error(
                `[webhook asaas] Evento ${chaveIdempotencia} atingiu o limite de ${tentativas} tentativas. ` +
                  "Registrando para reconciliação manual.",
              );
              // A atualização do limite também usa CAS para não sobrescrever
              // uma retomada que outra instância tenha acabado de adquirir.
              const { data: limiteAtualizado, error: erroLimite } = await supabaseAdmin
                .from("webhook_eventos")
                .update({
                  status: "falhou",
                  erro: `Limite de tentativas excedido (${tentativas}). Requer reconciliação manual.`,
                  atualizado_em: new Date().toISOString(),
                })
                .eq("id", eventoExistente.id)
                .eq("status", eventoExistente.status)
                .eq("atualizado_em", eventoExistente.atualizado_em)
                .eq("tentativas", tentativas)
                .select("id")
                .maybeSingle();

              if (erroLimite) {
                console.error(
                  "[webhook asaas] Falha ao registrar limite de tentativas:",
                  erroLimite,
                );
                return new Response("Erro ao atualizar estado do webhook", { status: 500 });
              }
              if (!limiteAtualizado) {
                return new Response("Evento alterado por outra instância", { status: 503 });
              }
              // A falha foi persistida para reconciliação manual. Encerrar a fila
              // de retries evita que um evento irrecuperável pause o webhook no Asaas.
              return new Response("Evento registrado para reconciliação manual", { status: 200 });
            }

            // Compare-And-Swap (CAS) atômico para impedir que instâncias concorrentes retomem simultaneamente
            const { data: casUpdate, error: erroCas } = await supabaseAdmin
              .from("webhook_eventos")
              .update({
                status: "processando",
                tentativas: tentativas + 1,
                erro: null,
                atualizado_em: new Date().toISOString(),
              })
              .eq("id", eventoExistente.id)
              .eq("status", eventoExistente.status)
              .eq("atualizado_em", eventoExistente.atualizado_em)
              .eq("tentativas", tentativas)
              .select("id, tentativas, atualizado_em")
              .maybeSingle();

            if (erroCas) {
              console.error("[webhook asaas] Falha ao adquirir retomada do evento:", erroCas);
              return new Response("Erro ao adquirir evento", { status: 500 });
            }
            if (!casUpdate) {
              // Não confirmar a entrega enquanto a outra instância ainda processa:
              // se ela cair antes de concluir, o Asaas precisa tentar novamente.
              return new Response("Evento já está sendo retomado", { status: 503 });
            }
            eventoProcessando = casUpdate;
          } else {
            // A outra instância ainda pode falhar antes de concluir. Retorna
            // erro transitório para o Asaas reenviar após o processamento/timeout.
            return new Response("Evento ainda em processamento", { status: 503 });
          }
        }

        if (!eventoProcessando) {
          return new Response("Evento sem lease de processamento", { status: 500 });
        }

        try {
          if (
            PAGAS.has(evento) &&
            (!corpo.payment?.id || !corpo.payment.externalReference)
          ) {
            throw new Error("Webhook de pagamento recebido sem ID ou referência externa.");
          }
          if (evento === "PAYMENT_OVERDUE" && !corpo.payment?.id) {
            throw new Error("Webhook PAYMENT_OVERDUE sem ID da cobrança.");
          }
          if (
            evento.startsWith("TRANSFER_") &&
            (!corpo.transfer?.id || !corpo.transfer.externalReference)
          ) {
            throw new Error("Webhook de transferência sem ID ou referência externa.");
          }

          // 2. Confirmação de fatura SaaS da plataforma (Planos e Assinaturas Já)
          let faturaPlataforma: {
            id: string;
            status: string;
            total: number;
            empresa_id: string;
            referencia_provedor?: string | null;
          } | null = null;

          if (PAGAS.has(evento) && (corpo.payment?.id || corpo.payment?.externalReference)) {
            const faturaIdRef = corpo.payment.externalReference;
            const parceiroId = corpo.payment.id;

            if (faturaIdRef) {
              const { data: f, error: erroFaturaPorId } = await supabaseAdmin
                .from("faturas_plataforma")
                .select("id, status, total, empresa_id, referencia_provedor")
                .eq("id", faturaIdRef)
                .maybeSingle();
              if (erroFaturaPorId) {
                throw new Error(
                  `Falha ao localizar fatura SaaS por ID: ${erroFaturaPorId.message}`,
                );
              }
              if (f) faturaPlataforma = f;
            }

            if (!faturaPlataforma && parceiroId) {
              const { data: f, error: erroFaturaPorReferencia } = await supabaseAdmin
                .from("faturas_plataforma")
                .select("id, status, total, empresa_id, referencia_provedor")
                .eq("referencia_provedor", parceiroId)
                .eq("provedor", "asaas")
                .maybeSingle();
              if (erroFaturaPorReferencia) {
                throw new Error(
                  `Falha ao localizar fatura SaaS por referência: ${erroFaturaPorReferencia.message}`,
                );
              }
              if (f) faturaPlataforma = f;
            }

            if (faturaPlataforma) {
              const faturaJaPaga =
                faturaPlataforma.status === "pago" || faturaPlataforma.status === "paga";

              if (!parceiroId) {
                throw new Error("Webhook de fatura SaaS sem identificador da cobrança no Asaas.");
              }

              if (faturaJaPaga && faturaPlataforma.referencia_provedor !== parceiroId) {
                console.warn(
                  `[webhook asaas] ALERTA: cobrança duplicada ou referência ausente para a fatura ${faturaPlataforma.id}. ` +
                    `Original: ${faturaPlataforma.referencia_provedor ?? "ausente"}, Nova: ${parceiroId}`,
                );
                const { error: erroAuditoria } = await supabaseAdmin
                  .from("logs_auditoria")
                  .insert({
                    empresa_id: faturaPlataforma.empresa_id,
                    ator_id: "00000000-0000-0000-0000-000000000000",
                    ator_contexto: "sistema",
                    acao: "fatura_plataforma_pagamento_duplicado_alerta",
                    recurso_tipo: "fatura_plataforma",
                    recurso_id: faturaPlataforma.id,
                    resultado: "alerta",
                    detalhes: {
                      fatura_id: faturaPlataforma.id,
                      cobranca_original_id: faturaPlataforma.referencia_provedor,
                      cobranca_duplicada_id: parceiroId,
                      valor_recebido: corpo.payment?.value,
                      evento,
                    },
                  });
                if (erroAuditoria) {
                  throw new Error(
                    `Falha ao registrar alerta de cobrança SaaS duplicada: ${erroAuditoria.message}`,
                  );
                }
              } else {
                // Também executa a RPC no caminho idempotente para validar
                // o vínculo histórico sem reativar uma assinatura cancelada.
                const { obterCobrancaAsaas } = await import("@/lib/asaas.server");
                const cobrancaOficial = await obterCobrancaAsaas(parceiroId);
                const validacao = validarCobrancaAsaasRecebida(cobrancaOficial, {
                  id: parceiroId,
                  externalReference: faturaPlataforma.id,
                  valor: Number(faturaPlataforma.total),
                });
                if (!validacao.ok) {
                  throw new Error(`Fatura SaaS não liquidada: ${validacao.motivo}`);
                }

                const { data: resRpc, error: errRpc } = await rpcAdmin(
                  "liquidar_fatura_plataforma_asaas",
                  {
                    _fatura_id: faturaPlataforma.id,
                    _parceiro_id: parceiroId,
                    _valor: validacao.valorConfirmado,
                  },
                );
                if (errRpc || !resRpc || !resRpc.ok) {
                  console.error(
                    "[webhook asaas] Falha na RPC de liquidação SaaS:",
                    errRpc ?? resRpc,
                  );
                  throw new Error(
                    "Não foi possível liquidar a fatura SaaS no banco. Evento será retentado.",
                  );
                }
              }
            }
          }

          if (PAGAS.has(evento) && !faturaPlataforma) {
            // 2.1 Liquidação atômica de cobrança de aporte/cliente.
            // A confirmação vem sempre da consulta oficial ao Asaas; o banco
            // serializa a cobrança e efetiva razão, funding e taxa numa RPC única.
            if (PAGAS.has(evento) && corpo.payment?.id) {
              const parceiroId = corpo.payment.id;
              const { data: cobrancaPorParceiro, error: erroBuscaCobranca } = await supabaseAdmin
                .from("cobrancas")
                .select(
                  "id, empresa_id, valor, status, descricao, parceiro_cobranca_id, provedor_pagamento",
                )
                .eq("parceiro_cobranca_id", parceiroId)
                .eq("provedor_pagamento", "asaas")
                .maybeSingle();

              if (erroBuscaCobranca) {
                throw new Error(`Falha ao localizar cobrança local: ${erroBuscaCobranca.message}`);
              }

              let cobranca = cobrancaPorParceiro;
              if (!cobranca && corpo.payment.externalReference) {
                // O webhook pode chegar antes de persistirmos o ID do Asaas na
                // cobrança local. A referência externa permite localizar a linha
                // criada antes da chamada remota; a RPC fará o vínculo atômico.
                const { data: cobrancaPorReferencia, error: erroBuscaPorReferencia } =
                  await supabaseAdmin
                    .from("cobrancas")
                    .select("id, empresa_id, valor, status, descricao, parceiro_cobranca_id")
                    .eq("id", corpo.payment.externalReference)
                    .maybeSingle();

                if (erroBuscaPorReferencia) {
                  throw new Error(
                    `Falha ao localizar cobrança pela referência externa: ${erroBuscaPorReferencia.message}`,
                  );
                }
                cobranca = cobrancaPorReferencia;
              }

              if (cobranca) {
                const { obterCobrancaAsaas } = await import("@/lib/asaas.server");
                const cobrancaOficial = await obterCobrancaAsaas(parceiroId);
                const validacao = validarCobrancaAsaasRecebida(cobrancaOficial, {
                  id: parceiroId,
                  externalReference: cobranca.id,
                  valor: Number(cobranca.valor),
                });
                if (!validacao.ok) {
                  throw new Error(`Cobrança não liquidada: ${validacao.motivo}`);
                }

                const { data: resultadoLiquidacao, error: erroLiquidacao } = await rpcAdmin(
                  "liquidar_cobranca_asaas",
                  {
                    _cobranca_id: cobranca.id,
                    _parceiro_id: parceiroId,
                    _valor: validacao.valorConfirmado,
                  },
                );

                if (erroLiquidacao || !resultadoLiquidacao || !resultadoLiquidacao.ok) {
                  console.error(
                    "[webhook asaas] Falha na liquidação atômica da cobrança:",
                    erroLiquidacao ?? resultadoLiquidacao,
                  );
                  throw new Error(
                    "Não foi possível liquidar a cobrança no banco. Evento será retentado.",
                  );
                }
              }
            }
          }

          if (evento === "PAYMENT_OVERDUE" && corpo.payment?.id) {
            // O rótulo do evento pode chegar fora de ordem. O estado atual da API
            // oficial prevalece; não regride um pagamento que já foi recebido.
              const { obterCobrancaAsaas } = await import("@/lib/asaas.server");
              const cobrancaOficial = await obterCobrancaAsaas(corpo.payment.id);
              if (cobrancaOficial.id !== corpo.payment.id) {
                throw new Error("ID da cobrança vencida consultada diverge do evento.");
              }

              if (cobrancaOficial.status !== "OVERDUE") {
                console.info(
                  "[webhook asaas] Evento PAYMENT_OVERDUE antigo ignorado; estado remoto atual:",
                  cobrancaOficial.status,
                );
              } else {
                const { data: cobrancaPorParceiro, error: erroBuscaCobranca } = await supabaseAdmin
                  .from("cobrancas")
                  .select("id, parceiro_cobranca_id, provedor_pagamento")
                  .eq("parceiro_cobranca_id", corpo.payment.id)
                  .eq("provedor_pagamento", "asaas")
                  .maybeSingle();
                if (erroBuscaCobranca) {
                  throw new Error(
                    `Falha ao localizar cobrança vencida: ${erroBuscaCobranca.message}`,
                  );
                }
                let cobrancaLocal = cobrancaPorParceiro;
                if (!cobrancaLocal && cobrancaOficial.externalReference) {
                  const { data: cobrancaPorReferencia, error: erroBuscaPorReferencia } =
                    await supabaseAdmin
                      .from("cobrancas")
                      .select("id, parceiro_cobranca_id, provedor_pagamento")
                      .eq("id", cobrancaOficial.externalReference)
                      .maybeSingle();
                  if (erroBuscaPorReferencia) {
                    throw new Error(
                      `Falha ao localizar cobrança vencida pela referência externa: ${erroBuscaPorReferencia.message}`,
                    );
                  }
                  cobrancaLocal = cobrancaPorReferencia;
                }

                const { data: faturaPorParceiro, error: erroBuscaFatura } = await supabaseAdmin
                  .from("faturas_plataforma")
                  .select("id, referencia_provedor, provedor")
                  .eq("referencia_provedor", corpo.payment.id)
                  .eq("provedor", "asaas")
                  .maybeSingle();
                if (erroBuscaFatura) {
                  throw new Error(
                    `Falha ao localizar fatura vencida: ${erroBuscaFatura.message}`,
                  );
                }
                let faturaLocal = faturaPorParceiro;
                if (!faturaLocal && cobrancaOficial.externalReference) {
                  const { data: faturaPorReferencia, error: erroBuscaPorReferencia } =
                    await supabaseAdmin
                      .from("faturas_plataforma")
                      .select("id, referencia_provedor, provedor")
                      .eq("id", cobrancaOficial.externalReference)
                      .maybeSingle();
                  if (erroBuscaPorReferencia) {
                    throw new Error(
                      `Falha ao localizar fatura vencida pela referência externa: ${erroBuscaPorReferencia.message}`,
                    );
                  }
                  faturaLocal = faturaPorReferencia;
                }

                if (cobrancaLocal && faturaLocal) {
                  throw new Error(
                    "Referência externa da cobrança está ambígua entre cobrança e fatura local.",
                  );
                }

                if (
                  (cobrancaLocal &&
                    cobrancaLocal.provedor_pagamento &&
                    cobrancaLocal.provedor_pagamento !== "asaas") ||
                  (faturaLocal && faturaLocal.provedor && faturaLocal.provedor !== "asaas")
                ) {
                  throw new Error("Registro local já está vinculado a outro provedor de pagamento.");
                }

                if (
                  (cobrancaLocal &&
                    cobrancaLocal.parceiro_cobranca_id &&
                    cobrancaLocal.parceiro_cobranca_id !== corpo.payment.id) ||
                  (faturaLocal &&
                    faturaLocal.referencia_provedor &&
                    faturaLocal.referencia_provedor !== corpo.payment.id)
                ) {
                  throw new Error(
                    "Registro local já está vinculado a outro pagamento do Asaas.",
                  );
                }

                if (
                  (cobrancaLocal && cobrancaOficial.externalReference !== cobrancaLocal.id) ||
                  (faturaLocal && cobrancaOficial.externalReference !== faturaLocal.id)
                ) {
                  throw new Error(
                    "Referência externa da cobrança vencida diverge do registro local.",
                  );
                }

                if (cobrancaLocal) {
                  const { error } = await supabaseAdmin
                    .from("cobrancas")
                    .update({
                      status: "vencido",
                      provedor_pagamento: "asaas",
                      parceiro_cobranca_id: corpo.payment.id,
                    })
                    .eq("id", cobrancaLocal.id)
                    .in("status", ["rascunho", "aguardando_pagamento"]);
                  if (error) {
                    throw new Error(`Falha ao marcar cobrança vencida: ${error.message}`);
                  }
                }

                if (faturaLocal) {
                  const { error } = await supabaseAdmin
                    .from("faturas_plataforma")
                    .update({
                      status: "vencida",
                      provedor: "asaas",
                      referencia_provedor: corpo.payment.id,
                      atualizado_em: new Date().toISOString(),
                    })
                    .eq("id", faturaLocal.id)
                    .in("status", ["pendente", "atrasada", "aguardando_pagamento"]);
                  if (error) {
                    throw new Error(`Falha ao marcar fatura SaaS vencida: ${error.message}`);
                  }
                }
              }
            }

          // 3. Transferências Pix: concilia o estado atual na API oficial.
          // O evento pode chegar fora de ordem; o estado consultado prevalece
          // sobre o rótulo do evento recebido, exceto o evento explícito de estorno.
          if (evento.startsWith("TRANSFER_") && corpo.transfer) {
            if (!corpo.transfer.id) {
              throw new Error("Webhook de transferência sem ID do Asaas.");
            }

            const { obterTransferenciaAsaas } = await import("@/lib/asaas.server");
            const transferenciaAtual = await obterTransferenciaAsaas(corpo.transfer.id);
            if (transferenciaAtual.id !== corpo.transfer.id) {
              throw new Error("ID da transferência consultada diverge do evento.");
            }

            const referenciaExterna = corpo.transfer.externalReference;
            if (transferenciaAtual.externalReference !== referenciaExterna) {
              throw new Error("Referência externa da transferência diverge do evento.");
            }
            const partesReferencia = extrairPagamentoDaReferenciaTransferencia(referenciaExterna);
            if (!partesReferencia) {
              throw new Error("Referência externa da transferência tem formato inválido.");
            }

            const pagamentoId = partesReferencia.pagamentoId;
            const { data: pagamentoLocal, error: erroPagamentoLocal } = await supabaseAdmin
              .from("pagamentos")
              .select(
                "id, valor, parceiro_transferencia_id, txid_parceiro, referencia_transferencia_ativa",
              )
              .eq("id", pagamentoId)
              .maybeSingle();
            if (erroPagamentoLocal || !pagamentoLocal) {
              throw new Error(
                erroPagamentoLocal?.message ?? "Pagamento local da transferência não encontrado.",
              );
            }

            const referenciaLegada =
              referenciaExterna === pagamentoId &&
              pagamentoLocal.referencia_transferencia_ativa === null;
            const tentativaAtual =
              pagamentoLocal.referencia_transferencia_ativa === referenciaExterna ||
              referenciaLegada;

            if (!tentativaAtual) {
              // Evento válido de uma tentativa anterior. Não pode alterar a
              // tentativa atual do mesmo pagamento; registra como ignorado.
              console.warn(
                "[webhook asaas] Evento de transferência de tentativa antiga ignorado.",
                { pagamentoId, referenciaExterna },
              );
            } else {
              if (
                (pagamentoLocal.parceiro_transferencia_id &&
                  pagamentoLocal.parceiro_transferencia_id !== transferenciaAtual.id) ||
                (pagamentoLocal.txid_parceiro &&
                  pagamentoLocal.txid_parceiro !== transferenciaAtual.id)
              ) {
                throw new Error(
                  "Pagamento já está vinculado a outra transferência do Asaas; requer reconciliação.",
                );
              }

              if (
                !valoresMonetariosIguaisEmCentavos(
                  transferenciaAtual.value,
                  Number(pagamentoLocal.valor),
                )
              ) {
                throw new Error("Valor da transferência no Asaas diverge do pagamento local.");
              }

              const statusAtual = transferenciaAtual.status.toUpperCase();

              if (
                evento === "TRANSFER_REVERSED" &&
                !["REVERSED", "FAILED", "CANCELLED"].includes(statusAtual)
              ) {
                throw new Error(
                  `Evento de reversão não corresponde a um estado terminal confirmado pelo Asaas: ${statusAtual}.`,
                );
              }

              if (statusAtual === "REVERSED") {
                const { data: resultado, error } = await rpcAdmin(
                  "reverter_transferencia_pagamento_pix",
                  {
                    _pagamento_id: pagamentoId,
                    _status_final: "estornado",
                    _motivo: corpo.transfer.failReason || "Estorno confirmado pelo Asaas.",
                    _descricao_credito: "Estorno de Pix confirmado pelo Asaas",
                    _transfer_id: transferenciaAtual.id,
                    _referencia_tentativa: referenciaExterna,
                  },
                );
                if (error || !resultado || !resultado.ok) {
                  throw new Error(
                    error?.message ?? "Não foi possível registrar o estorno confirmado pelo Asaas.",
                  );
                }
              } else if (statusAtual === "DONE" || statusAtual === "CONFIRMED") {
                // A mesma RPC usada no envio garante o débito no razão.
                // Se o envio original criou a transferência mas falhou ao gravar
                // o débito, o webhook repara essa lacuna sem duplicar movimento.
                const { data: resultado, error } = await rpcAdmin("efetivar_pagamento_pix_db", {
                  _pagamento_id: pagamentoId,
                  _empresa_id: null,
                  _status_final: "executado",
                  _txid: transferenciaAtual.id,
                  _executado_em: new Date().toISOString(),
                  _erro: null,
                  _chave_pix: null,
                  _descricao_debito: "Pix confirmado via webhook Asaas",
                  _referencia_tentativa: referenciaExterna,
                });
                if (error || !resultado || !resultado.ok) {
                  throw new Error(
                    error?.message ?? "Falha ao registrar transferência concluída no razão.",
                  );
                }
              } else if (statusAtual === "FAILED" || statusAtual === "CANCELLED") {
                const motivo =
                  transferenciaAtual.failReason ||
                  corpo.transfer.failReason ||
                  "Transferência recusada ou cancelada pelo Asaas.";
                const { data: resultado, error } = await rpcAdmin(
                  "reverter_transferencia_pagamento_pix",
                  {
                    _pagamento_id: pagamentoId,
                    _status_final: "falhou",
                    _motivo: motivo,
                    _descricao_credito: "Reversão de débito Pix (falha ou cancelamento)",
                    _transfer_id: transferenciaAtual.id,
                    _referencia_tentativa: referenciaExterna,
                  },
                );
                if (error || !resultado || !resultado.ok) {
                  throw new Error(
                    error?.message ?? "Não foi possível registrar a falha da transferência.",
                  );
                }
              } else if (
                [
                  "PENDING",
                  "IN_BANK_PROCESSING",
                  "BANK_PROCESSING",
                  "BLOCKED",
                  "AWAITING_CRITICAL_ACTION_AUTHORIZATION",
                ].includes(statusAtual)
              ) {
                // A RPC também cria o débito idempotente. Isso recupera um POST
                // cuja resposta se perdeu antes da gravação contábil.
                const statusIntermediario =
                  statusAtual === "AWAITING_CRITICAL_ACTION_AUTHORIZATION"
                    ? "aguardando_aprovacao"
                    : "processando";
                const erroIntermediario =
                  statusIntermediario === "aguardando_aprovacao"
                    ? "Aguardando autorização de segurança 2FA no Asaas."
                    : null;
                const { data: resultado, error } = await rpcAdmin("efetivar_pagamento_pix_db", {
                  _pagamento_id: pagamentoId,
                  _empresa_id: null,
                  _status_final: statusIntermediario,
                  _txid: transferenciaAtual.id,
                  _executado_em: null,
                  _erro: erroIntermediario,
                  _chave_pix: null,
                  _descricao_debito: "Pix registrado via webhook Asaas",
                  _referencia_tentativa: referenciaExterna,
                });
                if (error || !resultado || !resultado.ok) {
                  throw new Error(
                    error?.message ??
                      "Falha ao registrar débito da transferência intermediária no razão.",
                  );
                }
              } else {
                throw new Error(
                  `Estado atual da transferência Asaas não reconhecido: ${statusAtual}.`,
                );
              }
            }
          }

          // 5. Marca o registro na tabela webhook_eventos como concluído com sucesso
          const { data: eventoConcluido, error: erroMarcarProcessado } = await supabaseAdmin
            .from("webhook_eventos")
            .update({
              status: "processado",
              erro: null,
              atualizado_em: new Date().toISOString(),
            })
            .eq("id", eventoProcessando.id)
            .eq("status", "processando")
            .eq("tentativas", eventoProcessando.tentativas)
            .eq("atualizado_em", eventoProcessando.atualizado_em)
            .select("id")
            .maybeSingle();

          if (erroMarcarProcessado) {
            console.error("[webhook asaas] Falha ao concluir evento:", erroMarcarProcessado);
            throw new Error("Falha ao persistir a conclusão do webhook.");
          }
          if (!eventoConcluido) {
            const { data: estadoAtual, error: erroEstadoAtual } = await supabaseAdmin
              .from("webhook_eventos")
              .select("status")
              .eq("id", eventoProcessando.id)
              .maybeSingle();
            if (erroEstadoAtual) {
              throw new Error(
                `Falha ao consultar estado final do webhook: ${erroEstadoAtual.message}`,
              );
            }
            if (estadoAtual?.status !== "processado") {
              return new Response("Lease do evento foi adquirido por outra instância", {
                status: 503,
              });
            }
          }

          return new Response("ok", { status: 200 });
        } catch (procErr) {
          const msgErro =
            procErr instanceof Error ? procErr.message : "Erro no processamento do webhook";
          console.error("[webhook asaas] Erro ao processar evento:", procErr);
          const { data: eventoFalhou, error: erroMarcarFalha } = await supabaseAdmin
            .from("webhook_eventos")
            .update({
              status: "falhou",
              erro: msgErro,
              atualizado_em: new Date().toISOString(),
            })
            .eq("id", eventoProcessando.id)
            .eq("status", "processando")
            .eq("tentativas", eventoProcessando.tentativas)
            .eq("atualizado_em", eventoProcessando.atualizado_em)
            .select("id")
            .maybeSingle();

          if (erroMarcarFalha) {
            console.error("[webhook asaas] Falha ao persistir estado de erro:", erroMarcarFalha);
          } else if (!eventoFalhou) {
            console.warn(
              "[webhook asaas] Lease de falha perdido; não sobrescrevendo o estado da outra instância.",
              { chaveIdempotencia },
            );
          }

          return new Response("Erro no processamento do webhook", { status: 500 });
        }
      },
    },
  },
});
