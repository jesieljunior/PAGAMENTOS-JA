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
    expect(gerarChaveWebhookAsaas(recebido)).not.toBe(gerarChaveWebhookAsaas(confirmado));
  });

  it("rejeita payload sem ID único em vez de criar chave ambígua", () => {
    expect(() =>
      gerarChaveWebhookAsaas({
        event: "PAYMENT_RECEIVED",
        payment: { id: "pay_1", value: 100 },
      }),
    ).toThrow("identificador único");
  });

  it("não aceita ID vazio, não textual ou excessivamente longo", () => {
    expect(() => gerarChaveWebhookAsaas({ id: "   " })).toThrow();
    expect(() =>
      gerarChaveWebhookAsaas({
        id: 123 as unknown as string,
        event: "PAYMENT_RECEIVED",
      }),
    ).toThrow();
    expect(() =>
      gerarChaveWebhookAsaas({
        id: "x".repeat(201),
        event: "PAYMENT_RECEIVED",
      }),
    ).toThrow();
  });
});

describe("autenticação do webhook Asaas", () => {
  const token = "token_de_webhook_aleatorio_com_mais_de_32_caracteres";

  it("aceita somente o token configurado", () => {
    expect(validarTokenWebhookAsaas(token, token)).toBe(true);
    expect(validarTokenWebhookAsaas(token, "token_incorreto_com_tamanho_diferente")).toBe(false);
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
    const apiKeyFalsa = ["$aact", "prod", "chave_de_api_que_nao_deve_ser_usada"].join("_");
    expect(validarTokenWebhookAsaas(apiKeyFalsa, apiKeyFalsa)).toBe(false);
    expect(
      tokenWebhookAsaasConfiguracaoValida("token_seguro_com_sequencia_12345_mais_caracteres"),
    ).toBe(false);
    expect(
      tokenWebhookAsaasConfiguracaoValida("token_seguro_com_AAAA_repetido_mais_caracteres"),
    ).toBe(false);
    expect(tokenWebhookAsaasConfiguracaoValida("token_seguro_com_abcde_mais_caracteres")).toBe(
      false,
    );
    expect(tokenWebhookAsaasConfiguracaoValida("token_seguro_com_1111_mais_caracteres")).toBe(
      false,
    );
    expect(tokenWebhookAsaasConfiguracaoValida("token_seguro_com_qwerty_mais_caracteres")).toBe(
      false,
    );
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
    expect(extrairPagamentoDaReferenciaTransferencia(`${pagamentoId}:${tentativaId}`)).toEqual({
      pagamentoId,
      tentativaId,
    });
  });

  it("rejeita referências que não contenham UUIDs válidos", () => {
    expect(extrairPagamentoDaReferenciaTransferencia("pagamento:tentativa")).toBeNull();
  });
});

describe("regressões de processamento de webhook", () => {
  it("simula reentrega do mesmo evento sem creditar duas vezes", () => {
    const eventosProcessados = new Set<string>();
    let saldoAgencia = 0;
    let chamadasCredito = 0;

    function processar(payload: EventoAsaasWebhook) {
      const chave = gerarChaveWebhookAsaas(payload);
      if (eventosProcessados.has(chave)) return { duplicado: true };

      if (payload.event === "PAYMENT_RECEIVED" && payload.payment?.value) {
        saldoAgencia += payload.payment.value;
        chamadasCredito += 1;
      }
      eventosProcessados.add(chave);
      return { duplicado: false };
    }

    const payload: EventoAsaasWebhook = {
      id: "evt_credito_unico",
      event: "PAYMENT_RECEIVED",
      payment: { id: "pay_abc_789", value: 2500 },
    };

    expect(processar(payload).duplicado).toBe(false);
    expect(processar(payload).duplicado).toBe(true);
    expect(saldoAgencia).toBe(2500);
    expect(chamadasCredito).toBe(1);
  });

  it("não regride uma cobrança paga quando chega PAYMENT_OVERDUE atrasado", () => {
    type StatusCobranca = "pendente" | "vencido" | "pago";
    const aplicarEvento = (status: StatusCobranca, evento: string): StatusCobranca => {
      if (status === "pago") return "pago";
      if (evento === "PAYMENT_OVERDUE") return "vencido";
      if (evento === "PAYMENT_RECEIVED") return "pago";
      return status;
    };

    expect(aplicarEvento("pago", "PAYMENT_OVERDUE")).toBe("pago");
  });

  it("permite retomar evento falho até cinco tentativas e não repete evento concluído", () => {
    type Registro = {
      status: "processando" | "processado" | "falhou";
      tentativas: number;
      atualizadoEm: number;
    };
    const registros = new Map<string, Registro>();
    const chave = "asaas:evt_retry";

    function processar(deveFalhar: boolean) {
      const existente = registros.get(chave);
      const agora = Date.now();

      if (existente) {
        if (existente.status === "processado") return "ja_processado";
        const expirado = agora - existente.atualizadoEm > 5 * 60_000;
        if (existente.status === "falhou" || expirado) {
          if (existente.tentativas >= 5) return "limite_excedido";
          existente.status = "processando";
          existente.tentativas += 1;
          existente.atualizadoEm = agora;
        } else {
          return "em_processamento";
        }
      } else {
        registros.set(chave, {
          status: "processando",
          tentativas: 1,
          atualizadoEm: agora,
        });
      }

      const registro = registros.get(chave)!;
      if (deveFalhar) {
        registro.status = "falhou";
        return "falha";
      }
      registro.status = "processado";
      return "sucesso";
    }

    expect(processar(true)).toBe("falha");
    expect(registros.get(chave)?.tentativas).toBe(1);
    expect(processar(false)).toBe("sucesso");
    expect(registros.get(chave)?.tentativas).toBe(2);
    expect(processar(false)).toBe("ja_processado");
  });
});
