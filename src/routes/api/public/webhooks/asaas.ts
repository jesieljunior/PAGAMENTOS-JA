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
        if (
          !esperado ||
          esperado.length < 32 ||
          esperado.length > 255 ||
          /\\s/.test(esperado) ||
          esperado.startsWith("$aact_")
        ) {
          console.error("[webhook asaas] ASAAS_WEBHOOK_TOKEN ausente ou fora do padrão seguro.");
          return new Response("Webhook authentication is misconfigured", { status: 500 });
        }
        if (!validarTokenWebhookAsaas(esperado, recebido)) {
          return new Response("Unauthorized", { status: 401 });
        }

        let corpo: EventoAsaas;
        try {
          corpo = (await request.json()) as EventoAsaas;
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
                return new Response("ok", { status: 200 });
              }
              return new Response(
                "Limite de tentativas excedido para o evento. Requer reconciliação manual.",
                { status: 500 },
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
              // Outra instância concorrente assumiu a retomada
              return new Response("ok", { status: 200 });
            }
          } else {
            // Em processamento ativo por outra instância há menos de 5 min -> ignora duplicação simultânea
            return new Response("ok", { status: 200 });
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
              const { data: f } = await supabaseAdmin
                .from("faturas_plataforma")
                .select("id, status, total, empresa_id, referencia_provedor")
                .eq("id", faturaIdRef)
                .maybeSingle();
              if (f) faturaPlataforma = f;
            }

            if (!faturaPlataforma && parceiroId) {
              const { data: f } = await supabaseAdmin
                .from("faturas_plataforma")
                .select("id, status, total, empresa_id, referencia_provedor")
                .eq("referencia_provedor", parceiroId)
                .maybeSingle();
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
                throw new Error("Não foi possível liquidar a fatura SaaS no banco. Evento será retentado.");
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
            await supabaseAdmin
              .from("cobrancas")
              .update({ status: "vencido" })
              .eq("parceiro_cobranca_id", corpo.payment.id)
              .neq("status", "pago");

            // Atualiza também se for fatura SaaS
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await (supabaseAdmin.from("faturas_plataforma") as any)
              .update({ status: "vencida", atualizado_em: new Date().toISOString() })
              .or(
                `referencia_provedor.eq.${corpo.payment.id},id.eq.${corpo.payment.externalReference ?? ""}`,
              )
              .neq("status", "pago")
              .neq("status", "paga");
          }

          // 3. Transferências Pix aos Freelancers: Sucesso terminal confirmado
          if (
            (evento === "TRANSFER_DONE" || evento === "TRANSFER_CONFIRMED") &&
            corpo.transfer?.externalReference
          ) {
            const pagamentoId = corpo.transfer.externalReference;
            await supabaseAdmin
              .from("pagamentos")
              .update({
                status: "executado",
                executado_em: new Date().toISOString(),
                txid_parceiro: corpo.transfer.id ?? null,
                parceiro_transferencia_id: corpo.transfer.id ?? null,
                erro: null,
              })
              .eq("id", pagamentoId)
              .neq("status", "executado");
          }

          // 4. Transferências Pix aos Freelancers: Falhas, cancelamentos e estornos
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
            let revertidoViaRpc = false;
            try {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const { data: resRpc, error: errRpc } = await (supabaseAdmin.rpc as any)(
                "reverter_transferencia_pagamento_pix",
                {
                  _pagamento_id: pagamentoId,
                  _status_final: statusFinal,
                  _motivo: motivo,
                  _descricao_credito: descricaoCredito,
                },
              );
              if (
                !errRpc &&
                resRpc &&
                typeof resRpc === "object" &&
                (resRpc as { ok?: boolean }).ok
              ) {
                revertidoViaRpc = true;
              }
            } catch {
              revertidoViaRpc = false;
            }

            if (!revertidoViaRpc) {
              const { error: errUpdatePag } = await supabaseAdmin
                .from("pagamentos")
                .update({
                  status: statusFinal,
                  erro: motivo,
                })
                .eq("id", pagamentoId);

              // Fallback se o enum do banco ainda não suportar 'estornado'
              if (errUpdatePag && statusFinal === "estornado") {
                await supabaseAdmin
                  .from("pagamentos")
                  .update({
                    status: "falhou",
                    erro: `[estornado] ${motivo}`,
                  })
                  .eq("id", pagamentoId);
              }

              // Estorna o débito de saldo do Pix se já havia sido debitado e ainda não estornado
              const { data: pagamento } = await supabaseAdmin
                .from("pagamentos")
                .select("id, valor, fechamento_id")
                .eq("id", pagamentoId)
                .maybeSingle();

              if (pagamento) {
                const { data: movimentoDebito } = await supabaseAdmin
                  .from("movimentos_saldo")
                  .select("id, empresa_id")
                  .eq("pagamento_id", pagamento.id)
                  .eq("tipo", "debito")
                  .maybeSingle();

                if (movimentoDebito) {
                  const { data: estornoExistente } = await supabaseAdmin
                    .from("movimentos_saldo")
                    .select("id")
                    .eq("pagamento_id", pagamento.id)
                    .eq("tipo", "credito")
                    .maybeSingle();

                  if (!estornoExistente) {
                    const { error: errEstorno } = await supabaseAdmin
                      .from("movimentos_saldo")
                      .insert({
                        empresa_id: movimentoDebito.empresa_id,
                        tipo: "credito",
                        valor: pagamento.valor,
                        descricao: descricaoCredito,
                        pagamento_id: pagamento.id,
                      });

                    if (errEstorno && errEstorno.code !== "23505") {
                      console.error("[webhook asaas] Erro ao gravar estorno contábil:", errEstorno);
                      throw errEstorno;
                    }
                  }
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
