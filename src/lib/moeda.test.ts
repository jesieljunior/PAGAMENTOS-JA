import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";

import {
  centavosParaReais,
  distribuirCentavos,
  MAX_VALOR_REAIS,
  parseMoedaBrasileira,
  parseParaCentavos,
  parseValorPositivo,
  reaisParaCentavos,
  validarSplitPercentual,
} from "./moeda.ts";

describe("Utilitários monetários BRL em centavos inteiros (QA-017..QA-024)", () => {
  it("converte valores brasileiros e numéricos com precisão exata em centavos", () => {
    assert.equal(parseMoedaBrasileira(3), 3);
    assert.equal(parseMoedaBrasileira("5"), 5);
    assert.equal(parseMoedaBrasileira("3,00"), 3);
    assert.equal(parseMoedaBrasileira("R$ 5,00"), 5);
    assert.equal(parseMoedaBrasileira("1.234,56"), 1234.56);
    assert.equal(parseMoedaBrasileira("1,234.56"), 1234.56);
    assert.equal(parseParaCentavos("19,99"), 1999);
    assert.equal(parseParaCentavos(0.01), 1);
    assert.equal(reaisParaCentavos(1234.56), 123456);
    assert.equal(centavosParaReais(123456), 1234.56);
  });

  it("QA-017/QA-018: rejeita valor zero, negativo ou inferior a R$ 0,01 em parseValorPositivo", () => {
    assert.throws(() => parseValorPositivo("0,00"), /R\$ 0,01/);
    assert.throws(() => parseValorPositivo(0), /R\$ 0,01/);
    assert.throws(() => parseValorPositivo("-10,00"), /R\$ 0,01/);
    assert.throws(() => parseValorPositivo(-0.01), /R\$ 0,01/);
  });

  it("QA-019: rejeita valores com mais de 2 casas decimais e formatos ambíguos", () => {
    assert.throws(() => parseMoedaBrasileira(10.999), /duas casas decimais/);
    assert.throws(() => parseMoedaBrasileira("10.999"), /ambíguo|duas casas decimais/);
    assert.throws(() => parseMoedaBrasileira("10,999"), /ambíguo|duas casas decimais/);
    assert.throws(() => parseMoedaBrasileira("1.234"), /ambíguo|duas casas decimais/);
    assert.throws(() => parseMoedaBrasileira("1.234.567"), /ambíguo/);
  });

  it("QA-020: rejeita overflow numérico, NaN, Infinity e texto não numérico", () => {
    assert.throws(() => parseMoedaBrasileira("999999999999999999999999"), /limite permitido/);
    assert.throws(() => parseMoedaBrasileira(MAX_VALOR_REAIS + 0.01), /limite permitido/);
    assert.throws(() => parseMoedaBrasileira(Number.NaN), /valor válido/);
    assert.throws(() => parseMoedaBrasileira(Number.POSITIVE_INFINITY), /valor válido/);
    assert.throws(() => parseMoedaBrasileira("R$ qualquer"), /valor válido/);
  });

  it("QA-023: distribui centavos preservando conservação exata da soma (ex.: R$ 10,00 / 3)", () => {
    const partes = distribuirCentavos(1000, 3);
    expect(partes).toEqual([334, 333, 333]);
    expect(partes.reduce((acc, v) => acc + v, 0)).toBe(1000);

    const partesExatas = distribuirCentavos(100, 4);
    expect(partesExatas).toEqual([25, 25, 25, 25]);
  });

  it("QA-024: valida soma de percentuais de split sem ultrapassar 100%", () => {
    expect(() => validarSplitPercentual([50, 30, 20])).not.toThrow();
    expect(() => validarSplitPercentual([33.33, 33.33, 33.34])).not.toThrow();
    expect(() => validarSplitPercentual([60, 40.01])).toThrow(/100%/);
    expect(() => validarSplitPercentual([-5, 10])).toThrow(/inválido/);
    expect(() => validarSplitPercentual([10.555])).toThrow(/duas casas decimais/);
  });
});
