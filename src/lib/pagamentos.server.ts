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
  type StatusTransferenciaSuportadoAsaas,
  type TransferenciaAsaas,
} from "@/lib/asaas.server";
import type { StatusPagamento } from "@/lib/dominio";
import { parseParaCentavos } from "@/lib/moeda";

/**
 * Erro explícito disparado quando a persistência obrigatória da auditoria financeira falha.
 * Jamais deve liberar reserva financeira, consolidar pagamento ou disparar novo Pix.
 */
export class ErroAuditoriaFinanceira extends Error {
  constructor(
    message: string,
    readonly tipoInconsistencia: string,
    readonly pagamentoId: string,
  ) {
    super(message);
    this.name = "ErroAuditoriaFinanceira";
  }
}

/**
 * Erro operacional explícito disparado quando a marcação de `reconciliacao_pendente` falha
 * após um erro primário. Preserva ambos os erros (original + secundário) via AggregateError,
 * jamais ocultando a falha nem liberando a reserva financeira.
 */
export class ErroReconciliacaoPendente extends AggregateError {
  readonly pagamentoId: string;
  readonly txid: string | null;
  readonly erroOriginal: unknown;
  readonly erroReconciliacao: unknown;
  readonly reservaPreservada = true;

  constructor(params: {
    pagamentoId: string;
    txid: string | null;
    erroOriginal: unknown;
    erroReconciliacao: unknown;
  }) {
    const msgOriginal =
      params.erroOriginal instanceof Error
        ? params.erroOriginal.message
        : String(params.erroOriginal);
    const msgReconciliacao =
      params.erroReconciliacao instanceof Error
        ? params.erroReconciliacao.message
        : String(params.erroReconciliacao);

    super(
      [params.erroOriginal, params.erroReconciliacao],
      `Falha crítica ao confirmar reconciliacao_pendente para o pagamento ${params.pagamentoId}: erro original (${msgOriginal}) | erro de reconciliação (${msgReconciliacao}). Reserva financeira mantida protegida.`,
    );
    this.name = "ErroReconciliacaoPendente";
    this.pagamentoId = params.pagamentoId;
    this.txid = params.txid;
    this.erroOriginal = params.erroOriginal;
    this.erroReconciliacao = params.erroReconciliacao;
  }
}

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

const STATUS_PROCESSANDO_ASAAS = new Set<StatusTransferenciaSuportadoAsaas>([
  "PENDING",
  "SCHEDULED",
  "BANK_PROCESSING",
  "IN_PROCESSING",
]);

export type ClassificacaoStatusTransferenciaAsaas =
  | {
      categoria: "ativa_ou_concluida";
      statusFinal: "executado" | "processando" | "aguardando_aprovacao";
      statusOficial: Exclude<
        StatusTransferenciaSuportadoAsaas,
        "FAILED" | "CANCELLED" | "REVERSED" | "REFUNDED"
      >;
      bloqueada: boolean;
      executadoEm: string | null;
      erroMsg: string | null;
    }
  | {
      categoria: "falha_ou_cancelada";
      statusFinal: "falhou";
      statusOficial: "FAILED" | "CANCELLED";
      bloqueada: false;
      executadoEm: null;
      erroMsg: string;
    }
  | {
      categoria: "estornada";
      statusFinal: "estornado";
      statusOficial: "REVERSED" | "REFUNDED";
      bloqueada: false;
      executadoEm: null;
      erroMsg: string;
    }
  | {
      categoria: "desconhecido";
      statusFinal: "reconciliacao_pendente";
      statusOficial: string;
      bloqueada: false;
      executadoEm: null;
      erroMsg: string;
    };

/**
 * Classifica o status oficial retornado pelo Asaas para transferências Pix:
 * - Oficiais atuais (`GET /v3/transfers/{id}`):
 *   - `PENDING`, `SCHEDULED`, `BANK_PROCESSING` -> `processando` (reserva ativa, sem débito)
 *   - `BLOCKED` -> `processando` com `bloqueada: true` e `statusOficial: 'BLOCKED'`
 *     (sem conclusão financeira, sem débito/crédito/estorno, sem liberação de reserva e sem rotação)
 *   - `DONE` -> `executado` (após validação de identidade e valor exato em centavos)
 *   - `FAILED`, `CANCELLED` -> `falhou` (falha/cancelamento definitivo)
 * - Camada separada de segurança / compatibilidade legada:
 *   - `AWAITING_CRITICAL_ACTION_AUTHORIZATION` -> `aguardando_aprovacao` (2FA, reserva ativa)
 *   - `IN_PROCESSING` -> `processando`
 *   - `CONFIRMED` -> `executado`
 *   - `REVERSED`, `REFUNDED` -> `estornado`
 * - Qualquer outro valor (inclusive `UNKNOWN` ou vazio) -> `desconhecido` (`reconciliacao_pendente`, reserva protegida).
 */
export function classificarStatusTransferenciaAsaas(
  transferencia: TransferenciaAsaas,
): ClassificacaoStatusTransferenciaAsaas {
  const statusAsaas = (transferencia.status ?? "").trim().toUpperCase();

  if (statusAsaas === "DONE" || statusAsaas === "CONFIRMED") {
    return {
      categoria: "ativa_ou_concluida",
      statusFinal: "executado",
      statusOficial: statusAsaas,
      bloqueada: false,
      executadoEm: new Date().toISOString(),
      erroMsg: null,
    };
  }

  if (statusAsaas === "BLOCKED") {
    return {
      categoria: "ativa_ou_concluida",
      statusFinal: "processando",
      statusOficial: "BLOCKED",
      bloqueada: true,
      executadoEm: null,
      erroMsg:
        transferencia.failReason ||
        "Transferência bloqueada no Asaas (BLOCKED); aguardando resolução oficial com reserva financeira preservada.",
    };
  }

  if (statusAsaas === "AWAITING_CRITICAL_ACTION_AUTHORIZATION") {
    return {
      categoria: "ativa_ou_concluida",
      statusFinal: "aguardando_aprovacao",
      statusOficial: statusAsaas,
      bloqueada: false,
      executadoEm: null,
      erroMsg: "Aguardando autorização de segurança 2FA no Asaas.",
    };
  }

  if (STATUS_PROCESSANDO_ASAAS.has(statusAsaas as StatusTransferenciaSuportadoAsaas)) {
    return {
      categoria: "ativa_ou_concluida",
      statusFinal: "processando",
      statusOficial: statusAsaas as "PENDING" | "SCHEDULED" | "BANK_PROCESSING" | "IN_PROCESSING",
      bloqueada: false,
      executadoEm: null,
      erroMsg: null,
    };
  }

  if (statusAsaas === "REVERSED" || statusAsaas === "REFUNDED") {
    return {
      categoria: "estornada",
      statusFinal: "estornado",
      statusOficial: statusAsaas,
      bloqueada: false,
      executadoEm: null,
      erroMsg: transferencia.failReason || "Transferência estornada pelo banco recebedor.",
    };
  }

  if (statusAsaas === "FAILED" || statusAsaas === "CANCELLED") {
    return {
      categoria: "falha_ou_cancelada",
      statusFinal: "falhou",
      statusOficial: statusAsaas,
      bloqueada: false,
      executadoEm: null,
      erroMsg: transferencia.failReason || "Transferência recusada ou cancelada pelo Asaas.",
    };
  }

  return {
    categoria: "desconhecido",
    statusFinal: "reconciliacao_pendente",
    statusOficial: statusAsaas || "AUSENTE",
    bloqueada: false,
    executadoEm: null,
    erroMsg: `Status oficial inesperado ou ausente no Asaas (${statusAsaas || "ausente"}).`,
  };
}

/**
 * Persiste divergência financeira de forma OBRIGATÓRIA e verificada.
 * Jamais engole erros: valida ausência de erro RPC, `data.ok === true` e `data.inconsistencia_id`.
 * Em caso de falha, lança `ErroAuditoriaFinanceira` para bloquear consolidação e manter reserva protegida.
 */
export async function registrarDivergenciaPagamento(
  supabaseAdmin: any,
  dados: {
    tipoInconsistencia: string;
    pagamentoId: string;
    empresaId?: string | null;
    detalhes: Record<string, unknown>;
    acaoAuditoria?: string;
  },
): Promise<{ inconsistenciaId: string }> {
  let res: { data: any; error: any };
  try {
    res = await supabaseAdmin.rpc("registrar_divergencia_financeira", {
      _tipo_inconsistencia: dados.tipoInconsistencia,
      _recurso_tipo: "pagamento",
      _recurso_id: dados.pagamentoId,
      _detalhes: dados.detalhes,
      _empresa_id: dados.empresaId ?? null,
      _acao_auditoria: dados.acaoAuditoria ?? null,
    });
  } catch (err) {
    console.error(
      `[pagamentos] Exceção crítica ao gravar auditoria obrigatória (${dados.tipoInconsistencia}):`,
      { pagamentoId: dados.pagamentoId, erro: err },
    );
    throw new ErroAuditoriaFinanceira(
      `Falha crítica ao persistir auditoria financeira obrigatória (${dados.tipoInconsistencia}): ${err instanceof Error ? err.message : "erro desconhecido"}`,
      dados.tipoInconsistencia,
      dados.pagamentoId,
    );
  }

  const { data, error } = res ?? { data: null, error: { message: "Resposta vazia da RPC" } };
  const inconsistenciaId =
    data && typeof data === "object" && typeof data.inconsistencia_id === "string"
      ? data.inconsistencia_id.trim()
      : "";

  if (error || !data || typeof data !== "object" || data.ok !== true || !inconsistenciaId) {
    const detalheErro =
      error?.message ??
      (data && typeof data === "object" && typeof data.erro === "string" ? data.erro : null) ??
      "Banco não confirmou a gravação da auditoria financeira (ok/inconsistencia_id ausente).";

    console.error(
      `[pagamentos] Erro crítico ao gravar auditoria obrigatória (${dados.tipoInconsistencia}):`,
      { pagamentoId: dados.pagamentoId, error, data },
    );
    throw new ErroAuditoriaFinanceira(
      `Falha crítica ao persistir auditoria financeira obrigatória (${dados.tipoInconsistencia}): ${detalheErro}`,
      dados.tipoInconsistencia,
      dados.pagamentoId,
    );
  }

  return { inconsistenciaId };
}

/**
 * Marca o pagamento em `reconciliacao_pendente` preservando reserva ativa e TXID original.
 * Sem recursão com `registrarDivergenciaPagamento`: conflitos de TXID já são auditados no PostgreSQL;
 * falhas de RPC são propagadas explicitamente sem ocultar erro.
 */
async function marcarReconciliacaoPendenteSeguro(
  supabaseAdmin: any,
  pagamentoId: string,
  motivo: string,
  txid?: string | null,
): Promise<{ ok: true; conflitoTxid: false } | { ok: false; conflitoTxid: true; erro: string }> {
  let resposta: { data: any; error: any };
  try {
    resposta = await supabaseAdmin.rpc("marcar_pagamento_reconciliacao_pendente", {
      _pagamento_id: pagamentoId,
      _motivo: motivo,
      _txid: txid ?? null,
    });
  } catch (err) {
    console.error(
      `[pagamentos] Exceção crítica em marcar_pagamento_reconciliacao_pendente (${pagamentoId}):`,
      err,
    );
    throw new Error(
      `Falha crítica ao marcar pagamento ${pagamentoId} em reconciliacao_pendente: ${err instanceof Error ? err.message : "erro desconhecido"}`,
    );
  }

  const { data, error } = resposta ?? { data: null, error: { message: "Resposta vazia da RPC" } };

  if (error) {
    console.error(
      `[pagamentos] Erro crítico em marcar_pagamento_reconciliacao_pendente (${pagamentoId}):`,
      error,
    );
    throw new Error(
      `Falha crítica ao marcar pagamento ${pagamentoId} em reconciliacao_pendente: ${error.message ?? "erro"}`,
    );
  }

  if (
    data &&
    typeof data === "object" &&
    (data.conflito_txid === true ||
      data.motivo === "txid_divergente" ||
      data.motivo === "txid_tentativa_encerrada")
  ) {
    const erro =
      typeof data.erro === "string"
        ? data.erro
        : "Conflito de TXID ao marcar pagamento em reconciliação pendente; TXID original preservado.";
    console.error(`[pagamentos] Conflito de TXID protegido pelo banco (${pagamentoId}):`, data);
    return { ok: false, conflitoTxid: true, erro };
  }

  if (!data || typeof data !== "object" || data.ok !== true) {
    const detalhe =
      data && typeof data === "object" && typeof data.erro === "string"
        ? data.erro
        : "Banco não confirmou a transição para reconciliacao_pendente.";
    console.error(
      `[pagamentos] Resposta inválida em marcar_pagamento_reconciliacao_pendente (${pagamentoId}):`,
      data,
    );
    throw new Error(detalhe);
  }

  return { ok: true, conflitoTxid: false };
}

/**
 * Persiste o identificador da transferência retornado pelo Asaas exigindo confirmação explícita
 * do banco (`registrar_txid_pagamento_pix`). Jamais oculta erro nem considera persistido sem
 * confirmação; em falha, registra auditoria obrigatória (propagando erro se a auditoria falhar).
 */
async function persistirTxidImediatamente(
  supabaseAdmin: any,
  pagamentoId: string,
  txid: string,
  empresaId?: string | null,
): Promise<{ ok: true } | { ok: false; erro: string; motivo?: string }> {
  const txidLimpo = txid.trim();
  if (!txidLimpo) {
    return { ok: false, erro: "Identificador da transferência vazio." };
  }

  let ultimoErro = "Falha desconhecida ao persistir txid.";
  let ultimoMotivo: string | undefined;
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

    // Se houve divergência/conflito definitivo de txid ou status inválido, não repetir
    const motivo = (data as { motivo?: string } | null)?.motivo;
    if (typeof motivo === "string") {
      ultimoMotivo = motivo;
    }
    if (
      motivo === "txid_divergente" ||
      motivo === "txid_outro_pagamento" ||
      motivo === "txid_tentativa_encerrada" ||
      motivo === "status_invalido"
    ) {
      break;
    }
  }

  await registrarDivergenciaPagamento(supabaseAdmin, {
    tipoInconsistencia: "falha_persistencia_txid_pix",
    pagamentoId,
    empresaId: empresaId ?? null,
    detalhes: {
      txid: txidLimpo,
      motivo: ultimoMotivo ?? null,
      erro: ultimoErro,
      observacao:
        "Transferência criada no Asaas, mas a persistência imediata do txid não foi confirmada pelo banco.",
    },
    acaoAuditoria: "falha_persistencia_txid_pix_alerta",
  });

  return ultimoMotivo
    ? { ok: false, erro: ultimoErro, motivo: ultimoMotivo }
    : { ok: false, erro: ultimoErro };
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

    // 1.1 Em retentativas ou quando já houve referência anterior, verifica no Asaas antes de disparar (Etapa 2 & Parte 3)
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
        // Nunca envia novo Pix sobre consulta incompleta ou ambígua; registra auditoria obrigatória
        await registrarDivergenciaPagamento(supabaseAdmin, {
          tipoInconsistencia:
            busca.status === "ambigua"
              ? "pagamento_pix_retentativa_identidade_divergente"
              : "pagamento_pix_retentativa_consulta_incompleta",
          pagamentoId: pagamento.id,
          empresaId: empresaDestino,
          detalhes: {
            txid_anterior: transferenciaCriadaId,
            status_busca: busca.status,
            motivo: busca.motivo,
          },
          acaoAuditoria: "pagamento_pix_retentativa_bloqueada_alerta",
        });
        throw new Error(busca.motivo);
      }

      if (busca.status === "encontrada") {
        const classif = classificarStatusTransferenciaAsaas(busca.transferencia);
        if (classif.categoria === "ativa_ou_concluida") {
          // Transferência anterior ativa/em processamento/concluída -> reaproveita sem enviar segundo POST
          transferencia = busca.transferencia;
          transferenciaCriadaId = busca.transferencia.id;
          valorConfirmadoCentavos = busca.valorCentavos;
        } else if (classif.categoria === "estornada") {
          // Parte 3: transferência estornada (REVERSED/REFUNDED) segue fluxo de estorno; NUNCA gera nova tentativa automática
          const { data: resEstorno, error: errEstorno } = await supabaseAdmin.rpc(
            "reverter_transferencia_pagamento_pix",
            {
              _pagamento_id: pagamento.id,
              _status_final: "estornado",
              _motivo: classif.erroMsg,
              _descricao_credito: "Estorno de Pix (estornado)",
              _txid_confirmado: busca.transferencia.id,
              _referencia_externa: (busca.transferencia.externalReference ?? "").trim(),
              _status_oficial_asaas: classif.statusOficial,
            },
          );
          if (errEstorno || !resEstorno?.ok) {
            throw new Error(
              errEstorno?.message ??
                resEstorno?.erro ??
                "Falha ao registrar estorno da transferência anterior no Asaas.",
            );
          }
          reservaAdquirida = false;
          throw new Error(
            "Transferência anterior foi estornada no Asaas; nova tentativa automática bloqueada.",
          );
        } else if (classif.categoria === "falha_ou_cancelada") {
          // Parte 3: somente após confirmação oficial de FAILED/CANCELLED (ID, ref e valor exatos) rotaciona tentativa preservando histórico
          const { data: resRotacao, error: errRotacao } = await supabaseAdmin.rpc(
            "rotacionar_tentativa_pagamento_pix",
            {
              _pagamento_id: pagamento.id,
              _txid_anterior: busca.transferencia.id,
              _status_oficial_anterior: classif.statusOficial,
              _referencia_externa: (busca.transferencia.externalReference ?? "").trim(),
              _valor_confirmado_centavos: busca.valorCentavos,
              _motivo_falha: classif.erroMsg,
            },
          );

          if (
            errRotacao ||
            !resRotacao ||
            typeof resRotacao !== "object" ||
            resRotacao.ok !== true ||
            resRotacao.pronto_para_nova_tentativa !== true
          ) {
            const msgRotacao =
              errRotacao?.message ??
              (resRotacao as { erro?: string } | null)?.erro ??
              "Banco recusou a rotação controlada de tentativa Pix.";
            await registrarDivergenciaPagamento(supabaseAdmin, {
              tipoInconsistencia: "pagamento_pix_rotacao_tentativa_recusada",
              pagamentoId: pagamento.id,
              empresaId: empresaDestino,
              detalhes: {
                txid_anterior: busca.transferencia.id,
                status_oficial_anterior: classif.statusOficial,
                erro: msgRotacao,
              },
              acaoAuditoria: "pagamento_pix_rotacao_tentativa_recusada_alerta",
            });
            throw new Error(msgRotacao);
          }

          // Tentativa anterior arquivada com histórico preservado; pronto para nova tentativa
          transferenciaCriadaId = null;
        } else {
          await registrarDivergenciaPagamento(supabaseAdmin, {
            tipoInconsistencia: "pagamento_pix_status_desconhecido_retentativa",
            pagamentoId: pagamento.id,
            empresaId: empresaDestino,
            detalhes: {
              txid_anterior: busca.transferencia.id,
              status_oficial: classif.statusOficial,
            },
            acaoAuditoria: "pagamento_pix_status_desconhecido_retentativa_alerta",
          });
          throw new Error(classif.erroMsg);
        }
      }
    }

    // 1.2 Dispara nova transferência e executa confirmação oficial obrigatória via GET /v3/transfers/{id} (Parte 1 — P0)
    if (!transferencia) {
      disparoAsaasIniciado = true;
      const respostaCriacao = await transferirPix({
        valorCentavos,
        chavePix,
        descricao: `Já — ${freelancer?.nome ?? "freelancer"} · ${evento?.nome ?? "evento"}`,
        referenciaExterna: pagamento.id,
      });

      const txidRetornado = (respostaCriacao?.id ?? "").trim();
      if (!txidRetornado) {
        await registrarDivergenciaPagamento(supabaseAdmin, {
          tipoInconsistencia: "transferencia_criada_sem_id_asaas",
          pagamentoId: pagamento.id,
          empresaId: empresaDestino,
          detalhes: { resposta_asaas: respostaCriacao ?? null },
          acaoAuditoria: "transferencia_criada_sem_id_asaas_alerta",
        });
        throw new Error(
          "Asaas respondeu à criação do Pix sem identificador (txid); reserva preservada para reconciliação.",
        );
      }

      transferenciaCriadaId = txidRetornado;

      // Parte 1 (passo 2): Persistência confirmada do txid imediatamente antes de qualquer consulta ou consolidação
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

      // Parte 1 (passos 3 e 4 — P0): Consulta obrigatória GET /v3/transfers/{id} e validação estrita de identidade
      // (id oficial === id consultado, externalReference === pagamento.id, valor exato em centavos, chave Pix compatível)
      const confirmacaoOficial = await buscarTransferenciaConfirmada({
        pagamentoId: pagamento.id,
        valorEsperadoCentavos: valorCentavos,
        chavePixEsperada: chavePix,
        transferenciaId: txidRetornado,
        criadoEm: pagamento.criado_em ?? null,
      });

      if (confirmacaoOficial.status !== "encontrada") {
        const motivoConfirmacao =
          confirmacaoOficial.status === "inexistente"
            ? `Transferência ${txidRetornado} recém-criada não localizada na consulta oficial GET /transfers/${txidRetornado}.`
            : confirmacaoOficial.motivo;

        await registrarDivergenciaPagamento(supabaseAdmin, {
          tipoInconsistencia:
            confirmacaoOficial.status === "ambigua"
              ? "pagamento_pix_identidade_divergente_pos_criacao"
              : "pagamento_pix_confirmacao_pos_criacao_incompleta",
          pagamentoId: pagamento.id,
          empresaId: empresaDestino,
          detalhes: {
            txid_criado: txidRetornado,
            status_consulta: confirmacaoOficial.status,
            motivo: motivoConfirmacao,
            candidatas:
              confirmacaoOficial.status === "ambigua"
                ? confirmacaoOficial.candidatas.map((c) => ({
                    id: c.id,
                    status: c.status,
                    value: c.value,
                    externalReference: c.externalReference ?? null,
                  }))
                : undefined,
          },
          acaoAuditoria: "pagamento_pix_confirmacao_pos_criacao_falhou_alerta",
        });

        throw new Error(
          `Confirmação oficial da transferência ${txidRetornado} falhou; reserva preservada para reconciliação: ${motivoConfirmacao}`,
        );
      }

      transferencia = confirmacaoOficial.transferencia;
      valorConfirmadoCentavos = confirmacaoOficial.valorCentavos;
    }

    const classificado = classificarStatusTransferenciaAsaas(transferencia);
    if (classificado.categoria === "desconhecido") {
      await registrarDivergenciaPagamento(supabaseAdmin, {
        tipoInconsistencia: "pagamento_pix_status_oficial_invalido",
        pagamentoId: pagamento.id,
        empresaId: empresaDestino,
        detalhes: {
          txid: transferenciaCriadaId,
          status_oficial: classificado.statusOficial,
        },
        acaoAuditoria: "pagamento_pix_status_oficial_invalido_alerta",
      });
      throw new Error(classificado.erroMsg);
    }

    if (classificado.categoria === "falha_ou_cancelada" || classificado.categoria === "estornada") {
      const { data: resRevPos, error: errRevPos } = await supabaseAdmin.rpc(
        "reverter_transferencia_pagamento_pix",
        {
          _pagamento_id: pagamento.id,
          _status_final: classificado.statusFinal,
          _motivo: classificado.erroMsg,
          _descricao_credito: `Estorno de Pix (${classificado.statusFinal === "estornado" ? "estornado" : "recusado"})`,
          _txid_confirmado: transferencia.id,
          _referencia_externa: (transferencia.externalReference ?? "").trim(),
          _status_oficial_asaas: classificado.statusOficial,
        },
      );
      if (errRevPos || !resRevPos?.ok) {
        throw new Error(
          errRevPos?.message ??
            resRevPos?.erro ??
            "Falha ao reverter transferência não concluída após confirmação oficial no Asaas.",
        );
      }
      reservaAdquirida = false;
      throw new AsaasError(classificado.erroMsg, 400);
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
        "Transferência marcada como concluída no Asaas sem valor confirmado; consolidação bloqueada para reconciliação.",
      );
    }

    const descricaoDebito = `Pix para ${freelancer?.nome ?? "freelancer"}`;

    // 2. Etapa 1 & 4 + P2: Consolidação contábil unificada exclusivamente via service_role com status oficial real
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
        _status_oficial_asaas: classificado.statusOficial,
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

    // Só altera status/reserva se esta execução ainda mantém a reserva ativa
    if (reservaAdquirida) {
      const rejeicaoConfirmadaAntesDoEnvio =
        !(e instanceof ErroAuditoriaFinanceira) &&
        !transferenciaCriadaId &&
        (!disparoAsaasIniciado || (e instanceof AsaasError && e.isConfirmedRejection));

      if (rejeicaoConfirmadaAntesDoEnvio) {
        // Etapa 3: falha definitivamente confirmada pelo Asaas antes de criar transferência → libera reserva
        const { data: resLibera, error: errLibera } = await supabaseAdmin.rpc(
          "liberar_reserva_pagamento_pix",
          {
            _pagamento_id: pagamento.id,
            _status_final: "falhou",
            _motivo: mensagem,
          },
        );
        const liberacaoConfirmada =
          !errLibera && resLibera && typeof resLibera === "object" && resLibera.ok === true;

        if (!liberacaoConfirmada) {
          try {
            await marcarReconciliacaoPendenteSeguro(
              supabaseAdmin,
              pagamento.id,
              `Falha ao liberar reserva após rejeição: ${mensagem}`,
              null,
            );
          } catch (errSecundario) {
            throw new ErroReconciliacaoPendente({
              pagamentoId: pagamento.id,
              txid: null,
              erroOriginal: e,
              erroReconciliacao: errSecundario,
            });
          }
        }
      } else {
        // Etapa 3 & P0/P1/P2: resultado desconhecido, falha de auditoria ou falha pós-criação → mantém reserva ATIVA e exige reconciliação
        const motivoReconciliacao = transferenciaCriadaId
          ? `Transferência criada no Asaas (${transferenciaCriadaId}), mas a validação/persistência local falhou: ${mensagem}`
          : `Resultado desconhecido na comunicação com o Asaas; reserva mantida e reconciliação obrigatória: ${mensagem}`;

        try {
          await marcarReconciliacaoPendenteSeguro(
            supabaseAdmin,
            pagamento.id,
            motivoReconciliacao,
            transferenciaCriadaId,
          );
        } catch (errSecundario) {
          // P2: nunca ocultar falha ao confirmar transição para reconciliacao_pendente; reserva permanece protegida
          throw new ErroReconciliacaoPendente({
            pagamentoId: pagamento.id,
            txid: transferenciaCriadaId,
            erroOriginal: e,
            erroReconciliacao: errSecundario,
          });
        }
      }
    }

    if (e instanceof ErroAuditoriaFinanceira) {
      throw e;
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

  if (classificado.categoria === "desconhecido") {
    await registrarDivergenciaPagamento(supabaseAdmin, {
      tipoInconsistencia: "reconciliacao_status_oficial_invalido",
      pagamentoId: pagamento.id,
      empresaId: empresaDestino,
      detalhes: {
        txid: relevante.id ?? txidPersistido,
        status_oficial: classificado.statusOficial,
      },
      acaoAuditoria: "reconciliacao_status_oficial_invalido_alerta",
    });

    const resRecDesc = await marcarReconciliacaoPendenteSeguro(
      supabaseAdmin,
      pagamento.id,
      classificado.erroMsg,
      relevante.id ?? txidPersistido,
    );

    return {
      ok: true,
      status: "reconciliacao_pendente",
      txid: resRecDesc.conflitoTxid ? txidPersistido : (relevante.id ?? txidPersistido),
      mensagem: resRecDesc.conflitoTxid
        ? `Reconciliação mantida pendente: ${resRecDesc.erro}`
        : `Reconciliação mantida pendente: ${classificado.erroMsg}`,
    };
  }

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
      _status_oficial_asaas: classificado.statusOficial,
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
          : classificado.bloqueada
            ? "Transferência localizada como bloqueada (BLOCKED) no Asaas; aguardando resolução oficial com reserva financeira preservada."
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
