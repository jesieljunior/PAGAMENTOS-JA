import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  avaliarRelatorioAudit,
  validarPoliticaExcecoes,
} from "../../scripts/audit-dependencies.mjs";

const POLITICA_BASE = {
  schemaVersion: 1,
  exceptions: [
    {
      package: "esbuild",
      advisoryId: "GHSA-67mh-4wv8-2f99",
      severity: "moderate",
      justificativa: "Dependência exclusiva de desenvolvimento via drizzle-kit@0.31.11.",
      dataRevisao: "2026-12-10",
      responsavel: "Engenharia de Segurança",
      prazoReavaliacao: "2027-03-31",
      condicaoReavaliacao: "Atualizar quando drizzle-kit 1.0 GA for publicado.",
    },
  ],
};

function criarAuditReport(vulnerabilities: Record<string, unknown>) {
  return {
    metadata: {
      vulnerabilities: {
        info: 0,
        low: 0,
        moderate: 0,
        high: 0,
        critical: 0,
        total: Object.keys(vulnerabilities).length,
      },
    },
    vulnerabilities,
  };
}

describe("Política de auditoria de dependências do CI (scripts/audit-dependencies.mjs)", () => {
  it("valida que o arquivo real scripts/security/dependency-audit-exceptions.json cumpre a política", () => {
    const caminho = path.resolve(
      process.cwd(),
      "scripts",
      "security",
      "dependency-audit-exceptions.json",
    );
    const conteudo = JSON.parse(fs.readFileSync(caminho, "utf8"));
    const { erros, validas } = validarPoliticaExcecoes(conteudo, "2026-12-10");
    expect(erros).toEqual([]);
    expect(validas.length).toBeGreaterThanOrEqual(1);
  });

  it("aprova relatório apenas com moderada dev-only rastreada e registra a moderada", () => {
    const report = criarAuditReport({
      esbuild: {
        name: "esbuild",
        severity: "moderate",
        isDirect: false,
        nodes: ["node_modules/@esbuild-kit/core-utils/node_modules/esbuild"],
        effects: ["@esbuild-kit/core-utils"],
        fixAvailable: { name: "drizzle-kit", version: "0.18.1", isSemVerMajor: true },
        via: [
          {
            source: 1102341,
            name: "esbuild",
            title: "esbuild dev server",
            url: "https://github.com/advisories/GHSA-67mh-4wv8-2f99",
            severity: "moderate",
            range: "<=0.24.2",
          },
        ],
      },
    });

    const resultado = avaliarRelatorioAudit(report, POLITICA_BASE, "2026-12-10");
    expect(resultado.aprovado).toBe(true);
    expect(resultado.bloqueios).toEqual([]);
    expect(resultado.moderadas).toHaveLength(1);
    expect(resultado.moderadas[0]?.rastreada).toBe(true);
  });

  it("bloqueia automaticamente qualquer vulnerabilidade crítica (mesmo se listada em exceções)", () => {
    const report = criarAuditReport({
      "pacote-critico": {
        name: "pacote-critico",
        severity: "critical",
        fixAvailable: false,
        via: [
          {
            name: "pacote-critico",
            url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
            severity: "critical",
          },
        ],
      },
    });

    const politicaInvalida = {
      exceptions: [
        {
          package: "pacote-critico",
          advisoryId: "GHSA-aaaa-bbbb-cccc",
          severity: "critical",
          justificativa: "Tentativa indevida de ignorar crítica.",
          dataRevisao: "2026-12-10",
          responsavel: "Teste",
          prazoReavaliacao: "2027-01-01",
          condicaoReavaliacao: "Nunca deveria ser aceita.",
        },
      ],
    };

    const resultado = avaliarRelatorioAudit(report, politicaInvalida, "2026-12-10");
    expect(resultado.aprovado).toBe(false);
    expect(resultado.bloqueios).toHaveLength(1);
    expect(resultado.errosPolitica.length).toBeGreaterThan(0);
  });

  it("bloqueia vulnerabilidade alta corrigível mesmo se existir exceção para o mesmo GHSA", () => {
    const report = criarAuditReport({
      "pacote-alto": {
        name: "pacote-alto",
        severity: "high",
        fixAvailable: true,
        via: [
          {
            name: "pacote-alto",
            url: "https://github.com/advisories/GHSA-1111-2222-3333",
            severity: "high",
          },
        ],
      },
    });

    const politica = {
      exceptions: [
        {
          package: "pacote-alto",
          advisoryId: "GHSA-1111-2222-3333",
          severity: "high",
          justificativa: "Anteriormente não possuía patch publicado no registro npm.",
          dataRevisao: "2026-12-10",
          responsavel: "Engenharia",
          prazoReavaliacao: "2027-01-31",
          condicaoReavaliacao: "Atualizar assim que patch for lançado.",
        },
      ],
    };

    const resultado = avaliarRelatorioAudit(report, politica, "2026-12-10");
    expect(resultado.aprovado).toBe(false);
    expect(resultado.bloqueios[0]?.motivo).toMatch(/ALTA com correção disponível/i);
  });

  it("não permite que exceção de um GHSA ignore um novo GHSA no mesmo pacote nem exceção vencida", () => {
    const reportNovoGhsa = criarAuditReport({
      "pacote-sem-patch": {
        name: "pacote-sem-patch",
        severity: "high",
        fixAvailable: false,
        via: [
          {
            name: "pacote-sem-patch",
            url: "https://github.com/advisories/GHSA-9999-8888-7777",
            severity: "high",
          },
        ],
      },
    });

    const politicaOutroGhsa = {
      exceptions: [
        {
          package: "pacote-sem-patch",
          advisoryId: "GHSA-1111-2222-3333",
          severity: "high",
          justificativa: "Exceção específica apenas para o advisory GHSA-1111-2222-3333.",
          dataRevisao: "2026-12-10",
          responsavel: "Engenharia",
          prazoReavaliacao: "2027-01-31",
          condicaoReavaliacao: "Substituir pacote na próxima janela.",
        },
      ],
    };

    const resultadoNovo = avaliarRelatorioAudit(reportNovoGhsa, politicaOutroGhsa, "2026-12-10");
    expect(resultadoNovo.aprovado).toBe(false);
    expect(resultadoNovo.bloqueios).toHaveLength(1);

    // Exceção vencida deve reprovar mesmo com GHSA exato
    const resultadoVencido = avaliarRelatorioAudit(
      criarAuditReport({
        "pacote-sem-patch": {
          name: "pacote-sem-patch",
          severity: "high",
          fixAvailable: false,
          via: [
            {
              name: "pacote-sem-patch",
              url: "https://github.com/advisories/GHSA-1111-2222-3333",
              severity: "high",
            },
          ],
        },
      }),
      politicaOutroGhsa,
      "2027-02-01",
    );
    expect(resultadoVencido.aprovado).toBe(false);
    expect(resultadoVencido.errosPolitica[0]).toMatch(/prazoReavaliacao vencido/i);
  });

  it("rejeita lista genérica de pacotes ignorados (wildcard ou sem GHSA/CVE)", () => {
    const { erros } = validarPoliticaExcecoes(
      {
        exceptions: [
          {
            package: "*",
            advisoryId: "GHSA-1111-2222-3333",
            severity: "high",
            justificativa: "Tentativa de wildcard proibido.",
            dataRevisao: "2026-12-10",
            responsavel: "Teste",
            prazoReavaliacao: "2027-01-01",
            condicaoReavaliacao: "Proibido.",
          },
          {
            package: "xlsx",
            advisoryId: "",
            severity: "high",
            justificativa: "Tentativa de ignorar pacote sem GHSA.",
            dataRevisao: "2026-12-10",
            responsavel: "Teste",
            prazoReavaliacao: "2027-01-01",
            condicaoReavaliacao: "Proibido.",
          },
        ],
      },
      "2026-12-10",
    );

    expect(erros).toHaveLength(2);
  });
});
