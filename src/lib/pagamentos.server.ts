import { randomUUID } from "node:crypto";
import { valoresMonetariosIguaisEmCentavos } from "./validacao-asaas";

/**
 * Núcleo do Pix de saída ao freelancer sem taxa percentual da Já.
 * Recebe o cliente Supabase de fora para servir tanto a agência (RLS do
 * usuário) quanto o suporte da plataforma (cliente administrativo).
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

async function exigirCadastroFiscalValidado(supabase: any, empresaId: string) {
  const { data, error } = await supabase.rpc("empresa_fiscal_validada", { _empresa_id: empresaId });
  if (error || !data)
    throw new Error("Pix bloqueado: complete e aguarde a validação fiscal da agência.");
}

/** Resolve a empresa do pagamento seguindo a cadeia de dependência do pagamento. */
export async function resolverEmpresaDoPagamento(
  supabase: any,
  pagamentoId: string,
): Promise<string> {
  const { data: pagamento } = await supabase
    .from("pagamentos")
    .select("id, fechamento_id")
    .eq("id", pagamentoId)
    .maybeSingle();
  if (!pagamento) throw new Error("Pagamento não encontrado.");

  const { data: fechamento } = await supabase
    .from("fechamentos")
    .select("id, escala_id")
    .eq("id", pagamento.fechamento_id)
    .maybeSingle();
  if (!fechamento) throw new Error("Fechamento do pagamento não encontrado.");

  const { data: escala } = await supabase
    .from("escalas")
    .select("id, equipe_id")
    .eq("id", fechamento.escala_id)
    .maybeSingle();
  if (!escala) throw new Error("Escala do pagamento não encontrada.");

  const { data: equipe } = await supabase
    .from("equipes")
    .select("id, evento_id")
    .eq("id", escala.equipe_id)
    .maybeSingle();
  if (!equipe) throw new Error("Equipe do pagamento não encontrada.");

  const { data: evento } = await supabase
    .from("eventos")
    .select("id, empresa_id")
    .eq("id", equipe.evento_id)
    .maybeSingle();
  if (!evento?.empresa_id) throw new Error("Não foi possível identificar a agência do pagamento.");

  return evento.empresa_id as string;
}

/** Valida saldo, envia o Pix, debita o saldo sem debitar receita SaaS. */
export async function enviarPix(supabase: any, pagamentoId: string, empresaId?: string | null) {
  const { data: pagamento } = await supabase
    .from("pagamentos")
    .select(
      "id, valor, status, fechamento_id, chave_idempotencia, fechamentos(escala_id, escalas(freelancers(nome, chave_pix), equipes(evento_id, eventos(nome, empresa_id))))",
    )
    .eq("id", pagamentoId)
    .maybeSingle();
  if (!pagamento) throw new Error("Pagamento não encontrado.");
  if (pagamento.status === "executado") throw new Error("Pagamento já executado.");
  if (pagamento.status === "processando")
    throw new Error("Pagamento já em processamento pelo Asaas. Aguarde a confirmação.");

  const primeiro = <T>(v: T | T[] | null | undefined): T | null =>
    Array.isArray(v) ? (v[0] ?? null) : (v ?? null);

  const fechamento: any = primeiro(pagamento.fechamentos);
  const escala: any = primeiro(fechamento?.escalas);
  const freelancer: any = primeiro(escala?.freelancers);
  const equipe: any = primeiro(escala?.equipes);
  const evento: any = primeiro(equipe?.eventos);

  const chavePix: string | undefined = freelancer?.chave_pix;
  const empresaResolvida = empresaId ?? evento?.empresa_id ?? null;
  if (!chavePix) throw new Error("Freelancer sem chave Pix cadastrada.");
  if (!empresaResolvida) throw new Error("Não foi possível identificar a agência do pagamento.");

  if (evento?.empresa_id && empresaResolvida !== evento.empresa_id) {
    throw new Error("Pagamento vinculado a outra agência.");
  }

  const valor = Number(pagamento.valor);
  const empresaDestino = empresaResolvida;
  let travaAdquirida = false;
  let tentativaTransferenciaIniciada = false;
  let transferenciaCriada = false;
  let falhaAsaasConhecida = false;
  let referenciaTentativaAtiva: string | null = null;
  try {
    if (!Number.isFinite(valor) || valor < 0.01) {
      throw new Error("Pagamento inválido: corrija o fechamento para um valor mínimo de R$ 0,01.");
    }
    const { exigirRecursoPlano } = await import("./plano.server");
    await exigirRecursoPlano(supabase, empresaDestino, "financeiro");
    if (pagamento.status === "agendado")
      await exigirRecursoPlano(supabase, empresaDestino, "agendamento_pix");
    await exigirCadastroFiscalValidado(supabase, empresaDestino);
    const { data: saldo } = await supabase.rpc("saldo_empresa", { _empresa_id: empresaDestino });
    if (Number(saldo ?? 0) < valor)
      throw new Error(
        `Saldo insuficiente: disponível R$ ${Number(saldo ?? 0).toFixed(2)}, necessário R$ ${valor.toFixed(2)}. Adicione saldo para continuar.`,
      );

    // 1. Bloqueio atômico de concorrência antes de chamar o parceiro Asaas
    try {
      const { data: rpcTrava, error: errRpcTrava } = await supabase.rpc(
        "iniciar_processamento_pagamento_pix",
        { _pagamento_id: pagamento.id },
      );
      if (errRpcTrava) {
        if (
          !errRpcTrava.message.includes("function") &&
          !errRpcTrava.message.includes("does not exist")
        ) {
          throw new Error(errRpcTrava.message);
        }
      } else if (rpcTrava && typeof rpcTrava === "object") {
        if (!rpcTrava.ok) {
          throw new Error(rpcTrava.erro || "Pagamento já em processamento.");
        }
        travaAdquirida = true;
      } else {
        throw new Error("Não foi possível confirmar o bloqueio do pagamento.");
      }
    } catch (e) {
      if (
        e instanceof Error &&
        !e.message.includes("function") &&
        !e.message.includes("does not exist")
      ) {
        throw e;
      }
    }

    if (!travaAdquirida) {
      const { data: pagamentoLock, error: errLock } = await supabase
        .from("pagamentos")
        .update({
          status: "processando",
          atualizado_em: new Date().toISOString(),
        })
        .eq("id", pagamento.id)
        .in("status", ["pendente", "agendado", "falhou"])
        .select("id")
        .maybeSingle();

      if (errLock || !pagamentoLock) {
        throw new Error(
          "Pagamento já está sendo processado por outra solicitação ou não está pendente.",
        );
      }
      travaAdquirida = true;
    }

    const referenciaTransferencia = `${pagamento.id}:${randomUUID()}`;
    referenciaTentativaAtiva = referenciaTransferencia;
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: referenciaAtualizada, error: erroReferencia } = await supabaseAdmin
      .from("pagamentos")
      .update({
        referencia_transferencia_ativa: referenciaTransferencia,
        parceiro_transferencia_id: null,
        txid_parceiro: null,
        erro: null,
      })
      .eq("id", pagamento.id)
      .eq("status", "processando")
      .select("id")
      .maybeSingle();

    if (erroReferencia || !referenciaAtualizada) {
      throw new Error(
        erroReferencia?.message ?? "Não foi possível registrar a referência desta tentativa Pix.",
      );
    }

    const { transferirPix, AsaasError } = await import("./asaas.server");
    tentativaTransferenciaIniciada = true;
    let transferencia: import("./asaas.server").TransferenciaAsaas;
    try {
      transferencia = await transferirPix({
        valor,
        chavePix,
        descricao: `Já — ${freelancer?.nome ?? "freelancer"} · ${evento?.nome ?? "evento"}`,
        referenciaExterna: referenciaTransferencia,
      });
      transferenciaCriada = true;
      if (
        !transferencia.id ||
        transferencia.externalReference !== referenciaTransferencia ||
        !valoresMonetariosIguaisEmCentavos(transferencia.value, valor)
      ) {
        throw new Error(
          "Resposta da transferência no Asaas não corresponde à tentativa enviada. Pagamento mantido em processamento para reconciliação.",
        );
      }

      // Persistir o ID remoto antes da RPC contábil permite reconciliar manualmente
      // se a transferência existir no Asaas, mas a gravação do débito falhar.
      const { error: erroAssociarTransferencia } = await supabaseAdmin
        .from("pagamentos")
        .update({
          parceiro_transferencia_id: transferencia.id,
          txid_parceiro: transferencia.id,
        })
        .eq("id", pagamento.id)
        .eq("referencia_transferencia_ativa", referenciaTransferencia)
        .neq("status", "executado")
        .neq("status", "estornado");

      if (erroAssociarTransferencia) {
        throw new Error(
          `Transferência criada, mas o ID remoto não pôde ser persistido: ${erroAssociarTransferencia.message}`,
        );
      }
    } catch (erroParceiro) {
      falhaAsaasConhecida =
        erroParceiro instanceof AsaasError &&
        erroParceiro.status >= 400 &&
        erroParceiro.status < 500 &&
        erroParceiro.status !== 408 &&
        erroParceiro.status !== 409;
      throw erroParceiro;
    }

    // A resposta do POST pode estar desatualizada. Consulta o recurso atual
    // antes de debitar ou devolver saldo.
    const { obterTransferenciaAsaas } = await import("./asaas.server");
    const transferenciaAtual = await obterTransferenciaAsaas(transferencia.id);
    if (
      transferenciaAtual.id !== transferencia.id ||
      transferenciaAtual.externalReference !== referenciaTransferencia ||
      !valoresMonetariosIguaisEmCentavos(transferenciaAtual.value, valor)
    ) {
      throw new Error(
        "Estado atual da transferência no Asaas não corresponde à tentativa local. Pagamento mantido em processamento para reconciliação.",
      );
    }

    const statusAsaas = transferenciaAtual.status.toUpperCase();
    const descricaoDebito = `Pix para ${freelancer?.nome ?? "freelancer"}`;
    let efetivadoViaRpc = false;
    let statusEfetivo = "processando";
    let erroMsg: string | null = null;

    const statusTerminalFalha = statusAsaas === "FAILED" || statusAsaas === "CANCELLED";
    const statusTerminalEstorno = statusAsaas === "REVERSED";
    const statusIntermediario = [
      "PENDING",
      "IN_BANK_PROCESSING",
      "BANK_PROCESSING",
      "BLOCKED",
      "AWAITING_CRITICAL_ACTION_AUTHORIZATION",
    ].includes(statusAsaas);

    if (
      !statusTerminalFalha &&
      !statusTerminalEstorno &&
      statusAsaas !== "DONE" &&
      statusAsaas !== "CONFIRMED" &&
      !statusIntermediario
    ) {
      throw new Error(
        `Estado de transferência Asaas não reconhecido (${statusAsaas}); pagamento mantido em processamento para reconciliação.`,
      );
    }

    try {
      if (statusTerminalFalha || statusTerminalEstorno) {
        const statusFinal = statusTerminalEstorno ? "estornado" : "falhou";
        const motivo =
          transferenciaAtual.failReason ||
          (statusTerminalEstorno
            ? "Estorno confirmado pelo Asaas."
            : "Transferência recusada ou cancelada pelo Asaas.");
        const { data: resReversao, error: errReversao } = await supabaseAdmin.rpc(
          "reverter_transferencia_pagamento_pix",
          {
            _pagamento_id: pagamento.id,
            _status_final: statusFinal,
            _motivo: motivo,
            _descricao_credito: statusTerminalEstorno
              ? "Estorno de Pix confirmado pelo Asaas"
              : "Reversão de débito Pix (falha ou cancelamento)",
            _transfer_id: transferenciaAtual.id,
            _referencia_tentativa: referenciaTransferencia,
          },
        );
        if (errReversao) throw new Error(errReversao.message);
        const resultadoReversao = resReversao as unknown as {
          ok?: boolean;
          erro?: string;
          status?: string;
        } | null;
        if (!resultadoReversao?.ok) {
          throw new Error(
            resultadoReversao?.erro || "Falha na reversão transacional do Pix.",
          );
        }
        statusEfetivo = resultadoReversao.status ?? statusFinal;
        erroMsg = motivo;
        efetivadoViaRpc = true;
      } else {
        let statusFinal: "executado" | "processando" | "aguardando_aprovacao";
        let executadoEm: string | null = null;

        if (statusAsaas === "DONE" || statusAsaas === "CONFIRMED") {
          statusFinal = "executado";
          executadoEm = new Date().toISOString();
        } else if (statusAsaas === "AWAITING_CRITICAL_ACTION_AUTHORIZATION") {
          statusFinal = "aguardando_aprovacao";
          erroMsg = "Aguardando autorização de segurança 2FA no Asaas.";
        } else {
          statusFinal = "processando";
        }

        const { data: resEfetivacao, error: errEfetivacao } = await supabaseAdmin.rpc(
          "efetivar_pagamento_pix_db",
          {
            _pagamento_id: pagamento.id,
            _empresa_id: empresaDestino,
            _status_final: statusFinal,
            _txid: transferenciaAtual.id,
            _executado_em: executadoEm,
            _erro: erroMsg,
            _chave_pix: chavePix,
            _descricao_debito: descricaoDebito,
            _referencia_tentativa: referenciaTransferencia,
          },
        );
        if (errEfetivacao) throw new Error(errEfetivacao.message);
        const resultadoEfetivacao = resEfetivacao as unknown as {
          ok?: boolean;
          erro?: string;
          status?: string;
        } | null;
        if (!resultadoEfetivacao?.ok) {
          throw new Error(
            resultadoEfetivacao?.erro || "Falha na liquidação contábil transacional.",
          );
        }
        statusEfetivo = resultadoEfetivacao.status ?? statusFinal;
        efetivadoViaRpc = true;
      }
    } catch (e) {
      if (
        e instanceof Error &&
        !e.message.includes("function") &&
        !e.message.includes("does not exist")
      ) {
        console.error("[pagamentos] Erro crítico na liquidação transacional atômica:", e);
        const { error: erroRegistroCritico } = await supabaseAdmin
          .from("pagamentos")
          .update({
            erro: `Atenção crítica: Transferência criada no parceiro (${transferenciaAtual.id}), mas falhou na liquidação contábil transacional: ${e.message}`,
          })
          .eq("id", pagamento.id);
        if (erroRegistroCritico) {
          console.error(
            "[pagamentos] Não foi possível persistir o alerta da falha contábil:",
            erroRegistroCritico,
          );
        }
        throw e;
      }
    }

    if (!efetivadoViaRpc) {
      // Fail closed: não permite split-write inconsistente
      throw new Error(
        `Falha crítica na efetivação contábil do pagamento: a função RPC transacional não está disponível ou falhou. Transferência Asaas: ${transferenciaAtual.id}`,
      );
    }

    return {
      ok: statusEfetivo !== "falhou" && statusEfetivo !== "estornado",
      txid: transferenciaAtual.id,
      status: statusEfetivo,
      taxa: 0,
    };
  } catch (e) {
    const mensagem = e instanceof Error ? e.message : "Falha ao enviar o Pix.";
    if (travaAdquirida) {
      // Depois de iniciar a chamada ao Asaas, timeout/rede/5xx não provam
      // que a transferência falhou. E, se a transferência foi criada mas a
      // RPC local falhou, também não podemos liberar nova tentativa como falha.
      const resultadoIncerto =
        transferenciaCriada || (tentativaTransferenciaIniciada && !falhaAsaasConhecida);
      const statusConservador = resultadoIncerto ? "processando" : "falhou";
      const erroPersistido = resultadoIncerto
        ? `Resultado da transferência ainda não confirmado no Asaas. Não tente novamente até reconciliar. Detalhe: ${mensagem}`
        : mensagem;

      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      let atualizacaoConservadora = supabaseAdmin
        .from("pagamentos")
        .update({ status: statusConservador, erro: erroPersistido })
        .eq("id", pagamento.id)
        .neq("status", "executado")
        .neq("status", "estornado")
        .neq("status", "falhou");

      if (referenciaTentativaAtiva) {
        atualizacaoConservadora = atualizacaoConservadora.eq(
          "referencia_transferencia_ativa",
          referenciaTentativaAtiva,
        );
      }

      const { error: erroPersistencia } = await atualizacaoConservadora;

      if (erroPersistencia) {
        console.error(
          "[pagamentos] Falha ao persistir estado conservador do Pix:",
          erroPersistencia,
        );
      }
    }
    throw new Error(mensagem);
  }
}

/** Processa pagamentos agendados vencidos; o cron externo deve chamar esta função. */
export async function processarPagamentosAgendados(supabase: any, limite = 50) {
  const agora = new Date().toISOString();
  const { data: pagamentos, error } = await supabase
    .from("pagamentos")
    .select("id")
    .eq("status", "agendado")
    .not("data_agendada", "is", null)
    .lte("data_agendada", agora)
    .order("data_agendada", { ascending: true })
    .limit(limite);
  if (error) throw error;

  const resultados = { processados: 0, falhos: 0 };
  for (const pagamento of pagamentos ?? []) {
    try {
      await enviarPix(supabase, pagamento.id);
      resultados.processados += 1;
    } catch {
      resultados.falhos += 1;
    }
  }
  return resultados;
}
