import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_EXCEPTIONS_PATH = path.resolve(
  __dirname,
  "security",
  "dependency-audit-exceptions.json",
);

const ADVISORY_ID_REGEX = /^(GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CVE-\d{4}-\d{4,})$/i;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Extrai o identificador GHSA/CVE de um objeto `via` do relatório `npm audit --json`.
 * @param {Record<string, unknown>} viaItem
 * @returns {string}
 */
export function extrairAdvisoryId(viaItem) {
  if (typeof viaItem.url === "string") {
    const match = /(GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CVE-\d{4}-\d{4,})/i.exec(viaItem.url);
    if (match?.[1]) return match[1].toUpperCase();
  }
  if (typeof viaItem.source === "number" || typeof viaItem.source === "string") {
    return `NPM-${String(viaItem.source)}`;
  }
  return "SEM-IDENTIFICADOR";
}

/**
 * Valida a estrutura e vigência da lista de exceções auditáveis.
 * Impede listas genéricas de pacotes ignorados, exceções para severidade crítica,
 * campos obrigatórios vazios e prazos de reavaliação vencidos.
 * @param {unknown} rawPolicy
 * @param {string} dataReferenciaIso YYYY-MM-DD
 */
export function validarPoliticaExcecoes(rawPolicy, dataReferenciaIso) {
  if (!rawPolicy || typeof rawPolicy !== "object" || !Array.isArray(rawPolicy.exceptions)) {
    throw new Error(
      "Arquivo de política de exceções inválido: campo 'exceptions' ausente ou malformado.",
    );
  }

  const validas = [];
  const erros = [];

  for (const [idx, item] of rawPolicy.exceptions.entries()) {
    const prefixo = `Exceção #${idx + 1}`;
    if (!item || typeof item !== "object") {
      erros.push(`${prefixo}: entrada inválida.`);
      continue;
    }

    const pkg = typeof item.package === "string" ? item.package.trim() : "";
    const advisoryId =
      typeof item.advisoryId === "string" ? item.advisoryId.trim().toUpperCase() : "";
    const severity = typeof item.severity === "string" ? item.severity.trim().toLowerCase() : "";
    const justificativa = typeof item.justificativa === "string" ? item.justificativa.trim() : "";
    const dataRevisao = typeof item.dataRevisao === "string" ? item.dataRevisao.trim() : "";
    const responsavel = typeof item.responsavel === "string" ? item.responsavel.trim() : "";
    const prazoReavaliacao =
      typeof item.prazoReavaliacao === "string" ? item.prazoReavaliacao.trim() : "";
    const condicaoReavaliacao =
      typeof item.condicaoReavaliacao === "string" ? item.condicaoReavaliacao.trim() : "";

    if (!pkg || pkg === "*" || pkg.includes("*")) {
      erros.push(`${prefixo}: nome de pacote inválido ou genérico ("${pkg}").`);
      continue;
    }

    if (!ADVISORY_ID_REGEX.test(advisoryId)) {
      erros.push(
        `${prefixo} (${pkg}): identificador GHSA/CVE obrigatório ausente ou inválido ("${advisoryId}").`,
      );
      continue;
    }

    if (severity === "critical") {
      erros.push(
        `${prefixo} (${pkg} / ${advisoryId}): exceções para vulnerabilidades críticas são proibidas.`,
      );
      continue;
    }

    if (severity !== "high" && severity !== "moderate") {
      erros.push(
        `${prefixo} (${pkg} / ${advisoryId}): severidade deve ser "high" ou "moderate" (recebido "${severity}").`,
      );
      continue;
    }

    if (justificativa.length < 20) {
      erros.push(`${prefixo} (${pkg} / ${advisoryId}): justificativa técnica insuficiente.`);
      continue;
    }

    if (!ISO_DATE_REGEX.test(dataRevisao)) {
      erros.push(`${prefixo} (${pkg} / ${advisoryId}): dataRevisao deve estar em YYYY-MM-DD.`);
      continue;
    }

    if (!responsavel) {
      erros.push(`${prefixo} (${pkg} / ${advisoryId}): responsavel pela revisão é obrigatório.`);
      continue;
    }

    if (!ISO_DATE_REGEX.test(prazoReavaliacao)) {
      erros.push(`${prefixo} (${pkg} / ${advisoryId}): prazoReavaliacao deve estar em YYYY-MM-DD.`);
      continue;
    }

    if (prazoReavaliacao < dataReferenciaIso) {
      erros.push(
        `${prefixo} (${pkg} / ${advisoryId}): prazoReavaliacao vencido (${prazoReavaliacao} < ${dataReferenciaIso}).`,
      );
      continue;
    }

    if (condicaoReavaliacao.length < 10) {
      erros.push(`${prefixo} (${pkg} / ${advisoryId}): condicaoReavaliacao é obrigatória.`);
      continue;
    }

    validas.push({
      package: pkg,
      advisoryId,
      severity,
      justificativa,
      dataRevisao,
      responsavel,
      prazoReavaliacao,
      condicaoReavaliacao,
    });
  }

  return { validas, erros };
}

/**
 * Extrai a lista normalizada de vulnerabilidades raiz (com GHSA/CVE) a partir do JSON do `npm audit`.
 * @param {Record<string, unknown>} auditReport
 */
export function extrairAchadosAudit(auditReport) {
  if (
    !auditReport ||
    typeof auditReport !== "object" ||
    !auditReport.vulnerabilities ||
    typeof auditReport.vulnerabilities !== "object"
  ) {
    throw new Error("Saída do npm audit inválida ou incompleta (campo 'vulnerabilities' ausente).");
  }

  const achados = [];
  const mapaVulns = auditReport.vulnerabilities;

  for (const [pkgName, entry] of Object.entries(mapaVulns)) {
    if (!entry || typeof entry !== "object") continue;
    const viaList = Array.isArray(entry.via) ? entry.via : [];
    const advisoryObjs = viaList.filter((item) => item && typeof item === "object");

    for (const adv of advisoryObjs) {
      const severity = String(adv.severity || entry.severity || "unknown").toLowerCase();
      const fixAvailable = entry.fixAvailable ?? false;
      const temPatchDisponivel = fixAvailable !== false;

      achados.push({
        package: String(adv.name || pkgName),
        advisoryId: extrairAdvisoryId(adv),
        severity,
        title: String(adv.title || "Sem título"),
        range: String(adv.range || entry.range || "*"),
        nodes: Array.isArray(entry.nodes) ? entry.nodes : [],
        effects: Array.isArray(entry.effects) ? entry.effects : [],
        isDirect: Boolean(entry.isDirect),
        fixAvailable,
        temPatchDisponivel,
      });
    }
  }

  return achados;
}

/**
 * Avalia os achados de `npm audit --json` segundo a política de segurança do CI:
 * - Bloqueia qualquer vulnerabilidade crítica (sem exceção).
 * - Bloqueia qualquer vulnerabilidade alta com correção disponível (sem exceção).
 * - Bloqueia vulnerabilidade alta sem patch disponível, salvo exceção exata (pacote + GHSA/CVE) vigente.
 * - Registra todas as vulnerabilidades moderadas e destaca as não rastreadas.
 * - Falha se houver qualquer erro estrutural ou vencimento na política de exceções.
 */
export function avaliarRelatorioAudit(
  auditReport,
  rawPolicy,
  dataReferenciaIso = new Date().toISOString().slice(0, 10),
) {
  const { validas: excecoesValidas, erros: errosPolitica } = validarPoliticaExcecoes(
    rawPolicy,
    dataReferenciaIso,
  );
  const achados = extrairAchadosAudit(auditReport);

  const mapaExcecoes = new Map();
  for (const exc of excecoesValidas) {
    mapaExcecoes.set(`${exc.package}::${exc.advisoryId}`, exc);
  }

  const bloqueios = [];
  const altasSemPatchComExcecao = [];
  const moderadas = [];
  const baixasOuInfo = [];

  for (const achado of achados) {
    const chave = `${achado.package}::${achado.advisoryId}`;
    const excecao = mapaExcecoes.get(chave);

    if (achado.severity === "critical") {
      bloqueios.push({
        motivo: "Vulnerabilidade CRÍTICA bloqueada automaticamente pela política de CI.",
        achado,
      });
      continue;
    }

    if (achado.severity === "high") {
      if (achado.temPatchDisponivel) {
        bloqueios.push({
          motivo:
            "Vulnerabilidade ALTA com correção disponível bloqueada automaticamente pela política de CI.",
          achado,
        });
        continue;
      }

      if (excecao && excecao.severity === "high") {
        altasSemPatchComExcecao.push({ achado, excecao });
      } else {
        bloqueios.push({
          motivo:
            "Vulnerabilidade ALTA sem patch disponível exige exceção explícita (pacote + GHSA/CVE) vigente e documentada.",
          achado,
        });
      }
      continue;
    }

    if (achado.severity === "moderate") {
      moderadas.push({
        achado,
        rastreada: Boolean(excecao),
        excecao: excecao ?? null,
      });
      continue;
    }

    baixasOuInfo.push(achado);
  }

  const aprovado = errosPolitica.length === 0 && bloqueios.length === 0;

  return {
    aprovado,
    dataReferenciaIso,
    metadata: auditReport.metadata?.vulnerabilities ?? null,
    achados,
    errosPolitica,
    bloqueios,
    altasSemPatchComExcecao,
    moderadas,
    baixasOuInfo,
  };
}

function executarNpmAuditJson() {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npmCmd, ["audit", "--json"], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });

  if (result.error) {
    throw new Error(`Falha ao executar 'npm audit --json': ${result.error.message}`);
  }

  const stdout = (result.stdout || "").trim();
  if (!stdout) {
    throw new Error(
      `Saída vazia do 'npm audit --json' (status=${String(result.status)}): ${(result.stderr || "").trim()}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(
      `Falha ao interpretar JSON de 'npm audit --json': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parsed.error) {
    throw new Error(
      `Erro retornado pelo registro npm durante auditoria: ${parsed.error.summary || parsed.error.code || "erro desconhecido"}`,
    );
  }

  return parsed;
}

function main() {
  const exceptionsPath = process.env.DEPENDENCY_AUDIT_EXCEPTIONS_PATH || DEFAULT_EXCEPTIONS_PATH;
  const rawPolicy = JSON.parse(fs.readFileSync(exceptionsPath, "utf8"));
  const auditReport = executarNpmAuditJson();
  const resultado = avaliarRelatorioAudit(auditReport, rawPolicy);

  console.log("=== AUDITORIA DE SEGURANÇA DE DEPENDÊNCIAS (CI) ===");
  console.log(`Data de avaliação: ${resultado.dataReferenciaIso}`);
  console.log(`Política de exceções: ${path.relative(process.cwd(), exceptionsPath)}`);

  if (resultado.metadata) {
    const m = resultado.metadata;
    console.log(
      `Resumo npm audit (nós): total=${m.total} | critical=${m.critical} | high=${m.high} | moderate=${m.moderate} | low=${m.low} | info=${m.info}`,
    );
  }
  console.log(`Advisories raiz identificados: ${resultado.achados.length}`);

  if (resultado.moderadas.length > 0) {
    console.log("\n[MODERADAS REGISTRADAS]");
    for (const { achado, rastreada, excecao } of resultado.moderadas) {
      const status = rastreada
        ? `RASTREADA (revisão até ${excecao.prazoReavaliacao})`
        : "NÃO RASTREADA";
      console.log(
        `- ${achado.package} (${achado.advisoryId}) [${achado.range}] | ${status} | nós: ${achado.nodes.join(", ")}`,
      );
    }
  }

  if (resultado.altasSemPatchComExcecao.length > 0) {
    console.log("\n[ALTAS SEM PATCH COM EXCEÇÃO DOCUMENTADA]");
    for (const { achado, excecao } of resultado.altasSemPatchComExcecao) {
      console.log(
        `- ${achado.package} (${achado.advisoryId}) | responsável: ${excecao.responsavel} | prazo: ${excecao.prazoReavaliacao}`,
      );
    }
  }

  if (resultado.errosPolitica.length > 0) {
    console.error("\n[ERROS NA POLÍTICA DE EXCEÇÕES]");
    for (const erro of resultado.errosPolitica) {
      console.error(`✗ ${erro}`);
    }
  }

  if (resultado.bloqueios.length > 0) {
    console.error("\n[BLOQUEIOS DE SEGURANÇA]");
    for (const { motivo, achado } of resultado.bloqueios) {
      console.error(
        `✗ ${achado.package} (${achado.advisoryId} — ${achado.severity.toUpperCase()}): ${motivo}`,
      );
    }
  }

  if (resultado.aprovado) {
    console.log(
      "\n✓ Auditoria de dependências aprovada conforme política (0 críticas, 0 altas corrigíveis, 0 altas sem exceção válida).",
    );
    process.exit(0);
  } else {
    console.error("\n✗ Auditoria de dependências REPROVADA.");
    process.exit(1);
  }
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMainModule) {
  try {
    main();
  } catch (error) {
    console.error(
      `✗ Falha fatal na auditoria de dependências: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
