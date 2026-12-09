import { describe, expect, it } from "vitest";
import { validarCobrancaAsaasRecebida } from "./validacao-asaas.ts";

const esperado = { id: "pay_123", externalReference: "cobranca_456", valor: 150.5 };
const cobrancaValida = {
  id: "pay_123",
  status: "RECEIVED",
  value: 150.5,
  externalReference: "cobranca_456",
};

describe("validarCobrancaAsaasRecebida", () => {
  it("aceita cobrança recebida com identificador, referência e valor exatos", () => {
    expect(validarCobrancaAsaasRecebida(cobrancaValida, esperado)).toEqual({
      ok: true,
      valorConfirmado: 150.5,
    });
  });

  it("aceita somente o status RECEIVED", () => {
    const status = "RECEIVED";("aceita status %s", (status) => {
    expect(validarCobrancaAsaasRecebida({ ...cobrancaValida, status }, esperado).ok).toBe(true);
  });

  it("rejeita valor divergente, ausente ou não finito", () => {
    for (const value of [10, 151, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validarCobrancaAsaasRecebida({ ...cobrancaValida, value }, esperado).ok).toBe(false);
    }
  });

  it("rejeita identificador e referência externa divergentes ou ausentes", () => {
    expect(validarCobrancaAsaasRecebida({ ...cobrancaValida, id: "pay_other" }, esperado).ok).toBe(
      false,
    );
    expect(
      validarCobrancaAsaasRecebida({ ...cobrancaValida, externalReference: "other" }, esperado).ok,
    ).toBe(false);
    expect(
      validarCobrancaAsaasRecebida({ ...cobrancaValida, externalReference: undefined }, esperado)
        .ok,
    ).toBe(false);
  });

  it.each(["PENDING", "CONFIRMED", "OVERDUE", "REFUNDED", "RECEIVED_IN_CASH"])(
    "rejeita status %s que ainda não representa saldo recebido",
    (status) => {
      expect(validarCobrancaAsaasRecebida({ ...cobrancaValida, status }, esperado).ok).toBe(
        false,
      );
    },
  );

  it("compara em centavos e não exige igualdade binária de ponto flutuante", () => {
    expect(
      validarCobrancaAsaasRecebida({ ...cobrancaValida, value: 150.5000000001 }, esperado).ok,
    ).toBe(true);
    expect(validarCobrancaAsaasRecebida({ ...cobrancaValida, value: 150.51 }, esperado).ok).toBe(
      false,
    );
  });
});

describe("comparação monetária em centavos", () => {
  it("aceita valores com precisão de centavos apesar de ruído de ponto flutuante", () => {
    expect(valoresMonetariosIguaisEmCentavos(0.29, 0.29)).toBe(true);
    expect(valoresMonetariosIguaisEmCentavos(125.5, 125.50)).toBe(true);
  });

  it("rejeita frações de centavo e valores inválidos", () => {
    expect(valoresMonetariosIguaisEmCentavos(10.001, 10)).toBe(false);
    expect(valoresMonetariosIguaisEmCentavos(0, 0)).toBe(false);
    expect(valoresMonetariosIguaisEmCentavos(Number.NaN, 10)).toBe(false);
  });
});
