const STATUS_PAGAMENTO_CONFIRMADO_ASAAS = new Set(["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"]);

export type CobrancaAsaasParaValidacao = {
  id?: unknown;
  status?: unknown;
  value?: unknown;
  externalReference?: unknown;
};

export type DadosEsperadosCobrancaAsaas = {
  id: string;
  externalReference: string;
  valor: number;
};

export type ResultadoValidacaoCobrancaAsaas =
  | { ok: true; valorConfirmado: number }
  | { ok: false; motivo: string };

/** Valida dados consultados na API oficial do Asaas antes de liquidar ou creditar. */
export function validarCobrancaAsaasRecebida(
  cobranca: CobrancaAsaasParaValidacao,
  esperado: DadosEsperadosCobrancaAsaas,
): ResultadoValidacaoCobrancaAsaas {
  if (!esperado.id || cobranca.id !== esperado.id) {
    return { ok: false, motivo: "Identificador da cobrança diverge do esperado." };
  }
  if (
    typeof cobranca.status !== "string" ||
    !STATUS_PAGAMENTO_CONFIRMADO_ASAAS.has(cobranca.status)
  ) {
    return { ok: false, motivo: "O Asaas não confirmou a cobrança como recebida." };
  }
  if (
    !esperado.externalReference ||
    typeof cobranca.externalReference !== "string" ||
    cobranca.externalReference !== esperado.externalReference
  ) {
    return { ok: false, motivo: "Referência externa da cobrança diverge do registro local." };
  }
  if (
    typeof esperado.valor !== "number" ||
    !Number.isFinite(esperado.valor) ||
    esperado.valor <= 0 ||
    typeof cobranca.value !== "number" ||
    !Number.isFinite(cobranca.value) ||
    cobranca.value <= 0
  ) {
    return { ok: false, motivo: "Valor da cobrança ausente ou inválido." };
  }
  if (Math.round(cobranca.value * 100) !== Math.round(esperado.valor * 100)) {
    return { ok: false, motivo: "Valor recebido diverge do valor esperado da cobrança." };
  }
  return { ok: true, valorConfirmado: cobranca.value };
}
