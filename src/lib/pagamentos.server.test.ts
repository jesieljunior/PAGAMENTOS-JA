/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

import {
  AsaasError,
  buscarTransferenciaConfirmadaNoAsaas,
  validarAmbienteCredencialAsaas,
  type TransferenciaAsaas,
} from "./asaas.server.ts";
import {
  enviarPix,
  reconciliarPagamentoPix,
  validarTransicaoPagamento,
} from "./pagamentos.server.ts";

function criarPagamentoFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "pag_001",
    valor: 350.0,
    status: "pendente",
    tentativas: 0,
    txid_parceiro: null,
    parceiro_transferencia_id: null,
    criado_em: "2026-12-09T10:00:00.000Z",
    fechamento_id: "fech_001",
    chave_idempotencia: "idem-pag-001",
    fechamentos: {
      escala_id: "esc_001",
      escalas: {
        freelancers: { nome: "Ana Silva", chave_pix: "ana@pix.test" },
        equipes: {
          evento_id: "ev_001",
          eventos: { nome: "Festival Sul", empresa_id: "emp_001" },
        },
      },
    },
    ...overrides,
  };
}

function criarMockSupabasePair(opcoes: {
  pagamento: any;
  rpcHandlers?: Record<string, (args: any) => any>;
}) {
  const userRpcCalls: Array<{ fn: string; args: any }> = [];
  const adminRpcCalls: Array<{ fn: string; args: any }> = [];
  const adminUpdates: Array<{ table: string; data: any }> = [];

  const createRpc = (bucket: Array<{ fn: string; args: any }>) =>
    vi.fn(async (fn: string, args: any) => {
      bucket.push({ fn, args });
      if (opcoes.rpcHandlers?.[fn]) {
        return await opcoes.rpcHandlers[fn](args);
      }
      if (fn === "empresa_fiscal_validada") return { data: true, error: null };
      if (fn === "iniciar_processamento_pagamento_pix") {
        return {
          data: {
            ok: true,
            reserva_id: "res_1",
            valor: opcoes.pagamento.valor,
            valor_centavos: 35000,
          },
          error: null,
        };
      }
      if (fn === "efetivar_pagamento_pix_db") return { data: { ok: true }, error: null };
      if (fn === "marcar_pagamento_reconciliacao_pendente")
        return { data: { ok: true, status: "reconciliacao_pendente" }, error: null };
      if (fn === "liberar_reserva_pagamento_pix")
        return {
          data: { ok: true, status: args._status_final, reservas_liberadas: 1 },
          error: null,
        };
      if (fn === "reverter_transferencia_pagamento_pix") return { data: { ok: true }, error: null };
      return { data: { ok: true }, error: null };
    });

  const makeFrom = (updatesBucket?: Array<{ table: string; data: any }>) =>
    vi.fn((table: string) => {
      const builder: any = {
        select: () => builder,
        update: (data: any) => {
          updatesBucket?.push({ table, data });
          return builder;
        },
        eq: () => builder,
        in: () => builder,
        maybeSingle: async () => ({ data: opcoes.pagamento, error: null }),
        then: (resolve: any, reject: any) =>
          Promise.resolve({ data: null, error: null }).then(resolve, reject),
      };
      return builder;
    });

  return {
    supabaseUser: { rpc: createRpc(userRpcCalls), from: makeFrom() },
    supabaseAdmin: { rpc: createRpc(adminRpcCalls), from: makeFrom(adminUpdates) },
    userRpcCalls,
    adminRpcCalls,
    adminUpdates,
  };
}

describe("Pagamentos Pix & Reconciliação Documentada Asaas (Etapas 2, 3, 4 e 5)", () => {
  describe("Etapa 2.1: buscarTransferenciaConfirmadaNoAsaas (ID direto + paginação completa + validação estrita)", () => {
    it("consulta GET /transfers/{id} diretamente quando transferenciaId está persistido", async () => {
      const obterPorId = vi.fn().mockResolvedValue({
        id: "tr_123",
        status: "DONE",
        value: 350,
        externalReference: "pag_001",
        pixAddressKey: "ana@pix.test",
      } satisfies TransferenciaAsaas);
      const listarPaginado = vi.fn();

      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
          transferenciaId: "tr_123",
        },
        { obterTransferenciaAsaas: obterPorId, listarTransferenciasAsaasPaginado: listarPaginado },
      );

      expect(obterPorId).toHaveBeenCalledWith("tr_123");
      expect(listarPaginado).not.toHaveBeenCalled();
      expect(res.status).toBe("encontrada");
      if (res.status === "encontrada") {
        expect(res.valorCentavos).toBe(35000);
      }
    });

    it("Cenário 12: rejeita transferência com externalReference de outro pagamento (mesmo com mesmo valor)", async () => {
      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
          transferenciaId: "tr_outro",
        },
        {
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_outro",
            status: "DONE",
            value: 350,
            externalReference: "pag_OUTRO_999",
          }),
        },
      );

      expect(res.status).toBe("ambigua");
      if (res.status === "ambigua") {
        expect(res.motivo).toMatch(/Referência externa divergente/i);
      }
    });

    it("Cenário 13: rejeita transferência encontrada com valor divergente", async () => {
      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
        },
        {
          listarTransferenciasAsaasPaginado: vi.fn().mockResolvedValue({
            data: [
              {
                id: "tr_val_err",
                status: "DONE",
                value: 349.99,
                externalReference: "pag_001",
                pixAddressKey: "ana@pix.test",
              },
            ],
            hasMore: false,
          }),
        },
      );

      expect(res.status).toBe("ambigua");
      if (res.status === "ambigua") {
        expect(res.motivo).toMatch(/diverge do pagamento/i);
      }
    });

    it("rejeita transferência cujo destinatário Pix diverge do colaborador", async () => {
      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
        },
        {
          listarTransferenciasAsaasPaginado: vi.fn().mockResolvedValue({
            data: [
              {
                id: "tr_dest_err",
                status: "DONE",
                value: 350,
                externalReference: "pag_001",
                pixAddressKey: "invasor@pix.test",
              },
            ],
            hasMore: false,
          }),
        },
      );

      expect(res.status).toBe("ambigua");
      if (res.status === "ambigua") {
        expect(res.motivo).toMatch(/Destinatário Pix/i);
      }
    });

    it("Cenário 14 e 16: percorre TODAS as páginas e só retorna inexistente quando hasMore=false sem correspondência", async () => {
      const listarPaginado = vi
        .fn()
        .mockResolvedValueOnce({
          data: [{ id: "tr_a", status: "DONE", value: 350, externalReference: "pag_999" }],
          hasMore: true,
        })
        .mockResolvedValueOnce({
          data: [{ id: "tr_b", status: "DONE", value: 350, externalReference: "pag_888" }],
          hasMore: false,
        });

      const res = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          chavePixEsperada: "ana@pix.test",
        },
        { listarTransferenciasAsaasPaginado: listarPaginado },
      );

      expect(listarPaginado).toHaveBeenCalledTimes(2);
      expect(res).toEqual({
        status: "inexistente",
        consultaCompleta: true,
        paginasVerificadas: 2,
      });
    });

    it("Cenário 15: retorna incompleta quando paginação excede teto ou falha na rede", async () => {
      const resTeto = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
          maxPaginas: 2,
        },
        {
          listarTransferenciasAsaasPaginado: vi.fn().mockResolvedValue({
            data: [{ id: "tr_x", status: "DONE", value: 10, externalReference: "outro" }],
            hasMore: true,
          }),
        },
      );
      expect(resTeto.status).toBe("incompleta");
      expect(resTeto.consultaCompleta).toBe(false);

      const resRede = await buscarTransferenciaConfirmadaNoAsaas(
        {
          pagamentoId: "pag_001",
          valorEsperadoCentavos: 35000,
        },
        {
          listarTransferenciasAsaasPaginado: vi
            .fn()
            .mockRejectedValue(new AsaasError("Timeout", 504)),
        },
      );
      expect(resRede.status).toBe("incompleta");
      expect(resRede.consultaCompleta).toBe(false);
    });
  });

  describe("ACH-11 & Etapas 1, 3, 5: Orquestração enviarPix com reserva e service_role", () => {
    it("libera reserva e marca 'falhou' via service_role em rejeição confirmada 4xx antes do envio", async () => {
      const { supabaseUser, supabaseAdmin, userRpcCalls, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
      });

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix: vi
            .fn()
            .mockRejectedValue(new AsaasError("Chave Pix inválida no DICT.", 400)),
        }),
      ).rejects.toThrow(/Chave Pix inválida/);

      expect(userRpcCalls.some((c) => c.fn === "iniciar_processamento_pagamento_pix")).toBe(true);
      // Liberação de reserva executada via service_role (supabaseAdmin), nunca pelo user client
      expect(adminRpcCalls).toContainEqual({
        fn: "liberar_reserva_pagamento_pix",
        args: {
          _pagamento_id: "pag_001",
          _status_final: "falhou",
          _motivo: "Chave Pix inválida no DICT.",
        },
      });
      expect(adminRpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
        false,
      );
    });

    it("Cenário 11: em timeout/5xx marca reconciliacao_pendente via service_role mantendo reserva ativa", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
      });

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix: vi.fn().mockRejectedValue(new AsaasError("Gateway Timeout", 504)),
        }),
      ).rejects.toThrow(/Gateway Timeout/);

      expect(adminRpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
        true,
      );
      expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
    });

    it("persiste txid imediatamente após POST /transfers e preserva em reconciliacao_pendente se efetivação falhar", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls, adminUpdates } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture(),
        rpcHandlers: {
          efetivar_pagamento_pix_db: () => ({
            data: null,
            error: { message: "connection lost during commit" },
          }),
        },
      });

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
          transferirPix: vi.fn().mockResolvedValue({
            id: "tr_asaas_777",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          } satisfies TransferenciaAsaas),
        }),
      ).rejects.toThrow(/connection lost/);

      expect(
        adminUpdates.some(
          (u) => u.table === "pagamentos" && u.data?.txid_parceiro === "tr_asaas_777",
        ),
      ).toBe(true);
      const recCall = adminRpcCalls.find((c) => c.fn === "marcar_pagamento_reconciliacao_pendente");
      expect(recCall?.args._txid).toBe("tr_asaas_777");
    });

    it("em retentativa, reutiliza transferência encontrada sem disparar segundo Pix e passa valor em centavos", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "pendente", tentativas: 1 }),
      });

      const transferirPix = vi.fn();
      const buscarTransferenciaConfirmada = vi.fn().mockResolvedValue({
        status: "encontrada",
        consultaCompleta: true,
        valorCentavos: 35000,
        transferencia: {
          id: "tr_ja_criada",
          status: "DONE",
          value: 350,
          externalReference: "pag_001",
        },
      });

      const res = await enviarPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        exigirRecursoPlano: vi.fn().mockResolvedValue(undefined),
        buscarTransferenciaConfirmada,
        transferirPix,
      });

      expect(transferirPix).not.toHaveBeenCalled();
      expect(res).toEqual({ ok: true, txid: "tr_ja_criada", status: "executado", taxa: 0 });
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "efetivar_pagamento_pix_db" &&
            c.args._txid === "tr_ja_criada" &&
            c.args._valor_confirmado_centavos === 35000,
        ),
      ).toBe(true);
    });

    it("rejeita valor com mais de 2 casas decimais antes de qualquer reserva ou chamada ao Asaas (Etapa 5)", async () => {
      const { supabaseUser, supabaseAdmin, userRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ valor: 350.999 }),
      });
      const transferirPix = vi.fn();

      await expect(
        enviarPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          transferirPix,
        }),
      ).rejects.toThrow(/padrão seguro em centavos/i);

      expect(userRpcCalls).toHaveLength(0);
      expect(transferirPix).not.toHaveBeenCalled();
    });
  });

  describe("reconciliarPagamentoPix (Etapa 2.3)", () => {
    it("Cenário 15: mantém reconciliacao_pendente (e reserva ativa) se consulta for incompleta ou ambígua", async () => {
      for (const busca of [
        {
          status: "incompleta" as const,
          consultaCompleta: false as const,
          motivo: "Timeout pag 2",
        },
        {
          status: "ambigua" as const,
          consultaCompleta: true,
          candidatas: [],
          motivo: "Valor divergente",
        },
      ]) {
        const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
          pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
        });

        const res = await reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
          supabaseAdmin,
          buscarTransferenciaConfirmada: vi.fn().mockResolvedValue(busca),
        });

        expect(res.status).toBe("reconciliacao_pendente");
        expect(adminRpcCalls.some((c) => c.fn === "liberar_reserva_pagamento_pix")).toBe(false);
        expect(adminRpcCalls.some((c) => c.fn === "marcar_pagamento_reconciliacao_pendente")).toBe(
          true,
        );
      }
    });

    it("Cenário 16: libera reserva para pendente SOMENTE após consulta completa confirmar ausência", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });

      const res = await reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "inexistente",
          consultaCompleta: true,
          paginasVerificadas: 3,
        }),
      });

      expect(res.status).toBe("pendente");
      expect(
        adminRpcCalls.some(
          (c) => c.fn === "liberar_reserva_pagamento_pix" && c.args._status_final === "pendente",
        ),
      ).toBe(true);
    });

    it("consolida como executado via service_role quando Asaas confirma DONE com valor exato", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });

      const res = await reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_done_1",
            status: "DONE",
            value: 350,
            externalReference: "pag_001",
          },
        }),
      });

      expect(res.status).toBe("executado");
      expect(res.txid).toBe("tr_done_1");
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "efetivar_pagamento_pix_db" &&
            c.args._status_final === "executado" &&
            c.args._valor_confirmado_centavos === 35000,
        ),
      ).toBe(true);
    });

    it("estorna via service_role quando Asaas confirma REVERSED", async () => {
      const { supabaseUser, supabaseAdmin, adminRpcCalls } = criarMockSupabasePair({
        pagamento: criarPagamentoFixture({ status: "reconciliacao_pendente" }),
      });

      const res = await reconciliarPagamentoPix(supabaseUser, "pag_001", "emp_001", {
        supabaseAdmin,
        buscarTransferenciaConfirmada: vi.fn().mockResolvedValue({
          status: "encontrada",
          consultaCompleta: true,
          valorCentavos: 35000,
          transferencia: {
            id: "tr_rev_1",
            status: "REVERSED",
            value: 350,
            externalReference: "pag_001",
            failReason: "Conta encerrada",
          },
        }),
      });

      expect(res.status).toBe("estornado");
      expect(
        adminRpcCalls.some(
          (c) =>
            c.fn === "reverter_transferencia_pagamento_pix" && c.args._status_final === "estornado",
        ),
      ).toBe(true);
    });
  });

  describe("QA-045..QA-050 & QA-032: Máquina de estados e ambiente Asaas", () => {
    it("bloqueia regressões e exige txid para status executado", () => {
      expect(validarTransicaoPagamento("executado", "pendente")).not.toBeNull();
      expect(validarTransicaoPagamento("executado", "processando")).not.toBeNull();
      expect(validarTransicaoPagamento("executado", "falhou")).not.toBeNull();
      expect(validarTransicaoPagamento("executado", "estornado")).toBeNull();
      expect(
        validarTransicaoPagamento("estornado", "executado", { txidConfirmado: "tr_1" }),
      ).not.toBeNull();
      expect(validarTransicaoPagamento("pendente", "executado")).not.toBeNull();
      expect(
        validarTransicaoPagamento("reconciliacao_pendente", "executado", {
          txidConfirmado: "tr_1",
        }),
      ).toBeNull();
    });

    it("bloqueia chave sandbox configurada em ambiente de produção", () => {
      expect(() =>
        validarAmbienteCredencialAsaas("$aact_hmlg_chave_sandbox", "producao", "production"),
      ).toThrow(/sandbox.*produção/i);
      expect(() =>
        validarAmbienteCredencialAsaas("sandbox_key_123", "production", "production"),
      ).toThrow(/sandbox.*produção/i);
      expect(() =>
        validarAmbienteCredencialAsaas("$aact_prod_chave_real", "producao", "production"),
      ).not.toThrow();
    });
  });
});
