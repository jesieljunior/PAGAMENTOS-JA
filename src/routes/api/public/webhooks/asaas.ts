/**
 * Webhook do Asaas. Confirma cobranças pagas (credita o saldo da agência) e
 * o resultado das transferências Pix aos freelancers.
 *
 * O Asaas envia o cabeçalho `asaas-access-token` com o valor configurado no
 * painel; ele é a autenticação desta rota pública.
 */

import { createFileRoute } from "@tanstack/react-router";

import {
  gerarChaveWebhookAsaas,
  tokenWebhookAsaasConfiguracaoValida,
  validarTokenWebhookAsaas,
  type EventoAsaasWebhook,
} from "@/lib/webhook-idempotencia";
import { validarCobrancaAsaasRecebida } from "@/lib/validacao-asaas";

type EventoAsaas = EventoAsaasWebhook;

const PAGAS = new Set(["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED", "PAYMENT_RECEIVED_IN_CASH"]);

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

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { error: erroIdempotencia } = await (supabaseAdmin as any)
          .from("webhook_eventos")
          .insert({
            chave_idempotencia: chaveIdempotencia,
            evento: evento,
            payload: corpo,
            status: "processando",
            tentativas: 1,
          });

        if (erroIdempotencia) {
          // Erro 23505 = chave de idempotência já adquirida/processada
          if (erroIdempotencia.code === "23505") {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const { data: eventoDb, error: erroBuscaEvento } = await (supabaseAdmin as any)
              .from("webhook_eventos")
              .select("id, status, tentativas, atualizado_em")
              .eq("chave_idempotencia", chaveIdempotencia)
              .maybeSingle();

            if (erroBuscaEvento) {
              console.error("[webhook asaas] Falha ao consultar evento existente:", erroBuscaEvento);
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
                `[webhook asaas] Evento ${chaveIdempotencia} atingiu o limite de ${tentativas} tentativas. Registrando para reconciliação manual.`,
              );
              // A atualização do limite também usa CAS para não sobrescrever
              // uma retomada que outra instância tenha acabado de adquirir.
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const { data: limiteAtualizado, error: erroLimite } = await (supabaseAdmin as any)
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
                .select("id");

              if (erroLimite) {
                console.error("[webhook asaas] Falha ao registrar limite de tentativas:", erroLimite);
                return new Response("Erro ao atualizar estado do webhook", { status: 500 });
              }
              if (!limiteAtualizado || limiteAtualizado.length === 0) {
                return new Response("Evento alterado por outra instância", { status: 503 });
              }
              // A falha foi persistida para reconciliação manual. Encerrar a fila
              // de retries evita que um evento irrecuperável pause o webhook no Asaas.
              return new Response(
                "Evento registrado para reconciliação manual",
                { status: 200 },
              );
            }

            // Compare-And-Swap (CAS) atômico para impedir que instâncias concorrentes retomem simultaneamente
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const { data: casUpdate, error: erroCas } = await (supabaseAdmin as any)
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
              .select("id");

            if (erroCas) {
              console.error("[webhook asaas] Falha ao adquirir retomada do evento:", erroCas);
              return new Response("Erro ao adquirir evento", { status: 500 });
            }
            if (!casUpdate || (Array.isArray(casUpdate) && casUpdate.length === 0)) {
              // Não confirmar a entrega enquanto a outra instância ainda processa:
              // se ela cair antes de concluir, o Asaas precisa tentar novamente.
              return new Response("Evento já está sendo retomado", { status: 503 });
            }
          } else {
            // A outra instância ainda pode falhar antes de concluir. Retorna
            // erro transitório para o Asaas reenviar após o processamento/timeout.
            return new Response("Evento ainda em processamento", { status: 503 });
          }
        }

        try {
          // 2. Confirmação de fatura SaaS da plataforma (Planos e Assinaturas Já)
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
              const { data: f, error: erroFaturaPorId } = await supabaseAdmin
                .from("faturas_plataforma")
                .select("id, status, total, empresa_id, referencia_provedor")
                .eq("id", faturaIdRef)
                .maybeSingle();
              if (erroFaturaPorId) {
                throw new Error(`Falha ao localizar fatura SaaS por ID: ${erroFaturaPorId.message}`);
              }
              if (f) faturaPlataforma = f;
            }

            if (!faturaPlataforma && parceiroId) {
              const { data: f, error: erroFaturaPorReferencia } = await supabaseAdmin
                .from("faturas_plataforma")
                .select("id, status, total, empresa_id, referencia_provedor")
                .eq("referencia_provedor", parceiroId)
                .maybeSingle();
              if (erroFaturaPorReferencia) {
                throw new Error(
                  `Falha ao localizar fatura SaaS por referência: ${erroFaturaPorReferencia.message}`,
                );
              }
              if (f) faturaPlataforma = f;
            }

            // Tratamento de pagamentos duplicados para a mesma fatura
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
                await supabaseAdmin.from("logs_auditoria").insert({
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
              }
              return new Response("ok", { status: 200 });
            }

            if (
              faturaPlataforma &&
              faturaPlataforma.status !== "pago" &&
              faturaPlataforma.status !== "paga"
            ) {
              if (!parceiroId) {
                throw new Error("Webhook de fatura SaaS sem identificador da cobrança no Asaas.");
              }

              // Fail-closed: somente a consulta oficial do Asaas pode confirmar o pagamento.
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

              // A RPC é a única via de liquidação: valida valor exato e atualiza
              // fatura + assinatura atomicamente.
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const { data: resRpc, error: errRpc } = await (supabaseAdmin.rpc as any)(
                "liquidar_fatura_plataforma_asaas",
                {
                  _fatura_id: faturaPlataforma.id,
                  _parceiro_id: parceiroId,
                  _valor: validacao.valorConfirmado,
                },
              );
              if (errRpc || !resRpc || !(resRpc as { ok?: boolean }).ok) {
                console.error("[webhook asaas] Falha na RPC de liquidação SaaS:", errRpc ?? resRpc);
                throw new Error(
                  "Não foi possível liquidar a fatura SaaS no banco. Evento será retentado.",
                );
              }
            }
          }

          // 2.1 Liquidação atômica de cobrança de aporte/cliente.
          // A confirmação vem sempre da consulta oficial ao Asaas; o banco
          // serializa a cobrança e efetiva razão, funding e taxa numa RPC única.
          if (PAGAS.has(evento) && corpo.payment?.id) {
            const parceiroId = corpo.payment.id;
            const { data: cobranca, error: erroBuscaCobranca } = await supabaseAdmin
              .from("cobrancas")
              .select("id, empresa_id, valor, status, descricao, parceiro_cobranca_id")
              .eq("parceiro_cobranca_id", parceiroId)
              .maybeSingle();

            if (erroBuscaCobranca) {
              throw new Error(`Falha ao localizar cobrança local: ${erroBuscaCobranca.message}`);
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

              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const { data: resultadoLiquidacao, error: erroLiquidacao } =
                await (supabaseAdmin.rpc as any)("liquidar_cobranca_asaas", {
                  _cobranca_id: cobranca.id,
                  _parceiro_id: parceiroId,
                  _valor: validacao.valorConfirmado,
                });

              if (
                erroLiquidacao ||
                !resultadoLiquidacao ||
                !(resultadoLiquidacao as { ok?: boolean }).ok
              ) {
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

          if (evento === "PAYMENT_OVERDUE" && corpo.payment?.id) {
            const { error: erroCobrancaVencida } = await supabaseAdmin
              .from("cobrancas")
              .update({ status: "vencido" })
              .eq("parceiro_cobranca_id", corpo.payment.id)
              .neq("status", "pago");

            if (erroCobrancaVencida) {
              throw new Error(
                `Falha ao marcar cobrança vencida: ${erroCobrancaVencida.message}`,
              );
            }

            // Atualiza fatura SaaS por referência do provedor e, quando
            // disponível, também por ID local. Evita interpolar dados externos
            // em filtros .or() e nunca regride uma fatura já liquidada.
            const { error: erroFaturaPorReferencia } = await (supabaseAdmin.from(
              "faturas_plataforma",
            ) as any)
              .update({ status: "vencida", atualizado_em: new Date().toISOString() })
              .eq("referencia_provedor", corpo.payment.id)
              .neq("status", "pago")
              .neq("status", "paga");

            if (erroFaturaPorReferencia) {
              throw new Error(
                `Falha ao marcar fatura SaaS vencida: ${erroFaturaPorReferencia.message}`,
              );
            }

            if (corpo.payment.externalReference) {
              const { error: erroFaturaPorId } = await (supabaseAdmin.from(
                "faturas_plataforma",
              ) as any)
                .update({ status: "vencida", atualizado_em: new Date().toISOString() })
                .eq("id", corpo.payment.externalReference)
                .neq("status", "pago")
                .neq("status", "paga");

              if (erroFaturaPorId) {
                throw new Error(
                  `Falha ao marcar fatura SaaS vencida: ${erroFaturaPorId.message}`,
                );
              }
            }
          }

          // 3. Transferências Pix: concilia o estado atual na API oficial.
          // O evento pode chegar fora de ordem; o estado consultado prevalece
          // sobre o rótulo do evento recebido, exceto o evento explícito de estorno.
          if (
            (evento === "TRANSFER_CREATED" ||
              evento === "TRANSFER_PENDING" ||
              evento === "TRANSFER_IN_BANK_PROCESSING" ||
              evento === "TRANSFER_BLOCKED" ||
              evento === "TRANSFER_DONE" ||
              evento === "TRANSFER_CONFIRMED" ||
              evento === "TRANSFER_FAILED" ||
              evento === "TRANSFER_CANCELLED" ||
              evento === "TRANSFER_REVERSED") &&
            corpo.transfer?.externalReference
          ) {
            if (!corpo.transfer.id) {
              throw new Error("Webhook de transferência sem ID do Asaas.");
            }

            const { obterTransferenciaAsaas } = await import("@/lib/asaas.server");
            const transferenciaAtual = await obterTransferenciaAsaas(corpo.transfer.id);
            if (transferenciaAtual.id !== corpo.transfer.id) {
              throw new Error("ID da transferência consultada diverge do evento.");
            }

            const referenciaExterna = corpo.transfer.externalReference;
            const partesReferencia =
              /^([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?::([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))?$/i.exec(
                referenciaExterna,
              );
            if (!partesReferencia) {
              throw new Error("Referência externa da transferência tem formato inválido.");
            }

            const pagamentoId = partesReferencia[1];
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
              if (transferenciaAtual.externalReference !== referenciaExterna) {
                throw new Error("Referência externa da transferência diverge do evento.");
              }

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
                typeof transferenciaAtual.value !== "number" ||
                !Number.isFinite(transferenciaAtual.value) ||
                Math.round(transferenciaAtual.value * 100) !==
                  Math.round(Number(pagamentoLocal.valor) * 100)
              ) {
                throw new Error("Valor da transferência no Asaas diverge do pagamento local.");
              }

              const statusAtual = transferenciaAtual.status.toUpperCase();

              if (evento === "TRANSFER_REVERSED") {
                const motivo =
                  corpo.transfer.failReason || "Transferência estornada pelo banco recebedor.";
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const { data: resultado, error } = await (supabaseAdmin.rpc as any)(
                  "reverter_transferencia_pagamento_pix",
                  {
                    _pagamento_id: pagamentoId,
                    _status_final: "estornado",
                    _motivo: motivo,
                    _descricao_credito: "Estorno de Pix (estornado)",
                    _transfer_id: transferenciaAtual.id,
                  },
                );
                if (error || !resultado || !(resultado as { ok?: boolean }).ok) {
                  throw new Error(
                    error?.message ?? "Não foi possível registrar o estorno da transferência.",
                  );
                }
              } else if (statusAtual === "DONE") {
                // A mesma RPC usada no envio garante o débito no razão.
                // Se o envio original criou a transferência mas falhou ao gravar
                // o débito, o webhook repara essa lacuna sem duplicar movimento.
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const { data: resultado, error } = await (supabaseAdmin.rpc as any)(
                  "efetivar_pagamento_pix_db",
                  {
                    _pagamento_id: pagamentoId,
                    _empresa_id: null,
                    _status_final: "executado",
                    _txid: transferenciaAtual.id,
                    _executado_em: new Date().toISOString(),
                    _erro: null,
                    _chave_pix: null,
                    _descricao_debito: "Pix confirmado via webhook Asaas",
                  },
                );
                if (error || !resultado || !(resultado as { ok?: boolean }).ok) {
                  throw new Error(
                    error?.message ?? "Falha ao registrar transferência concluída no razão.",
                  );
                }
              } else if (statusAtual === "FAILED" || statusAtual === "CANCELLED") {
                const motivo =
                  transferenciaAtual.failReason ||
                  corpo.transfer.failReason ||
                  "Transferência recusada ou cancelada pelo Asaas.";
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const { data: resultado, error } = await (supabaseAdmin.rpc as any)(
                  "reverter_transferencia_pagamento_pix",
                  {
                    _pagamento_id: pagamentoId,
                    _status_final: "falhou",
                    _motivo: motivo,
                    _descricao_credito: "Estorno de Pix (falhou)",
                    _transfer_id: transferenciaAtual.id,
                  },
                );
                if (error || !resultado || !(resultado as { ok?: boolean }).ok) {
                  throw new Error(
                    error?.message ?? "Não foi possível registrar a falha da transferência.",
                  );
                }
              } else {
                // Eventos intermediários também associam o ID remoto à operação.
                // Isso permite recuperar um POST cuja resposta original se perdeu.
                const statusIntermediario =
                  statusAtual === "AWAITING_CRITICAL_ACTION_AUTHORIZATION"
                    ? "aguardando_aprovacao"
                    : "processando";
                const { error } = await supabaseAdmin
                  .from("pagamentos")
                  .update({
                    status: statusIntermediario,
                    txid_parceiro: transferenciaAtual.id,
                    parceiro_transferencia_id: transferenciaAtual.id,
                    erro: null,
                  })
                  .eq("id", pagamentoId)
                  .neq("status", "executado")
                  .neq("status", "estornado");

                if (error) {
                  throw new Error(
                    `Falha ao registrar estado intermediário da transferência: ${error.message}`,
                  );
                }
              }
            }
          }

          // 5. Marca o registro na tabela webhook_eventos como concluído com sucesso
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const { error: erroMarcarProcessado } = await (supabaseAdmin as any)
            .from("webhook_eventos")
            .update({
              status: "processado",
              erro: null,
              atualizado_em: new Date().toISOString(),
            })
            .eq("chave_idempotencia", chaveIdempotencia);

          if (erroMarcarProcessado) {
            console.error("[webhook asaas] Falha ao concluir evento:", erroMarcarProcessado);
            throw new Error("Falha ao persistir a conclusão do webhook.");
          }

          return new Response("ok", { status: 200 });
        } catch (procErr) {
          const msgErro =
            procErr instanceof Error ? procErr.message : "Erro no processamento do webhook";
          console.error("[webhook asaas] Erro ao processar evento:", procErr);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const { error: erroMarcarFalha } = await (supabaseAdmin as any)
            .from("webhook_eventos")
            .update({
              status: "falhou",
              erro: msgErro,
              atualizado_em: new Date().toISOString(),
            })
            .eq("chave_idempotencia", chaveIdempotencia);

          if (erroMarcarFalha) {
            console.error("[webhook asaas] Falha ao persistir estado de erro:", erroMarcarFalha);
          }

          return new Response("Erro no processamento do webhook", { status: 500 });
        }
      },
    },
  },
});
