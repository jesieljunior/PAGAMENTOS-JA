import { describe, expect, it } from "vitest";
import { gerarChaveWebhookAsaas, type EventoAsaasWebhook } from "./webhook-idempotencia";

describe("idempotência de eventos Asaas", () => {
  it("usa o ID único do evento como chave", () => {
    const payload: EventoAsaasWebhook = {
      id: "evt_abc_123",
      event: "PAYMENT_RECEIVED",
      payment: { id: "pay_123", externalReference: "cob_456", value: 1500 },
    };
    expect(gerarChaveWebhookAsaas(payload)).toBe("asaas:evt_abc_123");
  });

  it("mantém a mesma chave quando o Asaas reenvia o mesmo evento", () => {
    const primeiro: EventoAsaasWebhook = {
      id: "evt_same",
      event: "TRANSFER_FAILED",
      transfer: { id: "tr_1", externalReference: "pag_1", failReason: "bank_rejected" },
    };
    const reenvio: EventoAsaasWebhook = {
      id: "evt_same",
      event: "TRANSFER_FAILED",
      transfer: { id: "tr_1", externalReference: "pag_1", failReason: "updated_description" },
    };
    expect(gerarChaveWebhookAsaas(primeiro)).toBe(gerarChaveWebhookAsaas(reenvio));
  });

  it("não confunde eventos diferentes da mesma cobrança", () => {
    const recebido: EventoAsaasWebhook = {
      id: "evt_received",
      event: "PAYMENT_RECEIVED",
      payment: { id: "pay_1", value: 100 },
    };
    const confirmado: EventoAsaasWebhook = {
      id: "evt_confirmed",
      event: "PAYMENT_CONFIRMED",
      payment: { id: "pay_1", value: 100 },
    };
    expect(gerarChaveWebhookAsaas(recebido)).not.toBe(
      gerarChaveWebhookAsaas(confirmado),
    );
  });

  it("rejeita payload sem ID único em vez de criar chave ambígua", () => {
    expect(() =>
      gerarChaveWebhookAsaas({
        event: "PAYMENT_RECEIVED",
        payment: { id: "pay_1", value: 100 },
      }),
    ).toThrow("identificador único");
  });

  it("não aceita ID vazio ou composto apenas por espaços", () => {
    expect(() => gerarChaveWebhookAsaas({ id: "   " })).toThrow();
  });
});
