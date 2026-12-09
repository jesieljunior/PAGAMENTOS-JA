export type EventoAsaasWebhook = {
  id?: string;
  event?: string;
  payment?: {
    id?: string;
    externalReference?: string;
    value?: number;
    status?: string;
    billingType?: string;
  };
  transfer?: {
    id?: string;
    externalReference?: string;
    value?: number;
    status?: string;
    failReason?: string;
  };
};

function normalizarValor(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return Number.isFinite(value) ? value.toString() : "";
  return JSON.stringify(value);
}

/**
 * Gera a chave de idempotência do webhook Asaas.
 * Prioriza o identificador único oficial do evento (`payload.id`, ex.: `evt_...`)
 * quando presente (ACH-09) para evitar colisões entre eventos distintos da mesma cobrança.
 * Mantém fallback determinístico para payloads legados sem `id`.
 */
export function gerarChaveWebhookAsaas(payload: EventoAsaasWebhook): string {
  const providerEventId = typeof payload.id === "string" ? payload.id.trim() : "";
  if (providerEventId) {
    return `asaas-evt:${providerEventId}`;
  }

  const evento = payload.event ?? "";
  const payment = payload.payment ?? {};
  const transfer = payload.transfer ?? {};

  const partes = [
    "asaas-webhook",
    evento,
    normalizarValor(payment.id ?? payment.externalReference ?? ""),
    normalizarValor(transfer.id ?? transfer.externalReference ?? ""),
    normalizarValor(payment.value ?? ""),
  ];

  return partes.join(":");
}
