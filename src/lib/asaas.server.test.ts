import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ASAAS_API_URL_PRODUCAO,
  ASAAS_API_URL_SANDBOX,
  AsaasError,
  obterCobrancaAsaas,
  obterTransferenciaAsaas,
  resolverAmbienteAsaasConfigurado,
  resolverBaseUrlAsaas,
  transferirPix,
  validarAmbienteCredencialAsaas,
} from "./asaas.server";

const CHAVE_SANDBOX_HMLG = "$aact_hmlg_000MzkwODA2MWY2OGM3MWRlMDU2NWM3MzJlNzZmNGZhZGY6OjAwMDAw";
const CHAVE_SANDBOX_SIMPLES = "sandbox_api_key_homologacao_12345";
const CHAVE_PRODUCAO = "$aact_prod_000MzkwODA2MWY2OGM3MWRlMDU2NWM3MzJlNzZmNGZhZGY6OjAwMDAw";

describe("P0: Isolamento estrito entre Asaas Sandbox e Produção (fail-closed, independente de NODE_ENV)", () => {
  const envOriginal = { ...process.env };

  beforeEach(() => {
    delete process.env["ASAAS_API_KEY"];
    delete process.env["ASAAS_AMBIENTE"];
    delete process.env["ASAAS_ENVIRONMENT"];
    delete process.env["NODE_ENV"];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in envOriginal)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, envOriginal);
  });

  describe("Matriz obrigatória de combinações Ambiente × Credencial", () => {
    it("1. Sandbox + Chave Sandbox → permitido e roteado exclusivamente para API Sandbox", () => {
      expect(validarAmbienteCredencialAsaas(CHAVE_SANDBOX_HMLG, "sandbox")).toBe("sandbox");
      expect(validarAmbienteCredencialAsaas(CHAVE_SANDBOX_SIMPLES, "sandbox")).toBe("sandbox");

      expect(
        resolverBaseUrlAsaas({
          ASAAS_AMBIENTE: "sandbox",
          ASAAS_API_KEY: CHAVE_SANDBOX_HMLG,
          NODE_ENV: "development",
        }),
      ).toBe(ASAAS_API_URL_SANDBOX);
    });

    it("2. Sandbox + Chave Produção → bloqueado em qualquer NODE_ENV", () => {
      for (const nodeEnv of ["development", "test", "staging", "production", undefined]) {
        expect(() =>
          validarAmbienteCredencialAsaas(CHAVE_PRODUCAO, "sandbox", nodeEnv),
        ).toThrowError(AsaasError);

        expect(() =>
          resolverBaseUrlAsaas({
            ASAAS_AMBIENTE: "sandbox",
            ASAAS_API_KEY: CHAVE_PRODUCAO,
            NODE_ENV: nodeEnv,
          }),
        ).toThrow(/produção.*sandbox/i);
      }
    });

    it("3. Produção + Chave Produção → permitido e roteado exclusivamente para API Produção", () => {
      for (const amb of ["producao", "production", "prod"]) {
        expect(validarAmbienteCredencialAsaas(CHAVE_PRODUCAO, amb)).toBe("producao");
        expect(
          resolverBaseUrlAsaas({
            ASAAS_AMBIENTE: amb,
            ASAAS_API_KEY: CHAVE_PRODUCAO,
          }),
        ).toBe(ASAAS_API_URL_PRODUCAO);
      }
    });

    it("4. Produção + Chave Sandbox → bloqueado em qualquer NODE_ENV", () => {
      for (const nodeEnv of ["development", "test", "staging", "production", undefined]) {
        expect(() =>
          validarAmbienteCredencialAsaas(CHAVE_SANDBOX_HMLG, "producao", nodeEnv),
        ).toThrow(/sandbox.*produção/i);
        expect(() =>
          validarAmbienteCredencialAsaas(CHAVE_SANDBOX_SIMPLES, "production", nodeEnv),
        ).toThrow(/sandbox.*produção/i);
      }
    });

    it("5. Ambiente ausente + Chave Produção → bloqueado (sem inferência silenciosa para produção)", () => {
      expect(() => validarAmbienteCredencialAsaas(CHAVE_PRODUCAO, "")).toThrow(/não configurado/i);
      expect(() => validarAmbienteCredencialAsaas(CHAVE_PRODUCAO, undefined)).toThrow(
        /não configurado/i,
      );
      expect(() =>
        resolverBaseUrlAsaas({
          ASAAS_API_KEY: CHAVE_PRODUCAO,
          NODE_ENV: "development",
        }),
      ).toThrow(/não configurado/i);
    });

    it("6. Ambiente ausente + Chave Sandbox → bloqueado (política explícita fail-closed, sem inferência silenciosa)", () => {
      expect(() => validarAmbienteCredencialAsaas(CHAVE_SANDBOX_HMLG, "")).toThrow(
        /não configurado/i,
      );
      expect(() =>
        resolverBaseUrlAsaas({
          ASAAS_API_KEY: CHAVE_SANDBOX_HMLG,
          NODE_ENV: "development",
        }),
      ).toThrow(/não configurado/i);
    });

    it("7. NODE_ENV=development + ASAAS_AMBIENTE=sandbox + Chave Produção → bloqueado", () => {
      expect(() =>
        resolverBaseUrlAsaas({
          NODE_ENV: "development",
          ASAAS_AMBIENTE: "sandbox",
          ASAAS_API_KEY: CHAVE_PRODUCAO,
        }),
      ).toThrow(/produção.*sandbox/i);
    });

    it("8. NODE_ENV=staging + ASAAS_AMBIENTE=sandbox + Chave Produção → bloqueado", () => {
      expect(() =>
        resolverBaseUrlAsaas({
          NODE_ENV: "staging",
          ASAAS_AMBIENTE: "sandbox",
          ASAAS_API_KEY: CHAVE_PRODUCAO,
        }),
      ).toThrow(/produção.*sandbox/i);
    });

    it("9. Produção + Chave inválida/malformada/placeholder → bloqueado", () => {
      for (const chaveInvalida of [
        "",
        "   ",
        "curta",
        "your-asaas-api-key",
        "chave_generica_sem_prefixo_oficial",
        "$aact_prod_sandbox_hibrida_invalida",
      ]) {
        expect(() => validarAmbienteCredencialAsaas(chaveInvalida, "producao")).toThrowError(
          AsaasError,
        );
      }
    });

    it("10. Sandbox + Chave inválida/malformada/placeholder/híbrida → bloqueado", () => {
      for (const chaveInvalida of [
        "",
        "your-sandbox-key",
        "chave_sem_identificador_de_ambiente",
        "$aact_prod_sandbox_hibrida_invalida",
      ]) {
        expect(() => validarAmbienteCredencialAsaas(chaveInvalida, "sandbox")).toThrowError(
          AsaasError,
        );
      }
    });
  });

  describe("Suporte seguro a ASAAS_ENVIRONMENT e ASAAS_AMBIENTE", () => {
    it("aceita ASAAS_ENVIRONMENT isoladamente ou concordando com ASAAS_AMBIENTE", () => {
      expect(resolverAmbienteAsaasConfigurado({ ASAAS_ENVIRONMENT: "sandbox" })).toBe("sandbox");
      expect(resolverAmbienteAsaasConfigurado({ ASAAS_ENVIRONMENT: "production" })).toBe(
        "producao",
      );
      expect(
        resolverAmbienteAsaasConfigurado({
          ASAAS_ENVIRONMENT: "production",
          ASAAS_AMBIENTE: "producao",
        }),
      ).toBe("producao");
    });

    it("bloqueia conflito entre ASAAS_ENVIRONMENT e ASAAS_AMBIENTE", () => {
      expect(() =>
        resolverAmbienteAsaasConfigurado({
          ASAAS_ENVIRONMENT: "sandbox",
          ASAAS_AMBIENTE: "producao",
        }),
      ).toThrow(/conflitante/i);

      expect(() =>
        resolverBaseUrlAsaas({
          ASAAS_ENVIRONMENT: "producao",
          ASAAS_AMBIENTE: "sandbox",
          ASAAS_API_KEY: CHAVE_PRODUCAO,
        }),
      ).toThrow(/conflitante/i);
    });

    it("bloqueia valores inválidos ou ambíguos de ambiente", () => {
      for (const invalido of ["staging", "homologacao", "dev", "teste"]) {
        expect(() => resolverAmbienteAsaasConfigurado({ ASAAS_AMBIENTE: invalido })).toThrow(
          /inválido/i,
        );
        expect(() => resolverAmbienteAsaasConfigurado({ ASAAS_ENVIRONMENT: invalido })).toThrow(
          /inválido/i,
        );
      }
    });
  });

  describe("Garantia de zero chamadas HTTP externas quando bloqueado e URL correta quando permitido", () => {
    it("não dispara nenhuma requisição HTTP quando Sandbox recebe chave de Produção (NODE_ENV=development ou staging)", async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      for (const nodeEnv of ["development", "staging"]) {
        process.env["NODE_ENV"] = nodeEnv;
        process.env["ASAAS_AMBIENTE"] = "sandbox";
        process.env["ASAAS_API_KEY"] = CHAVE_PRODUCAO;

        await expect(obterTransferenciaAsaas("tr_test_1")).rejects.toMatchObject({
          name: "AsaasError",
          status: 500,
        });
        await expect(
          transferirPix({
            valorCentavos: 1000,
            chavePix: "12345678901",
            descricao: "Teste bloqueio",
            referenciaExterna: "pag_001",
          }),
        ).rejects.toMatchObject({
          name: "AsaasError",
          status: 500,
        });
        await expect(obterCobrancaAsaas("pay_test_1")).rejects.toMatchObject({
          name: "AsaasError",
          status: 500,
        });
      }

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("não dispara nenhuma requisição HTTP quando o ambiente está ausente (mesmo com chave de produção)", async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      process.env["NODE_ENV"] = "development";
      process.env["ASAAS_API_KEY"] = CHAVE_PRODUCAO;

      await expect(obterTransferenciaAsaas("tr_test_2")).rejects.toMatchObject({
        name: "AsaasError",
        status: 500,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("roteia corretamente para api-sandbox.asaas.com em Sandbox e api.asaas.com em Produção", async () => {
      const fetchSpy = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ id: "tr_ok_1", status: "PENDING", value: 50 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );
      vi.stubGlobal("fetch", fetchSpy);

      process.env["ASAAS_AMBIENTE"] = "sandbox";
      process.env["ASAAS_API_KEY"] = CHAVE_SANDBOX_HMLG;
      await obterTransferenciaAsaas("tr_ok_1");
      expect(fetchSpy).toHaveBeenLastCalledWith(
        `${ASAAS_API_URL_SANDBOX}/transfers/tr_ok_1`,
        expect.objectContaining({ method: "GET" }),
      );

      process.env["ASAAS_AMBIENTE"] = "producao";
      process.env["ASAAS_API_KEY"] = CHAVE_PRODUCAO;
      await obterTransferenciaAsaas("tr_ok_2");
      expect(fetchSpy).toHaveBeenLastCalledWith(
        `${ASAAS_API_URL_PRODUCAO}/transfers/tr_ok_2`,
        expect.objectContaining({ method: "GET" }),
      );
    });
  });
});
