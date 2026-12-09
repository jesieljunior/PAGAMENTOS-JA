/**
 * Núcleo do Pix de saída ao freelancer sem taxa percentual da Já.
 *
 * Blindagem financeira pós-ACH-01..ACH-11 e Rodada Final (P0/P1):
 * - Etapa 1: Separação estrita entre cliente autenticado (solicitação/reserva) e `service_role`
 *   (efetivação contábil, persistência de txid, reconciliação, liberação de reserva e reversão).
 * - Etapa 2: Reconciliação segura priorizando `GET /v3/transfers/{id}` (exigindo ID oficial === ID
 *   consultado) e varredura paginada documentada com validação de `externalReference`, centavos e chave Pix.
 * - Etapa 3: Reserva atômica de saldo por agência (`iniciar_processamento_pagamento_pix`) preservada
 *   em estados intermediários (`processando`, `aguardando_aprovacao`, `reconciliacao_pendente`) e
 *   monitorada sem liberação automática por tempo (`monitorarReservasProlongadas`).
 * - Etapa 4: Consolidação contábil unificada (`efetivar_pagamento_pix_db`) exigindo valor confirmado
 *   em centavos para `executado` e reversão/estorno com prova de identidade oficial.
 * - Etapa 5: Persistência confirmada do txid pós-Asaas (`registrar_txid_pagamento_pix`), sem ocultar erros.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  AsaasError,
  buscarTransferenciaConfirmadaNoAsaas,
  type ResultadoBuscaTransferenciaAsaas,
  type TransferenciaAsaas,
} from "@/lib/asaas.server";
import type { StatusPagamento } from "@/lib/dominio";
import { parseParaCentavos } from "@/lib/moeda";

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
  if (novo === "executado" && !opcoes?.txidConfirmado?.trim()) {
    return "Pagamento não pode assumir status executado sem txid confirmado do provedor.";
  }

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
  /** Cliente administrativo (`service_role`) obrigatório para liquidação/reversão/liberação segura. */
  supabaseAdmin?: any;
  transferirPix?: (dados: {
    valorCentavos: number;
    chavePix: string;
    descricao: string;
    referenciaExterna: string;
  }) => Promise<TransferenciaAsaas>;
  buscarTransferenciaConfirmada?: (parametros: {
    pagamentoId: string;
    valorEsperadoCentavos: number;
    chavePixEsperada?: string | null;
    transferenciaId?: string | null;
    criadoEm?: string | null;
  }) => Promise<ResultadoBuscaTransferenciaAsaas>;
  exigirRecursoPlano?: (supabase: any, empresaId: string, recurso: string) => Promise<void>;
}

async function obterAdmin(deps?: PagamentosPixDeps): Promise<any> {
  if (deps?.supabaseAdmin) return deps.supabaseAdmin;
  return (await import("@/integrations/supabase/client.server")).supabaseAdmin;
}

async function exigirCadastroFiscalValidado(supabase: any, empresaId: string) {
  const { data, error } = await supabase.rpc("empresa_fiscal_validada", { _empresa_id: empresaId });
  if (error || !data)
    throw new Error("Pix bloqueado: complete e aguarde a validação fiscal da agência.");
}

function classificarStatusTransferenciaAsaas(transferencia: TransferenciaAsaas): {
  categoria: "ativa_ou_concluida" | "falha_ou_cancelada" | "estornada";
  statusFinal: "executado" | "processando" | "aguardando_aprovacao" | "falhou" | "estornado";
  statusOficial: string;
  executadoEm: string | null;
  erroMsg: string | null;
} {
  const statusAsaas = (transferencia.status ?? "").trim().toUpperCase();

  if (statusAsaas === "DONE" || statusAsaas === "CONFIRMED") {
    return {
      categoria: "ativa_ou_concluida",
      statusFinal: "executado",
      statusOficial: statusAsaas,
      executadoEm: new Date().toISOString(),
      erroMsg: null,
    };
  }

  if (statusAsaas === "AWAITING_CRITICAL_ACTION_AUTHORIZATION") {
    return {
      categoria: "ativa_ou_concluida",
      statusFinal: "aguardando_aprovacao",
      statusOficial: statusAsaas,
      executadoEm: null,
      erroMsg: "Aguardando autorização de segurança 2FA no Asaas.",
    };
  }

  if (statusAsaas === "REVERSED" || statusAsaas === "REFUNDED") {
    return {
      categoria: "estornada",
      statusFinal: "estornado",
      statusOficial: statusAsaas,
      executadoEm: null,
      erroMsg: transferencia.failReason || "Transferência estornada pelo banco recebedor.",
    };
  }

  if (statusAsaas === "FAILED" || statusAsaas === "CANCELLED") {
    return {
      categoria: "falha_ou_cancelada",
      statusFinal: "falhou",
      statusOficial: statusAsaas,
      executadoEm: null,
      erroMsg: transferencia.failReason || "Transferência recusada ou cancelada pelo Asaas.",
    };
  }

  // PENDING, BANK_PROCESSING, etc.
  return {
    categoria: "ativa_ou_concluida",
    statusFinal: "processando",
    statusOficial: statusAsaas || "PENDING",
    executadoEm: null,
    erroMsg: null,
  };
}

async function registrarDivergenciaPagamento(
  supabaseAdmin: any,
  dados: {
    tipoInconsistencia: string;
    pagamentoId: string;
    empresaId?: string | null;
    detalhes: Record<string, unknown>;
    acaoAuditoria?: string;
  },
): Promise<void> {
  const { error } = await supabaseAdmin.rpc("registrar_divergencia_financeira", {
    _tipo_inconsistencia: dados.tipoInconsistencia,
    _recurso_tipo: "pagamento",
    _recurso_id: dados.pagamentoId,
    _detalhes: dados.detalhes,
    _empresa_id: dados.empresaId ?? null,
    _acao_auditoria: dados.acaoAuditoria ?? null,
  });
  if (error) {
    console.error(
      `[pagamentos] Erro crítico ao gravar auditoria persistente (${dados.tipoInconsistencia}):`,
      error,
    );
  }
}

async function marcarReconciliacaoPendenteSeguro(
  supabaseAdmin: any,
  pagamentoId: string,
  motivo: string,
  txid?: string | null,
  empresaId?: string | null,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc("marcar_pagamento_reconciliacao_pendente", {
    _pagamento_id: pagamentoId,
    _motivo: motivo,
    _txid: txid ?? null,
  });

  if (error || (data && typeof data === "object" && !data.ok)) {
    const detalheErro = error?.message ?? (data as { erro?: string } | null)?.erro ?? "erro";
    await registrarDivergenciaPagamento(supabaseAdmin, {
      tipoInconsistencia: "falha_marcar_reconciliacao_pendente",
      pagamentoId,
      empresaId: empresaId ?? null,
      detalhes: { motivo_original: motivo, txid: txid ?? null, erro: detalheErro },
      acaoAuditoria: "falha_marcar_reconciliacao_pendente_alerta",
    });
    return false;
  }

  return true;
}

/**
 * Persiste o identificador da transferência retornado pelo Asaas exigindo confirmação explícita
 * do banco (`registrar_txid_pagamento_pix`). Jamais oculta erro nem considera persistido sem
 * confirmação; em falha, registra auditoria persistente para rastreamento.
 */
async function persistirTxidImediatamente(
  supabaseAdmin: any,
  pagamentoId: string,
  txid: string,
  empresaId?: string | null,
): Promise<{ ok: true } | { ok: false; erro: string }> {
  const txidLimpo = txid.trim();
  if (!txidLimpo) {
    return { ok: false, erro: "Identificador da transferência vazio." };
  }

  let ultimoErro = "Falha desconhecida ao persistir txid.";
  for (let tentativa = 1; tentativa <= 2; tentativa += 1) {
    const { data, error } = await supabaseAdmin.rpc("registrar_txid_pagamento_pix", {
      _pagamento_id: pagamentoId,
      _txid: txidLimpo,
    });

    if (
      !error &&
      data &&
      typeof data === "object" &&
      data.ok === true &&
      data.persistido === true
    ) {
      return { ok: true };
    }

    ultimoErro =
      error?.message ??
      (data as { erro?: string } | null)?.erro ??
      "Banco não confirmou a persistência do txid.";

    // Se houve divergência de txid ou status inválido, não repetir
    const motivo = (data as { motivo?: string } | null)?.motivo;
    if (motivo === "txid_divergente" || motivo === "status_invalido") {
      break;
    }
  }

  await registrarDivergenciaPagamento(supabaseAdmin, {
    tipoInconsistencia: "falha_persistencia_txid_pix",
    pagamentoId,
    empresaId: empresaId ?? null,
    detalhes: {
      txid: txidLimpo,
      erro: ultimoErro,
      observacao:
        "Transferência criada no Asaas, mas a persistência imediata do txid não foi confirmada pelo banco.",
    },
    acaoAuditoria: "falha_persistencia_txid_pix_alerta",
  });

  return { ok: false, erro: ultimoErro };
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

/** Valida plano/fiscal, reserva saldo atomicamente por agência, envia o Pix e consolida no razão via service_role. */
export async function enviarPix(
  supabase: any,
  pagamentoId: string,
  empresaId?: string | null,
  deps?: PagamentosPixDeps,
) {
  const { data: pagamento } = await supabase
    .from("pagamentos")
    .select(
      "id, valor, status, tentativas, txid_parceiro, parceiro_transferencia_id, criado_em, fechamento_id, chave_idempotencia, fechamentos(escala_id, escalas(freelancers(nome, chave_pix), equipes(evento_id, eventos(nome, empresa_id))))",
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

  // Etapa 5: validação monetária estrita em centavos inteiros (sem arredondamento silencioso)
  let valorCentavos: number;
  try {
    valorCentavos = parseParaCentavos(pagamento.valor);
  } catch {
    throw new Error("Pagamento inválido: valor monetário fora do padrão seguro em centavos.");
  }
  if (valorCentavos < 1) {
    throw new Error("Pagamento inválido: corrija o fechamento para um valor mínimo de R$ 0,01.");
  }

  const empresaDestino = empresaResolvida;
  const supabaseAdmin = await obterAdmin(deps);
  let reservaAdquirida = false;
  let disparoAsaasIniciado = false;
  let transferenciaCriadaId: string | null =
    pagamento.txid_parceiro ?? pagamento.parceiro_transferencia_id ?? null;

  try {
    const exigirRecursoPlano =
      deps?.exigirRecursoPlano ?? (await import("./plano.server")).exigirRecursoPlano;
    await exigirRecursoPlano(supabase, empresaDestino, "financeiro");
    if (pagamento.status === "agendado") {
      await exigirRecursoPlano(supabase, empresaDestino, "agendamento_pix");
    }
    await exigirCadastroFiscalValidado(supabase, empresaDestino);

    // 1. Etapa 3: Trava atômica por agência + checagem de saldo disponível + criação de reserva financeira
    const { data: rpcTrava, error: errRpcTrava } = await supabase.rpc(
      "iniciar_processamento_pagamento_pix",
      { _pagamento_id: pagamento.id },
    );

    if (errRpcTrava) {
      throw new Error(errRpcTrava.message || "Falha ao reservar saldo e iniciar envio do Pix.");
    }
    if (!rpcTrava || typeof rpcTrava !== "object" || !rpcTrava.ok) {
      throw new Error(
        rpcTrava?.erro || "Pagamento já está sendo processado ou saldo insuficiente.",
      );
    }
    reservaAdquirida = true;

    const buscarTransferenciaConfirmada =
      deps?.buscarTransferenciaConfirmada ?? buscarTransferenciaConfirmadaNoAsaas;
    const transferirPix = deps?.transferirPix ?? (await import("./asaas.server")).transferirPix;

    // 1.1 Em retentativas ou quando já houve referência anterior, verifica no Asaas antes de disparar (Etapa 2)
    let transferencia: TransferenciaAsaas | null = null;
    let valorConfirmadoCentavos: number | null = null;

    if (
      (pagamento.tentativas ?? 0) > 0 ||
      pagamento.status === "falhou" ||
      Boolean(transferenciaCriadaId)
    ) {
      disparoAsaasIniciado = true;
      const busca = await buscarTransferenciaConfirmada({
        pagamentoId: pagamento.id,
        valorEsperadoCentavos: valorCentavos,
        chavePixEsperada: chavePix,
        transferenciaId: transferenciaCriadaId,
        criadoEm: pagamento.criado_em ?? null,
      });

      if (busca.status === "incompleta" || busca.status === "ambigua") {
        // Nunca envia novo Pix sobre consulta incompleta ou ambígua!
        throw new Error(busca.motivo);
      }

      if (busca.status === "encontrada") {
        const classif = classificarStatusTransferenciaAsaas(busca.transferencia);
        if (classif.categoria === "ativa_ou_concluida") {
          transferencia = busca.transferencia;
          transferenciaCriadaId = busca.transferencia.id;
          valorConfirmadoCentavos = busca.valorCentavos;
        }
      }
    }

    // 1.2 Dispara nova transferência somente se comprovadamente inexistente ou primeira tentativa limpa
    if (!transferencia) {
      disparoAsaasIniciado = true;
      transferencia = await transferirPix({
        valorCentavos,
        chavePix,
        descricao: `Já — ${freelancer?.nome ?? "freelancer"} · ${evento?.nome ?? "evento"}`,
        referenciaExterna: pagamento.id,
      });

      const txidRetornado = (transferencia?.id ?? "").trim();
      if (!txidRetornado) {
        await registrarDivergenciaPagamento(supabaseAdmin, {
          tipoInconsistencia: "transferencia_criada_sem_id_asaas",
          pagamentoId: pagamento.id,
          empresaId: empresaDestino,
          detalhes: { resposta_asaas: transferencia ?? null },
          acaoAuditoria: "transferencia_criada_sem_id_asaas_alerta",
        });
        throw new Error(
          "Asaas respondeu à criação do Pix sem identificador (txid); reserva preservada para reconciliação.",
        );
      }

      transferenciaCriadaId = txidRetornado;

      // P1: Persistência confirmada do txid antes da consolidação; erro nunca é ocultado nem cria outro Pix
      const resPersistencia = await persistirTxidImediatamente(
        supabaseAdmin,
        pagamento.id,
        txidRetornado,
        empresaDestino,
      );
      if (!resPersistencia.ok) {
        throw new Error(
          `Transferência ${txidRetornado} criada no Asaas, mas não foi possível confirmar a persistência local do txid: ${resPersistencia.erro}`,
        );
      }

      if (
        typeof transferencia.value === "number" &&
        Number.isFinite(transferencia.value) &&
        transferencia.value > 0
      ) {
        valorConfirmadoCentavos = parseParaCentavos(transferencia.value);
      }
    }

    const classificado = classificarStatusTransferenciaAsaas(transferencia);
    if (classificado.categoria !== "ativa_ou_concluida") {
      throw new AsaasError(classificado.erroMsg || "Transferência recusada pelo parceiro.", 400);
    }

    // P1: Quando status é 'executado', exige valor confirmado pelo Asaas (jamais substitui pelo banco)
    if (classificado.statusFinal === "executado" && valorConfirmadoCentavos === null) {
      await registrarDivergenciaPagamento(supabaseAdmin, {
        tipoInconsistencia: "pagamento_pix_valor_confirmado_ausente",
        pagamentoId: pagamento.id,
        empresaId: empresaDestino,
        detalhes: { txid: transferenciaCriadaId, resposta_asaas: transferencia },
        acaoAuditoria: "pagamento_pix_valor_confirmado_ausente_alerta",
      });
      throw new Error(
        "Transferência marcada como concluída no Asaas sem valor confirmado; consolidacão bloqueada para reconciliação.",
      );
    }

    const descricaoDebito = `Pix para ${freelancer?.nome ?? "freelancer"}`;

    // 2. Etapa 1 & 4: Consolidação contábil unificada exclusivamente via service_role
    const { data: resEfetivacao, error: errEfetivacao } = await supabaseAdmin.rpc(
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
        _valor_confirmado_centavos: valorConfirmadoCentavos,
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

    // Só altera status/reserva se esta execução criou a reserva
    if (reservaAdquirida) {
      const rejeicaoConfirmadaAntesDoEnvio =
        !transferenciaCriadaId &&
        (!disparoAsaasIniciado || (e instanceof AsaasError && e.isConfirmedRejection));

      if (rejeicaoConfirmadaAntesDoEnvio) {
        // Etapa 3: falha definitivamente confirmada pelo Asaas antes de criar transferência → libera reserva
        const { error: errLibera } = await supabaseAdmin.rpc("liberar_reserva_pagamento_pix", {
          _pagamento_id: pagamento.id,
          _status_final: "falhou",
          _motivo: mensagem,
        });
        if (errLibera) {
          await marcarReconciliacaoPendenteSeguro(
            supabaseAdmin,
            pagamento.id,
            `Falha ao liberar reserva após rejeição: ${mensagem}`,
            null,
            empresaDestino,
          );
        }
      } else {
        // Etapa 3 & P1: resultado desconhecido ou falha pós-criação → mantém reserva ATIVA e exige reconciliação
        const motivoReconciliacao = transferenciaCriadaId
          ? `Transferência criada no Asaas (${transferenciaCriadaId}), mas a persistência/consolidação local falhou: ${mensagem}`
          : `Resultado desconhecido na comunicação com o Asaas; reserva mantida e reconciliação obrigatória: ${mensagem}`;

        await marcarReconciliacaoPendenteSeguro(
          supabaseAdmin,
          pagamento.id,
          motivoReconciliacao,
          transferenciaCriadaId,
          empresaDestino,
        );
      }
    }

    throw new Error(mensagem);
  }
}

/**
 * Reconcilia um pagamento em `reconciliacao_pendente`, `processando` ou `aguardando_aprovacao`
 * consultando o estado oficial no Asaas (por ID persistido ou varredura paginada completa).
 *
 * Regras obrigatórias (Etapa 2.3 & Rodada Final P1):
 * - Nenhum resultado desconhecido, incompleto ou divergente pode liberar uma reserva.
 * - Transferências em processamento ou aguardando autorização preservam a reserva ativa.
 * - Divergências de identidade/valor registram auditoria persistente e encaminham para revisão manual.
 * - Somente libera para `pendente` com confirmação completa de ausência, sem txid persistido e sem débito.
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
      "id, valor, status, txid_parceiro, parceiro_transferencia_id, criado_em, fechamento_id, fechamentos(escala_id, escalas(freelancers(nome, chave_pix), equipes(evento_id, eventos(nome, empresa_id))))",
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

  const valorCentavos = parseParaCentavos(pagamento.valor);
  const txidPersistido: string | null =
    pagamento.txid_parceiro ?? pagamento.parceiro_transferencia_id ?? null;

  const supabaseAdmin = await obterAdmin(deps);
  const buscarTransferenciaConfirmada =
    deps?.buscarTransferenciaConfirmada ?? buscarTransferenciaConfirmadaNoAsaas;

  const resultadoBusca = await buscarTransferenciaConfirmada({
    pagamentoId: pagamento.id,
    valorEsperadoCentavos: valorCentavos,
    chavePixEsperada: freelancer?.chave_pix ?? null,
    transferenciaId: txidPersistido,
    criadoEm: pagamento.criado_em ?? null,
  });

  // Divergência de identidade/valor ou múltiplas candidatas → auditoria persistente + revisão manual + reserva mantida
  if (resultadoBusca.status === "ambigua") {
    await registrarDivergenciaPagamento(supabaseAdmin, {
      tipoInconsistencia: "reconciliacao_identidade_divergente",
      pagamentoId: pagamento.id,
      empresaId: empresaDestino,
      detalhes: {
        motivo: resultadoBusca.motivo,
        txid_persistido: txidPersistido,
        candidatas: resultadoBusca.candidatas.map((c) => ({
          id: c.id,
          status: c.status,
          value: c.value,
          externalReference: c.externalReference ?? null,
        })),
      },
      acaoAuditoria: "reconciliacao_identidade_divergente_alerta",
    });

    await marcarReconciliacaoPendenteSeguro(
      supabaseAdmin,
      pagamento.id,
      `Revisão manual obrigatória: ${resultadoBusca.motivo}`,
      txidPersistido,
      empresaDestino,
    );

    return {
      ok: true,
      status: "reconciliacao_pendente",
      txid: txidPersistido,
      mensagem: `Operação bloqueada para revisão manual: ${resultadoBusca.motivo}`,
    };
  }

  // Consulta incompleta, API indisponível ou ID persistido não encontrado (404) → reserva mantida!
  if (resultadoBusca.status === "incompleta") {
    await registrarDivergenciaPagamento(supabaseAdmin, {
      tipoInconsistencia: txidPersistido
        ? "reconciliacao_txid_persistido_indisponivel"
        : "reconciliacao_consulta_incompleta",
      pagamentoId: pagamento.id,
      empresaId: empresaDestino,
      detalhes: {
        motivo: resultadoBusca.motivo,
        txid_persistido: txidPersistido,
      },
      acaoAuditoria: "reconciliacao_consulta_incompleta_alerta",
    });

    await marcarReconciliacaoPendenteSeguro(
      supabaseAdmin,
      pagamento.id,
      resultadoBusca.motivo,
      txidPersistido,
      empresaDestino,
    );

    return {
      ok: true,
      status: "reconciliacao_pendente",
      txid: txidPersistido,
      mensagem: `Reconciliação mantida pendente: ${resultadoBusca.motivo}`,
    };
  }

  // Comprovadamente inexistente após varredura paginada completa e sem txid persistido → liberação segura
  if (resultadoBusca.status === "inexistente") {
    if (!resultadoBusca.consultaCompleta || txidPersistido) {
      await marcarReconciliacaoPendenteSeguro(
        supabaseAdmin,
        pagamento.id,
        "Não foi possível confirmar ausência da transferência com segurança.",
        txidPersistido,
        empresaDestino,
      );
      return {
        ok: true,
        status: "reconciliacao_pendente",
        txid: txidPersistido,
        mensagem:
          "Reconciliação mantida pendente: ausência da transferência não pôde ser comprovada com segurança.",
      };
    }

    const { data: resLibera, error: errLibera } = await supabaseAdmin.rpc(
      "liberar_reserva_pagamento_pix",
      {
        _pagamento_id: pagamento.id,
        _status_final: "pendente",
        _motivo: `Nenhuma transferência localizada após verificação completa (${resultadoBusca.paginasVerificadas} página(s)).`,
      },
    );
    if (errLibera || !resLibera?.ok) {
      throw new Error(
        errLibera?.message ?? resLibera?.erro ?? "Falha ao liberar reserva na reconciliação.",
      );
    }

    return {
      ok: true,
      status: "pendente",
      txid: null,
      mensagem:
        "Nenhuma transferência encontrada no Asaas após consulta completa. Reserva liberada para novo envio.",
    };
  }

  // Transferência comprovadamente encontrada (ID + externalReference + valor exato + destinatário validados)
  const relevante = resultadoBusca.transferencia;
  const classificado = classificarStatusTransferenciaAsaas(relevante);

  if (classificado.categoria === "ativa_ou_concluida") {
    const { data: resEfet, error: errEfet } = await supabaseAdmin.rpc("efetivar_pagamento_pix_db", {
      _pagamento_id: pagamento.id,
      _empresa_id: empresaDestino,
      _status_final: classificado.statusFinal,
      _txid: relevante.id ?? null,
      _executado_em: classificado.executadoEm,
      _erro: classificado.erroMsg,
      _chave_pix: freelancer?.chave_pix ?? null,
      _descricao_debito: `Pix para ${freelancer?.nome ?? "freelancer"}`,
      _valor_confirmado_centavos: resultadoBusca.valorCentavos,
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
          : classificado.statusFinal === "aguardando_aprovacao"
            ? "Transferência localizada aguardando autorização 2FA no Asaas; reserva financeira preservada."
            : "Transferência localizada em processamento no Asaas; reserva financeira preservada.",
    };
  }

  // Falhou, cancelada ou estornada no Asaas → reversão unificada exigindo identidade + status oficial
  const { data: resRev, error: errRev } = await supabaseAdmin.rpc(
    "reverter_transferencia_pagamento_pix",
    {
      _pagamento_id: pagamento.id,
      _status_final: classificado.statusFinal,
      _motivo: classificado.erroMsg ?? "Transferência não concluída no Asaas.",
      _descricao_credito: `Estorno de Pix (${classificado.statusFinal})`,
      _txid_confirmado: relevante.id,
      _referencia_externa: (relevante.externalReference ?? "").trim(),
      _status_oficial_asaas: classificado.statusOficial,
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
        : "Transferência recusada no Asaas; reserva liberada e pagamento marcado como falhou.",
  };
}

/**
 * Monitora reservas financeiras que permanecem ativas por período prolongado.
 * Registra alertas auditáveis em `auditoria_inconsistencias_financeiras` e `logs_auditoria`,
 * NUNCA liberando reservas automaticamente com base apenas no tempo decorrido.
 */
export async function monitorarReservasProlongadas(
  supabaseAdmin: any,
  limiteMinutos = 30,
): Promise<{
  ok: true;
  limiteMinutos: number;
  alertasRegistrados: number;
  reservasLiberadas: 0;
  reservas: Array<{
    reserva_id: string;
    pagamento_id: string;
    empresa_id: string;
    valor_centavos: number;
    status_pagamento: string;
    txid_parceiro: string | null;
    idade_segundos: number;
  }>;
}> {
  const { data, error } = await supabaseAdmin.rpc("monitorar_reservas_saldo_antigas", {
    _limite_minutos: limiteMinutos,
  });

  if (error || !data || typeof data !== "object" || !data.ok) {
    throw new Error(error?.message ?? "Falha ao monitorar reservas financeiras prolongadas.");
  }

  return {
    ok: true,
    limiteMinutos: Number(data.limite_minutos ?? limiteMinutos),
    alertasRegistrados: Number(data.alertas_registrados ?? 0),
    reservasLiberadas: 0,
    reservas: Array.isArray(data.reservas) ? data.reservas : [],
  };
}

/** Processa pagamentos agendados vencidos; o cron externo deve chamar esta função com supabaseAdmin. */
export async function processarPagamentosAgendados(supabaseAdmin: any, limite = 50) {
  const agora = new Date().toISOString();
  const { data: pagamentos, error } = await supabaseAdmin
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
      await enviarPix(supabaseAdmin, pagamento.id, null, { supabaseAdmin });
      resultados.processados += 1;
    } catch {
      resultados.falhos += 1;
    }
  }
  return resultados;
}
