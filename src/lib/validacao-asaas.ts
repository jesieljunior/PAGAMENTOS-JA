const STATUS_PAGAMENTO_CONFIRMADO_ASAAS = new Set(["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"]);

export function valoresMonetariosIguaisEmCentavos(valorA: unknown, valorB: unknown): boolean {
  if (
    typeof valorA !== "number" ||
    !Number.isFinite(valorA) ||
    valorA <= 0 ||
    typeof valorB !== "number" ||
    !Number.isFinite(valorB) ||
    valorB <= 0
  ) {
    return false;
  }

  const centavosA = Math.round(valorA * 100);
  const centavosB = Math.round(valorB * 100);
  const precisaoAValida = Math.abs(valorA * 100 - centavosA) <= 1e-7;
  const precisaoBValida = Math.abs(valorB * 100 - centavosB) <= 1e-7;

  return precisaoAValida && precisaoBValida && centavosA === centavosB;
}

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
  { ok: true; valorConfirmado: number } | { ok: false; motivo: string };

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
  if (!valoresMonetariosIguaisEmCentavos(cobranca.value, esperado.valor)) {
    return { ok: false, motivo: "Valor recebido ausente, inválido ou divergente do valor esperado." };
  }
  return { ok: true, valorConfirmado: cobranca.value };
}
