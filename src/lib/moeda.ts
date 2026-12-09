/**
 * Utilitários monetários em BRL baseados em centavos inteiros seguros.
 * Mitiga QA-017 a QA-024: rejeita negativos/zero onde exigido, overflow,
 * casas decimais excessivas (>2), formatos ambíguos (ex.: "1.234") e garante
 * conservação exata de centavos em rateios.
 */

export const MAX_VALOR_REAIS = 999_999_999.99;
export const MAX_VALOR_CENTAVOS = 99_999_999_999;

function normalizarTextoMonetarioParaCentavos(valor: string): number {
  const texto = valor.trim().replace(/R\$/gi, "").replace(/\s/g, "");
  if (!texto) throw new Error("Informe um valor válido.");

  const negativo = texto.startsWith("-");
  const semSinal = negativo || texto.startsWith("+") ? texto.slice(1) : texto;
  if (!semSinal || !/^[\d.,]+$/.test(semSinal)) {
    throw new Error("Informe um valor válido.");
  }

  const ultimaVirgula = semSinal.lastIndexOf(",");
  const ultimoPonto = semSinal.lastIndexOf(".");
  let inteiroStr = "";
  let decimalStr = "";

  if (ultimaVirgula >= 0 && ultimoPonto >= 0) {
    // Ambos os separadores presentes: o último é decimal (deve ter 1 ou 2 dígitos)
    const separadorDecimal = ultimaVirgula > ultimoPonto ? "," : ".";
    const separadorMilhar = separadorDecimal === "," ? "." : ",";
    const partes = semSinal.split(separadorDecimal);
    if (partes.length !== 2) throw new Error("Informe um valor válido.");
    const [parteInteira, parteDec] = partes;
    if (!parteInteira || !parteDec || !/^\d{1,2}$/.test(parteDec)) {
      throw new Error("Informe um valor com no máximo duas casas decimais.");
    }
    // Valida agrupamento de milhar quando há separador de milhar
    const grupos = parteInteira.split(separadorMilhar);
    if (grupos.some((g, idx) => (idx === 0 ? !/^\d{1,3}$/.test(g) : !/^\d{3}$/.test(g)))) {
      throw new Error("Formato numérico inválido.");
    }
    inteiroStr = grupos.join("");
    decimalStr = parteDec;
  } else if (ultimaVirgula >= 0 || ultimoPonto >= 0) {
    const sep = ultimaVirgula >= 0 ? "," : ".";
    const partes = semSinal.split(sep);
    if (partes.length !== 2) {
      // Múltiplos pontos/vírgulas sem separador decimal explícito (ex.: 1.234.567) → ambíguo/rejeitado
      throw new Error("Formato numérico ambíguo. Use vírgula para centavos (ex.: 1.234,56).");
    }
    const [parteInteira, parteDec] = partes;
    if (!parteInteira || !/^\d+$/.test(parteInteira) || !parteDec || !/^\d+$/.test(parteDec)) {
      throw new Error("Informe um valor válido.");
    }
    if (parteDec.length > 2) {
      // Ex.: "10.999" ou "1.234" — evita ambiguidade entre milhar e 3 casas decimais
      throw new Error(
        "Formato numérico ambíguo ou com mais de duas casas decimais. Informe apenas até 2 casas decimais.",
      );
    }
    inteiroStr = parteInteira;
    decimalStr = parteDec;
  } else {
    if (!/^\d+$/.test(semSinal)) throw new Error("Informe um valor válido.");
    inteiroStr = semSinal;
    decimalStr = "";
  }

  const decimalPad = decimalStr.padEnd(2, "0");
  // Evita overflow antes da conversão para Number
  const inteiroLimpo = inteiroStr.replace(/^0+/, "") || "0";
  if (inteiroLimpo.length > 10) {
    throw new Error("Valor acima do limite permitido.");
  }

  const centavosAbs = Number(inteiroLimpo) * 100 + Number(decimalPad);
  if (!Number.isSafeInteger(centavosAbs) || centavosAbs > MAX_VALOR_CENTAVOS) {
    throw new Error("Valor acima do limite permitido.");
  }

  return negativo ? -centavosAbs : centavosAbs;
}

/** Converte número ou string monetária brasileira para centavos inteiros seguros sem arredondamento silencioso. */
export function parseParaCentavos(valor: string | number): number {
  if (typeof valor === "number") {
    if (!Number.isFinite(valor)) throw new Error("Informe um valor válido.");
    if (Math.abs(valor) > MAX_VALOR_REAIS) {
      throw new Error("Valor acima do limite permitido.");
    }
    const escalado = valor * 100;
    const centavos = Math.round(escalado);
    if (Math.abs(escalado - centavos) > 1e-6) {
      throw new Error("Informe um valor com no máximo duas casas decimais.");
    }
    if (!Number.isSafeInteger(centavos) || Math.abs(centavos) > MAX_VALOR_CENTAVOS) {
      throw new Error("Valor acima do limite permitido.");
    }
    return centavos;
  }

  return normalizarTextoMonetarioParaCentavos(valor);
}

/** Converte valores brasileiros sem aceitar conversões parciais, formatos ambíguos ou assumir zero. */
export function parseMoedaBrasileira(valor: string | number): number {
  return centavosParaReais(parseParaCentavos(valor));
}

export function parseValorPositivo(valor: string | number): number {
  const centavos = parseParaCentavos(valor);
  if (centavos < 1) throw new Error("Informe um valor maior ou igual a R$ 0,01.");
  return centavosParaReais(centavos);
}

export function reaisParaCentavos(reais: number): number {
  return parseParaCentavos(reais);
}

export function centavosParaReais(centavos: number): number {
  if (!Number.isSafeInteger(centavos) || Math.abs(centavos) > MAX_VALOR_CENTAVOS) {
    throw new Error("Valor em centavos inválido ou fora do limite seguro.");
  }
  return centavos / 100;
}

/**
 * Distribui um valor em centavos em N partes iguais preservando a soma exata
 * (invariante: sum(partes) === totalCentavos).
 */
export function distribuirCentavos(totalCentavos: number, partes: number): number[] {
  if (
    !Number.isSafeInteger(totalCentavos) ||
    totalCentavos < 0 ||
    totalCentavos > MAX_VALOR_CENTAVOS
  ) {
    throw new Error("Total em centavos inválido para rateio.");
  }
  if (!Number.isInteger(partes) || partes < 1) {
    throw new Error("Quantidade de partes deve ser um inteiro positivo.");
  }

  const base = Math.floor(totalCentavos / partes);
  const resto = totalCentavos % partes;
  return Array.from({ length: partes }, (_, i) => base + (i < resto ? 1 : 0));
}

/** Valida que percentuais de split são não negativos e não excedem 100%. */
export function validarSplitPercentual(percentuais: number[]): void {
  let somaCentessimos = 0;
  for (const p of percentuais) {
    if (!Number.isFinite(p) || p < 0) {
      throw new Error("Percentual de split inválido.");
    }
    const emCentesimos = Math.round(p * 100);
    if (Math.abs(p * 100 - emCentesimos) > 1e-6) {
      throw new Error("Percentual de split deve ter no máximo duas casas decimais.");
    }
    somaCentessimos += emCentesimos;
  }
  if (somaCentessimos > 10_000) {
    throw new Error("Soma dos percentuais de split não pode ultrapassar 100%.");
  }
}

export function formatarBRL(valor: number): string {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(valor);
}
