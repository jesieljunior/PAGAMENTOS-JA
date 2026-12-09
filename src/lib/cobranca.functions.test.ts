/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

import type { CobrancaOficialAsaas, PaginaCobrancasAsaas } from "./asaas.server.ts";
import {
  executarConfirmacaoFaturaPlano,
  validarCobrancaAsaasParaFatura,
} from "./cobranca.functions.ts";

const EMPRESA_A = "11111111-1111-4111-8111-111111111111";
const USER_ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_MASTER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const FATURA_ID = "50000000-0000-4000-8000-000000000001";

function criarFaturaFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: FATURA_ID,
    empresa_id: EMPRESA_A,
    assinatura_id: "71000000-0000-4000-8000-000000000001",
    plano_id: "70000000-0000-4000-8000-000000000001",
    total: 499.0,
    status: "pendente",
    provedor: "asaas",
    referencia_provedor: "pay_saas_001",
    ...overrides,
  };
}

function criarMockAdmin(
  opcoes: {
    fatura?: any;
    rpcHandlers?: Record<string, (args: any) => any>;
  } = {},
) {
  const rpcCalls: Array<{ fn: string; args: any }> = [];
  const fatura = opcoes.fatura === undefined ? criarFaturaFixture() : opcoes.fatura;

  const rpc = vi.fn(async (fn: string, args: any) => {
    rpcCalls.push({ fn, args });
    if (opcoes.rpcHandlers?.[fn]) {
      return await opcoes.rpcHandlers[fn](args);
    }
    if (fn === "registrar_divergencia_financeira") {
      return { data: { ok: true, inconsistencia_id: "inc_fat_1" }, error: null };
    }
    if (fn === "liquidar_fatura_plataforma_asaas") {
      return { data: { ok: true, ja_paga: false, tipo_liquidacao: "asaas" }, error: null };
    }
    if (fn === "conciliar_fatura_plataforma_manual") {
      return {
        data: {
          ok: true,
          ja_paga: false,
          tipo_liquidacao: "manual",
          ator_id: args._ator_id,
          justificativa: args._justificativa,
        },
        error: null,
      };
    }
    return { data: { ok: true }, error: null };
  });

  const from = vi.fn(() => {
    const builder: any = {
      select: () => builder,
      eq: () => builder,
      maybeSingle: async () => ({ data: fatura, error: null }),
    };
    return builder;
  });

  return { supabaseAdmin: { rpc, from }, rpcCalls };
}

function criarContextoOrg() {
  return {
    userId: USER_ORG,
    supabase: {},
    contexto: {
      organizationContext: { empresaId: EMPRESA_A },
      platformContext: null,
      empresaId: EMPRESA_A,
      papeisPlataforma: [],
    },
  };
}

function criarContextoAdminMaster() {
  return {
    userId: USER_MASTER,
    supabase: {},
    contexto: {
      organizationContext: null,
      platformContext: { papeis: ["admin_master"] },
      empresaId: null,
      papeisPlataforma: ["admin_master"],
    },
  };
}

describe("Parte 2 (P1): Endurecimento da confirmação de faturas SaaS", () => {
  it("1. liquida via liquidar_fatura_plataforma_asaas (4 args) quando cobrança está paga com ID, externalReference e valor exatos", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin();
    const obterCobrancaAsaas = vi.fn().mockResolvedValue({
      id: "pay_saas_001",
      status: "RECEIVED",
      value: 499.0,
      externalReference: FATURA_ID,
    } satisfies CobrancaOficialAsaas);

    const res = await executarConfirmacaoFaturaPlano(
      {
        data: { faturaId: FATURA_ID, metodo: "pix" },
        context: criarContextoOrg(),
      },
      { supabaseAdmin, obterCobrancaAsaas },
    );

    expect(res).toEqual({ ok: true, status: "pago", modo: "asaas" });
    expect(obterCobrancaAsaas).toHaveBeenCalledWith("pay_saas_001");
    expect(rpcCalls).toContainEqual({
      fn: "liquidar_fatura_plataforma_asaas",
      args: {
        _fatura_id: FATURA_ID,
        _parceiro_id: "pay_saas_001",
        _valor: 499,
        _referencia_externa: FATURA_ID,
      },
    });
  });

  it("2. bloqueia e registra divergência quando ID remoto retornado pelo Asaas diverge do consultado", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin();

    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: { faturaId: FATURA_ID, metodo: "pix" },
          context: criarContextoOrg(),
        },
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockResolvedValue({
            id: "pay_OUTRO_ID",
            status: "RECEIVED",
            value: 499.0,
            externalReference: FATURA_ID,
          } satisfies CobrancaOficialAsaas),
        },
      ),
    ).rejects.toThrow(/diverge do consultado/i);

    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
    expect(
      rpcCalls.some(
        (c) =>
          c.fn === "registrar_divergencia_financeira" &&
          c.args._tipo_inconsistencia === "fatura_plataforma_id_divergente",
      ),
    ).toBe(true);
  });

  it("3. bloqueia e registra divergência quando externalReference está ausente ou vazia", async () => {
    for (const refInvalida of [undefined, null, "", "   "]) {
      const { supabaseAdmin, rpcCalls } = criarMockAdmin();

      await expect(
        executarConfirmacaoFaturaPlano(
          {
            data: { faturaId: FATURA_ID, metodo: "pix" },
            context: criarContextoOrg(),
          },
          {
            supabaseAdmin,
            obterCobrancaAsaas: vi.fn().mockResolvedValue({
              id: "pay_saas_001",
              status: "CONFIRMED",
              value: 499.0,
              ...(refInvalida !== undefined ? { externalReference: refInvalida } : {}),
            } satisfies CobrancaOficialAsaas),
          },
        ),
      ).rejects.toThrow(/sem externalReference obrigatória/i);

      expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
      expect(
        rpcCalls.some(
          (c) =>
            c.fn === "registrar_divergencia_financeira" &&
            c.args._tipo_inconsistencia === "fatura_plataforma_referencia_ausente",
        ),
      ).toBe(true);
    }
  });

  it("4. bloqueia e registra divergência quando externalReference pertence a outra fatura", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin();

    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: { faturaId: FATURA_ID, metodo: "cartao" },
          context: criarContextoOrg(),
        },
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockResolvedValue({
            id: "pay_saas_001",
            status: "RECEIVED",
            value: 499.0,
            externalReference: "99999999-9999-4999-8999-999999999999",
          } satisfies CobrancaOficialAsaas),
        },
      ),
    ).rejects.toThrow(/diverge da fatura/i);

    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
    expect(
      rpcCalls.some(
        (c) =>
          c.fn === "registrar_divergencia_financeira" &&
          c.args._tipo_inconsistencia === "fatura_plataforma_referencia_divergente",
      ),
    ).toBe(true);
  });

  it("5. bloqueia e registra divergência quando valor oficial diverge do total da fatura", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin();

    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: { faturaId: FATURA_ID, metodo: "pix" },
          context: criarContextoOrg(),
        },
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockResolvedValue({
            id: "pay_saas_001",
            status: "RECEIVED",
            value: 498.99,
            externalReference: FATURA_ID,
          } satisfies CobrancaOficialAsaas),
        },
      ),
    ).rejects.toThrow(/diverge do total da fatura/i);

    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
    expect(
      rpcCalls.some(
        (c) =>
          c.fn === "registrar_divergencia_financeira" &&
          c.args._tipo_inconsistencia === "fatura_plataforma_valor_divergente",
      ),
    ).toBe(true);
  });

  it("6. bloqueia cobrança com precisão monetária inválida (>2 casas decimais, ex: 499.005)", async () => {
    const valid = validarCobrancaAsaasParaFatura(
      {
        id: "pay_saas_001",
        status: "RECEIVED",
        value: 499.005,
        externalReference: FATURA_ID,
      },
      { faturaId: FATURA_ID, totalEsperadoCentavos: 49900, cobrancaIdEsperado: "pay_saas_001" },
    );
    expect(valid.ok).toBe(false);
    if (!valid.ok) {
      expect(valid.tipo).toBe("valor_precisao_invalida");
    }

    const { supabaseAdmin, rpcCalls } = criarMockAdmin();
    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: { faturaId: FATURA_ID, metodo: "pix" },
          context: criarContextoOrg(),
        },
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockResolvedValue({
            id: "pay_saas_001",
            status: "RECEIVED",
            value: 499.005,
            externalReference: FATURA_ID,
          }),
        },
      ),
    ).rejects.toThrow(/precisão monetária inválida/i);

    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
    expect(
      rpcCalls.some(
        (c) =>
          c.fn === "registrar_divergencia_financeira" &&
          c.args._tipo_inconsistencia === "fatura_plataforma_valor_precisao_invalida",
      ),
    ).toBe(true);
  });

  it("7. bloqueia liquidação quando status oficial no Asaas não é pago (ex: PENDING / OVERDUE)", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin();

    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: { faturaId: FATURA_ID, metodo: "pix" },
          context: criarContextoOrg(),
        },
        {
          supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockResolvedValue({
            id: "pay_saas_001",
            status: "PENDING",
            value: 499.0,
            externalReference: FATURA_ID,
          }),
        },
      ),
    ).rejects.toThrow(/ainda não confirmado pelo Asaas/i);

    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
  });

  it("8. bloqueia para revisão manual quando busca por referência retorna múltiplas cobranças candidatas (ambiguidade)", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin({
      fatura: criarFaturaFixture({ referencia_provedor: null }),
    });

    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: { faturaId: FATURA_ID, metodo: "pix" },
          context: criarContextoOrg(),
        },
        {
          supabaseAdmin,
          buscarCobrancaPorReferencia: vi.fn().mockResolvedValue({
            hasMore: false,
            totalCount: 2,
            data: [
              { id: "pay_cand_1", status: "RECEIVED", value: 499, externalReference: FATURA_ID },
              { id: "pay_cand_2", status: "RECEIVED", value: 499, externalReference: FATURA_ID },
            ],
          } satisfies PaginaCobrancasAsaas),
        },
      ),
    ).rejects.toThrow(/Múltiplas cobranças/i);

    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
    expect(
      rpcCalls.some(
        (c) =>
          c.fn === "registrar_divergencia_financeira" &&
          c.args._tipo_inconsistencia === "fatura_plataforma_cobrancas_ambiguas",
      ),
    ).toBe(true);
  });

  it("9. bloqueia sem liquidar em falha de rede ou busca incompleta (hasMore: true)", async () => {
    // 9a: falha de rede em obterCobrancaAsaas não cai em fallback silencioso
    const mockRede = criarMockAdmin();
    const buscarRefNaoChamada = vi.fn();
    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: { faturaId: FATURA_ID, metodo: "pix" },
          context: criarContextoOrg(),
        },
        {
          supabaseAdmin: mockRede.supabaseAdmin,
          obterCobrancaAsaas: vi.fn().mockRejectedValue(new Error("Gateway Timeout 504")),
          buscarCobrancaPorReferencia: buscarRefNaoChamada,
        },
      ),
    ).rejects.toThrow(/Não foi possível validar o pagamento com o Asaas/i);

    expect(buscarRefNaoChamada).not.toHaveBeenCalled();
    expect(mockRede.rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);

    // 9b: busca por referência com hasMore=true é rejeitada como incompleta
    const mockIncomp = criarMockAdmin({
      fatura: criarFaturaFixture({ referencia_provedor: null }),
    });
    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: { faturaId: FATURA_ID, metodo: "pix" },
          context: criarContextoOrg(),
        },
        {
          supabaseAdmin: mockIncomp.supabaseAdmin,
          buscarCobrancaPorReferencia: vi.fn().mockResolvedValue({
            hasMore: true,
            totalCount: 15,
            data: [
              { id: "pay_cand_1", status: "RECEIVED", value: 499, externalReference: FATURA_ID },
            ],
          }),
        },
      ),
    ).rejects.toThrow(/incompleta/i);

    expect(mockIncomp.rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(
      false,
    );
    expect(
      mockIncomp.rpcCalls.some(
        (c) =>
          c.fn === "registrar_divergencia_financeira" &&
          c.args._tipo_inconsistencia === "fatura_plataforma_consulta_incompleta",
      ),
    ).toBe(true);
  });

  it("10. conciliação manual autorizada por administrador da plataforma (admin_master) usa RPC dedicada conciliar_fatura_plataforma_manual com ator e justificativa", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin();
    const obterCobrancaAsaas = vi.fn();

    const res = await executarConfirmacaoFaturaPlano(
      {
        data: {
          faturaId: FATURA_ID,
          metodo: "pix",
          conciliacaoManual: true,
          justificativa: "Comprovante bancário TED validado pelo financeiro da plataforma #9912.",
        },
        context: criarContextoAdminMaster(),
      },
      { supabaseAdmin, obterCobrancaAsaas },
    );

    expect(res).toEqual({ ok: true, status: "pago", modo: "manual" });
    expect(obterCobrancaAsaas).not.toHaveBeenCalled();
    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
    expect(rpcCalls).toContainEqual({
      fn: "conciliar_fatura_plataforma_manual",
      args: {
        _fatura_id: FATURA_ID,
        _ator_id: USER_MASTER,
        _justificativa: "Comprovante bancário TED validado pelo financeiro da plataforma #9912.",
        _valor: 499,
        _metodo: "pix",
      },
    });
  });

  it("11. tentativa de conciliação manual por usuário comum ou admin de organização é bloqueada imediatamente", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin();

    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: {
            faturaId: FATURA_ID,
            metodo: "pix",
            conciliacaoManual: true,
            justificativa: "Tentativa indevida pela agência",
          },
          context: criarContextoOrg(),
        },
        { supabaseAdmin },
      ),
    ).rejects.toThrow(/Acesso negado.*exclusiva de administrador da plataforma/i);

    expect(rpcCalls).toHaveLength(0);
  });

  it("12. admin_master SEM flag conciliacaoManual usa caminho Asaas (nunca conciliação manual involuntária)", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin();
    const obterCobrancaAsaas = vi.fn().mockResolvedValue({
      id: "pay_saas_001",
      status: "RECEIVED",
      value: 499.0,
      externalReference: FATURA_ID,
    } satisfies CobrancaOficialAsaas);

    const res = await executarConfirmacaoFaturaPlano(
      {
        data: { faturaId: FATURA_ID, metodo: "pix" },
        context: criarContextoAdminMaster(),
      },
      { supabaseAdmin, obterCobrancaAsaas },
    );

    expect(res).toEqual({ ok: true, status: "pago", modo: "asaas" });
    expect(obterCobrancaAsaas).toHaveBeenCalledWith("pay_saas_001");
    expect(rpcCalls.some((c) => c.fn === "conciliar_fatura_plataforma_manual")).toBe(false);
    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(true);
  });

  it("13. admin_master com conciliacaoManual: false usa caminho Asaas e bloqueia se cobrança ainda estiver PENDING (sem fallback manual)", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin();
    const obterCobrancaAsaas = vi.fn().mockResolvedValue({
      id: "pay_saas_001",
      status: "PENDING",
      value: 499.0,
      externalReference: FATURA_ID,
    } satisfies CobrancaOficialAsaas);

    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: {
            faturaId: FATURA_ID,
            metodo: "pix",
            conciliacaoManual: false,
          },
          context: criarContextoAdminMaster(),
        },
        { supabaseAdmin, obterCobrancaAsaas },
      ),
    ).rejects.toThrow(/ainda não confirmado pelo Asaas/i);

    expect(rpcCalls.some((c) => c.fn === "conciliar_fatura_plataforma_manual")).toBe(false);
    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
  });

  it("14. admin_master com conciliacaoManual: true exige justificativa real (bloqueia ausente, vazia, espaços, <5 e >500 caracteres)", async () => {
    const casosInvalidos: Array<{ justificativa?: string; erroEsperado: RegExp }> = [
      { erroEsperado: /Justificativa obrigatória/i },
      { justificativa: "", erroEsperado: /Justificativa obrigatória/i },
      { justificativa: "        ", erroEsperado: /Justificativa obrigatória/i },
      { justificativa: " ok ", erroEsperado: /Justificativa obrigatória/i },
      { justificativa: "x".repeat(501), erroEsperado: /no máximo 500 caracteres/i },
    ];

    for (const caso of casosInvalidos) {
      const { supabaseAdmin, rpcCalls } = criarMockAdmin();
      const payload: {
        faturaId: string;
        metodo: "pix";
        conciliacaoManual: boolean;
        justificativa?: string;
      } = {
        faturaId: FATURA_ID,
        metodo: "pix",
        conciliacaoManual: true,
      };
      if (caso.justificativa !== undefined) {
        payload.justificativa = caso.justificativa;
      }

      await expect(
        executarConfirmacaoFaturaPlano(
          { data: payload, context: criarContextoAdminMaster() },
          { supabaseAdmin },
        ),
      ).rejects.toThrow(caso.erroEsperado);

      expect(rpcCalls).toHaveLength(0);
    }
  });

  it("15. falha na RPC conciliar_fatura_plataforma_manual propaga erro sem liquidar nem acionar fallback Asaas", async () => {
    const { supabaseAdmin, rpcCalls } = criarMockAdmin({
      rpcHandlers: {
        conciliar_fatura_plataforma_manual: () => ({
          data: { ok: false, motivo: "valor_divergente", erro: "Valor diverge do total." },
          error: null,
        }),
      },
    });
    const obterCobrancaAsaas = vi.fn();

    await expect(
      executarConfirmacaoFaturaPlano(
        {
          data: {
            faturaId: FATURA_ID,
            metodo: "pix",
            conciliacaoManual: true,
            justificativa: "  Comprovante bancário #7744 validado pelo master  ",
          },
          context: criarContextoAdminMaster(),
        },
        { supabaseAdmin, obterCobrancaAsaas },
      ),
    ).rejects.toThrow(/Valor diverge do total/i);

    expect(obterCobrancaAsaas).not.toHaveBeenCalled();
    expect(rpcCalls.some((c) => c.fn === "liquidar_fatura_plataforma_asaas")).toBe(false);
    expect(rpcCalls).toContainEqual({
      fn: "conciliar_fatura_plataforma_manual",
      args: {
        _fatura_id: FATURA_ID,
        _ator_id: USER_MASTER,
        _justificativa: "Comprovante bancário #7744 validado pelo master",
        _valor: 499,
        _metodo: "pix",
      },
    });
  });
});
