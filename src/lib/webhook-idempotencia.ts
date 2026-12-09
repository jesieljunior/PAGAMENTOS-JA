import { timingSafeEqual } from "node:crypto";

export type EventoAsaasWebhook = {
  id?: string;
  event?: string;
  payment?: {
    id?: string;
    externalReference?: string;
    value?: number;
  };
  transfer?: {
    id?: string;
    externalReference?: string;
    failReason?: string;
  };
};

/**
 * O Asaas fornece um identificador único por evento. Não derive a chave
 * de status, valor ou recurso: eventos distintos sobre a mesma cobrança
 * precisam continuar sendo processados independentemente.
 */
export function gerarChaveWebhookAsaas(payload: EventoAsaasWebhook): string {
  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  if (!id || id.length > 200 || /\\s/.test(id)) {
    throw new Error("Webhook Asaas sem identificador único válido do evento.");
  }
  return `asaas:${id}`;
}

/** Regras mínimas do authToken documentadas pelo Asaas. */
export function tokenWebhookAsaasConfiguracaoValida(esperado: string | undefined): boolean {
  if (
    !esperado ||
    esperado.length < 32 ||
    esperado.length > 255 ||
    /\s/.test(esperado) ||
    esperado.startsWith("$aact_") ||
    /(.)\1{3}/s.test(esperado)
  ) {
    return false;
  }

  const tokenNormalizado = esperado.toLowerCase();
  const sequenciasTeclado = [
    "qwer",
    "wert",
    "erty",
    "asdf",
    "sdfg",
    "dfgh",
    "zxcv",
    "xcvb",
    "cvbn",
    "poiu",
    "oiuy",
    "iuyt",
    "lkjh",
    "kjhg",
    "jhgf",
    "mnbv",
    "nbvc",
    "bvcx",
  ];
  if (sequenciasTeclado.some((sequencia) => tokenNormalizado.includes(sequencia))) {
    return false;
  }

  for (let i = 0; i <= esperado.length - 4; i += 1) {
    const trecho = esperado.slice(i, i + 4);
    const caracteres = [...trecho];
    const codigos = caracteres.map((caractere) => caractere.toLowerCase().charCodeAt(0));
    const sequenciaNumerica = /^\d{4}$/.test(trecho);
    const sequenciaAlfabetica = /^[a-z]{4}$/i.test(trecho);
    if (!sequenciaNumerica && !sequenciaAlfabetica) continue;

    const crescente = codigos.every(
      (codigo, index) => index === 0 || codigo === codigos[index - 1] + 1,
    );
    const decrescente = codigos.every(
      (codigo, index) => index === 0 || codigo === codigos[index - 1] - 1,
    );
    if (crescente || decrescente) return false;
  }

  return true;
}

/** Compara o authToken do webhook sem comparação textual de tempo variável. */
export function validarTokenWebhookAsaas(
  esperado: string | undefined,
  recebido: string | null,
): boolean {
  if (!tokenWebhookAsaasConfiguracaoValida(esperado) || !recebido) {
    return false;
  }

  const esperadoBytes = Buffer.from(esperado, "utf8");
  const recebidoBytes = Buffer.from(recebido, "utf8");
  const mesmoComprimento = esperadoBytes.length === recebidoBytes.length;
  return (
    mesmoComprimento && timingSafeEqual(esperadoBytes, recebidoBytes)
  );
}

/** Extrai o pagamento de uma referência de tentativa; aceita o formato legado UUID. */
export function extrairPagamentoDaReferenciaTransferencia(
  referencia: string,
): { pagamentoId: string; tentativaId: string | null } | null {
  const uuid =
    "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
  const partes = new RegExp(`^(${uuid})(?::(${uuid}))?import { timingSafeEqual } from "node:crypto";

export type EventoAsaasWebhook = {
  id?: string;
  event?: string;
  payment?: {
    id?: string;
    externalReference?: string;
    value?: number;
  };
  transfer?: {
    id?: string;
    externalReference?: string;
    failReason?: string;
  };
};

/**
 * O Asaas fornece um identificador único por evento. Não derive a chave
 * de status, valor ou recurso: eventos distintos sobre a mesma cobrança
 * precisam continuar sendo processados independentemente.
 */
export function gerarChaveWebhookAsaas(payload: EventoAsaasWebhook): string {
  const id = typeof payload.id === "string" ? payload.id.trim() : "";
  if (!id || id.length > 200 || /\\s/.test(id)) {
    throw new Error("Webhook Asaas sem identificador único válido do evento.");
  }
  return `asaas:${id}`;
}

/** Regras mínimas do authToken documentadas pelo Asaas. */
export function tokenWebhookAsaasConfiguracaoValida(esperado: string | undefined): boolean {
  if (
    !esperado ||
    esperado.length < 32 ||
    esperado.length > 255 ||
    /\s/.test(esperado) ||
    esperado.startsWith("$aact_") ||
    /(.)\1{3}/s.test(esperado)
  ) {
    return false;
  }

  const tokenNormalizado = esperado.toLowerCase();
  const sequenciasTeclado = [
    "qwer",
    "wert",
    "erty",
    "asdf",
    "sdfg",
    "dfgh",
    "zxcv",
    "xcvb",
    "cvbn",
    "poiu",
    "oiuy",
    "iuyt",
    "lkjh",
    "kjhg",
    "jhgf",
    "mnbv",
    "nbvc",
    "bvcx",
  ];
  if (sequenciasTeclado.some((sequencia) => tokenNormalizado.includes(sequencia))) {
    return false;
  }

  for (let i = 0; i <= esperado.length - 4; i += 1) {
    const trecho = esperado.slice(i, i + 4);
    const caracteres = [...trecho];
    const codigos = caracteres.map((caractere) => caractere.toLowerCase().charCodeAt(0));
    const sequenciaNumerica = /^\d{4}$/.test(trecho);
    const sequenciaAlfabetica = /^[a-z]{4}$/i.test(trecho);
    if (!sequenciaNumerica && !sequenciaAlfabetica) continue;

    const crescente = codigos.every(
      (codigo, index) => index === 0 || codigo === codigos[index - 1] + 1,
    );
    const decrescente = codigos.every(
      (codigo, index) => index === 0 || codigo === codigos[index - 1] - 1,
    );
    if (crescente || decrescente) return false;
  }

  return true;
}

/** Compara o authToken do webhook sem comparação textual de tempo variável. */
export function validarTokenWebhookAsaas(
  esperado: string | undefined,
  recebido: string | null,
): boolean {
  if (!tokenWebhookAsaasConfiguracaoValida(esperado) || !recebido) {
    return false;
  }

  const esperadoBytes = Buffer.from(esperado, "utf8");
  const recebidoBytes = Buffer.from(recebido, "utf8");
  const mesmoComprimento = esperadoBytes.length === recebidoBytes.length;
  return (
    mesmoComprimento && timingSafeEqual(esperadoBytes, recebidoBytes)
  );
}

/** Extrai o pagamento de uma referência de tentativa; aceita o formato legado UUID. */
export function extrairPagamentoDaReferenciaTransferencia(
  referencia: string,
): { pagamentoId: string; tentativaId: string | null } | null {
, "i").exec(referencia);

  if (!partes) return null;
  return { pagamentoId: partes[1], tentativaId: partes[2] ?? null };
}
