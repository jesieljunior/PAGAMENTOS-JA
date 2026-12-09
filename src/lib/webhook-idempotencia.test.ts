import { describe, expect, it } from "vitest";
import {
  extrairPagamentoDaReferenciaTransferencia,
  gerarChaveWebhookAsaas,
  tokenWebhookAsaasConfiguracaoValida,
  validarTokenWebhookAsaas,
  type EventoAsaasWebhook,
} from "./webhook-idempotencia";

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

describe("autenticação do webhook Asaas", () => {
  const token = "token_de_webhook_aleatorio_com_mais_de_32_caracteres";

  it("aceita somente o token configurado", () => {
    expect(validarTokenWebhookAsaas(token, token)).toBe(true);
    expect(
      validarTokenWebhookAsaas(token, "token_incorreto_com_tamanho_diferente"),
    ).toBe(false);
    expect(validarTokenWebhookAsaas(token, null)).toBe(false);
  });

  it("rejeita configuração fora do padrão recomendado pelo Asaas", () => {
    expect(validarTokenWebhookAsaas("curto", "curto")).toBe(false);
    expect(
      validarTokenWebhookAsaas(
        "token com espaços e comprimento suficiente 123456",
        "token com espaços e comprimento suficiente 123456",
      ),
    ).toBe(false);
    expect(
      validarTokenWebhookAsaas(
        "$aact_prod_chave_de_api_que_nao_deve_ser_usada",
        "$aact_prod_chave_de_api_que_nao_deve_ser_usada",
      ),
    ).toBe(false);
    expect(
      tokenWebhookAsaasConfiguracaoValida("token_seguro_com_sequencia_12345_mais_caracteres"),
    ).toBe(false);
    expect(
      tokenWebhookAsaasConfiguracaoValida("token_seguro_com_AAAA_repetido_mais_caracteres"),
    ).toBe(false);
  });
});

describe("referência de tentativa de transferência", () => {
  const pagamentoId = "123e4567-e89b-42d3-a456-426614174000";
  const tentativaId = "123e4567-e89b-42d3-a456-426614174001";

  it("aceita referências legadas compostas apenas pelo ID do pagamento", () => {
    expect(extrairPagamentoDaReferenciaTransferencia(pagamentoId)).toEqual({
      pagamentoId,
      tentativaId: null,
    });
  });

  it("separa o pagamento da tentativa nova", () => {
    expect(
      extrairPagamentoDaReferenciaTransferencia(`${pagamentoId}:${tentativaId}`),
    ).toEqual({ pagamentoId, tentativaId });
  });

  it("rejeita referências que não contenham UUIDs válidos", () => {
    expect(extrairPagamentoDaReferenciaTransferencia("pagamento:tentativa")).toBeNull();
  });
});
