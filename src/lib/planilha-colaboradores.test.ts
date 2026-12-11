import { describe, expect, it } from "vitest";
import readXlsxFile from "read-excel-file/universal-single-thread";
import writeXlsxFile, { type Row } from "write-excel-file/universal-single-thread";

import {
  gerarPlanilhaColaboradoresBuffer,
  gerarPlanilhaModeloBuffer,
  importarPlanilhaArquivo,
  NOME_ABA_COLABORADORES,
  normalizarDataCelula,
  normalizarNumeroCelula,
  parsePlanilhaColaboradores,
  REGISTROS_MODELO_COLABORADORES,
  validarEstruturaBinariaXlsx,
} from "./planilha-colaboradores";

const EMPRESA_TESTE_ID = "11111111-1111-4111-8111-111111111111";

async function criarPlanilhaBruta(linhas: Row[], nomeAba = "Planilha1"): Promise<ArrayBuffer> {
  return writeXlsxFile(linhas, { sheet: nomeAba }).toArrayBuffer();
}

function criarZipSintetico(
  entradas: Array<{ nome: string; comprimido: number; descomprimido: number }>,
): ArrayBuffer {
  const encoder = new TextEncoder();
  const registrosCentrais: Uint8Array[] = [];
  let tamanhoCentral = 0;

  for (const entrada of entradas) {
    const nomeBytes = encoder.encode(entrada.nome);
    const header = new Uint8Array(46 + nomeBytes.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x02014b50, true); // Central File Header signature
    view.setUint32(20, entrada.comprimido, true);
    view.setUint32(24, entrada.descomprimido, true);
    view.setUint16(28, nomeBytes.length, true);
    header.set(nomeBytes, 46);
    registrosCentrais.push(header);
    tamanhoCentral += header.length;
  }

  const localStub = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true); // End of Central Directory signature
  eocdView.setUint16(8, entradas.length, true);
  eocdView.setUint16(10, entradas.length, true);
  eocdView.setUint32(12, tamanhoCentral, true);
  eocdView.setUint32(16, localStub.length, true);

  const total = new Uint8Array(localStub.length + tamanhoCentral + eocd.length);
  total.set(localStub, 0);
  let cursor = localStub.length;
  for (const reg of registrosCentrais) {
    total.set(reg, cursor);
    cursor += reg.length;
  }
  total.set(eocd, cursor);
  return total.buffer;
}

describe("Planilha de colaboradores (importação/exportação segura sem xlsx)", () => {
  it("exporta o modelo padrão com aba, cabeçalhos e registros esperados", async () => {
    const buffer = await gerarPlanilhaModeloBuffer();
    expect(buffer.byteLength).toBeGreaterThan(100);
    expect(() => validarEstruturaBinariaXlsx(buffer)).not.toThrow();

    const abas = await readXlsxFile(buffer);
    expect(abas).toHaveLength(1);
    expect(abas[0]?.sheet).toBe(NOME_ABA_COLABORADORES);
    expect(abas[0]?.data[0]).toEqual([
      "nome",
      "cpf",
      "telefone",
      "funcao",
      "chave_pix",
      "tipo_vinculo",
      "salario_mensal",
    ]);
    expect(abas[0]?.data).toHaveLength(3);
  });

  it("importa corretamente o arquivo modelo exportado e preserva todos os campos", async () => {
    const buffer = await gerarPlanilhaModeloBuffer();
    const resultado = await parsePlanilhaColaboradores(buffer, EMPRESA_TESTE_ID, {
      nomeArquivo: "modelo-colaboradores-ja.xlsx",
      tipoMime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });

    expect(resultado.colunasIgnoradas).toEqual([]);
    expect(resultado.registros).toEqual([
      {
        empresa_id: EMPRESA_TESTE_ID,
        nome: "Maria da Silva",
        cpf: "00000000000",
        telefone: "11999999999",
        funcao: "Recepção",
        chave_pix: "maria@exemplo.com",
        tipo_vinculo: "frela",
        salario_mensal: null,
        ativo: true,
      },
      {
        empresa_id: EMPRESA_TESTE_ID,
        nome: "João de Souza",
        cpf: "11111111111",
        telefone: "11988888888",
        funcao: "Produção",
        chave_pix: "joao@exemplo.com",
        tipo_vinculo: "clt",
        salario_mensal: 2500,
        ativo: true,
      },
    ]);
  });

  it("preserva integralmente caracteres especiais, acentuação, zeros à esquerda, números decimais e datas no ciclo exportar -> importar", async () => {
    const origem = [
      {
        nome: "Ágatha Conceição & José Luís",
        cpf: "00000000000",
        telefone: "21987654321",
        funcao: "Coordenação — Recepção VIP",
        chave_pix: "agatha.conceicao+eventos@exemplo.com.br",
        tipo_vinculo: "frela" as const,
        salario_mensal: null,
        criado_em: new Date(Date.UTC(2026, 4, 15)),
      },
      {
        nome: "Mônica Müller D'Ávila",
        cpf: "22222222222",
        telefone: "11912345678",
        funcao: "Produção Áudio/Vídeo",
        chave_pix: "22222222222",
        tipo_vinculo: "clt" as const,
        salario_mensal: 3450.75,
        criado_em: new Date(Date.UTC(2026, 9, 20)),
      },
    ];

    const buffer = await gerarPlanilhaColaboradoresBuffer(origem);
    const { registros } = await parsePlanilhaColaboradores(buffer, EMPRESA_TESTE_ID, {
      nomeArquivo: "colaboradores-exportados.xlsx",
    });

    expect(registros).toHaveLength(2);
    expect(registros[0]).toMatchObject({
      nome: "Ágatha Conceição & José Luís",
      cpf: "00000000000",
      telefone: "21987654321",
      funcao: "Coordenação — Recepção VIP",
      chave_pix: "agatha.conceicao+eventos@exemplo.com.br",
      tipo_vinculo: "frela",
      salario_mensal: null,
    });
    expect(registros[0]?.criado_em?.slice(0, 10)).toBe("2026-05-15");

    expect(registros[1]).toMatchObject({
      nome: "Mônica Müller D'Ávila",
      cpf: "22222222222",
      telefone: "11912345678",
      funcao: "Produção Áudio/Vídeo",
      chave_pix: "22222222222",
      tipo_vinculo: "clt",
      salario_mensal: 3450.75,
    });
    expect(registros[1]?.criado_em?.slice(0, 10)).toBe("2026-10-20");
  });

  it("aceita cabeçalhos com acentuação/variações, formatos numéricos BR e ignora linhas completamente vazias", async () => {
    const buffer = await criarPlanilhaBruta([
      [
        "Nome Completo",
        "CPF",
        "Chave Pix",
        "Tipo Vínculo",
        "Salário Mensal",
        "Função",
        "Data Cadastro",
      ],
      [
        "Ana Clara",
        "33333333333",
        "ana@exemplo.com",
        "CLT",
        "R$ 2.850,50",
        "Recepção",
        "15/03/2026",
      ],
      [null, null, null, null, null, null, null],
      ["Carlos Eduardo", 44444444444, "carlos@exemplo.com", "", "", "Som", "2026-04-10"],
    ]);

    const { registros } = await parsePlanilhaColaboradores(buffer, EMPRESA_TESTE_ID, {
      nomeArquivo: "equipe.xlsx",
    });

    expect(registros).toHaveLength(2);
    expect(registros[0]).toMatchObject({
      nome: "Ana Clara",
      cpf: "33333333333",
      tipo_vinculo: "clt",
      salario_mensal: 2850.5,
      criado_em: "2026-03-15T00:00:00.000Z",
    });
    expect(registros[1]).toMatchObject({
      nome: "Carlos Eduardo",
      cpf: "44444444444",
      tipo_vinculo: "frela",
      salario_mensal: null,
      criado_em: "2026-04-10T00:00:00.000Z",
    });
  });

  it("rejeita arquivo vazio (0 bytes) e planilha sem colaboradores", async () => {
    await expect(
      parsePlanilhaColaboradores(new ArrayBuffer(0), EMPRESA_TESTE_ID, {
        nomeArquivo: "vazio.xlsx",
      }),
    ).rejects.toThrow(/vazio/i);

    const somenteCabecalho = await criarPlanilhaBruta([["nome", "cpf", "chave_pix"]]);
    await expect(
      parsePlanilhaColaboradores(somenteCabecalho, EMPRESA_TESTE_ID, {
        nomeArquivo: "sem-dados.xlsx",
      }),
    ).rejects.toThrow(/não possui colaboradores/i);
  });

  it("rejeita arquivo corrompido, falsificado (texto/PDF/OLE2 renomeado), ZIP genérico e macro .xlsm", async () => {
    const textoFalsificado = new TextEncoder().encode(
      "<html><script>alert(1)</script></html>",
    ).buffer;
    await expect(
      parsePlanilhaColaboradores(textoFalsificado, EMPRESA_TESTE_ID, {
        nomeArquivo: "falso.xlsx",
      }),
    ).rejects.toThrow(/não corresponde a uma planilha/i);

    // Assinatura binária legada OLE2 (.xls) renomeada para .xlsx
    const ole2 = new Uint8Array(64);
    ole2.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
    await expect(
      parsePlanilhaColaboradores(ole2.buffer, EMPRESA_TESTE_ID, {
        nomeArquivo: "legado-disfarcado.xlsx",
      }),
    ).rejects.toThrow(/\.xls legado não é suportado/i);

    // ZIP válido estruturalmente mas sem [Content_Types].xml e xl/workbook.xml
    const zipGenerico = criarZipSintetico([
      { nome: "readme.txt", comprimido: 120, descomprimido: 200 },
    ]);
    await expect(
      parsePlanilhaColaboradores(zipGenerico, EMPRESA_TESTE_ID, {
        nomeArquivo: "arquivo.xlsx",
      }),
    ).rejects.toThrow(/não é uma planilha Excel/i);

    // Planilha contendo macro VBA embutida (xl/vbaProject.bin)
    const zipComMacro = criarZipSintetico([
      { nome: "[Content_Types].xml", comprimido: 200, descomprimido: 400 },
      { nome: "xl/workbook.xml", comprimido: 200, descomprimido: 400 },
      { nome: "xl/vbaProject.bin", comprimido: 300, descomprimido: 500 },
    ]);
    await expect(
      parsePlanilhaColaboradores(zipComMacro, EMPRESA_TESTE_ID, {
        nomeArquivo: "macro-disfarcada.xlsx",
      }),
    ).rejects.toThrow(/macros ou conteúdo ativo não são permitidas/i);

    // ZIP corrompido com assinatura PK mas truncado sem EOCD
    const zipTruncado = new Uint8Array(40);
    zipTruncado.set([0x50, 0x4b, 0x03, 0x04], 0);
    await expect(
      parsePlanilhaColaboradores(zipTruncado.buffer, EMPRESA_TESTE_ID, {
        nomeArquivo: "truncado.xlsx",
      }),
    ).rejects.toThrow(/corrompido ou truncado/i);

    // Proteção contra ZIP bomb (taxa de compressão abusiva)
    const zipBomb = criarZipSintetico([
      { nome: "[Content_Types].xml", comprimido: 200, descomprimido: 400 },
      { nome: "xl/workbook.xml", comprimido: 100, descomprimido: 200_000 },
    ]);
    await expect(
      parsePlanilhaColaboradores(zipBomb, EMPRESA_TESTE_ID, {
        nomeArquivo: "bomba.xlsx",
      }),
    ).rejects.toThrow(/taxa de compressão anômala/i);
  });

  it("rejeita extensões e MIME types não permitidos", async () => {
    const buffer = await gerarPlanilhaModeloBuffer();

    await expect(
      parsePlanilhaColaboradores(buffer, EMPRESA_TESTE_ID, { nomeArquivo: "dados.xls" }),
    ).rejects.toThrow(/\.xls legado/i);

    await expect(
      parsePlanilhaColaboradores(buffer, EMPRESA_TESTE_ID, { nomeArquivo: "dados.xlsm" }),
    ).rejects.toThrow(/macros/i);

    await expect(
      parsePlanilhaColaboradores(buffer, EMPRESA_TESTE_ID, { nomeArquivo: "dados.csv" }),
    ).rejects.toThrow(/apenas arquivos Excel no formato \.xlsx/i);

    await expect(
      parsePlanilhaColaboradores(buffer, EMPRESA_TESTE_ID, {
        nomeArquivo: "dados.xlsx",
        tipoMime: "text/html",
      }),
    ).rejects.toThrow(/Tipo de arquivo inválido/i);
  });

  it("rejeita cabeçalhos obrigatórios ausentes e cabeçalhos duplicados", async () => {
    const semChavePix = await criarPlanilhaBruta([
      ["nome", "cpf"],
      ["Maria", "00000000000"],
    ]);
    await expect(
      parsePlanilhaColaboradores(semChavePix, EMPRESA_TESTE_ID, { nomeArquivo: "incompleto.xlsx" }),
    ).rejects.toThrow(/Cabeçalhos obrigatórios ausentes.*chave_pix/i);

    const duplicado = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix", "pix"],
      ["Maria", "00000000000", "maria@exemplo.com", "outra@exemplo.com"],
    ]);
    await expect(
      parsePlanilhaColaboradores(duplicado, EMPRESA_TESTE_ID, { nomeArquivo: "duplicado.xlsx" }),
    ).rejects.toThrow(/Cabeçalho duplicado/i);
  });

  it("ignora colunas desconhecidas com segurança sem poluir o registro final", async () => {
    const comExtras = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix", "coluna_desconhecida", "observacao_extra"],
      ["Bruno Silva", "55555555555", "bruno@exemplo.com", "valor-ignorado", "nota interna"],
    ]);

    const resultado = await parsePlanilhaColaboradores(comExtras, EMPRESA_TESTE_ID, {
      nomeArquivo: "extras.xlsx",
    });

    expect(resultado.colunasIgnoradas).toEqual(["coluna_desconhecida", "observacao_extra"]);
    expect(resultado.registros).toHaveLength(1);
    expect(resultado.registros[0]).not.toHaveProperty("coluna_desconhecida");
    expect(resultado.registros[0]).not.toHaveProperty("observacao_extra");
  });

  it("rejeita dados incompletos, tipo_vinculo inválido e CLT sem salário mensal", async () => {
    const cpfCurto = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix"],
      ["Maria", "12345", "maria@exemplo.com"],
    ]);
    await expect(
      parsePlanilhaColaboradores(cpfCurto, EMPRESA_TESTE_ID, { nomeArquivo: "cpf.xlsx" }),
    ).rejects.toThrow(/Linha 2: nome, CPF \(11 dígitos\) e chave Pix são obrigatórios/i);

    const tipoInvalido = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix", "tipo_vinculo"],
      ["Maria", "00000000000", "maria@exemplo.com", "pj"],
    ]);
    await expect(
      parsePlanilhaColaboradores(tipoInvalido, EMPRESA_TESTE_ID, { nomeArquivo: "tipo.xlsx" }),
    ).rejects.toThrow(/tipo_vinculo deve ser frela ou clt/i);

    const cltSemSalario = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix", "tipo_vinculo", "salario_mensal"],
      ["João", "11111111111", "joao@exemplo.com", "clt", ""],
    ]);
    await expect(
      parsePlanilhaColaboradores(cltSemSalario, EMPRESA_TESTE_ID, { nomeArquivo: "clt.xlsx" }),
    ).rejects.toThrow(/salário mensal é obrigatório para CLT/i);
  });

  it("rejeita datas inválidas e números inválidos", async () => {
    const dataInvalida = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix", "criado_em"],
      ["Maria", "00000000000", "maria@exemplo.com", "31/02/2026"],
    ]);
    await expect(
      parsePlanilhaColaboradores(dataInvalida, EMPRESA_TESTE_ID, { nomeArquivo: "data.xlsx" }),
    ).rejects.toThrow(/Linha 2 \(criado_em\): data inválida/i);

    expect(() => normalizarDataCelula("2026-13-45", 2, "criado_em")).toThrow(/data inválida/i);
    expect(() => normalizarDataCelula(new Date("invalid"), 2, "criado_em")).toThrow(
      /data inválida/i,
    );

    const salarioInvalido = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix", "tipo_vinculo", "salario_mensal"],
      ["João", "11111111111", "joao@exemplo.com", "clt", "dois mil"],
    ]);
    await expect(
      parsePlanilhaColaboradores(salarioInvalido, EMPRESA_TESTE_ID, { nomeArquivo: "num.xlsx" }),
    ).rejects.toThrow(/Linha 2 \(salario_mensal\): número inválido/i);

    const salarioNegativo = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix", "tipo_vinculo", "salario_mensal"],
      ["João", "11111111111", "joao@exemplo.com", "clt", -500],
    ]);
    await expect(
      parsePlanilhaColaboradores(salarioNegativo, EMPRESA_TESTE_ID, { nomeArquivo: "neg.xlsx" }),
    ).rejects.toThrow(/não pode ser negativo/i);

    expect(() => normalizarNumeroCelula(new Date(), 2, "salario_mensal")).toThrow(
      /valor de data inválido/i,
    );
  });

  it("rejeita fórmulas ou conteúdo ativo em células e cabeçalhos", async () => {
    const formulaCelula = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix"],
      ["=CMD|' /C calc'!A0", "00000000000", "maria@exemplo.com"],
    ]);
    await expect(
      parsePlanilhaColaboradores(formulaCelula, EMPRESA_TESTE_ID, { nomeArquivo: "formula.xlsx" }),
    ).rejects.toThrow(/fórmulas ou conteúdo ativo não são permitidos/i);

    const formulaCabecalho = await criarPlanilhaBruta([
      ["=SUM(A1:A2)", "cpf", "chave_pix"],
      ["Maria", "00000000000", "maria@exemplo.com"],
    ]);
    await expect(
      parsePlanilhaColaboradores(formulaCabecalho, EMPRESA_TESTE_ID, {
        nomeArquivo: "formula-header.xlsx",
      }),
    ).rejects.toThrow(/fórmulas ou conteúdo ativo não são permitidos/i);
  });

  it("rejeita arquivo acima do limite de tamanho, linhas ou colunas", async () => {
    const buffer = await gerarPlanilhaModeloBuffer();
    await expect(
      parsePlanilhaColaboradores(buffer, EMPRESA_TESTE_ID, {
        nomeArquivo: "grande.xlsx",
        limiteTamanhoBytes: 100,
      }),
    ).rejects.toThrow(/excede o tamanho máximo permitido/i);

    const muitasLinhas = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix"],
      ...Array.from({ length: 6 }, (_, i) => [
        `Colaborador ${i + 1}`,
        `${i}${i}${i}${i}${i}${i}${i}${i}${i}${i}${i}`,
        `colab${i + 1}@exemplo.com`,
      ]),
    ]);
    await expect(
      parsePlanilhaColaboradores(muitasLinhas, EMPRESA_TESTE_ID, {
        nomeArquivo: "muitas-linhas.xlsx",
        limiteLinhas: 5,
      }),
    ).rejects.toThrow(/acima do limite máximo permitido de 5/i);

    const muitasColunas = await criarPlanilhaBruta([
      ["nome", "cpf", "chave_pix", "extra1", "extra2", "extra3"],
      ["Maria", "00000000000", "maria@exemplo.com", "1", "2", "3"],
    ]);
    await expect(
      parsePlanilhaColaboradores(muitasColunas, EMPRESA_TESTE_ID, {
        nomeArquivo: "muitas-colunas.xlsx",
        limiteColunas: 4,
      }),
    ).rejects.toThrow(/acima do limite máximo permitido de 4/i);
  });

  it("suporta importação via objeto File (fluxo da interface React)", async () => {
    const buffer = await gerarPlanilhaModeloBuffer();
    const arquivo = new File([buffer], "modelo-colaboradores-ja.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });

    const resultado = await importarPlanilhaArquivo(arquivo, EMPRESA_TESTE_ID);
    expect(resultado.registros).toHaveLength(REGISTROS_MODELO_COLABORADORES.length);
  });
});
