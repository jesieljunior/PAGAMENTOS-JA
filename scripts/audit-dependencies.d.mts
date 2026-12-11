export interface PoliticaExcecaoItem {
  package: string;
  advisoryId: string;
  severity: "high" | "moderate";
  justificativa: string;
  dataRevisao: string;
  responsavel: string;
  prazoReavaliacao: string;
  condicaoReavaliacao: string;
}

export interface ResultadoValidacaoPolitica {
  validas: PoliticaExcecaoItem[];
  erros: string[];
}

export interface AchadoAudit {
  package: string;
  advisoryId: string;
  severity: string;
  title: string;
  range: string;
  nodes: string[];
  effects: string[];
  isDirect: boolean;
  fixAvailable: unknown;
  temPatchDisponivel: boolean;
}

export interface ResultadoAvaliacaoAudit {
  aprovado: boolean;
  dataReferenciaIso: string;
  metadata: Record<string, number> | null;
  achados: AchadoAudit[];
  errosPolitica: string[];
  bloqueios: Array<{ motivo: string; achado: AchadoAudit }>;
  altasSemPatchComExcecao: Array<{ achado: AchadoAudit; excecao: PoliticaExcecaoItem }>;
  moderadas: Array<{
    achado: AchadoAudit;
    rastreada: boolean;
    excecao: PoliticaExcecaoItem | null;
  }>;
  baixasOuInfo: AchadoAudit[];
}

export function extrairAdvisoryId(viaItem: Record<string, unknown>): string;
export function validarPoliticaExcecoes(
  rawPolicy: unknown,
  dataReferenciaIso: string,
): ResultadoValidacaoPolitica;
export function extrairAchadosAudit(auditReport: Record<string, unknown>): AchadoAudit[];
export function avaliarRelatorioAudit(
  auditReport: Record<string, unknown>,
  rawPolicy: unknown,
  dataReferenciaIso?: string,
): ResultadoAvaliacaoAudit;
