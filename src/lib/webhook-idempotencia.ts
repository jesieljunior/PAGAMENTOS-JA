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
  const id = payload.id?.trim();
  if (!id) {
    throw new Error("Webhook Asaas sem identificador único do evento.");
  }
  return `asaas:${id}`;
}
