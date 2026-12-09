/**
 * Núcleo do Pix de saída ao freelancer sem taxa percentual da Já.
 * Recebe o cliente Supabase de fora para servir tanto a agência (RLS do
 * usuário) quanto o suporte da plataforma (cliente administrativo).
 *
 * Blindagem ACH-11:
 * - Separa falha confirmada de negócio (HTTP 4xx antes da criação → `falhou`)
 *   de resultado desconhecido (timeout, 5xx, falha de rede ou erro de RPC pós-disparo
 *   → `reconciliacao_pendente`).
 * - Consulta o Asaas por `externalReference` antes de reenviar ou ao reconciliar.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { AsaasError, type TransferenciaAsaas } from "@/lib/asaas.server";
import type { StatusPagamento } from "@/lib/dominio";

const STATUS_TERMINAIS_BLOQUEIO_ENVIO = new Set<string>([
  "executado",
  "processando",
  "aguardando_aprovacao",
  "estornado",
  "reconciliacao_pendente",
]);

/** Validador puro da máquina de estados de pagamentos Pix (espelha o trigger no PostgreSQL). */
export function validarTransicaoPagamento(
  atual: StatusPagamento,
  novo: StatusPagamento,
  opcoes?: { txidConfirmado?: string | null },
): string | null {
  if (atual === novo) return null;

  if (atual === "executado" && novo !== "estornado") {
    return `Transição inválida de pagamento: ${atual} -> ${novo}`;
  }

  if (atual === "estornado") {
    return `Transição inválida de pagamento estornado: ${atual} -> ${novo}`;
  }

  if (atual === "falhou" && novo === "executado" && !opcoes?.txidConfirmado?.trim()) {
    return "Pagamento falhou não pode virar executado sem confirmação do provedor.";
  }

  if (
    atual === "reconciliacao_pendente" &&
    novo === "processando" &&
    !opcoes?.txidConfirmado?.trim()
  ) {
    return "Pagamento em reconciliação pendente exige confirmação no provedor antes de novo envio.";
  }

  return null;
}

export interface PagamentosPixDeps {
  transferirPix?: (dados: {
    valor: number;
    chavePix: string;
    descricao: string;
    referenciaExterna: string;
    chaveIdempotencia: string;
  }) => Promise<TransferenciaAsaas>;
  buscarTransferenciasPorReferencia?: (referenciaExterna: string) => Promise<TransferenciaAsaas[]>;
  exigirRecursoPlano?: (supabase: any, empresaId: string, recurso: string) => Promise<void>;
}

async function exigirCadastroFiscalValidado(supabase: any, empresaId: string) {
  const { data, error } = await supabase.rpc("empresa_fiscal_validada", { _empresa_id: empresaId });
  if (error || !data)
    throw new Error("Pix bloqueado: complete e aguarde a validação fiscal da agência.");
}

function classificarStatusTransferenciaAsaas(transferencia: TransferenciaAsaas): {
  categoria: "ativa_ou_concluida" | "falha_ou_cancelada" | "estornada";
  statusFinal: "executado" | "processando" | "aguardando_aprovacao" | "falhou" | "estornado";
  executadoEm: string | null;
  erroMsg: string | null;
} {
  const statusAsaas = (transferencia.status ?? "").toUpperCase();

  if (statusAsaas === "DONE" || statusAsaas === "CONFIRMED") {
    return {
      categoria: "ativa_ou_concluida",
      statusFinal: "executado",
      executadoEm: new Date().toISOString(),
      erroMsg: null,
    };
  }

  if (statusAsaas === "AWAITING_CRITICAL_ACTION_AUTHORIZATION") {
    return {
      categoria: "ativa_ou_concluida",
      statusFinal: "aguardando_aprovacao",
      executadoEm: null,
      erroMsg: "Aguardando autorização de segurança 2FA no Asaas.",
    };
  }

  if (statusAsaas === "REVERSED" || statusAsaas === "REFUNDED") {
    return {
      categoria: "estornada",
      statusFinal: "estornado",
      executadoEm: null,
      erroMsg: transferencia.failReason || "Transferência estornada pelo banco recebedor.",
    };
  }

  if (statusAsaas === "FAILED" || statusAsaas === "CANCELLED") {
    return {
      categoria: "falha_ou_cancelada",
      statusFinal: "falhou",
      executadoEm: null,
      erroMsg: transferencia.failReason || "Transferência recusada ou cancelada pelo Asaas.",
    };
  }

  // PENDING, BANK_PROCESSING, etc.
  return {
    categoria: "ativa_ou_concluida",
    statusFinal: "processando",
    executadoEm: null,
    erroMsg: null,
  };
}

function selecionarTransferenciaRelevante(
  transferencias: TransferenciaAsaas[],
): TransferenciaAsaas | null {
  if (!transferencias.length) return null;

  // Prioriza transferências ativas ou concluídas antes de considerar falhas antigas
  const prioridade = (t: TransferenciaAsaas): number => {
    const s = (t.status ?? "").toUpperCase();
    if (s === "DONE" || s === "CONFIRMED") return 5;
    if (s === "BANK_PROCESSING" || s === "PENDING") return 4;
    if (s === "AWAITING_CRITICAL_ACTION_AUTHORIZATION") return 3;
    if (s === "REVERSED" || s === "REFUNDED") return 2;
    return 1;
  };

  return [...transferencias].sort((a, b) => prioridade(b) - prioridade(a))[0] ?? null;
}

async function marcarReconciliacaoPendenteSeguro(
  supabase: any,
  pagamentoId: string,
  motivo: string,
  txid?: string | null,
): Promise<void> {
  const { data, error } = await supabase.rpc("marcar_pagamento_reconciliacao_pendente", {
    _pagamento_id: pagamentoId,
    _motivo: motivo,
    _txid: txid ?? null,
  });

  if (error || (data && typeof data === "object" && !data.ok)) {
    console.error(
      "[pagamentos] Falha ao marcar pagamento em reconciliação pendente via RPC:",
      error ?? data,
    );
  }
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
export async function enviarPix(
  supabase: any,
  pagamentoId: string,
  empresaId?: string | null,
  deps?: PagamentosPixDeps,
) {
  const { data: pagamento } = await supabase
    .from("pagamentos")
    .select(
      "id, valor, status, tentativas, txid_parceiro, fechamento_id, chave_idempotencia, fechamentos(escala_id, escalas(freelancers(nome, chave_pix), equipes(evento_id, eventos(nome, empresa_id))))",
    )
    .eq("id", pagamentoId)
    .maybeSingle();

  if (!pagamento) throw new Error("Pagamento não encontrado.");
  if (pagamento.status === "executado") throw new Error("Pagamento já executado.");
  if (pagamento.status === "processando")
    throw new Error("Pagamento já em processamento pelo Asaas. Aguarde a confirmação.");
  if (pagamento.status === "reconciliacao_pendente")
    throw new Error(
      "Pagamento aguarda reconciliação no Asaas. Verifique o status real antes de tentar novamente.",
    );
  if (STATUS_TERMINAIS_BLOQUEIO_ENVIO.has(pagamento.status)) {
    throw new Error(`Status atual (${pagamento.status}) não permite novo envio de Pix.`);
  }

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
  let disparoAsaasIniciado = false;
  let transferenciaCriadaId: string | null = null;

  try {
    if (!Number.isFinite(valor) || valor < 0.01) {
      throw new Error("Pagamento inválido: corrija o fechamento para um valor mínimo de R$ 0,01.");
    }

    const exigirRecursoPlano =
      deps?.exigirRecursoPlano ?? (await import("./plano.server")).exigirRecursoPlano;
    await exigirRecursoPlano(supabase, empresaDestino, "financeiro");
    if (pagamento.status === "agendado") {
      await exigirRecursoPlano(supabase, empresaDestino, "agendamento_pix");
    }
    await exigirCadastroFiscalValidado(supabase, empresaDestino);

    const { data: saldo, error: errSaldo } = await supabase.rpc("saldo_empresa", {
      _empresa_id: empresaDestino,
    });
    if (errSaldo) throw new Error("Não foi possível verificar o saldo disponível da agência.");
    if (Number(saldo ?? 0) < valor) {
      throw new Error(
        `Saldo insuficiente: disponível R$ ${Number(saldo ?? 0).toFixed(2)}, necessário R$ ${valor.toFixed(2)}. Adicione saldo para continuar.`,
      );
    }

    // 1. Bloqueio atômico obrigatório via RPC FOR UPDATE (sem fallback não transacional)
    const { data: rpcTrava, error: errRpcTrava } = await supabase.rpc(
      "iniciar_processamento_pagamento_pix",
      { _pagamento_id: pagamento.id },
    );

    if (errRpcTrava) {
      throw new Error(errRpcTrava.message || "Falha ao adquirir trava de processamento do Pix.");
    }
    if (!rpcTrava || typeof rpcTrava !== "object" || !rpcTrava.ok) {
      throw new Error(rpcTrava?.erro || "Pagamento já está sendo processado.");
    }
    travaAdquirida = true;

    const buscarTransferenciasPorReferencia =
      deps?.buscarTransferenciasPorReferencia ??
      (await import("./asaas.server")).buscarTransferenciasPorReferencia;
    const transferirPix = deps?.transferirPix ?? (await import("./asaas.server")).transferirPix;

    // 1.1 Em retentativas (ou se já existe referência anterior), consulta Asaas antes de reenviar (ACH-11)
    let transferencia: TransferenciaAsaas | null = null;
    if (
      (pagamento.tentativas ?? 0) > 0 ||
      pagamento.status === "falhou" ||
      pagamento.txid_parceiro
    ) {
      disparoAsaasIniciado = true;
      const existentes = await buscarTransferenciasPorReferencia(pagamento.id);
      const relevante = selecionarTransferenciaRelevante(existentes);
      if (relevante) {
        const classif = classificarStatusTransferenciaAsaas(relevante);
        if (classif.categoria === "ativa_ou_concluida") {
          transferencia = relevante;
          transferenciaCriadaId = relevante.id;
        }
      }
    }

    // 1.2 Se não existe transferência ativa/concluída no Asaas, cria com chave de idempotência
    if (!transferencia) {
      disparoAsaasIniciado = true;
      transferencia = await transferirPix({
        valor,
        chavePix,
        descricao: `Já — ${freelancer?.nome ?? "freelancer"} · ${evento?.nome ?? "evento"}`,
        referenciaExterna: pagamento.id,
        chaveIdempotencia: pagamento.chave_idempotencia,
      });
      transferenciaCriadaId = transferencia.id ?? null;
    }

    const classificado = classificarStatusTransferenciaAsaas(transferencia);
    if (classificado.categoria !== "ativa_ou_concluida") {
      throw new AsaasError(classificado.erroMsg || "Transferência recusada pelo parceiro.", 400);
    }

    const descricaoDebito = `Pix para ${freelancer?.nome ?? "freelancer"}`;

    // 2. Efetivação transacional atômica via RPC no PostgreSQL
    const { data: resEfetivacao, error: errEfetivacao } = await supabase.rpc(
      "efetivar_pagamento_pix_db",
      {
        _pagamento_id: pagamento.id,
        _empresa_id: empresaDestino,
        _status_final: classificado.statusFinal,
        _txid: transferencia.id ?? null,
        _executado_em: classificado.executadoEm,
        _erro: classificado.erroMsg,
        _chave_pix: chavePix,
        _descricao_debito: descricaoDebito,
      },
    );

    if (errEfetivacao) {
      throw new Error(errEfetivacao.message);
    }
    if (!resEfetivacao || typeof resEfetivacao !== "object" || !resEfetivacao.ok) {
      throw new Error(resEfetivacao?.erro || "Falha na liquidação contábil transacional.");
    }

    return {
      ok: true,
      txid: transferencia.id as string,
      status: classificado.statusFinal,
      taxa: 0,
    };
  } catch (e) {
    const mensagem = e instanceof Error ? e.message : "Falha ao enviar o Pix.";

    // Só altera status no banco se esta execução adquiriu a trava
    if (travaAdquirida) {
      const rejeicaoConfirmadaAntesDoEnvio =
        !transferenciaCriadaId &&
        (!disparoAsaasIniciado || (e instanceof AsaasError && e.isConfirmedRejection));

      if (rejeicaoConfirmadaAntesDoEnvio) {
        const { error: errUpdate } = await supabase
          .from("pagamentos")
          .update({ status: "falhou", erro: mensagem })
          .eq("id", pagamento.id)
          .eq("status", "processando");
        if (errUpdate) {
          console.error("[pagamentos] Erro ao marcar pagamento como falhou:", errUpdate);
        }
      } else {
        // ACH-11: resultado desconhecido (timeout, 5xx, rede ou erro na efetivação pós-Asaas)
        const motivoReconciliacao = transferenciaCriadaId
          ? `Transferência criada no Asaas (${transferenciaCriadaId}), mas a efetivação local falhou: ${mensagem}`
          : `Resultado desconhecido na comunicação com o Asaas; reconciliação obrigatória antes de reenviar: ${mensagem}`;

        await marcarReconciliacaoPendenteSeguro(
          supabase,
          pagamento.id,
          motivoReconciliacao,
          transferenciaCriadaId,
        );
      }
    }

    throw new Error(mensagem);
  }
}

/**
 * Reconcilia um pagamento em estado `reconciliacao_pendente`, `processando` ou
 * `aguardando_aprovacao` consultando o estado real no Asaas via `externalReference`.
 */
export async function reconciliarPagamentoPix(
  supabase: any,
  pagamentoId: string,
  empresaId?: string | null,
  deps?: PagamentosPixDeps,
): Promise<{
  ok: true;
  status: StatusPagamento;
  txid: string | null;
  mensagem: string;
}> {
  const { data: pagamento } = await supabase
    .from("pagamentos")
    .select(
      "id, valor, status, txid_parceiro, fechamento_id, fechamentos(escala_id, escalas(freelancers(nome, chave_pix), equipes(evento_id, eventos(nome, empresa_id))))",
    )
    .eq("id", pagamentoId)
    .maybeSingle();

  if (!pagamento) throw new Error("Pagamento não encontrado.");

  const primeiro = <T>(v: T | T[] | null | undefined): T | null =>
    Array.isArray(v) ? (v[0] ?? null) : (v ?? null);

  const fechamento: any = primeiro(pagamento.fechamentos);
  const escala: any = primeiro(fechamento?.escalas);
  const freelancer: any = primeiro(escala?.freelancers);
  const equipe: any = primeiro(escala?.equipes);
  const evento: any = primeiro(equipe?.eventos);

  const empresaDestino = empresaId ?? evento?.empresa_id ?? null;
  if (!empresaDestino) throw new Error("Não foi possível identificar a agência do pagamento.");
  if (evento?.empresa_id && empresaDestino !== evento.empresa_id) {
    throw new Error("Pagamento vinculado a outra agência.");
  }

  if (pagamento.status === "executado" || pagamento.status === "estornado") {
    return {
      ok: true,
      status: pagamento.status,
      txid: pagamento.txid_parceiro ?? null,
      mensagem: `Pagamento já consolidado em estado ${pagamento.status}.`,
    };
  }

  if (
    !["reconciliacao_pendente", "processando", "aguardando_aprovacao"].includes(pagamento.status)
  ) {
    throw new Error(`Pagamento em estado "${pagamento.status}" não requer reconciliação.`);
  }

  const buscarTransferenciasPorReferencia =
    deps?.buscarTransferenciasPorReferencia ??
    (await import("./asaas.server")).buscarTransferenciasPorReferencia;

  const transferencias = await buscarTransferenciasPorReferencia(pagamento.id);
  const relevante = selecionarTransferenciaRelevante(transferencias);

  // Nenhuma transferência encontrada no Asaas → libera com segurança para pendente
  if (!relevante) {
    const { error: errLibera } = await supabase
      .from("pagamentos")
      .update({
        status: "pendente",
        erro: null,
        atualizado_em: new Date().toISOString(),
      })
      .eq("id", pagamento.id)
      .in("status", ["reconciliacao_pendente", "processando", "aguardando_aprovacao"]);

    if (errLibera) throw new Error(errLibera.message);

    return {
      ok: true,
      status: "pendente",
      txid: null,
      mensagem:
        "Nenhuma transferência encontrada no Asaas para este pagamento. Liberado para novo envio.",
    };
  }

  const classificado = classificarStatusTransferenciaAsaas(relevante);

  if (classificado.categoria === "ativa_ou_concluida") {
    const { data: resEfet, error: errEfet } = await supabase.rpc("efetivar_pagamento_pix_db", {
      _pagamento_id: pagamento.id,
      _empresa_id: empresaDestino,
      _status_final: classificado.statusFinal,
      _txid: relevante.id ?? null,
      _executado_em: classificado.executadoEm,
      _erro: classificado.erroMsg,
      _chave_pix: freelancer?.chave_pix ?? null,
      _descricao_debito: `Pix para ${freelancer?.nome ?? "freelancer"}`,
    });
    if (errEfet || !resEfet?.ok) {
      throw new Error(errEfet?.message ?? resEfet?.erro ?? "Falha ao efetivar reconciliação.");
    }

    return {
      ok: true,
      status: classificado.statusFinal,
      txid: relevante.id ?? null,
      mensagem:
        classificado.statusFinal === "executado"
          ? "Transferência confirmada no Asaas e conciliada como paga."
          : "Transferência localizada no Asaas e sincronizada.",
    };
  }

  // Falhou, cancelada ou estornada no Asaas
  const { data: resRev, error: errRev } = await supabase.rpc(
    "reverter_transferencia_pagamento_pix",
    {
      _pagamento_id: pagamento.id,
      _status_final: classificado.statusFinal,
      _motivo: classificado.erroMsg ?? "Transferência não concluída no Asaas.",
      _descricao_credito: `Estorno de Pix (${classificado.statusFinal})`,
    },
  );
  if (errRev || !resRev?.ok) {
    throw new Error(
      errRev?.message ?? resRev?.erro ?? "Falha ao reverter pagamento na reconciliação.",
    );
  }

  return {
    ok: true,
    status: classificado.statusFinal,
    txid: relevante.id ?? null,
    mensagem:
      classificado.statusFinal === "estornado"
        ? "Transferência estornada no Asaas; saldo recomposto."
        : "Transferência recusada no Asaas; pagamento marcado como falhou.",
  };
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
