import readXlsxFile, { type CellValue } from "read-excel-file/universal-single-thread";
import writeXlsxFile, { type Row } from "write-excel-file/universal-single-thread";

import { soDigitos, type TipoVinculo } from "@/lib/dominio";

export const EXTENSOES_PLANILHA_PERMITIDAS = [".xlsx"] as const;
export const LIMITE_TAMANHO_ARQUIVO_BYTES = 5 * 1024 * 1024; // 5 MB
export const LIMITE_LINHAS_PLANILHA = 2_000;
export const LIMITE_COLUNAS_PLANILHA = 30;
export const LIMITE_ENTRADAS_ZIP = 200;
export const LIMITE_BYTES_DESCOMPRIMIDOS_ZIP = 25 * 1024 * 1024; // 25 MB
export const LIMITE_TAXA_COMPRESSAO_ZIP = 100;

export const NOME_ARQUIVO_MODELO = "modelo-colaboradores-ja.xlsx";
export const NOME_ABA_COLABORADORES = "Colaboradores";

export const CABECALHOS_MODELO = [
  "nome",
  "cpf",
  "telefone",
  "funcao",
  "chave_pix",
  "tipo_vinculo",
  "salario_mensal",
] as const;

export const CABECALHOS_OBRIGATORIOS = ["nome", "cpf", "chave_pix"] as const;

const CABECALHOS_CONHECIDOS = new Set<string>([
  "nome",
  "cpf",
  "telefone",
  "funcao",
  "chave_pix",
  "tipo_vinculo",
  "salario_mensal",
  "criado_em",
]);

const ALIASES_CABECALHO: Record<string, string> = {
  nome: "nome",
  nome_completo: "nome",
  colaborador: "nome",
  cpf: "cpf",
  telefone: "telefone",
  celular: "telefone",
  funcao: "funcao",
  cargo: "funcao",
  chave_pix: "chave_pix",
  pix: "chave_pix",
  tipo_vinculo: "tipo_vinculo",
  vinculo: "tipo_vinculo",
  salario_mensal: "salario_mensal",
  salario: "salario_mensal",
  criado_em: "criado_em",
  data_cadastro: "criado_em",
};

const MIME_TYPES_XLSX_ACEITOS = new Set<string>([
  "",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/octet-stream",
]);

const ASSINATURA_ZIP_LOCAL = [0x50, 0x4b, 0x03, 0x04] as const;
const ASSINATURA_OLE2_XLS = [0xd0, 0xcf, 0x11, 0xe0] as const;

export interface RegistroColaboradorExportacao {
  nome: string;
  cpf: string;
  telefone?: string | null;
  funcao?: string | null;
  chave_pix: string;
  tipo_vinculo: TipoVinculo;
  salario_mensal?: number | null;
  criado_em?: Date | string | null;
}

export interface RegistroColaboradorImportacao {
  empresa_id: string;
  nome: string;
  cpf: string;
  telefone: string | null;
  funcao: string | null;
  chave_pix: string;
  tipo_vinculo: TipoVinculo;
  salario_mensal: number | null;
  ativo: true;
  criado_em?: string;
}

export interface ResultadoImportacaoPlanilha {
  registros: RegistroColaboradorImportacao[];
  colunasIgnoradas: string[];
}

export interface OpcoesValidacaoPlanilha {
  nomeArquivo?: string;
  tipoMime?: string;
  limiteTamanhoBytes?: number;
  limiteLinhas?: number;
  limiteColunas?: number;
}

export const REGISTROS_MODELO_COLABORADORES: readonly RegistroColaboradorExportacao[] = [
  {
    nome: "Maria da Silva",
    cpf: "00000000000",
    telefone: "11999999999",
    funcao: "Recepção",
    chave_pix: "maria@exemplo.com",
    tipo_vinculo: "frela",
    salario_mensal: null,
  },
  {
    nome: "João de Souza",
    cpf: "11111111111",
    telefone: "11988888888",
    funcao: "Produção",
    chave_pix: "joao@exemplo.com",
    tipo_vinculo: "clt",
    salario_mensal: 2500,
  },
];

export function normalizarCabecalho(cabecalho: string): string {
  const normalizado = cabecalho
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return ALIASES_CABECALHO[normalizado] ?? normalizado;
}

function comecaComBytes(bytes: Uint8Array, assinatura: readonly number[]): boolean {
  if (bytes.byteLength < assinatura.length) return false;
  for (let i = 0; i < assinatura.length; i += 1) {
    if (bytes[i] !== assinatura[i]) return false;
  }
  return true;
}

function validarMetadadosArquivo(opcoes: OpcoesValidacaoPlanilha, tamanhoBytes: number): void {
  const limiteBytes = opcoes.limiteTamanhoBytes ?? LIMITE_TAMANHO_ARQUIVO_BYTES;

  if (tamanhoBytes <= 0) {
    throw new Error("O arquivo está vazio. Envie uma planilha .xlsx válida.");
  }

  if (tamanhoBytes > limiteBytes) {
    const limiteMb = (limiteBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "");
    throw new Error(`O arquivo excede o tamanho máximo permitido de ${limiteMb} MB.`);
  }

  if (opcoes.nomeArquivo !== undefined) {
    const nome = opcoes.nomeArquivo.trim().toLowerCase();
    if (nome.endsWith(".xls")) {
      throw new Error(
        "Formato .xls legado não é suportado por segurança. Salve a planilha como .xlsx e tente novamente.",
      );
    }
    if (nome.endsWith(".xlsm")) {
      throw new Error(
        "Planilhas com macros (.xlsm) não são permitidas. Salve como .xlsx sem macros.",
      );
    }
    const extensaoPermitida = EXTENSOES_PLANILHA_PERMITIDAS.some((ext) => nome.endsWith(ext));
    if (!extensaoPermitida) {
      throw new Error("Formato inválido. Envie apenas arquivos Excel no formato .xlsx.");
    }
  }

  if (opcoes.tipoMime !== undefined) {
    const mime = opcoes.tipoMime.trim().toLowerCase();
    if (mime === "application/vnd.ms-excel.sheet.macroenabled.12") {
      throw new Error(
        "Planilhas com macros (.xlsm) não são permitidas. Salve como .xlsx sem macros.",
      );
    }
    if (mime === "application/vnd.ms-excel") {
      throw new Error(
        "Formato .xls legado não é suportado por segurança. Salve a planilha como .xlsx e tente novamente.",
      );
    }
    if (!MIME_TYPES_XLSX_ACEITOS.has(mime)) {
      throw new Error("Tipo de arquivo inválido. Envie uma planilha Excel (.xlsx) válida.");
    }
  }
}

/**
 * Inspeciona o cabeçalho e o diretório central do container ZIP/OOXML
 * sem descomprimir os dados, bloqueando arquivos falsificados, corrompidos,
 * planilhas com macros VBA e bombas de descompressão (ZIP bombs).
 */
export function validarEstruturaBinariaXlsx(buffer: ArrayBuffer): void {
  const bytes = new Uint8Array(buffer);

  if (bytes.byteLength < 22) {
    throw new Error("Arquivo corrompido ou inválido: não é uma planilha .xlsx válida.");
  }

  if (comecaComBytes(bytes, ASSINATURA_OLE2_XLS)) {
    throw new Error(
      "Formato .xls legado não é suportado por segurança. Salve a planilha como .xlsx e tente novamente.",
    );
  }

  if (!comecaComBytes(bytes, ASSINATURA_ZIP_LOCAL)) {
    throw new Error("Arquivo inválido: o conteúdo não corresponde a uma planilha .xlsx.");
  }

  const view = new DataView(buffer);
  const tamanhoMinEocd = 22;
  const inicioBuscaEocd = Math.max(0, bytes.byteLength - 65_557);

  let eocdOffset = -1;
  for (let offset = bytes.byteLength - tamanhoMinEocd; offset >= inicioBuscaEocd; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }

  if (eocdOffset < 0) {
    throw new Error("Arquivo .xlsx corrompido ou truncado.");
  }

  const totalEntradas = view.getUint16(eocdOffset + 10, true);
  const tamanhoDiretorioCentral = view.getUint32(eocdOffset + 12, true);
  const offsetDiretorioCentral = view.getUint32(eocdOffset + 16, true);

  if (totalEntradas === 0 || totalEntradas > LIMITE_ENTRADAS_ZIP) {
    throw new Error(
      "Estrutura interna da planilha inválida ou excessivamente complexa para importação segura.",
    );
  }

  if (offsetDiretorioCentral + tamanhoDiretorioCentral > eocdOffset) {
    throw new Error("Arquivo .xlsx corrompido: diretório interno inconsistente.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  let cursor = offsetDiretorioCentral;
  let totalDescomprimido = 0;
  let temContentTypes = false;
  let temWorkbook = false;

  for (let i = 0; i < totalEntradas; i += 1) {
    if (cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("Arquivo .xlsx corrompido: entrada interna inválida.");
    }

    const tamanhoComprimido = view.getUint32(cursor + 20, true);
    const tamanhoDescomprimido = view.getUint32(cursor + 24, true);
    const tamNome = view.getUint16(cursor + 28, true);
    const tamExtra = view.getUint16(cursor + 30, true);
    const tamComentario = view.getUint16(cursor + 32, true);

    const inicioNome = cursor + 46;
    const fimNome = inicioNome + tamNome;
    if (fimNome > bytes.byteLength) {
      throw new Error("Arquivo .xlsx corrompido: nome de entrada truncado.");
    }

    const nomeEntrada = decoder.decode(bytes.subarray(inicioNome, fimNome));
    const nomeLower = nomeEntrada.toLowerCase();

    if (nomeEntrada.includes("..") || nomeEntrada.startsWith("/") || nomeEntrada.includes("\\")) {
      throw new Error("Arquivo .xlsx rejeitado por estrutura de caminho insegura.");
    }

    if (nomeLower.endsWith("vbaproject.bin") || nomeLower.includes("xl/macrosheets/")) {
      throw new Error(
        "Planilhas com macros ou conteúdo ativo não são permitidas. Salve como .xlsx sem macros.",
      );
    }

    totalDescomprimido += tamanhoDescomprimido;
    if (totalDescomprimido > LIMITE_BYTES_DESCOMPRIMIDOS_ZIP) {
      throw new Error("A planilha excede o limite seguro de tamanho descompactado.");
    }

    if (
      tamanhoDescomprimido > 1024 &&
      tamanhoComprimido > 0 &&
      tamanhoDescomprimido / tamanhoComprimido > LIMITE_TAXA_COMPRESSAO_ZIP
    ) {
      throw new Error(
        "A planilha possui taxa de compressão anômala e foi bloqueada por segurança.",
      );
    }

    if (nomeLower === "[content_types].xml") temContentTypes = true;
    if (nomeLower === "xl/workbook.xml") temWorkbook = true;

    cursor = fimNome + tamExtra + tamComentario;
  }

  if (!temContentTypes || !temWorkbook) {
    throw new Error("Arquivo inválido: o arquivo compactado não é uma planilha Excel (.xlsx).");
  }
}

function contemFormulaOuConteudoAtivo(texto: string): boolean {
  const aparado = texto.trimStart();
  return aparado.startsWith("=");
}

type CelulaPlanilha = CellValue | null | undefined;

function validarValorNaoFormula(valor: CelulaPlanilha, linhaPlanilha: number, campo: string): void {
  if (typeof valor === "string" && contemFormulaOuConteudoAtivo(valor)) {
    throw new Error(
      `Linha ${linhaPlanilha} (${campo}): fórmulas ou conteúdo ativo não são permitidos na importação.`,
    );
  }
}

function extrairTextoCelula(
  valor: CelulaPlanilha,
  linhaPlanilha: number,
  campo: string,
  permitirNumero = false,
): string {
  if (valor === null || valor === undefined) return "";

  if (valor instanceof Date) {
    if (Number.isNaN(valor.getTime())) {
      throw new Error(`Linha ${linhaPlanilha} (${campo}): data inválida na célula.`);
    }
    throw new Error(
      `Linha ${linhaPlanilha} (${campo}): valor de data inesperado; informe texto válido.`,
    );
  }

  if (typeof valor === "boolean") {
    throw new Error(`Linha ${linhaPlanilha} (${campo}): valor booleano inválido para este campo.`);
  }

  if (typeof valor === "number") {
    if (!Number.isFinite(valor)) {
      throw new Error(`Linha ${linhaPlanilha} (${campo}): número inválido.`);
    }
    if (!permitirNumero) {
      return String(valor).trim();
    }
    if (!Number.isInteger(valor)) {
      throw new Error(`Linha ${linhaPlanilha} (${campo}): valor numérico decimal inválido.`);
    }
    return String(valor);
  }

  validarValorNaoFormula(valor, linhaPlanilha, campo);
  return valor.trim();
}

export function normalizarNumeroCelula(
  valor: CelulaPlanilha,
  linhaPlanilha: number,
  campo: string,
): number | null {
  if (valor === null || valor === undefined) return null;

  if (valor instanceof Date) {
    throw new Error(
      `Linha ${linhaPlanilha} (${campo}): valor de data inválido para campo numérico.`,
    );
  }

  if (typeof valor === "boolean") {
    throw new Error(`Linha ${linhaPlanilha} (${campo}): valor numérico inválido.`);
  }

  if (typeof valor === "number") {
    if (!Number.isFinite(valor)) {
      throw new Error(`Linha ${linhaPlanilha} (${campo}): número inválido.`);
    }
    return valor;
  }

  validarValorNaoFormula(valor, linhaPlanilha, campo);
  const texto = valor.trim();
  if (!texto) return null;

  // Remove prefixo monetário "R$" e espaços internos
  const semMoeda = texto.replace(/^R\$\s*/i, "").replace(/\s+/g, "");

  // Suporta formatos: "2500", "2500.50", "2500,50", "2.500,50", "2,500.50"
  let normalizado = semMoeda;
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(semMoeda)) {
    normalizado = semMoeda.replace(/\./g, "").replace(",", ".");
  } else if (/^-?\d+,\d+$/.test(semMoeda)) {
    normalizado = semMoeda.replace(",", ".");
  } else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(semMoeda)) {
    normalizado = semMoeda.replace(/,/g, "");
  }

  if (!/^-?\d+(\.\d+)?$/.test(normalizado)) {
    throw new Error(`Linha ${linhaPlanilha} (${campo}): número inválido ("${texto}").`);
  }

  const numero = Number(normalizado);
  if (!Number.isFinite(numero)) {
    throw new Error(`Linha ${linhaPlanilha} (${campo}): número inválido ("${texto}").`);
  }

  return numero;
}

export function normalizarDataCelula(
  valor: CelulaPlanilha,
  linhaPlanilha: number,
  campo: string,
): string | null {
  if (valor === null || valor === undefined) return null;

  if (valor instanceof Date) {
    if (Number.isNaN(valor.getTime())) {
      throw new Error(`Linha ${linhaPlanilha} (${campo}): data inválida.`);
    }
    const ano = valor.getUTCFullYear();
    if (ano < 1900 || ano > 2100) {
      throw new Error(`Linha ${linhaPlanilha} (${campo}): data fora do intervalo válido.`);
    }
    return valor.toISOString();
  }

  if (typeof valor === "number" || typeof valor === "boolean") {
    throw new Error(`Linha ${linhaPlanilha} (${campo}): data inválida.`);
  }

  validarValorNaoFormula(valor, linhaPlanilha, campo);
  const texto = valor.trim();
  if (!texto) return null;

  // Aceita DD/MM/YYYY ou YYYY-MM-DD (com ou sem hora ISO)
  const brMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(texto);
  if (brMatch) {
    const dia = Number(brMatch[1]);
    const mes = Number(brMatch[2]);
    const ano = Number(brMatch[3]);
    const data = new Date(Date.UTC(ano, mes - 1, dia));
    if (
      data.getUTCFullYear() !== ano ||
      data.getUTCMonth() !== mes - 1 ||
      data.getUTCDate() !== dia ||
      ano < 1900 ||
      ano > 2100
    ) {
      throw new Error(`Linha ${linhaPlanilha} (${campo}): data inválida ("${texto}").`);
    }
    return data.toISOString();
  }

  const isoDateMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?(?:Z)?)?$/.exec(
    texto,
  );
  if (isoDateMatch) {
    const ano = Number(isoDateMatch[1]);
    const mes = Number(isoDateMatch[2]);
    const dia = Number(isoDateMatch[3]);
    const hora = isoDateMatch[4] ? Number(isoDateMatch[4]) : 0;
    const minuto = isoDateMatch[5] ? Number(isoDateMatch[5]) : 0;
    const segundo = isoDateMatch[6] ? Number(isoDateMatch[6]) : 0;
    const data = new Date(Date.UTC(ano, mes - 1, dia, hora, minuto, segundo));
    if (
      data.getUTCFullYear() !== ano ||
      data.getUTCMonth() !== mes - 1 ||
      data.getUTCDate() !== dia ||
      hora > 23 ||
      minuto > 59 ||
      segundo > 59 ||
      ano < 1900 ||
      ano > 2100
    ) {
      throw new Error(`Linha ${linhaPlanilha} (${campo}): data inválida ("${texto}").`);
    }
    return data.toISOString();
  }

  throw new Error(`Linha ${linhaPlanilha} (${campo}): data inválida ("${texto}").`);
}

function linhaEstaVazia(linha: readonly CelulaPlanilha[]): boolean {
  return linha.every((celula) => {
    if (celula === null || celula === undefined) return true;
    if (typeof celula === "string") return celula.trim() === "";
    return false;
  });
}

export async function parsePlanilhaColaboradores(
  buffer: ArrayBuffer,
  empresaId: string,
  opcoes: OpcoesValidacaoPlanilha = {},
): Promise<ResultadoImportacaoPlanilha> {
  if (!empresaId.trim()) {
    throw new Error("Organização não encontrada.");
  }

  validarMetadadosArquivo(opcoes, buffer.byteLength);
  validarEstruturaBinariaXlsx(buffer);

  const limiteLinhas = opcoes.limiteLinhas ?? LIMITE_LINHAS_PLANILHA;
  const limiteColunas = opcoes.limiteColunas ?? LIMITE_COLUNAS_PLANILHA;

  let abas;
  try {
    abas = await readXlsxFile(buffer);
  } catch {
    throw new Error(
      "Não foi possível ler a planilha .xlsx. Verifique se o arquivo não está corrompido ou protegido por senha.",
    );
  }

  const primeiraAba = abas[0];
  if (!primeiraAba) {
    throw new Error("A planilha não possui uma aba válida.");
  }

  const linhasBrutas = primeiraAba.data;
  if (!linhasBrutas.length) {
    throw new Error("A planilha está vazia.");
  }

  const linhaCabecalho = linhasBrutas[0];
  if (!linhaCabecalho || linhaEstaVazia(linhaCabecalho)) {
    throw new Error(
      "A planilha não possui cabeçalhos válidos. Inclua ao menos: nome, cpf e chave_pix.",
    );
  }

  if (linhaCabecalho.length > limiteColunas) {
    throw new Error(
      `A planilha possui ${linhaCabecalho.length} colunas, acima do limite máximo permitido de ${limiteColunas}.`,
    );
  }

  const mapaColunas = new Map<string, number>();
  const colunasIgnoradas: string[] = [];

  linhaCabecalho.forEach((celula, idx) => {
    if (celula === null || celula === undefined) return;
    if (typeof celula !== "string") {
      throw new Error(`Cabeçalho inválido na coluna ${idx + 1}: utilize apenas texto.`);
    }
    validarValorNaoFormula(celula, 1, `coluna ${idx + 1}`);
    const bruto = celula.trim();
    if (!bruto) return;

    const normalizado = normalizarCabecalho(bruto);
    if (!normalizado) return;

    if (!CABECALHOS_CONHECIDOS.has(normalizado)) {
      colunasIgnoradas.push(bruto);
      return;
    }

    if (mapaColunas.has(normalizado)) {
      throw new Error(`Cabeçalho duplicado encontrado na planilha: "${bruto}".`);
    }

    mapaColunas.set(normalizado, idx);
  });

  const cabecalhosAusentes = CABECALHOS_OBRIGATORIOS.filter((campo) => !mapaColunas.has(campo));
  if (cabecalhosAusentes.length > 0) {
    throw new Error(
      `Cabeçalhos obrigatórios ausentes na planilha: ${cabecalhosAusentes.join(", ")}.`,
    );
  }

  const linhasDadosBrutas = linhasBrutas.slice(1);
  if (linhasDadosBrutas.length > limiteLinhas) {
    throw new Error(
      `A planilha possui ${linhasDadosBrutas.length} linhas de dados, acima do limite máximo permitido de ${limiteLinhas}.`,
    );
  }

  const registros: RegistroColaboradorImportacao[] = [];

  linhasDadosBrutas.forEach((linha, idx) => {
    const numeroLinha = idx + 2;

    if (linha.length > limiteColunas) {
      throw new Error(
        `Linha ${numeroLinha}: excede o limite máximo permitido de ${limiteColunas} colunas.`,
      );
    }

    if (linhaEstaVazia(linha)) {
      return;
    }

    const obterCelula = (campo: string): CelulaPlanilha => {
      const col = mapaColunas.get(campo);
      return col === undefined ? null : (linha[col] ?? null);
    };

    const nome = extrairTextoCelula(obterCelula("nome"), numeroLinha, "nome");
    const cpfBruto = extrairTextoCelula(obterCelula("cpf"), numeroLinha, "cpf", true);
    const cpf = soDigitos(cpfBruto);
    const chavePix = extrairTextoCelula(obterCelula("chave_pix"), numeroLinha, "chave_pix");
    const telefone = extrairTextoCelula(obterCelula("telefone"), numeroLinha, "telefone", true);
    const funcao = extrairTextoCelula(obterCelula("funcao"), numeroLinha, "funcao");
    const tipoBruto = extrairTextoCelula(obterCelula("tipo_vinculo"), numeroLinha, "tipo_vinculo");
    const tipo = (tipoBruto || "frela").toLowerCase();

    if (!nome || cpf.length !== 11 || !chavePix) {
      throw new Error(`Linha ${numeroLinha}: nome, CPF (11 dígitos) e chave Pix são obrigatórios.`);
    }

    if (tipo !== "frela" && tipo !== "clt") {
      throw new Error(`Linha ${numeroLinha}: tipo_vinculo deve ser frela ou clt.`);
    }

    const salarioCelula = obterCelula("salario_mensal");
    const salarioInformado = normalizarNumeroCelula(salarioCelula, numeroLinha, "salario_mensal");

    if (salarioInformado !== null && salarioInformado < 0) {
      throw new Error(`Linha ${numeroLinha}: salário mensal não pode ser negativo.`);
    }

    const salario = tipo === "clt" ? salarioInformado : null;
    if (tipo === "clt" && (!salario || salario <= 0)) {
      throw new Error(`Linha ${numeroLinha}: salário mensal é obrigatório para CLT.`);
    }

    const registro: RegistroColaboradorImportacao = {
      empresa_id: empresaId,
      nome,
      cpf,
      telefone: telefone || null,
      funcao: funcao || null,
      chave_pix: chavePix,
      tipo_vinculo: tipo,
      salario_mensal: salario,
      ativo: true,
    };

    if (mapaColunas.has("criado_em")) {
      const dataNormalizada = normalizarDataCelula(
        obterCelula("criado_em"),
        numeroLinha,
        "criado_em",
      );
      if (dataNormalizada) {
        registro.criado_em = dataNormalizada;
      }
    }

    registros.push(registro);
  });

  if (registros.length === 0) {
    throw new Error("A planilha não possui colaboradores.");
  }

  return {
    registros,
    colunasIgnoradas,
  };
}

export async function importarPlanilhaArquivo(
  file: File,
  empresaId: string,
  opcoes: Omit<OpcoesValidacaoPlanilha, "nomeArquivo" | "tipoMime"> = {},
): Promise<ResultadoImportacaoPlanilha> {
  const buffer = await file.arrayBuffer();
  return parsePlanilhaColaboradores(buffer, empresaId, {
    ...opcoes,
    nomeArquivo: file.name,
    tipoMime: file.type,
  });
}

function montarLinhasExportacao(
  registros: readonly RegistroColaboradorExportacao[],
  incluirDataCadastro: boolean,
): Row[] {
  const cabecalho: Row = [
    ...CABECALHOS_MODELO.map((titulo) => ({
      value: titulo,
      type: String,
      fontWeight: "bold" as const,
    })),
    ...(incluirDataCadastro
      ? [{ value: "criado_em", type: String, fontWeight: "bold" as const }]
      : []),
  ];

  const linhasDados: Row[] = registros.map((item) => {
    const base: Row = [
      { value: item.nome, type: String },
      { value: soDigitos(item.cpf), type: String },
      { value: item.telefone ?? "", type: String },
      { value: item.funcao ?? "", type: String },
      { value: item.chave_pix, type: String },
      { value: item.tipo_vinculo, type: String },
      item.salario_mensal !== null && item.salario_mensal !== undefined
        ? { value: item.salario_mensal, type: Number, format: "#,##0.00" }
        : { value: "", type: String },
    ];

    if (incluirDataCadastro) {
      if (item.criado_em instanceof Date) {
        base.push({ value: item.criado_em, type: Date, format: "dd/mm/yyyy" });
      } else if (typeof item.criado_em === "string" && item.criado_em.trim()) {
        base.push({ value: item.criado_em.trim(), type: String });
      } else {
        base.push({ value: "", type: String });
      }
    }

    return base;
  });

  return [cabecalho, ...linhasDados];
}

export async function gerarPlanilhaColaboradoresBuffer(
  registros: readonly RegistroColaboradorExportacao[],
): Promise<ArrayBuffer> {
  const incluirDataCadastro = registros.some(
    (item) => item.criado_em !== undefined && item.criado_em !== null && item.criado_em !== "",
  );
  const linhas = montarLinhasExportacao(registros, incluirDataCadastro);
  const larguras = [
    { width: 26 },
    { width: 16 },
    { width: 16 },
    { width: 18 },
    { width: 26 },
    { width: 14 },
    { width: 16 },
    ...(incluirDataCadastro ? [{ width: 16 }] : []),
  ];

  return writeXlsxFile(linhas, {
    sheet: NOME_ABA_COLABORADORES,
    columns: larguras,
  }).toArrayBuffer();
}

export async function gerarPlanilhaModeloBuffer(): Promise<ArrayBuffer> {
  return gerarPlanilhaColaboradoresBuffer(REGISTROS_MODELO_COLABORADORES);
}

export async function baixarPlanilhaModeloColaboradores(): Promise<void> {
  const buffer = await gerarPlanilhaModeloBuffer();
  const blob = new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = NOME_ARQUIVO_MODELO;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
