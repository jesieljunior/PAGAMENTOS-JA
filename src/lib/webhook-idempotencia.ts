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
  if (!id) {
    throw new Error("Webhook Asaas sem identificador único do evento.");
  }
  return `asaas:${id}`;
}

/** Compara o authToken do webhook sem comparação textual de tempo variável. */
export function validarTokenWebhookAsaas(
  esperado: string | undefined,
  recebido: string | null,
): boolean {
  if (
    !esperado ||
    esperado.length < 32 ||
    esperado.length > 255 ||
    /\s/.test(esperado) ||
    esperado.startsWith("$aact_") ||
    !recebido
  ) {
    return false;
  }

  const esperadoBytes = Buffer.from(esperado, "utf8");
  const recebidoBytes = Buffer.from(recebido, "utf8");
  return (
    esperadoBytes.length === recebidoBytes.length &&
    timingSafeEqual(esperadoBytes, recebidoBytes)
  );
}
