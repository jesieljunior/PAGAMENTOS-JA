/**
 * Suíte REAL de integração PostgreSQL (via PGlite — engine PostgreSQL real em processo).
 * Executa as migrations SQL reais do repositório diretamente do disco e valida:
 * - ACL real (REVOKE/GRANT para anon, authenticated, service_role)
 * - RLS real multi-tenant entre duas empresas distintas (Empresa A vs Empresa B)
 * - Reserva atômica de saldo por agência entre pagamentos distintos concorrentes
 * - Unificação contábil entre webhook TRANSFER_DONE e fluxo síncrono de Pix
 * - Triggers de máquina de estados e proteção contra regressões
 * - Diagnóstico não destrutivo de duplicidades históricas (Etapa 6)
 */

import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { processarWebhookAsaasRequest } from "./webhook-asaas.server";

const EMPRESA_A = "11111111-1111-4111-8111-111111111111";
const EMPRESA_B = "22222222-2222-4222-8222-222222222222";

const USER_FIN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // Empresa A com financeiro.gerenciar
const USER_OPS_A = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // Empresa A SEM financeiro.gerenciar
const USER_FIN_B = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"; // Empresa B com financeiro.gerenciar
const USER_MASTER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"; // Administrador master da plataforma

const COBRANCA_A1 = "10000000-0000-4000-8000-000000000001";
const COBRANCA_A2 = "10000000-0000-4000-8000-000000000002";
const COBRANCA_A3 = "10000000-0000-4000-8000-000000000003";
const COBRANCA_B1 = "20000000-0000-4000-8000-000000000001";

const PAG_A1 = "30000000-0000-4000-8000-000000000001";
const PAG_A2 = "30000000-0000-4000-8000-000000000002";
const PAG_A3 = "30000000-0000-4000-8000-000000000003";
const PAG_A4 = "30000000-0000-4000-8000-000000000004";
const PAG_A5 = "30000000-0000-4000-8000-000000000005";
const PAG_A6 = "30000000-0000-4000-8000-000000000006";
const PAG_A7 = "30000000-0000-4000-8000-000000000007";
const PAG_A8 = "30000000-0000-4000-8000-000000000008";
const PAG_A9 = "30000000-0000-4000-8000-000000000009";
const PAG_A10 = "30000000-0000-4000-8000-000000000010";
const PAG_A11 = "30000000-0000-4000-8000-000000000011";
const PAG_A12 = "30000000-0000-4000-8000-000000000012";
const PAG_A13 = "30000000-0000-4000-8000-000000000013";
const PAG_A14 = "30000000-0000-4000-8000-000000000014";
const PAG_A15 = "30000000-0000-4000-8000-000000000015";
const PAG_A16 = "30000000-0000-4000-8000-000000000016";
const PAG_B1 = "40000000-0000-4000-8000-000000000001";

const FATURA_A1 = "50000000-0000-4000-8000-000000000001";
const FATURA_A2 = "50000000-0000-4000-8000-000000000002";
const FATURA_B1 = "60000000-0000-4000-8000-000000000001";

async function criarBancoPostgresReal(): Promise<PGlite> {
  const db = new PGlite();

  // 1. Harness fiel do ambiente Supabase (roles, schema auth e tabelas base)
  await db.exec(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
      END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
    LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;

    CREATE OR REPLACE FUNCTION auth.role() RETURNS text
    LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.role', true), '');
    $$;

    CREATE TYPE public.status_pagamento AS ENUM ('pendente', 'agendado', 'executado', 'falhou', 'processando', 'aguardando_aprovacao', 'estornado');
    CREATE TYPE public.status_cobranca AS ENUM ('rascunho', 'aguardando_pagamento', 'pago', 'vencido', 'cancelado');
    CREATE TYPE public.tipo_movimento AS ENUM ('credito', 'debito');
    CREATE TYPE public.status_taxa AS ENUM ('pendente', 'cobrada', 'isenta');

    CREATE TABLE public.empresas (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      nome text NOT NULL
    );

    CREATE TABLE public.usuarios (
      id uuid PRIMARY KEY,
      empresa_id uuid REFERENCES public.empresas(id),
      ativo boolean NOT NULL DEFAULT true,
      capacidades text[] NOT NULL DEFAULT ARRAY[]::text[],
      papeis text[] NOT NULL DEFAULT ARRAY[]::text[],
      eh_plataforma boolean NOT NULL DEFAULT false
    );

    CREATE TABLE public.planos (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      nome text NOT NULL
    );

    CREATE TABLE public.assinaturas (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      empresa_id uuid NOT NULL REFERENCES public.empresas(id),
      plano_id uuid NOT NULL REFERENCES public.planos(id),
      status text NOT NULL DEFAULT 'pendente',
      atualizado_em timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.faturas_plataforma (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      empresa_id uuid NOT NULL REFERENCES public.empresas(id),
      assinatura_id uuid REFERENCES public.assinaturas(id),
      plano_id uuid REFERENCES public.planos(id),
      total numeric(12,2) NOT NULL,
      status text NOT NULL DEFAULT 'pendente',
      provedor text,
      referencia_provedor text,
      pago_em timestamptz,
      atualizado_em timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.cobrancas (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      empresa_id uuid NOT NULL REFERENCES public.empresas(id),
      descricao text NOT NULL DEFAULT '',
      valor numeric(12,2) NOT NULL CHECK (valor > 0),
      status public.status_cobranca NOT NULL DEFAULT 'aguardando_pagamento',
      parceiro_cobranca_id text,
      pago_em timestamptz,
      criado_em timestamptz NOT NULL DEFAULT now(),
      atualizado_em timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.fechamentos (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      empresa_id uuid NOT NULL REFERENCES public.empresas(id)
    );

    CREATE TABLE public.pagamentos (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      fechamento_id uuid NOT NULL REFERENCES public.fechamentos(id),
      valor numeric(12,2) NOT NULL,
      status public.status_pagamento NOT NULL DEFAULT 'pendente',
      txid_parceiro text,
      parceiro_transferencia_id text,
      chave_idempotencia text NOT NULL DEFAULT gen_random_uuid()::text,
      chave_pix_destino text,
      executado_em timestamptz,
      erro text,
      criado_em timestamptz NOT NULL DEFAULT now(),
      atualizado_em timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.fundings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      empresa_id uuid NOT NULL REFERENCES public.empresas(id),
      cobranca_id uuid REFERENCES public.cobrancas(id),
      valor_total numeric(12,2) NOT NULL,
      valor_disponivel numeric(12,2) NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'pending',
      referencia_parceiro text,
      atualizado_em timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.taxas_plataforma (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      empresa_id uuid NOT NULL REFERENCES public.empresas(id),
      cobranca_id uuid REFERENCES public.cobrancas(id),
      valor numeric(12,2) NOT NULL DEFAULT 0,
      status public.status_taxa NOT NULL DEFAULT 'pendente'
    );

    CREATE TABLE public.movimentos_saldo (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      empresa_id uuid NOT NULL REFERENCES public.empresas(id),
      tipo public.tipo_movimento NOT NULL,
      valor numeric(12,2) NOT NULL CHECK (valor > 0),
      descricao text NOT NULL DEFAULT '',
      cobranca_id uuid REFERENCES public.cobrancas(id),
      pagamento_id uuid REFERENCES public.pagamentos(id),
      taxa_id uuid REFERENCES public.taxas_plataforma(id),
      criado_em timestamptz NOT NULL DEFAULT now()
    );

    CREATE UNIQUE INDEX idx_movimentos_pagamento_debito
      ON public.movimentos_saldo (pagamento_id) WHERE (tipo = 'debito');
    CREATE UNIQUE INDEX idx_movimentos_pagamento_credito
      ON public.movimentos_saldo (pagamento_id) WHERE (tipo = 'credito');

    CREATE TABLE public.webhook_eventos (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      chave_idempotencia text UNIQUE NOT NULL,
      evento text NOT NULL,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      status text NOT NULL DEFAULT 'processando',
      tentativas integer NOT NULL DEFAULT 1,
      erro text,
      atualizado_em timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.logs_auditoria (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      empresa_id uuid,
      ator_id uuid,
      ator_contexto text NOT NULL DEFAULT 'sistema',
      acao text NOT NULL,
      recurso_tipo text NOT NULL,
      recurso_id text NOT NULL,
      resultado text NOT NULL,
      detalhes jsonb NOT NULL DEFAULT '{}'::jsonb,
      criado_em timestamptz NOT NULL DEFAULT now()
    );

    -- Helpers de autorização equivalentes aos do projeto
    CREATE OR REPLACE FUNCTION public.empresa_atual() RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
      SELECT empresa_id FROM public.usuarios WHERE id = auth.uid() AND ativo = true;
    $$;

    CREATE OR REPLACE FUNCTION public.eh_equipe_plataforma() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
      SELECT COALESCE((SELECT eh_plataforma FROM public.usuarios WHERE id = auth.uid()), false);
    $$;

    CREATE OR REPLACE FUNCTION public.tem_papel_plataforma(_uid uuid, _papel text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
      SELECT COALESCE((SELECT eh_plataforma AND _papel = ANY(papeis) FROM public.usuarios WHERE id = _uid), false);
    $$;

    CREATE OR REPLACE FUNCTION public.tem_capacidade(_uid uuid, _cap text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
      SELECT COALESCE((SELECT _cap = ANY(capacidades) FROM public.usuarios WHERE id = _uid AND ativo = true), false);
    $$;

    CREATE OR REPLACE FUNCTION public.has_role(_uid uuid, _role text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
      SELECT COALESCE((SELECT _role = ANY(papeis) FROM public.usuarios WHERE id = _uid AND ativo = true), false);
    $$;

    CREATE OR REPLACE FUNCTION public.empresa_do_fechamento(_fechamento_id uuid) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
      SELECT empresa_id FROM public.fechamentos WHERE id = _fechamento_id;
    $$;

    CREATE OR REPLACE FUNCTION public.empresa_do_pagamento(_pagamento_id uuid) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
      SELECT public.empresa_do_fechamento(p.fechamento_id) FROM public.pagamentos p WHERE p.id = _pagamento_id;
    $$;

    -- Simula estado anterior permissivo (pre-20261209150000) para provar que a migration corretiva limpa tudo!
    ALTER TABLE public.movimentos_saldo ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.cobrancas ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.pagamentos ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.fundings ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.taxas_plataforma ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.faturas_plataforma ENABLE ROW LEVEL SECURITY;

    GRANT SELECT, INSERT, UPDATE, DELETE ON public.movimentos_saldo TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.cobrancas TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.pagamentos TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.fundings TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.taxas_plataforma TO authenticated;
    GRANT SELECT ON public.faturas_plataforma TO authenticated;

    CREATE POLICY "movimentos_financeiro_escrita" ON public.movimentos_saldo FOR ALL TO authenticated
      USING (empresa_id = public.empresa_atual() AND public.tem_capacidade(auth.uid(), 'financeiro.gerenciar'))
      WITH CHECK (empresa_id = public.empresa_atual() AND public.tem_capacidade(auth.uid(), 'financeiro.gerenciar'));
    CREATE POLICY "cobrancas_financeiro_escrita" ON public.cobrancas FOR ALL TO authenticated
      USING (empresa_id = public.empresa_atual() AND public.tem_capacidade(auth.uid(), 'financeiro.gerenciar'))
      WITH CHECK (empresa_id = public.empresa_atual() AND public.tem_capacidade(auth.uid(), 'financeiro.gerenciar'));
    CREATE POLICY "pagamentos_financeiro_escrita" ON public.pagamentos FOR ALL TO authenticated
      USING (public.empresa_do_fechamento(fechamento_id) = public.empresa_atual() AND public.tem_capacidade(auth.uid(), 'financeiro.gerenciar'))
      WITH CHECK (public.empresa_do_fechamento(fechamento_id) = public.empresa_atual() AND public.tem_capacidade(auth.uid(), 'financeiro.gerenciar'));
  `);

  // 2. Executa as migrations reais do repositório diretamente do disco
  const migrationsDir = path.resolve(process.cwd(), "supabase/migrations");
  const migSaas = fs.readFileSync(
    path.join(migrationsDir, "20261105130000_harden_saas_invoice_settlement.sql"),
    "utf8",
  );
  const migAch = fs.readFileSync(
    path.join(migrationsDir, "20261209120000_financial_hardening_ach01_ach11.sql"),
    "utf8",
  );
  const migCorretiva = fs.readFileSync(
    path.join(migrationsDir, "20261209150000_financial_rbac_reservations_and_reconciliation.sql"),
    "utf8",
  );
  const migRodadaFinal = fs.readFileSync(
    path.join(migrationsDir, "20261209180000_financial_identity_and_reconciliation_hardening.sql"),
    "utf8",
  );
  const migTentativasESaas = fs.readFileSync(
    path.join(migrationsDir, "20261209210000_pix_attempts_history_and_saas_identity_hardening.sql"),
    "utf8",
  );
  const migRetencaoEStatus = fs.readFileSync(
    path.join(migrationsDir, "20261209230000_financial_audit_retention_and_status_alignment.sql"),
    "utf8",
  );
  const migAlinhamentoOficialAsaas = fs.readFileSync(
    path.join(
      migrationsDir,
      "20261209235000_asaas_official_transfer_status_and_events_alignment.sql",
    ),
    "utf8",
  );

  await db.exec(migSaas);
  await db.exec(migAch);
  await db.exec(migCorretiva);
  await db.exec(migRodadaFinal);
  await db.exec(migTentativasESaas);
  await db.exec(migRetencaoEStatus);
  await db.exec(migAlinhamentoOficialAsaas);

  return db;
}

interface RpcPayload {
  ok?: boolean;
  motivo?: string;
  erro?: string;
  acao?: string;
  status_atual?: string;
  lease_token?: string;
  valor_credito_centavos?: number;
  ja_paga?: boolean;
  ja_executado?: boolean;
  regressao_ignorada?: boolean;
  credito_verificado?: boolean;
  debito_inserido?: boolean;
  debito_verificado?: boolean;
  reserva_preservada?: boolean;
  persistido?: boolean;
  idempotente?: boolean;
  numero_tentativa?: number;
  conflito_txid?: boolean;
  txid_preservado?: string;
  pronto_para_nova_tentativa?: boolean;
  tipo_liquidacao?: string;
  status?: string;
  status_oficial_asaas?: string;
  status_transferencia?: string;
  reservas_liberadas?: number;
  alertas_registrados?: number;
  estornado?: boolean;
}

interface TestRow {
  res: RpcPayload;
  saldo?: string | number;
  empresa_id?: string;
  id?: string;
  [key: string]: unknown;
}

function firstRow<T>(result: { rows: T[] }): T {
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error("Consulta retornou 0 linhas.");
  }
  return row;
}

async function execComoRole<T = TestRow>(
  db: PGlite,
  role: "anon" | "authenticated" | "service_role",
  uid: string | null,
  sql: string,
  params: unknown[] = [],
): Promise<{ rows: T[] }> {
  return db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('request.jwt.claim.role', $1, true)`, [role]);
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [uid ?? ""]);
    await tx.exec(`SET LOCAL ROLE ${role}`);
    return (await tx.query<T>(sql, params)) as { rows: T[] };
  });
}

describe("Integração Real PostgreSQL — ACL, RLS, Reservas, Concorrência e Consolidação", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await criarBancoPostgresReal();

    const planoId = "70000000-0000-4000-8000-000000000001";
    const assA = "71000000-0000-4000-8000-000000000001";
    const assB = "72000000-0000-4000-8000-000000000001";
    const fechA = "80000000-0000-4000-8000-000000000001";
    const fechB = "80000000-0000-4000-8000-000000000002";

    await db.exec(`
      INSERT INTO public.empresas (id, nome) VALUES
        ('${EMPRESA_A}', 'Agência Alfa'),
        ('${EMPRESA_B}', 'Agência Beta');

      INSERT INTO public.usuarios (id, empresa_id, ativo, capacidades, papeis, eh_plataforma) VALUES
        ('${USER_FIN_A}', '${EMPRESA_A}', true, ARRAY['financeiro.gerenciar'], ARRAY['admin'], false),
        ('${USER_OPS_A}', '${EMPRESA_A}', true, ARRAY['operacao.supervisionar'], ARRAY['operador'], false),
        ('${USER_FIN_B}', '${EMPRESA_B}', true, ARRAY['financeiro.gerenciar'], ARRAY['admin'], false),
        ('${USER_MASTER}', NULL, true, ARRAY[]::text[], ARRAY['admin_master'], true);

      INSERT INTO public.planos (id, nome) VALUES ('${planoId}', 'Pro');
      INSERT INTO public.assinaturas (id, empresa_id, plano_id, status) VALUES
        ('${assA}', '${EMPRESA_A}', '${planoId}', 'pendente'),
        ('${assB}', '${EMPRESA_B}', '${planoId}', 'pendente');

      INSERT INTO public.faturas_plataforma (id, empresa_id, assinatura_id, plano_id, total, status, referencia_provedor) VALUES
        ('${FATURA_A1}', '${EMPRESA_A}', '${assA}', '${planoId}', 499.00, 'pendente', 'pay_saas_a1'),
        ('${FATURA_A2}', '${EMPRESA_A}', '${assA}', '${planoId}', 299.00, 'pendente', 'pay_saas_a2'),
        ('${FATURA_B1}', '${EMPRESA_B}', '${assB}', '${planoId}', 499.00, 'pendente', 'pay_saas_b1');

      INSERT INTO public.cobrancas (id, empresa_id, descricao, valor, status, parceiro_cobranca_id) VALUES
        ('${COBRANCA_A1}', '${EMPRESA_A}', 'Aporte Alfa', 100.00, 'aguardando_pagamento', 'pay_cob_a1'),
        ('${COBRANCA_A2}', '${EMPRESA_A}', 'Aporte Alfa 2', 50.00, 'aguardando_pagamento', 'pay_cob_a2'),
        ('${COBRANCA_A3}', '${EMPRESA_A}', 'Aporte Alfa 3', 50.00, 'aguardando_pagamento', 'pay_cob_a3'),
        ('${COBRANCA_B1}', '${EMPRESA_B}', 'Aporte Beta', 200.00, 'aguardando_pagamento', 'pay_cob_b1');

      INSERT INTO public.fundings (empresa_id, cobranca_id, valor_total, status) VALUES
        ('${EMPRESA_A}', '${COBRANCA_A1}', 100.00, 'pending'),
        ('${EMPRESA_A}', '${COBRANCA_A2}', 50.00, 'pending'),
        ('${EMPRESA_A}', '${COBRANCA_A3}', 50.00, 'pending'),
        ('${EMPRESA_B}', '${COBRANCA_B1}', 200.00, 'pending');

      INSERT INTO public.fechamentos (id, empresa_id) VALUES
        ('${fechA}', '${EMPRESA_A}'),
        ('${fechB}', '${EMPRESA_B}');

      INSERT INTO public.pagamentos (id, fechamento_id, valor, status) VALUES
        ('${PAG_A1}', '${fechA}', 70.00, 'pendente'),
        ('${PAG_A2}', '${fechA}', 70.00, 'pendente'),
        ('${PAG_A3}', '${fechA}', 20.00, 'pendente'),
        ('${PAG_A4}', '${fechA}', 10.00, 'pendente'),
        ('${PAG_A5}', '${fechA}', 10.00, 'pendente'),
        ('${PAG_A6}', '${fechA}', 15.00, 'pendente'),
        ('${PAG_A7}', '${fechA}', 12.00, 'pendente'),
        ('${PAG_A8}', '${fechA}', 5.00, 'pendente'),
        ('${PAG_A9}', '${fechA}', 4.00, 'pendente'),
        ('${PAG_A10}', '${fechA}', 3.00, 'pendente'),
        ('${PAG_A11}', '${fechA}', 2.00, 'pendente'),
        ('${PAG_A12}', '${fechA}', 1.00, 'pendente'),
        ('${PAG_A13}', '${fechA}', 1.00, 'pendente'),
        ('${PAG_A14}', '${fechA}', 1.00, 'pendente'),
        ('${PAG_A15}', '${fechA}', 1.00, 'pendente'),
        ('${PAG_A16}', '${fechA}', 1.00, 'pendente'),
        ('${PAG_B1}', '${fechB}', 50.00, 'pendente');
    `);
  });

  it("Cenário 1: usuário anon é rejeitado em TODAS as RPCs financeiras (incluindo novas RPCs de tentativas e SaaS)", async () => {
    const chamadas = [
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a1', 100.00, '${COBRANCA_A1}')`,
      `SELECT public.liquidar_fatura_plataforma_asaas('${FATURA_A1}', 'pay_saas_a1', 499.00, '${FATURA_A1}')`,
      `SELECT public.conciliar_fatura_plataforma_manual('${FATURA_A1}', '${USER_MASTER}', 'justificativa teste', 499.00, 'pix')`,
      `SELECT public.iniciar_processamento_pagamento_pix('${PAG_A1}')`,
      `SELECT public.efetivar_pagamento_pix_db('${PAG_A1}', '${EMPRESA_A}', 'executado', 'tr_1', now(), null, 'k', 'd', 7000, 'DONE')`,
      `SELECT public.reverter_transferencia_pagamento_pix('${PAG_A1}', 'estornado', 'm', 'd', 'tr_1', '${PAG_A1}', 'REVERSED')`,
      `SELECT public.marcar_pagamento_reconciliacao_pendente('${PAG_A1}', 'm', null)`,
      `SELECT public.liberar_reserva_pagamento_pix('${PAG_A1}', 'falhou', 'm')`,
      `SELECT public.registrar_txid_pagamento_pix('${PAG_A1}', 'tr_1')`,
      `SELECT public.atualizar_status_tentativa_pagamento_pix('${PAG_A1}', 'tr_1', 'FAILED', 'erro')`,
      `SELECT public.rotacionar_tentativa_pagamento_pix('${PAG_A1}', 'tr_1', 'FAILED', '${PAG_A1}', 7000, 'erro')`,
      `SELECT public.registrar_divergencia_financeira('teste', 'pagamento', '${PAG_A1}', '{}'::jsonb, '${EMPRESA_A}', null)`,
      `SELECT public.monitorar_reservas_saldo_antigas(30)`,
      `SELECT public.adquirir_lease_webhook('k', 'EV', '{}'::jsonb, 300, 5, null)`,
      `SELECT public.concluir_lease_webhook('k', gen_random_uuid(), 'processado', null)`,
    ];

    for (const sql of chamadas) {
      await expect(execComoRole(db, "anon", null, sql)).rejects.toThrow(
        /permission denied|negado/i,
      );
    }
  });

  it("Cenário 2: usuário authenticated sem capacidade financeira é rejeitado ao iniciar Pix", async () => {
    await expect(
      execComoRole(
        db,
        "authenticated",
        USER_OPS_A,
        `SELECT public.iniciar_processamento_pagamento_pix($1)`,
        [PAG_A1],
      ),
    ).rejects.toThrow(/permissão de gestão financeira/i);
  });

  it("Cenário 3: usuário de outra empresa (Empresa B) é rejeitado ao tentar operar cobrança/pagamento da Empresa A", async () => {
    await expect(
      execComoRole(
        db,
        "authenticated",
        USER_FIN_B,
        `SELECT public.iniciar_processamento_pagamento_pix($1)`,
        [PAG_A1],
      ),
    ).rejects.toThrow(/sem vínculo ativo|não possui vínculo ativo/i);

    await expect(
      execComoRole(
        db,
        "authenticated",
        USER_FIN_B,
        `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a1', 100.00, '${COBRANCA_A1}')`,
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it("Cenários 4 e 6: usuário financeiro (authenticated + admin) é rejeitado ao chamar RPCs de liquidação, estorno, txid, rotação, conciliação manual ou monitoramento diretamente", async () => {
    const rpcsRestritas = [
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a1', 100.00, '${COBRANCA_A1}')`,
      `SELECT public.liquidar_fatura_plataforma_asaas('${FATURA_A1}', 'pay_saas_a1', 499.00, '${FATURA_A1}')`,
      `SELECT public.conciliar_fatura_plataforma_manual('${FATURA_A1}', '${USER_FIN_A}', 'forjado', 499.00, 'pix')`,
      `SELECT public.efetivar_pagamento_pix_db('${PAG_A1}', '${EMPRESA_A}', 'executado', 'tr_fake', now(), null, 'k', 'd', 7000, 'DONE')`,
      `SELECT public.reverter_transferencia_pagamento_pix('${PAG_A1}', 'estornado', 'forjado', 'estorno forjado', 'tr_fake', '${PAG_A1}', 'REVERSED')`,
      `SELECT public.marcar_pagamento_reconciliacao_pendente('${PAG_A1}', 'forjado', null)`,
      `SELECT public.liberar_reserva_pagamento_pix('${PAG_A1}', 'pendente', 'forjado')`,
      `SELECT public.registrar_txid_pagamento_pix('${PAG_A1}', 'tr_fake')`,
      `SELECT public.atualizar_status_tentativa_pagamento_pix('${PAG_A1}', 'tr_fake', 'FAILED', 'forjado')`,
      `SELECT public.rotacionar_tentativa_pagamento_pix('${PAG_A1}', 'tr_fake', 'FAILED', '${PAG_A1}', 7000, 'forjado')`,
      `SELECT public.registrar_divergencia_financeira('forjado', 'pagamento', '${PAG_A1}', '{}'::jsonb, '${EMPRESA_A}', null)`,
      `SELECT public.monitorar_reservas_saldo_antigas(30)`,
      `SELECT public.adquirir_lease_webhook('k', 'PAYMENT_RECEIVED', '{}'::jsonb, 300, 5, null)`,
    ];

    for (const sql of rpcsRestritas) {
      await expect(execComoRole(db, "authenticated", USER_FIN_A, sql)).rejects.toThrow(
        /permission denied/i,
      );
    }
  });

  it("Cenário 5: INSERT, UPDATE e DELETE diretos nas tabelas financeiras, reservas_saldo e tentativas_transferencia_pix são rejeitados para authenticated", async () => {
    const dmlsProibidos = [
      `INSERT INTO public.movimentos_saldo (empresa_id, tipo, valor, descricao) VALUES ('${EMPRESA_A}', 'credito', 9999.00, 'credito forjado')`,
      `UPDATE public.movimentos_saldo SET valor = 9999.00 WHERE empresa_id = '${EMPRESA_A}'`,
      `DELETE FROM public.movimentos_saldo WHERE empresa_id = '${EMPRESA_A}'`,
      `UPDATE public.cobrancas SET status = 'pago' WHERE id = '${COBRANCA_A1}'`,
      `UPDATE public.pagamentos SET status = 'executado', txid_parceiro = 'tr_fake' WHERE id = '${PAG_A1}'`,
      `UPDATE public.fundings SET status = 'available', valor_disponivel = 9999.00 WHERE empresa_id = '${EMPRESA_A}'`,
      `INSERT INTO public.taxas_plataforma (empresa_id, valor, status) VALUES ('${EMPRESA_A}', 0, 'isenta')`,
      `UPDATE public.faturas_plataforma SET status = 'pago' WHERE id = '${FATURA_A1}'`,
      `INSERT INTO public.reservas_saldo (empresa_id, pagamento_id, valor, valor_centavos) VALUES ('${EMPRESA_A}', '${PAG_A1}', 10.00, 1000)`,
      `INSERT INTO public.tentativas_transferencia_pix (pagamento_id, empresa_id, numero_tentativa, txid_parceiro, referencia_externa, valor_centavos, status_transferencia, ativa) VALUES ('${PAG_A1}', '${EMPRESA_A}', 99, 'tr_forjado_99', '${PAG_A1}', 7000, 'PENDING', true)`,
    ];

    for (const sql of dmlsProibidos) {
      await expect(execComoRole(db, "authenticated", USER_FIN_A, sql)).rejects.toThrow(
        /permission denied/i,
      );
    }
  });

  it("Cenários 9 e 19: service_role liquida cobrança com valor exato (rejeitando >2 casas ou divergência) e lease impede 20 webhooks duplicados", async () => {
    // Rejeita >2 casas decimais
    await expect(
      execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a1', 100.005, '${COBRANCA_A1}')`,
      ),
    ).rejects.toThrow(/mais de duas casas decimais/i);

    // Rejeita valor divergente sem creditar
    const div = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a1', 99.99, '${COBRANCA_A1}') AS res`,
    );
    expect(firstRow(div).res.ok).toBe(false);
    expect(firstRow(div).res.motivo).toBe("valor_divergente");

    // 20 aquisições concorrentes de lease para o mesmo evento
    const leases = await Promise.all(
      Array.from({ length: 20 }, () =>
        execComoRole(
          db,
          "service_role",
          null,
          `SELECT public.adquirir_lease_webhook('asaas-evt:evt_20_dup', 'PAYMENT_RECEIVED', '{}'::jsonb, 300, 5, 'evt_20_dup') AS res`,
        ),
      ),
    );
    const processadores = leases.filter((r) => firstRow(r).res.acao === "processar");
    const ignorados = leases.filter((r) => firstRow(r).res.acao === "em_processamento");
    expect(processadores).toHaveLength(1);
    expect(ignorados).toHaveLength(19);

    // Liquidação legítima de R$ 100,00 para Empresa A
    const liq = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a1', 100.00, '${COBRANCA_A1}') AS res`,
    );
    expect(firstRow(liq).res.ok).toBe(true);
    expect(firstRow(liq).res.valor_credito_centavos).toBe(10000);

    // Rechamada idempotente gera 0 créditos extras
    const liq2 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a1', 100.00, '${COBRANCA_A1}') AS res`,
    );
    expect(firstRow(liq2).res.ja_paga).toBe(true);
    expect(firstRow(liq2).res.credito_verificado).toBe(true);

    const movs = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE cobranca_id = $1 AND tipo = 'credito'`,
      [COBRANCA_A1],
    );
    expect(firstRow(movs).total).toBe(1);
  });

  it("Cenário 7: duas transferências distintas concorrentes (R$ 70 + R$ 70) com saldo R$ 100 aprovam SOMENTE 1 reserva", async () => {
    const [r1, r2] = await Promise.all([
      execComoRole(
        db,
        "authenticated",
        USER_FIN_A,
        `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
        [PAG_A1],
      ),
      execComoRole(
        db,
        "authenticated",
        USER_FIN_A,
        `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
        [PAG_A2],
      ),
    ]);

    const aprovados = [firstRow(r1).res, firstRow(r2).res].filter((x) => x.ok === true);
    const recusados = [firstRow(r1).res, firstRow(r2).res].filter((x) => x.ok === false);

    expect(aprovados).toHaveLength(1);
    expect(recusados).toHaveLength(1);
    expect(recusados[0]?.motivo).toBe("saldo_insuficiente");

    // Saldo disponível descontando a reserva ativa de R$ 70 deve ser R$ 30,00
    const saldoDisp = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.saldo_empresa($1)::numeric AS saldo`,
      [EMPRESA_A],
    );
    expect(Number(firstRow(saldoDisp).saldo)).toBe(30);
  });

  it("Cenário 10 e 13: corrida webhook TRANSFER_DONE vs consolidação síncrona gera 1 único débito e rejeita valor divergente", async () => {
    // Identifica qual dos dois (PAG_A1 ou PAG_A2) está em 'processando'
    const emProc = await db.query<{ id: string }>(
      `SELECT id FROM public.pagamentos WHERE id IN ($1, $2) AND status = 'processando'`,
      [PAG_A1, PAG_A2],
    );
    const pagAtivoId = firstRow(emProc).id;

    // Cenário 13: valor confirmado divergente (R$ 69,99 != R$ 70,00) é rejeitado
    const divRes = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_pix_70', now(), null, 'ana@pix', 'Pix Ana', 6999, 'DONE') AS res`,
      [pagAtivoId, EMPRESA_A],
    );
    expect(firstRow(divRes).res.ok).toBe(false);
    expect(firstRow(divRes).res.motivo).toBe("valor_divergente");

    // Webhook TRANSFER_DONE chega ANTES da consolidação síncrona
    const webhookDone = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, NULL, 'executado', 'tr_pix_70', now(), null, null, 'Pix confirmado via Asaas', 7000, 'DONE') AS res`,
      [pagAtivoId],
    );
    expect(firstRow(webhookDone).res.ok).toBe(true);
    expect(firstRow(webhookDone).res.debito_inserido).toBe(true);

    // Liquidação síncrona chega DEPOIS tentando gravar 'processando' — não regride nem duplica débito!
    const syncDepois = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_pix_70', null, null, 'ana@pix', 'Pix Ana', 7000, 'PENDING') AS res`,
      [pagAtivoId, EMPRESA_A],
    );
    expect(firstRow(syncDepois).res.ok).toBe(true);
    expect(firstRow(syncDepois).res.status).toBe("executado");
    expect(firstRow(syncDepois).res.debito_verificado).toBe(true);
    expect(firstRow(syncDepois).res.debito_inserido).toBe(false);

    const debitos = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1 AND tipo = 'debito'`,
      [pagAtivoId],
    );
    expect(firstRow(debitos).total).toBe(1);

    const reserva = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [pagAtivoId],
    );
    expect(firstRow(reserva).status).toBe("consolidada");
  });

  it("Cenários 11 e 16: reconciliacao_pendente mantém reserva ativa até liberação segura após ausência comprovada", async () => {
    // Reserva R$ 20,00 (PAG_A3) — saldo disponível cai de 30 -> 10
    const ini = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A3],
    );
    expect(firstRow(ini).res.ok).toBe(true);

    // Timeout → reconciliacao_pendente mantém reserva ATIVA
    const rec = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.marcar_pagamento_reconciliacao_pendente($1, 'Timeout Asaas', NULL) AS res`,
      [PAG_A3],
    );
    expect(firstRow(rec).res.ok).toBe(true);

    const saldoDuranteRec = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.saldo_empresa($1)::numeric AS saldo`,
      [EMPRESA_A],
    );
    expect(Number(firstRow(saldoDuranteRec).saldo)).toBe(10);

    // Bloqueia novo disparo enquanto em reconciliacao_pendente
    const retryBloqueado = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A3],
    );
    expect(firstRow(retryBloqueado).res.ok).toBe(false);
    expect(firstRow(retryBloqueado).res.erro).toMatch(/aguarda reconciliação/i);

    // Após consulta paginada completa confirmar ausência → libera reserva com segurança
    const lib = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liberar_reserva_pagamento_pix($1, 'pendente', 'Ausência confirmada') AS res`,
      [PAG_A3],
    );
    expect(firstRow(lib).res.ok).toBe(true);
    expect(firstRow(lib).res.reservas_liberadas).toBe(1);

    const saldoAposLib = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.saldo_empresa($1)::numeric AS saldo`,
      [EMPRESA_A],
    );
    expect(Number(firstRow(saldoAposLib).saldo)).toBe(30);
  });

  it("Cenário 17 e 18: estorno gera crédito único e triggers bloqueiam regressão de estados terminais", async () => {
    // Reserva e consolida PAG_A4 (R$ 10,00)
    await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1)`,
      [PAG_A4],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_pix_10', now(), null, 'k', 'Pix 10', 1000, 'DONE')`,
      [PAG_A4, EMPRESA_A],
    );

    // Trigger bloqueia regressão de executado -> pendente ou falhou
    await expect(
      db.query(`UPDATE public.pagamentos SET status = 'falhou' WHERE id = $1`, [PAG_A4]),
    ).rejects.toThrow(/Transição inválida/i);

    // Trigger bloqueia regressão de cobrança paga -> vencido (PAYMENT_OVERDUE atrasado)
    await expect(
      db.query(`UPDATE public.cobrancas SET status = 'vencido' WHERE id = $1`, [COBRANCA_A1]),
    ).rejects.toThrow(/Transição inválida de cobrança já paga/i);

    // Estorno via service_role com identidade oficial e status REVERSED gera exatamente 1 crédito (mesmo chamado 2x)
    const est1 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'estornado', 'Conta encerrada', 'Estorno Pix', 'tr_pix_10', $2::text, 'REVERSED') AS res`,
      [PAG_A4, PAG_A4],
    );
    expect(firstRow(est1).res.ok).toBe(true);
    expect(firstRow(est1).res.estornado).toBe(true);

    const est2 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'estornado', 'Conta encerrada', 'Estorno Pix', 'tr_pix_10', $2::text, 'REVERSED') AS res`,
      [PAG_A4, PAG_A4],
    );
    expect(firstRow(est2).res.ok).toBe(true);
    expect(firstRow(est2).res.estornado).toBe(false);

    const creditosEstorno = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1 AND tipo = 'credito'`,
      [PAG_A4],
    );
    expect(firstRow(creditosEstorno).total).toBe(1);

    // Trigger bloqueia saída de estornado -> executado
    await expect(
      db.query(`UPDATE public.pagamentos SET status = 'executado' WHERE id = $1`, [PAG_A4]),
    ).rejects.toThrow(/Transição inválida de pagamento estornado/i);
  });

  it("Cenário 8: 20 requisições simultâneas para o mesmo pagamento aprovam exatamente 1 trava/reserva", async () => {
    const resultados = await Promise.all(
      Array.from({ length: 20 }, () =>
        execComoRole(
          db,
          "authenticated",
          USER_FIN_A,
          `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
          [PAG_A5],
        ),
      ),
    );
    const aprovados = resultados.filter((r) => firstRow(r).res.ok === true);
    expect(aprovados).toHaveLength(1);

    const reservas = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.reservas_saldo WHERE pagamento_id = $1 AND status = 'ativa'`,
      [PAG_A5],
    );
    expect(firstRow(reservas).total).toBe(1);
  });

  it("Cenário 20: isolamento RLS estrito entre duas empresas reais (Empresa A vs Empresa B)", async () => {
    // Liquida cobrança da Empresa B via service_role para ela também ter dados em movimentos_saldo
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_b1', 200.00, '${COBRANCA_B1}')`,
    );

    const tabelas = [
      { nome: "movimentos_saldo", col: "empresa_id" },
      { nome: "cobrancas", col: "empresa_id" },
      { nome: "fundings", col: "empresa_id" },
      { nome: "faturas_plataforma", col: "empresa_id" },
      { nome: "reservas_saldo", col: "empresa_id" },
    ];

    for (const t of tabelas) {
      const resA = await execComoRole(
        db,
        "authenticated",
        USER_FIN_A,
        `SELECT ${t.col} FROM public.${t.nome}`,
      );
      expect(resA.rows.every((r) => r[t.col] === EMPRESA_A)).toBe(true);

      const resB = await execComoRole(
        db,
        "authenticated",
        USER_FIN_B,
        `SELECT ${t.col} FROM public.${t.nome}`,
      );
      expect(resB.rows.every((r) => r[t.col] === EMPRESA_B)).toBe(true);
    }

    // Empresa A não consegue ver pagamentos da Empresa B
    const pagsA = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT id FROM public.pagamentos WHERE id = $1`,
      [PAG_B1],
    );
    expect(pagsA.rows).toHaveLength(0);

    // Empresa A consultando saldo_empresa(EMPRESA_B) recebe 0 (sem vazamento cross-tenant)
    const vazamentoSaldo = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.saldo_empresa($1)::numeric AS saldo`,
      [EMPRESA_B],
    );
    expect(Number(firstRow(vazamentoSaldo).saldo)).toBe(0);
  });

  it("Etapa 6: diagnóstico de duplicidades históricas registra inconsistências sem apagar registros", async () => {
    // Banco limpo separado simulando duplicidade histórica ANTES da migration corretiva
    const dbHist = new PGlite();
    await dbHist.exec(`
      CREATE ROLE anon NOLOGIN;
      CREATE ROLE authenticated NOLOGIN;
      CREATE ROLE service_role NOLOGIN BYPASSRLS;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid; $$;
      CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text; $$;
      CREATE TYPE public.status_pagamento AS ENUM ('pendente','agendado','executado','falhou','processando','aguardando_aprovacao','estornado','reconciliacao_pendente');
      CREATE TYPE public.status_cobranca AS ENUM ('rascunho','aguardando_pagamento','pago','vencido','cancelado');
      CREATE TYPE public.tipo_movimento AS ENUM ('credito','debito');
      CREATE TYPE public.status_taxa AS ENUM ('pendente','cobrada','isenta');
      CREATE TABLE public.empresas (id uuid PRIMARY KEY);
      CREATE TABLE public.usuarios (id uuid PRIMARY KEY, empresa_id uuid, ativo boolean DEFAULT true);
      CREATE TABLE public.faturas_plataforma (id uuid PRIMARY KEY, empresa_id uuid, total numeric(12,2), status text);
      CREATE TABLE public.cobrancas (id uuid PRIMARY KEY, empresa_id uuid, descricao text, valor numeric(12,2), status public.status_cobranca, parceiro_cobranca_id text, pago_em timestamptz);
      CREATE TABLE public.fechamentos (id uuid PRIMARY KEY, empresa_id uuid);
      CREATE TABLE public.pagamentos (id uuid PRIMARY KEY, fechamento_id uuid, valor numeric(12,2), status public.status_pagamento, txid_parceiro text, parceiro_transferencia_id text, chave_idempotencia text, chave_pix_destino text, executado_em timestamptz, erro text, atualizado_em timestamptz);
      CREATE TABLE public.fundings (id uuid PRIMARY KEY, empresa_id uuid, cobranca_id uuid, valor_total numeric(12,2), valor_disponivel numeric(12,2), status text, referencia_parceiro text);
      CREATE TABLE public.taxas_plataforma (id uuid PRIMARY KEY, empresa_id uuid, cobranca_id uuid, valor numeric(12,2), status public.status_taxa);
      CREATE TABLE public.movimentos_saldo (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), empresa_id uuid, tipo public.tipo_movimento, valor numeric(12,2), descricao text, cobranca_id uuid, pagamento_id uuid, taxa_id uuid, criado_em timestamptz DEFAULT now());
      CREATE TABLE public.webhook_eventos (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), chave_idempotencia text UNIQUE, evento text, payload jsonb, status text, tentativas int, lease_token uuid, lease_expira_em timestamptz, evento_provedor_id text, erro text, atualizado_em timestamptz);
      CREATE TABLE public.logs_auditoria (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), empresa_id uuid, ator_id uuid, ator_contexto text, acao text, recurso_tipo text, recurso_id text, resultado text, detalhes jsonb);
      CREATE FUNCTION public.empresa_atual() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid; $$;
      CREATE FUNCTION public.eh_equipe_plataforma() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false; $$;
      CREATE FUNCTION public.tem_papel_plataforma(uuid, text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false; $$;
      CREATE FUNCTION public.tem_capacidade(uuid, text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false; $$;
      CREATE FUNCTION public.has_role(uuid, text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false; $$;
      CREATE FUNCTION public.empresa_do_fechamento(uuid) RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid; $$;
      CREATE FUNCTION public.empresa_do_pagamento(uuid) RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid; $$;
      CREATE FUNCTION public.adquirir_lease_webhook(text,text,jsonb,integer,integer,text) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb; $$;
      CREATE FUNCTION public.concluir_lease_webhook(text,uuid,text,text) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb; $$;
      CREATE FUNCTION public.liquidar_fatura_plataforma_asaas(uuid,text,numeric) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb; $$;

      -- Insere duplicidade histórica real em movimentos_saldo (2 créditos para mesma cobrança)
      INSERT INTO public.empresas VALUES ('${EMPRESA_A}');
      INSERT INTO public.cobrancas VALUES ('${COBRANCA_A1}', '${EMPRESA_A}', 'Dup', 50.00, 'pago', 'pay_dup', now());
      INSERT INTO public.movimentos_saldo (empresa_id, tipo, valor, descricao, cobranca_id) VALUES
        ('${EMPRESA_A}', 'credito', 50.00, 'Credito 1', '${COBRANCA_A1}'),
        ('${EMPRESA_A}', 'credito', 50.00, 'Credito 2 dup', '${COBRANCA_A1}');
    `);

    const migCorretiva = fs.readFileSync(
      path.resolve(
        process.cwd(),
        "supabase/migrations/20261209150000_financial_rbac_reservations_and_reconciliation.sql",
      ),
      "utf8",
    );
    await dbHist.exec(migCorretiva);

    // Nenhum registro histórico foi apagado!
    const movs = await dbHist.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE cobranca_id = $1`,
      [COBRANCA_A1],
    );
    expect(firstRow(movs).total).toBe(2);

    // Inconsistência foi registrada na tabela de auditoria
    const inc = await dbHist.query<{
      tipo_inconsistencia: string;
      quantidade_registros: number;
    }>(
      `SELECT tipo_inconsistencia, quantidade_registros FROM public.auditoria_inconsistencias_financeiras WHERE recurso_id = $1`,
      [COBRANCA_A1],
    );
    expect(inc.rows).toHaveLength(1);
    expect(firstRow(inc).tipo_inconsistencia).toBe("credito_duplicado_cobranca");
    expect(firstRow(inc).quantidade_registros).toBe(2);
  });

  it("Rodada Final P0 (Cenários 9, 10, 11, 13, 14 e 15): funding rejeita referência NULL/vazia/divergente e concorrência sync+webhook gera 1 único crédito", async () => {
    // Cenário 9: referência externa NULL -> rejeitada + auditoria persistente
    const resNull = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a2', 50.00, NULL) AS res`,
    );
    expect(firstRow(resNull).res.ok).toBe(false);
    expect(firstRow(resNull).res.motivo).toBe("referencia_ausente");

    // Cenário 10: referência externa vazia -> rejeitada
    const resEmpty = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a2', 50.00, '   ') AS res`,
    );
    expect(firstRow(resEmpty).res.ok).toBe(false);
    expect(firstRow(resEmpty).res.motivo).toBe("referencia_ausente");

    // Cenário 11: referência de outra cobrança -> rejeitada
    const resOutro = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a2', 50.00, $1) AS res`,
      [COBRANCA_A1],
    );
    expect(firstRow(resOutro).res.ok).toBe(false);
    expect(firstRow(resOutro).res.motivo).toBe("referencia_divergente");

    // 0 créditos inseridos até aqui para COBRANCA_A2 e auditoria persistente gravada
    const movAntes = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE cobranca_id = $1`,
      [COBRANCA_A2],
    );
    expect(firstRow(movAntes).total).toBe(0);

    const audDiv = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.auditoria_inconsistencias_financeiras WHERE recurso_id = $1 AND tipo_inconsistencia IN ('cobranca_referencia_ausente', 'cobranca_referencia_divergente')`,
      [COBRANCA_A2],
    );
    expect(firstRow(audDiv).total).toBe(2);

    // Cenários 14 e 15: 10 chamadas simultâneas (sync manual + webhook) com identidade exata -> exatamente 1 crédito
    const conc = await Promise.all(
      Array.from({ length: 10 }, () =>
        execComoRole(
          db,
          "service_role",
          null,
          `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a2', 50.00, $1) AS res`,
          [COBRANCA_A2],
        ),
      ),
    );
    expect(conc.every((r) => firstRow(r).res.ok === true)).toBe(true);

    const movDepois = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE cobranca_id = $1 AND tipo = 'credito'`,
      [COBRANCA_A2],
    );
    expect(firstRow(movDepois).total).toBe(1);
  });

  it("Rodada Final P1 (Cenários 16, 17, 18, 19 e 20): valor confirmado obrigatório em executado, reserva preservada em andamento, 20x concorrência e consolidação sem reserva", async () => {
    // Inicia reserva para PAG_A6 (R$ 15,00)
    const ini6 = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A6],
    );
    expect(firstRow(ini6).res.ok).toBe(true);

    // Registra txid confirmado via nova RPC registrar_txid_pagamento_pix
    const txRes = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a6_ok') AS res`,
      [PAG_A6],
    );
    expect(firstRow(txRes).res.ok).toBe(true);
    expect(firstRow(txRes).res.persistido).toBe(true);

    // Bloqueia associação de txid conflitante ao mesmo pagamento
    const txConflito = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a6_conflito') AS res`,
      [PAG_A6],
    );
    expect(firstRow(txConflito).res.ok).toBe(false);
    expect(firstRow(txConflito).res.motivo).toBe("txid_divergente");

    // Cenário 16: executado com _valor_confirmado_centavos = NULL ou 0 é REJEITADO
    for (const valInvalido of [null, 0, -100]) {
      const resInv = await execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_a6_ok', now(), null, 'k', 'Pix A6', $3, 'DONE') AS res`,
        [PAG_A6, EMPRESA_A, valInvalido],
      );
      expect(firstRow(resInv).res.ok).toBe(false);
      expect(firstRow(resInv).res.motivo).toBe("valor_confirmado_obrigatorio");
    }

    // Cenário 17: divergência de 1 centavo (1499 vs 1500) é REJEITADA sem gerar débito
    const res1c = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_a6_ok', now(), null, 'k', 'Pix A6', 1499, 'DONE') AS res`,
      [PAG_A6, EMPRESA_A],
    );
    expect(firstRow(res1c).res.ok).toBe(false);
    expect(firstRow(res1c).res.motivo).toBe("valor_divergente");

    // Cenário 18: status 'aguardando_aprovacao' ou 'processando' PRESERVA reserva ativa e NÃO debita antecipadamente
    const res2fa = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'aguardando_aprovacao', 'tr_a6_ok', null, '2FA', 'k', 'Pix A6', 1500, 'AWAITING_CRITICAL_ACTION_AUTHORIZATION') AS res`,
      [PAG_A6, EMPRESA_A],
    );
    expect(firstRow(res2fa).res.ok).toBe(true);
    expect(firstRow(res2fa).res.reserva_preservada).toBe(true);
    expect(firstRow(res2fa).res.debito_inserido).toBe(false);

    const reservaAtiva = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_A6],
    );
    expect(firstRow(reservaAtiva).status).toBe("ativa");

    const debAntes = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1 AND tipo = 'debito'`,
      [PAG_A6],
    );
    expect(firstRow(debAntes).total).toBe(0);

    // Cenário 19: 20 consolidações simultâneas 'executado' geram exatamente 1 débito e consolidam a reserva
    const concCons = await Promise.all(
      Array.from({ length: 20 }, () =>
        execComoRole(
          db,
          "service_role",
          null,
          `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_a6_ok', now(), null, 'k', 'Pix A6', 1500, 'DONE') AS res`,
          [PAG_A6, EMPRESA_A],
        ),
      ),
    );
    expect(concCons.every((r) => firstRow(r).res.ok === true)).toBe(true);

    const debDepois = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1 AND tipo = 'debito'`,
      [PAG_A6],
    );
    expect(firstRow(debDepois).total).toBe(1);

    const reservaCons = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_A6],
    );
    expect(firstRow(reservaCons).status).toBe("consolidada");

    // Cenário 20: pagamento SEM reserva prévia mas com transferência confirmada (PAG_A8, R$ 5,00) consolida débito e registra alerta
    const resSemRes = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_a8_sem_res', now(), null, 'k', 'Pix A8', 500, 'DONE') AS res`,
      [PAG_A8, EMPRESA_A],
    );
    expect(firstRow(resSemRes).res.ok).toBe(true);
    expect(firstRow(resSemRes).res.debito_inserido).toBe(true);

    const alertaSemRes = await db.query<{ tipo_inconsistencia: string }>(
      `SELECT tipo_inconsistencia FROM public.auditoria_inconsistencias_financeiras WHERE recurso_id = $1 AND tipo_inconsistencia = 'pagamento_consolidado_sem_reserva'`,
      [PAG_A8],
    );
    expect(alertaSemRes.rows).toHaveLength(1);
  });

  it("Rodada Final P1 (Cenários 7 e 8 no banco): estorno/falha exigem referência exata, txid compatível e status oficial Asaas sem confundir FAILED com estornado", async () => {
    // Reserva PAG_A7 (R$ 12,00) e vincula txid 'tr_a7'
    await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1)`,
      [PAG_A7],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a7')`,
      [PAG_A7],
    );

    // 1) FAILED não pode virar 'estornado'
    const resFailAsRev = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'estornado', 'Falha', 'Estorno', 'tr_a7', $2::text, 'FAILED') AS res`,
      [PAG_A7, PAG_A7],
    );
    expect(firstRow(resFailAsRev).res.ok).toBe(false);
    expect(firstRow(resFailAsRev).res.motivo).toBe("status_oficial_incompativel");

    // 2) REVERSED não pode virar 'falhou'
    const resRevAsFail = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'falhou', 'Estorno', 'Estorno', 'tr_a7', $2::text, 'REVERSED') AS res`,
      [PAG_A7, PAG_A7],
    );
    expect(firstRow(resRevAsFail).res.ok).toBe(false);
    expect(firstRow(resRevAsFail).res.motivo).toBe("status_oficial_incompativel");

    // 3) Referência externa divergente bloqueia e mantém reserva ATIVA
    const resRefDiv = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'falhou', 'Falha', 'Estorno', 'tr_a7', $2::text, 'FAILED') AS res`,
      [PAG_A7, PAG_A1],
    );
    expect(firstRow(resRefDiv).res.ok).toBe(false);
    expect(firstRow(resRefDiv).res.motivo).toBe("referencia_divergente");

    // 4) txid divergente bloqueia e mantém reserva ATIVA
    const resTxDiv = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'falhou', 'Falha', 'Estorno', 'tr_OUTRO', $2::text, 'FAILED') AS res`,
      [PAG_A7, PAG_A7],
    );
    expect(firstRow(resTxDiv).res.ok).toBe(false);
    expect(firstRow(resTxDiv).res.motivo).toBe("txid_divergente");

    const resAindaAtiva = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_A7],
    );
    expect(firstRow(resAindaAtiva).status).toBe("ativa");

    // 5) Com identidade + status FAILED corretos, libera reserva e marca 'falhou' sem gerar crédito indevido
    const resOkFail = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'falhou', 'Recusado pelo banco', 'Falha', 'tr_a7', $2::text, 'FAILED') AS res`,
      [PAG_A7, PAG_A7],
    );
    expect(firstRow(resOkFail).res.ok).toBe(true);
    expect(firstRow(resOkFail).res.status).toBe("falhou");
    expect(firstRow(resOkFail).res.reservas_liberadas).toBe(1);
    expect(firstRow(resOkFail).res.estornado).toBe(false);
  });

  it("Rodada Final P1 (Cenário 26 + revisao_manual + zero overloads legados): monitora reserva antiga sem liberar, trava loop de revisao_manual e prova ausência de assinaturas antigas", async () => {
    // 1) Lease webhook 'revisao_manual' bloqueia reprocessamento infinito
    const l1 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.adquirir_lease_webhook('asaas-evt:evt_revisao_1', 'TRANSFER_DONE', '{}'::jsonb, 300, 5, 'evt_revisao_1') AS res`,
    );
    const token = firstRow(l1).res.lease_token;
    expect(token).toBeTruthy();

    const concl = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.concluir_lease_webhook('asaas-evt:evt_revisao_1', $1::uuid, 'revisao_manual', 'Divergência de identidade') AS res`,
      [token],
    );
    expect(firstRow(concl).res.ok).toBe(true);
    expect(firstRow(concl).res.status).toBe("revisao_manual");

    const l2 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.adquirir_lease_webhook('asaas-evt:evt_revisao_1', 'TRANSFER_DONE', '{}'::jsonb, 300, 5, 'evt_revisao_1') AS res`,
    );
    expect(firstRow(l2).res.acao).toBe("ja_processado");
    expect(firstRow(l2).res.status_atual).toBe("revisao_manual");

    // 2) Reserva ativa antiga (PAG_A5 está com reserva ativa) retrodatada em 2 horas -> gera alerta SEM liberar
    await db.query(
      `UPDATE public.reservas_saldo SET criado_em = now() - interval '2 hours' WHERE pagamento_id = $1 AND status = 'ativa'`,
      [PAG_A5],
    );

    const mon = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.monitorar_reservas_saldo_antigas(30) AS res`,
    );
    expect(firstRow(mon).res.ok).toBe(true);
    expect(Number(firstRow(mon).res.alertas_registrados)).toBeGreaterThanOrEqual(1);
    expect(firstRow(mon).res.reservas_liberadas).toBe(0);

    const reservaPag5 = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_A5],
    );
    expect(firstRow(reservaPag5).status).toBe("ativa");

    const alertaReserva = await db.query<{ tipo_inconsistencia: string }>(
      `SELECT tipo_inconsistencia FROM public.auditoria_inconsistencias_financeiras WHERE recurso_id = $1 AND tipo_inconsistencia = 'reserva_saldo_prolongada'`,
      [PAG_A5],
    );
    expect(alertaReserva.rows).toHaveLength(1);

    // 3) Verifica em pg_proc que NÃO existem overloads legados (incluindo 3 args de liquidar_fatura_plataforma_asaas)
    const overloads = await db.query<{ proname: string; args: string }>(
      `SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'liquidar_cobranca_funding_asaas',
           'liquidar_fatura_plataforma_asaas',
           'conciliar_fatura_plataforma_manual',
           'efetivar_pagamento_pix_db',
           'reverter_transferencia_pagamento_pix',
           'rotacionar_tentativa_pagamento_pix'
         )`,
    );
    const byName = new Map<string, string[]>();
    for (const row of overloads.rows) {
      const list = byName.get(row.proname) ?? [];
      list.push(row.args);
      byName.set(row.proname, list);
    }
    expect(byName.get("liquidar_cobranca_funding_asaas")).toHaveLength(1);
    expect(byName.get("liquidar_fatura_plataforma_asaas")).toHaveLength(1);
    expect(byName.get("liquidar_fatura_plataforma_asaas")?.[0]).toContain(
      "_referencia_externa text",
    );
    expect(byName.get("conciliar_fatura_plataforma_manual")).toHaveLength(1);
    expect(byName.get("efetivar_pagamento_pix_db")).toHaveLength(1);
    expect(byName.get("efetivar_pagamento_pix_db")?.[0]).toContain("_status_oficial_asaas text");
    expect(byName.get("reverter_transferencia_pagamento_pix")).toHaveLength(1);
    expect(byName.get("rotacionar_tentativa_pagamento_pix")).toHaveLength(1);
  });

  it("Rodada Atual — Parte 2 (PostgreSQL): liquidar_fatura_plataforma_asaas (4 args) exige externalReference/valor exatos e conciliar_fatura_plataforma_manual exige admin_master", async () => {
    // 1) Rejeita referência NULL, vazia, divergente e valor divergente (0 alteração na fatura + auditoria)
    const resRefNull = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_fatura_plataforma_asaas($1::uuid, 'pay_saas_a1', 499.00, NULL) AS res`,
      [FATURA_A1],
    );
    expect(firstRow(resRefNull).res.ok).toBe(false);
    expect(firstRow(resRefNull).res.motivo).toBe("referencia_ausente");

    const resRefVazia = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_fatura_plataforma_asaas($1::uuid, 'pay_saas_a1', 499.00, '   ') AS res`,
      [FATURA_A1],
    );
    expect(firstRow(resRefVazia).res.ok).toBe(false);
    expect(firstRow(resRefVazia).res.motivo).toBe("referencia_ausente");

    const resRefDiv = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_fatura_plataforma_asaas($1::uuid, 'pay_saas_a1', 499.00, $2::text) AS res`,
      [FATURA_A1, FATURA_B1],
    );
    expect(firstRow(resRefDiv).res.ok).toBe(false);
    expect(firstRow(resRefDiv).res.motivo).toBe("referencia_divergente");

    const resValDiv = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_fatura_plataforma_asaas($1::uuid, 'pay_saas_a1', 498.99, $2::text) AS res`,
      [FATURA_A1, FATURA_A1],
    );
    expect(firstRow(resValDiv).res.ok).toBe(false);
    expect(firstRow(resValDiv).res.motivo).toBe("valor_divergente");

    const fatAindaPendente = await db.query<{ status: string }>(
      `SELECT status FROM public.faturas_plataforma WHERE id = $1`,
      [FATURA_A1],
    );
    expect(firstRow(fatAindaPendente).status).toBe("pendente");

    const audSaas = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.auditoria_inconsistencias_financeiras WHERE recurso_id = $1`,
      [FATURA_A1],
    );
    expect(firstRow(audSaas).total).toBeGreaterThanOrEqual(3);

    // 2) Com identidade e valor exatos -> liquida e ativa assinatura
    const resLiqOk = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_fatura_plataforma_asaas($1::uuid, 'pay_saas_a1', 499.00, $2::text) AS res`,
      [FATURA_A1, FATURA_A1],
    );
    expect(firstRow(resLiqOk).res.ok).toBe(true);

    const logAsaas = await db.query<{ acao: string }>(
      `SELECT acao FROM public.logs_auditoria WHERE recurso_id = $1 AND acao = 'fatura_plataforma_liquidada_asaas'`,
      [FATURA_A1],
    );
    expect(logAsaas.rows).toHaveLength(1);

    // 3) conciliar_fatura_plataforma_manual REJEITA usuário comum de organização (USER_FIN_A) mesmo via service_role
    await expect(
      execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.conciliar_fatura_plataforma_manual($1::uuid, $2::uuid, 'Tentativa indevida org', 299.00, 'pix')`,
        [FATURA_A2, USER_FIN_A],
      ),
    ).rejects.toThrow(/Acesso negado.*administrador master/i);

    // 4) conciliar_fatura_plataforma_manual EXIGE justificativa válida (>= 5 chars)
    await expect(
      execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.conciliar_fatura_plataforma_manual($1::uuid, $2::uuid, 'ok', 299.00, 'pix')`,
        [FATURA_A2, USER_MASTER],
      ),
    ).rejects.toThrow(/Justificativa detalhada é obrigatória/i);

    // 5) conciliar_fatura_plataforma_manual APROVA admin_master com auditoria completa
    const resManOk = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.conciliar_fatura_plataforma_manual($1::uuid, $2::uuid, 'Comprovante TED #5521 validado', 299.00, 'pix') AS res`,
      [FATURA_A2, USER_MASTER],
    );
    expect(firstRow(resManOk).res.ok).toBe(true);
    expect(firstRow(resManOk).res.tipo_liquidacao).toBe("manual");

    const logManual = await db.query<{
      ator_id: string;
      acao: string;
      detalhes: { tipo_liquidacao?: string; justificativa?: string; valor?: number };
    }>(
      `SELECT ator_id, acao, detalhes FROM public.logs_auditoria WHERE recurso_id = $1 AND acao = 'fatura_plataforma_conciliada_manual'`,
      [FATURA_A2],
    );
    expect(logManual.rows).toHaveLength(1);
    expect(firstRow(logManual).ator_id).toBe(USER_MASTER);
    expect(firstRow(logManual).detalhes.tipo_liquidacao).toBe("manual");
    expect(firstRow(logManual).detalhes.justificativa).toBe("Comprovante TED #5521 validado");
  });

  it("Rodada Atual — Parte 3 (PostgreSQL, Cenários 1–12): histórico de tentativas Pix, unicidade de TXID, conflito sem sobrescrita, rotação controlada, concorrência e RLS", async () => {
    // Inicia PAG_A9 (R$ 4,00) e PAG_A10 (R$ 3,00)
    const ini9 = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A9],
    );
    expect(firstRow(ini9).res.ok).toBe(true);

    const ini10 = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A10],
    );
    expect(firstRow(ini10).res.ok).toBe(true);

    // 1) Registro do primeiro TXID cria tentativa #1 em tentativas_transferencia_pix
    const r1 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a9_t1') AS res`,
      [PAG_A9],
    );
    expect(firstRow(r1).res.ok).toBe(true);
    expect(firstRow(r1).res.persistido).toBe(true);
    expect(firstRow(r1).res.numero_tentativa).toBe(1);

    // 2) Repetição do mesmo TXID ativo é idempotente
    const r1Dup = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a9_t1') AS res`,
      [PAG_A9],
    );
    expect(firstRow(r1Dup).res.ok).toBe(true);
    expect(firstRow(r1Dup).res.idempotente).toBe(true);

    // 3) Tentativa de registrar TXID diferente sem rotação é bloqueada e auditada
    const rDiff = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a9_intruso') AS res`,
      [PAG_A9],
    );
    expect(firstRow(rDiff).res.ok).toBe(false);
    expect(firstRow(rDiff).res.motivo).toBe("txid_divergente");

    // 4) Reuso de TXID já associado a PAG_A9 em PAG_A10 é bloqueado
    const rOutro = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a9_t1') AS res`,
      [PAG_A10],
    );
    expect(firstRow(rOutro).res.ok).toBe(false);
    expect(firstRow(rOutro).res.motivo).toBe("txid_outro_pagamento");

    // 5) marcar_pagamento_reconciliacao_pendente com TXID diferente NÃO sobrescreve txid_parceiro,
    // preserva reserva ativa, registra divergência e retorna conflito_txid = true
    const rRecConflito = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.marcar_pagamento_reconciliacao_pendente($1, 'Tentativa sobrescrita', 'tr_conflito_999') AS res`,
      [PAG_A9],
    );
    expect(firstRow(rRecConflito).res.ok).toBe(false);
    expect(firstRow(rRecConflito).res.motivo).toBe("txid_divergente");
    expect(firstRow(rRecConflito).res.conflito_txid).toBe(true);
    expect(firstRow(rRecConflito).res.txid_preservado).toBe("tr_a9_t1");

    const pagA9Row = await db.query<{ txid_parceiro: string; status: string }>(
      `SELECT txid_parceiro, status::text FROM public.pagamentos WHERE id = $1`,
      [PAG_A9],
    );
    expect(firstRow(pagA9Row).txid_parceiro).toBe("tr_a9_t1");
    expect(firstRow(pagA9Row).status).toBe("reconciliacao_pendente");

    const resA9Ativa = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_A9],
    );
    expect(firstRow(resA9Ativa).status).toBe("ativa");

    const audConflito = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.auditoria_inconsistencias_financeiras WHERE recurso_id = $1 AND tipo_inconsistencia = 'pagamento_pix_txid_conflito_reconciliacao'`,
      [PAG_A9],
    );
    expect(firstRow(audConflito).total).toBe(1);

    // 6) rotacionar_tentativa_pagamento_pix REJEITA PENDING, REVERSED, REFUNDED, ref errada e valor errado
    for (const [statusTeste, refTeste, valTeste, motivoEsperado] of [
      ["PENDING", PAG_A9, 400, "status_nao_permite_rotacao"],
      ["REVERSED", PAG_A9, 400, "status_nao_permite_rotacao"],
      ["REFUNDED", PAG_A9, 400, "status_nao_permite_rotacao"],
      ["FAILED", PAG_A10, 400, "referencia_divergente"],
      ["FAILED", PAG_A9, 399, "valor_divergente"],
    ] as const) {
      const rRotFail = await execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.rotacionar_tentativa_pagamento_pix($1::uuid, 'tr_a9_t1', $2::text, $3::text, $4::bigint, 'teste') AS res`,
        [PAG_A9, statusTeste, refTeste, valTeste],
      );
      expect(firstRow(rRotFail).res.ok).toBe(false);
      expect(firstRow(rRotFail).res.motivo).toBe(motivoEsperado);
    }

    // 7) rotacionar_tentativa_pagamento_pix APROVA FAILED com identidade/valor exatos -> arquiva #1 e libera para #2
    const rRotOk1 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.rotacionar_tentativa_pagamento_pix($1::uuid, 'tr_a9_t1', 'FAILED', $2::text, 400, 'Chave recusada') AS res`,
      [PAG_A9, PAG_A9],
    );
    expect(firstRow(rRotOk1).res.ok).toBe(true);
    expect(firstRow(rRotOk1).res.pronto_para_nova_tentativa).toBe(true);

    // Registra tentativa #2 com novo TXID 'tr_a9_t2'
    const r2 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a9_t2') AS res`,
      [PAG_A9],
    );
    expect(firstRow(r2).res.ok).toBe(true);
    expect(firstRow(r2).res.numero_tentativa).toBe(2);

    // 8) rotacionar_tentativa_pagamento_pix também APROVA CANCELLED -> arquiva #2 e permite #3
    const rRotOk2 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.rotacionar_tentativa_pagamento_pix($1::uuid, 'tr_a9_t2', 'CANCELLED', $2::text, 400, 'Cancelada pelo banco') AS res`,
      [PAG_A9, PAG_A9],
    );
    expect(firstRow(rRotOk2).res.ok).toBe(true);

    const r3 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a9_t3') AS res`,
      [PAG_A9],
    );
    expect(firstRow(r3).res.ok).toBe(true);
    expect(firstRow(r3).res.numero_tentativa).toBe(3);

    // Histórico completo de TODAS as 3 tentativas preservado em tentativas_transferencia_pix (apenas #3 ativa)
    const hist = await db.query<{
      numero_tentativa: number;
      txid_parceiro: string;
      status_transferencia: string;
      ativa: boolean;
    }>(
      `SELECT numero_tentativa, txid_parceiro, status_transferencia, ativa
       FROM public.tentativas_transferencia_pix
       WHERE pagamento_id = $1
       ORDER BY numero_tentativa ASC`,
      [PAG_A9],
    );
    expect(hist.rows).toEqual([
      {
        numero_tentativa: 1,
        txid_parceiro: "tr_a9_t1",
        status_transferencia: "FAILED",
        ativa: false,
      },
      {
        numero_tentativa: 2,
        txid_parceiro: "tr_a9_t2",
        status_transferencia: "CANCELLED",
        ativa: false,
      },
      {
        numero_tentativa: 3,
        txid_parceiro: "tr_a9_t3",
        status_transferencia: "PENDING",
        ativa: true,
      },
    ]);

    // 9) Não pode reutilizar TXID de tentativa anterior encerrada
    const rReuseEnc = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a9_t1') AS res`,
      [PAG_A9],
    );
    expect(firstRow(rReuseEnc).res.ok).toBe(false);

    // 10) Concorrência: 10 chamadas simultâneas de registrar_txid_pagamento_pix com TXIDs diferentes para PAG_A11 aprovam exatamente 1
    await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1)`,
      [PAG_A11],
    );
    const concTx = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        execComoRole(
          db,
          "service_role",
          null,
          `SELECT public.registrar_txid_pagamento_pix($1, $2) AS res`,
          [PAG_A11, `tr_conc_${idx}`],
        ),
      ),
    );
    const aprovConcTx = concTx.filter((r) => firstRow(r).res.ok === true);
    expect(aprovConcTx).toHaveLength(1);

    const ativasA11 = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.tentativas_transferencia_pix WHERE pagamento_id = $1 AND ativa = true`,
      [PAG_A11],
    );
    expect(firstRow(ativasA11).total).toBe(1);

    // 11) RLS em tentativas_transferencia_pix isola estritamente Empresa A vs Empresa B
    await execComoRole(
      db,
      "authenticated",
      USER_FIN_B,
      `SELECT public.iniciar_processamento_pagamento_pix($1)`,
      [PAG_B1],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_b1_t1')`,
      [PAG_B1],
    );

    const tentA = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT empresa_id, txid_parceiro FROM public.tentativas_transferencia_pix`,
    );
    expect(tentA.rows.length).toBeGreaterThan(0);
    expect(tentA.rows.every((r) => r.empresa_id === EMPRESA_A)).toBe(true);

    const tentB = await execComoRole(
      db,
      "authenticated",
      USER_FIN_B,
      `SELECT empresa_id, txid_parceiro FROM public.tentativas_transferencia_pix`,
    );
    expect(tentB.rows).toHaveLength(1);
    expect(firstRow(tentB).empresa_id).toBe(EMPRESA_B);
  });

  it("Rodada de Retenção e Estados — Seção 3 (P1): retenção permanente de tentativas_transferencia_pix (ON DELETE RESTRICT + bloqueio de DELETE físico)", async () => {
    // 1) Inspeciona pg_constraint: exatamente 2 FKs (pagamentos e empresas), ambas ON DELETE RESTRICT ('r'), zero CASCADE ('c')
    const fks = await db.query<{
      conname: string;
      tabela_alvo: string;
      confdeltype: string;
    }>(`
      SELECT
        c.conname,
        c.confrelid::regclass::text AS tabela_alvo,
        c.confdeltype::text AS confdeltype
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'tentativas_transferencia_pix'
        AND c.contype = 'f'
      ORDER BY tabela_alvo
    `);
    expect(fks.rows).toHaveLength(2);
    expect(fks.rows.every((fk) => fk.confdeltype === "r")).toBe(true);
    expect(fks.rows.map((fk) => fk.tabela_alvo).sort()).toEqual(["empresas", "pagamentos"]);

    // 2) Tentar excluir fisicamente pagamento com histórico Pix (PAG_A9) falha por ON DELETE RESTRICT
    await expect(db.query(`DELETE FROM public.pagamentos WHERE id = $1`, [PAG_A9])).rejects.toThrow(
      /violates (RESTRICT setting of )?foreign key constraint/i,
    );

    // 3) Tentar excluir fisicamente empresa com histórico Pix (EMPRESA_A) falha por ON DELETE RESTRICT
    await expect(
      db.query(`DELETE FROM public.empresas WHERE id = $1`, [EMPRESA_A]),
    ).rejects.toThrow(/violates (RESTRICT setting of )?foreign key constraint/i);

    // 4) DELETE direto em tentativas_transferencia_pix falha para authenticated, service_role e até owner (trigger)
    await expect(
      execComoRole(
        db,
        "authenticated",
        USER_FIN_A,
        `DELETE FROM public.tentativas_transferencia_pix WHERE pagamento_id = $1`,
        [PAG_A9],
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      execComoRole(
        db,
        "service_role",
        null,
        `DELETE FROM public.tentativas_transferencia_pix WHERE pagamento_id = $1`,
        [PAG_A9],
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      db.query(`DELETE FROM public.tentativas_transferencia_pix WHERE pagamento_id = $1`, [PAG_A9]),
    ).rejects.toThrow(/Exclusão física de histórico.*é proibida/i);

    // 5) Registros históricos permanecem 100% íntegros (as 3 tentativas de PAG_A9 intactas)
    const countA9 = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.tentativas_transferencia_pix WHERE pagamento_id = $1`,
      [PAG_A9],
    );
    expect(firstRow(countA9).total).toBe(3);

    // 6) Fluxo lógico de atualização (não destrutivo) continua funcionando normalmente
    await expect(
      db.query(`UPDATE public.empresas SET nome = 'Agência Alfa (Atualizada)' WHERE id = $1`, [
        EMPRESA_A,
      ]),
    ).resolves.toBeDefined();
  });

  it("Rodada de Retenção e Estados — Seção 4 (P2): lista unificada de 12 status oficiais Asaas, coerência em efetivar_pagamento_pix_db e preservação do status real", async () => {
    // Inicia PAG_A12 (R$ 1,00) e registra tentativa ativa
    const ini12 = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A12],
    );
    expect(firstRow(ini12).res.ok).toBe(true);

    const reg12 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a12_status') AS res`,
      [PAG_A12],
    );
    expect(firstRow(reg12).res.ok).toBe(true);

    // 1) Rejeita status não suportado em efetivar_pagamento_pix_db e atualizar_status_tentativa_pagamento_pix
    await expect(
      execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a12_status', null, null, 'k', 'Pix A12', 100, 'STATUS_INVENTADO')`,
        [PAG_A12, EMPRESA_A],
      ),
    ).rejects.toThrow(/Status oficial do Asaas não suportado/i);

    await expect(
      execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.atualizar_status_tentativa_pagamento_pix($1, 'tr_a12_status', 'STATUS_INVENTADO', null)`,
        [PAG_A12],
      ),
    ).rejects.toThrow(/Status oficial do Asaas não suportado/i);

    // 2) Constraint CHECK da tabela rejeita status fora da lista unificada
    await expect(
      db.query(
        `UPDATE public.tentativas_transferencia_pix SET status_transferencia = 'INVALID_STATE' WHERE txid_parceiro = 'tr_a12_status'`,
      ),
    ).rejects.toThrow(/violates check constraint/i);

    // 3) Rejeita pares incoerentes entre status da aplicação e status oficial Asaas (com auditoria)
    for (const [statusApp, statusAsaas] of [
      ["executado", "PENDING"],
      ["executado", "IN_PROCESSING"],
      ["processando", "DONE"],
      ["aguardando_aprovacao", "BANK_PROCESSING"],
    ] as const) {
      const resInc = await execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.efetivar_pagamento_pix_db($1, $2, $3, 'tr_a12_status', null, null, 'k', 'Pix A12', 100, $4) AS res`,
        [PAG_A12, EMPRESA_A, statusApp, statusAsaas],
      );
      expect(firstRow(resInc).res.ok).toBe(false);
      expect(firstRow(resInc).res.motivo).toBe("status_oficial_incompativel");
    }

    // 4) Preserva literalmente cada status intermediário real do Asaas (sem substituir por PENDING genérico)
    for (const [statusApp, statusAsaas] of [
      ["processando", "SCHEDULED"],
      ["processando", "BANK_PROCESSING"],
      ["processando", "IN_PROCESSING"],
      ["aguardando_aprovacao", "AWAITING_CRITICAL_ACTION_AUTHORIZATION"],
    ] as const) {
      const resStep = await execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.efetivar_pagamento_pix_db($1, $2, $3, 'tr_a12_status', null, null, 'k', 'Pix A12', 100, $4) AS res`,
        [PAG_A12, EMPRESA_A, statusApp, statusAsaas],
      );
      expect(firstRow(resStep).res.ok).toBe(true);
      expect(firstRow(resStep).res.status_oficial_asaas).toBe(statusAsaas);

      const stRow = await db.query<{ status_transferencia: string }>(
        `SELECT status_transferencia FROM public.tentativas_transferencia_pix WHERE txid_parceiro = 'tr_a12_status'`,
      );
      expect(firstRow(stRow).status_transferencia).toBe(statusAsaas);
    }

    // 5) Consolida com CONFIRMED e garante que replay posterior de PENDING NÃO rebaixa CONFIRMED
    const resConf = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_a12_status', now(), null, 'k', 'Pix A12', 100, 'CONFIRMED') AS res`,
      [PAG_A12, EMPRESA_A],
    );
    expect(firstRow(resConf).res.ok).toBe(true);
    expect(firstRow(resConf).res.debito_inserido).toBe(true);

    const resReplayPending = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a12_status', null, null, 'k', 'Pix A12', 100, 'PENDING') AS res`,
      [PAG_A12, EMPRESA_A],
    );
    expect(firstRow(resReplayPending).res.ok).toBe(true);
    expect(firstRow(resReplayPending).res.status).toBe("executado");

    const stFinal = await db.query<{ status_transferencia: string }>(
      `SELECT status_transferencia FROM public.tentativas_transferencia_pix WHERE txid_parceiro = 'tr_a12_status'`,
    );
    expect(firstRow(stFinal).status_transferencia).toBe("CONFIRMED");
  });

  it("Rodada de Retenção e Estados — Seção 6: webhooks atrasados de tentativa Pix antiga/encerrada após rotação são bloqueados e preservam tentativa atual e reserva", async () => {
    // Inicia PAG_A13 (R$ 1,00), registra tentativa #1 (tr_a13_t1) e rotaciona após FAILED oficial
    const ini13 = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A13],
    );
    expect(firstRow(ini13).res.ok).toBe(true);

    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a13_t1')`,
      [PAG_A13],
    );

    const rot13 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.rotacionar_tentativa_pagamento_pix($1::uuid, 'tr_a13_t1', 'FAILED', $2::text, 100, 'Falha definitiva T1') AS res`,
      [PAG_A13, PAG_A13],
    );
    expect(firstRow(rot13).res.ok).toBe(true);

    // A) Janela crítica pós-rotação (pagamentos.txid_parceiro IS NULL antes do POST da tentativa #2):
    //    Qualquer evento atrasado de tr_a13_t1 (DONE, FAILED, CANCELLED, REVERSED ou reconciliação) é rejeitado!
    const lateDoneJanela = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, NULL, 'executado', 'tr_a13_t1', now(), null, null, 'Late DONE', 100, 'DONE') AS res`,
      [PAG_A13],
    );
    expect(firstRow(lateDoneJanela).res.ok).toBe(false);
    expect(firstRow(lateDoneJanela).res.motivo).toBe("txid_tentativa_encerrada");

    const lateFailJanela = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'falhou', 'Late FAIL', 'Late FAIL', 'tr_a13_t1', $2::text, 'FAILED') AS res`,
      [PAG_A13, PAG_A13],
    );
    expect(firstRow(lateFailJanela).res.ok).toBe(false);
    expect(firstRow(lateFailJanela).res.motivo).toBe("txid_tentativa_encerrada");

    const lateRecJanela = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.marcar_pagamento_reconciliacao_pendente($1, 'Late event', 'tr_a13_t1') AS res`,
      [PAG_A13],
    );
    expect(firstRow(lateRecJanela).res.ok).toBe(false);
    expect(firstRow(lateRecJanela).res.motivo).toBe("txid_tentativa_encerrada");

    // B) Registra Tentativa #2 ativa (tr_a13_t2)
    const regT2 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a13_t2') AS res`,
      [PAG_A13],
    );
    expect(firstRow(regT2).res.ok).toBe(true);
    expect(firstRow(regT2).res.numero_tentativa).toBe(2);

    // Webhooks atrasados da Tentativa #1 (TRANSFER_DONE, TRANSFER_FAILED, TRANSFER_CANCELLED, TRANSFER_REVERSED)
    // NÃO sobrescrevem txid_parceiro, NÃO alteram tentativa #2, NÃO liberam reserva, NÃO debitam/creditam!
    const lateDoneT1 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, NULL, 'executado', 'tr_a13_t1', now(), null, null, 'Late DONE T1', 100, 'DONE') AS res`,
      [PAG_A13],
    );
    expect(firstRow(lateDoneT1).res.ok).toBe(false);
    expect(firstRow(lateDoneT1).res.motivo).toBe("txid_tentativa_encerrada");

    for (const [stFinal, stOficial] of [
      ["falhou", "FAILED"],
      ["falhou", "CANCELLED"],
      ["estornado", "REVERSED"],
    ] as const) {
      const lateRevT1 = await execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, $2, 'Late event T1', 'Late T1', 'tr_a13_t1', $3::text, $4) AS res`,
        [PAG_A13, stFinal, PAG_A13, stOficial],
      );
      expect(firstRow(lateRevT1).res.ok).toBe(false);
      expect(firstRow(lateRevT1).res.motivo).toBe("txid_tentativa_encerrada");
    }

    // Verifica integridade pós-ataque/atraso: txid ainda é tr_a13_t2, reserva ainda 'ativa', 0 movimentos contábeis
    const pag13Mid = await db.query<{ status: string; txid_parceiro: string }>(
      `SELECT status::text, txid_parceiro FROM public.pagamentos WHERE id = $1`,
      [PAG_A13],
    );
    expect(firstRow(pag13Mid).txid_parceiro).toBe("tr_a13_t2");
    expect(firstRow(pag13Mid).status).toBe("processando");

    const res13Mid = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_A13],
    );
    expect(firstRow(res13Mid).status).toBe("ativa");

    const movs13Mid = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1`,
      [PAG_A13],
    );
    expect(firstRow(movs13Mid).total).toBe(0);

    // Divergências foram registradas em auditoria_inconsistencias_financeiras
    const aud13 = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.auditoria_inconsistencias_financeiras WHERE recurso_id = $1`,
      [PAG_A13],
    );
    expect(firstRow(aud13).total).toBeGreaterThanOrEqual(2);

    // C) Consolidação legítima da Tentativa #2 (tr_a13_t2) conclui normalmente com 1 débito único
    const okT2 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, NULL, 'executado', 'tr_a13_t2', now(), null, null, 'Pix T2 ok', 100, 'CONFIRMED') AS res`,
      [PAG_A13],
    );
    expect(firstRow(okT2).res.ok).toBe(true);
    expect(firstRow(okT2).res.debito_inserido).toBe(true);

    const hist13 = await db.query<{
      numero_tentativa: number;
      txid_parceiro: string;
      status_transferencia: string;
      ativa: boolean;
    }>(
      `SELECT numero_tentativa, txid_parceiro, status_transferencia, ativa
       FROM public.tentativas_transferencia_pix
       WHERE pagamento_id = $1
       ORDER BY numero_tentativa ASC`,
      [PAG_A13],
    );
    expect(hist13.rows).toEqual([
      {
        numero_tentativa: 1,
        txid_parceiro: "tr_a13_t1",
        status_transferencia: "FAILED",
        ativa: false,
      },
      {
        numero_tentativa: 2,
        txid_parceiro: "tr_a13_t2",
        status_transferencia: "CONFIRMED",
        ativa: true,
      },
    ]);
  });

  it("Rodada de Retenção e Estados — Seção 2 (P1 no PostgreSQL): conciliar_fatura_plataforma_manual valida tamanho da justificativa (5..500 chars) independentemente do backend", async () => {
    for (const justInvalida of ["", "     ", "abcd", "x".repeat(501)]) {
      await expect(
        execComoRole(
          db,
          "service_role",
          null,
          `SELECT public.conciliar_fatura_plataforma_manual($1::uuid, $2::uuid, $3::text, 499.00, 'pix')`,
          [FATURA_B1, USER_MASTER, justInvalida],
        ),
      ).rejects.toThrow(/Justificativa/i);
    }

    const fatB1 = await db.query<{ status: string }>(
      `SELECT status FROM public.faturas_plataforma WHERE id = $1`,
      [FATURA_B1],
    );
    expect(firstRow(fatB1).status).toBe("pendente");
  });

  it("Rodada Corretiva Asaas (E.1/E.3/E.5 no PostgreSQL): CHECK único aceita BLOCKED, rejeita nomes de eventos, zero overloads e ACL/retenção preservadas", async () => {
    // 1) Exatamente 1 constraint CHECK sobre status_transferencia (sem duplicatas)
    const chks = await db.query<{ conname: string; def: string }>(`
      SELECT c.conname, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'tentativas_transferencia_pix'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%status_transferencia%'
    `);
    expect(chks.rows).toHaveLength(1);
    expect(firstRow(chks).def).toContain("BLOCKED");
    expect(firstRow(chks).def).not.toContain("TRANSFER_BLOCKED");

    // 2) Zero overloads duplicados nas RPCs alteradas
    const procs = await db.query<{ proname: string; total: number }>(`
      SELECT p.proname, COUNT(*)::int AS total
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'atualizar_status_tentativa_pagamento_pix',
          'efetivar_pagamento_pix_db',
          'rotacionar_tentativa_pagamento_pix',
          'reverter_transferencia_pagamento_pix'
        )
      GROUP BY p.proname
    `);
    expect(procs.rows).toHaveLength(4);
    for (const row of procs.rows) {
      expect(row.total).toBe(1);
    }

    // 3) ACL estrita (anon e authenticated sem EXECUTE) e ON DELETE RESTRICT preservados
    const acl = await db.query<{ proname: string; anon_ok: boolean; auth_ok: boolean }>(`
      SELECT
        p.proname,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_ok,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_ok
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN (
          'atualizar_status_tentativa_pagamento_pix',
          'efetivar_pagamento_pix_db',
          'rotacionar_tentativa_pagamento_pix'
        )
    `);
    for (const row of acl.rows) {
      expect(row.anon_ok).toBe(false);
      expect(row.auth_ok).toBe(false);
    }

    // 4) Rejeita nome de evento de webhook usado incorretamente como status
    await expect(
      execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_inv_evt', null, null, 'k', 'Pix', 100, 'TRANSFER_BLOCKED')`,
        [PAG_A14, EMPRESA_A],
      ),
    ).rejects.toThrow(/não suportado/i);
  });

  it("Rodada Corretiva Asaas (E.3 e E.4 no PostgreSQL): BLOCKED preserva reserva/0 débito/bloqueia rotação, BANK_PROCESSING não regride para PENDING, BLOCKED -> DONE conclui e eventos atrasados pós-DONE não regredem", async () => {
    // Aporte adicional para garantir saldo disponível para PAG_A14..PAG_A16 sem alterar testes anteriores
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.liquidar_cobranca_funding_asaas('pay_cob_a3', 50.00, $1::text) AS res`,
      [COBRANCA_A3],
    );

    // 1) Inicia reserva e registra TXID da tentativa #1 de PAG_A14
    const ini14 = await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A14],
    );
    expect(firstRow(ini14).res.ok).toBe(true);

    const reg14 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a14_blk') AS res`,
      [PAG_A14],
    );
    expect(firstRow(reg14).res.ok).toBe(true);

    // 2) Evolui PENDING -> BANK_PROCESSING
    const toBank = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a14_blk', null, null, 'k', null, 100, 'BANK_PROCESSING') AS res`,
      [PAG_A14, EMPRESA_A],
    );
    expect(firstRow(toBank).res.ok).toBe(true);
    expect(firstRow(toBank).res.status_oficial_asaas).toBe("BANK_PROCESSING");

    // 3) E.4 (5): TRANSFER_PENDING atrasado NÃO regride BANK_PROCESSING -> PENDING!
    const latePendingOverBank = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a14_blk', null, null, 'k', null, 100, 'PENDING') AS res`,
      [PAG_A14, EMPRESA_A],
    );
    expect(firstRow(latePendingOverBank).res.ok).toBe(true);
    expect(firstRow(latePendingOverBank).res.regressao_ignorada).toBe(true);
    expect(firstRow(latePendingOverBank).res.status_oficial_asaas).toBe("BANK_PROCESSING");

    const tBank = await db.query<{ status_transferencia: string }>(
      `SELECT status_transferencia FROM public.tentativas_transferencia_pix WHERE txid_parceiro = 'tr_a14_blk'`,
    );
    expect(firstRow(tBank).status_transferencia).toBe("BANK_PROCESSING");

    // 4) E.3: Evolui BANK_PROCESSING -> BLOCKED (0 débito, 0 crédito, 0 estorno, reserva ativa, tentativa ativa)
    const toBlocked = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a14_blk', null, 'Bloqueio bancário preventivo', 'k', null, 100, 'BLOCKED') AS res`,
      [PAG_A14, EMPRESA_A],
    );
    expect(firstRow(toBlocked).res.ok).toBe(true);
    expect(firstRow(toBlocked).res.status).toBe("processando");
    expect(firstRow(toBlocked).res.status_oficial_asaas).toBe("BLOCKED");
    expect(firstRow(toBlocked).res.debito_inserido).toBe(false);
    expect(firstRow(toBlocked).res.reserva_preservada).toBe(true);

    // Verifica estado real no banco enquanto BLOCKED
    const pag14Blk = await db.query<{ status: string; erro: string; txid_parceiro: string }>(
      `SELECT status::text, erro, txid_parceiro FROM public.pagamentos WHERE id = $1`,
      [PAG_A14],
    );
    expect(firstRow(pag14Blk)).toEqual({
      status: "processando",
      erro: "Bloqueio bancário preventivo",
      txid_parceiro: "tr_a14_blk",
    });

    const tent14Blk = await db.query<{
      status_transferencia: string;
      ativa: boolean;
      concluida_em: string | null;
    }>(
      `SELECT status_transferencia, ativa, concluida_em FROM public.tentativas_transferencia_pix WHERE txid_parceiro = 'tr_a14_blk'`,
    );
    expect(firstRow(tent14Blk)).toEqual({
      status_transferencia: "BLOCKED",
      ativa: true,
      concluida_em: null,
    });

    const res14Blk = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_A14],
    );
    expect(firstRow(res14Blk).status).toBe("ativa");

    const movs14Blk = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1`,
      [PAG_A14],
    );
    expect(firstRow(movs14Blk).total).toBe(0);

    // 5) BLOCKED rejeita consolidação como executado, reversão como falha e rotação de TXID!
    const blkExec = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_a14_blk', now(), null, 'k', 'Pix', 100, 'BLOCKED') AS res`,
      [PAG_A14, EMPRESA_A],
    );
    expect(firstRow(blkExec).res.ok).toBe(false);
    expect(firstRow(blkExec).res.motivo).toBe("status_oficial_incompativel");

    const blkFail = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'falhou', 'err', 'err', 'tr_a14_blk', $2::text, 'BLOCKED') AS res`,
      [PAG_A14, PAG_A14],
    );
    expect(firstRow(blkFail).res.ok).toBe(false);
    expect(firstRow(blkFail).res.motivo).toBe("status_oficial_incompativel");

    const blkRot = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.rotacionar_tentativa_pagamento_pix($1::uuid, 'tr_a14_blk', 'BLOCKED', $2::text, 100, 'err') AS res`,
      [PAG_A14, PAG_A14],
    );
    expect(firstRow(blkRot).res.ok).toBe(false);
    expect(firstRow(blkRot).res.motivo).toBe("status_nao_permite_rotacao");

    // 6) TRANSFER_PENDING atrasado sobre BLOCKED não apaga BLOCKED nem erro explicativo
    const latePendingOverBlk = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a14_blk', null, null, 'k', null, 100, 'PENDING') AS res`,
      [PAG_A14, EMPRESA_A],
    );
    expect(firstRow(latePendingOverBlk).res.ok).toBe(true);
    expect(firstRow(latePendingOverBlk).res.regressao_ignorada).toBe(true);
    expect(firstRow(latePendingOverBlk).res.status_oficial_asaas).toBe("BLOCKED");

    const pag14StillBlk = await db.query<{ erro: string }>(
      `SELECT erro FROM public.pagamentos WHERE id = $1`,
      [PAG_A14],
    );
    expect(firstRow(pag14StillBlk).erro).toBe("Bloqueio bancário preventivo");

    // 7) E.4 (1): BLOCKED -> DONE consolida 1 único débito, consolida reserva e limpa erro
    const blkToDone = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_a14_blk', now(), null, 'k', 'Pix A14', 100, 'DONE') AS res`,
      [PAG_A14, EMPRESA_A],
    );
    expect(firstRow(blkToDone).res.ok).toBe(true);
    expect(firstRow(blkToDone).res.status).toBe("executado");
    expect(firstRow(blkToDone).res.debito_inserido).toBe(true);

    // 8) E.4 (3 e 4): TRANSFER_PENDING e TRANSFER_BLOCKED atrasados após DONE nunca regredem nem debitam
    for (const statusAtrasado of ["PENDING", "BLOCKED"] as const) {
      const lateOverDone = await execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a14_blk', null, 'Evento atrasado', 'k', null, 100, $3) AS res`,
        [PAG_A14, EMPRESA_A, statusAtrasado],
      );
      expect(firstRow(lateOverDone).res.ok).toBe(true);
      expect(firstRow(lateOverDone).res.ja_executado).toBe(true);
      expect(firstRow(lateOverDone).res.regressao_ignorada).toBe(true);
      expect(firstRow(lateOverDone).res.debito_inserido).toBe(false);
    }

    const pag14Final = await db.query<{ status: string; erro: string | null }>(
      `SELECT status::text, erro FROM public.pagamentos WHERE id = $1`,
      [PAG_A14],
    );
    expect(firstRow(pag14Final)).toEqual({ status: "executado", erro: null });

    const tent14Final = await db.query<{ status_transferencia: string }>(
      `SELECT status_transferencia FROM public.tentativas_transferencia_pix WHERE txid_parceiro = 'tr_a14_blk'`,
    );
    expect(firstRow(tent14Final).status_transferencia).toBe("DONE");

    const movs14Final = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1`,
      [PAG_A14],
    );
    expect(firstRow(movs14Final).total).toBe(1);
  });

  it("Rodada Corretiva Asaas (E.4 no PostgreSQL): BLOCKED -> FAILED libera reserva corretamente e evento intermediário atrasado após rotação não corrompe tentativa #2", async () => {
    // A) PAG_A15: BLOCKED -> FAILED
    await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A15],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a15_blk') AS res`,
      [PAG_A15],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a15_blk', null, 'Bloqueada', 'k', null, 100, 'BLOCKED') AS res`,
      [PAG_A15, EMPRESA_A],
    );

    const blkToFail = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.reverter_transferencia_pagamento_pix($1::uuid, 'falhou', 'Rejeitada após bloqueio', 'Estorno', 'tr_a15_blk', $2::text, 'FAILED') AS res`,
      [PAG_A15, PAG_A15],
    );
    expect(firstRow(blkToFail).res.ok).toBe(true);
    expect(firstRow(blkToFail).res.status).toBe("falhou");
    expect(firstRow(blkToFail).res.reservas_liberadas).toBe(1);

    // Evento intermediário atrasado após falhou não regride para processando
    const lateOverFailed = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a15_blk', null, 'Bloqueada', 'k', null, 100, 'BLOCKED') AS res`,
      [PAG_A15, EMPRESA_A],
    );
    expect(firstRow(lateOverFailed).res.ok).toBe(false);
    expect(firstRow(lateOverFailed).res.motivo).toBe("status_terminal");

    const pag15Final = await db.query<{ status: string }>(
      `SELECT status::text FROM public.pagamentos WHERE id = $1`,
      [PAG_A15],
    );
    expect(firstRow(pag15Final).status).toBe("falhou");

    const movs15 = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1`,
      [PAG_A15],
    );
    expect(firstRow(movs15).total).toBe(0);

    // B) PAG_A16: Tentativa #1 falha -> rotação para Tentativa #2 (BANK_PROCESSING) ->
    //    evento intermediário atrasado (PENDING/BLOCKED) da Tentativa #1 é bloqueado com txid_tentativa_encerrada
    await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_A16],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a16_t1') AS res`,
      [PAG_A16],
    );
    const rot16 = await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.rotacionar_tentativa_pagamento_pix($1::uuid, 'tr_a16_t1', 'FAILED', $2::text, 100, 'Falha T1') AS res`,
      [PAG_A16, PAG_A16],
    );
    expect(firstRow(rot16).res.ok).toBe(true);

    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_a16_t2') AS res`,
      [PAG_A16],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a16_t2', null, null, 'k', null, 100, 'BANK_PROCESSING') AS res`,
      [PAG_A16, EMPRESA_A],
    );

    for (const stLate of ["PENDING", "BLOCKED", "BANK_PROCESSING"] as const) {
      const lateT1 = await execComoRole(
        db,
        "service_role",
        null,
        `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_a16_t1', null, 'Late T1', 'k', null, 100, $3) AS res`,
        [PAG_A16, EMPRESA_A, stLate],
      );
      expect(firstRow(lateT1).res.ok).toBe(false);
      expect(firstRow(lateT1).res.motivo).toBe("txid_tentativa_encerrada");
    }

    // Tentativa #2 e reserva permanecem completamente preservadas
    const pag16Check = await db.query<{ status: string; txid_parceiro: string }>(
      `SELECT status::text, txid_parceiro FROM public.pagamentos WHERE id = $1`,
      [PAG_A16],
    );
    expect(firstRow(pag16Check)).toEqual({ status: "processando", txid_parceiro: "tr_a16_t2" });

    const tent16T2 = await db.query<{ status_transferencia: string; ativa: boolean }>(
      `SELECT status_transferencia, ativa FROM public.tentativas_transferencia_pix WHERE txid_parceiro = 'tr_a16_t2'`,
    );
    expect(firstRow(tent16T2)).toEqual({ status_transferencia: "BANK_PROCESSING", ativa: true });

    const res16 = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_A16],
    );
    expect(firstRow(res16).status).toBe("ativa");
  });

  it("Rodada Final de Fechamento (ponta a ponta Webhook + PostgreSQL real): TRANSFER_CREATED atrasado nunca regride BANK_PROCESSING, BLOCKED, DONE nem altera tentativa atual após rotação", async () => {
    const WEBHOOK_TOKEN = "tok_pg_e2e_seguro_1234567890";
    const API_KEY = "asaas_key_pg_e2e_diferente_0987654321";

    const criarRequest = (payload: Record<string, unknown>) =>
      new Request("http://localhost/api/public/webhooks/asaas", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "asaas-access-token": WEBHOOK_TOKEN,
        },
        body: JSON.stringify(payload),
      });

    // Adaptador fino que liga processarWebhookAsaasRequest diretamente ao PostgreSQL real (PGlite)
    const criarSupabaseAdminPGlite = () => ({
      from(table: string) {
        return {
          select() {
            return {
              eq(col: string, val: unknown) {
                return {
                  async maybeSingle() {
                    if (table !== "pagamentos") {
                      return { data: null, error: null };
                    }
                    if (col !== "id" && col !== "txid_parceiro") {
                      return { data: null, error: null };
                    }
                    try {
                      const q = await execComoRole<{
                        id: string;
                        valor: number;
                        status: string;
                        txid_parceiro: string | null;
                      }>(
                        db,
                        "service_role",
                        null,
                        `SELECT id, valor::float8 AS valor, status::text AS status, txid_parceiro
                         FROM public.pagamentos
                         WHERE ${col} = $1
                         LIMIT 1`,
                        [val],
                      );
                      return { data: q.rows[0] ?? null, error: null };
                    } catch (err) {
                      return {
                        data: null,
                        error: { message: err instanceof Error ? err.message : String(err) },
                      };
                    }
                  },
                };
              },
            };
          },
        };
      },
      async rpc(fn: string, args: Record<string, unknown>) {
        try {
          if (fn === "adquirir_lease_webhook") {
            const q = await execComoRole(
              db,
              "service_role",
              null,
              `SELECT public.adquirir_lease_webhook($1::text, $2::text, $3::jsonb, $4::int, $5::int, $6::text) AS res`,
              [
                args["_chave_idempotencia"],
                args["_evento"],
                JSON.stringify(args["_payload"] ?? {}),
                args["_lease_segundos"] ?? 300,
                args["_max_tentativas"] ?? 5,
                args["_evento_provedor_id"] ?? null,
              ],
            );
            return { data: firstRow(q).res, error: null };
          }
          if (fn === "concluir_lease_webhook") {
            const q = await execComoRole(
              db,
              "service_role",
              null,
              `SELECT public.concluir_lease_webhook($1::text, $2::uuid, $3::text, $4::text) AS res`,
              [
                args["_chave_idempotencia"],
                args["_lease_token"],
                args["_status"],
                args["_erro"] ?? null,
              ],
            );
            return { data: firstRow(q).res, error: null };
          }
          if (fn === "efetivar_pagamento_pix_db") {
            const q = await execComoRole(
              db,
              "service_role",
              null,
              `SELECT public.efetivar_pagamento_pix_db(
                 $1::uuid, $2::uuid, $3::text, $4::text, $5::timestamptz,
                 $6::text, $7::text, $8::text, $9::bigint, $10::text
               ) AS res`,
              [
                args["_pagamento_id"],
                args["_empresa_id"] ?? null,
                args["_status_final"],
                args["_txid"] ?? null,
                args["_executado_em"] ?? null,
                args["_erro"] ?? null,
                args["_chave_pix"] ?? null,
                args["_descricao_debito"] ?? null,
                args["_valor_confirmado_centavos"] ?? null,
                args["_status_oficial_asaas"],
              ],
            );
            return { data: firstRow(q).res, error: null };
          }
          if (fn === "registrar_divergencia_financeira") {
            const q = await execComoRole(
              db,
              "service_role",
              null,
              `SELECT public.registrar_divergencia_financeira(
                 $1::text, $2::text, $3::text, $4::jsonb, $5::uuid, $6::text
               ) AS res`,
              [
                args["_tipo_inconsistencia"],
                args["_recurso_tipo"],
                args["_recurso_id"],
                JSON.stringify(args["_detalhes"] ?? {}),
                args["_empresa_id"] ?? null,
                args["_acao_auditoria"] ?? null,
              ],
            );
            return { data: firstRow(q).res, error: null };
          }
          if (fn === "marcar_pagamento_reconciliacao_pendente") {
            const q = await execComoRole(
              db,
              "service_role",
              null,
              `SELECT public.marcar_pagamento_reconciliacao_pendente($1::uuid, $2::text, $3::text) AS res`,
              [args["_pagamento_id"], args["_motivo"], args["_txid"] ?? null],
            );
            return { data: firstRow(q).res, error: null };
          }
          throw new Error(`RPC não mapeada no adaptador PGlite: ${fn}`);
        } catch (err) {
          return {
            data: null,
            error: { message: err instanceof Error ? err.message : String(err) },
          };
        }
      },
    });

    const supabaseAdminPg = criarSupabaseAdminPGlite();

    // Cria 2 pagamentos isolados dentro deste teste (sem afetar fixtures anteriores)
    const fechA = await db.query<{ id: string }>(
      `SELECT id FROM public.fechamentos WHERE empresa_id = $1 LIMIT 1`,
      [EMPRESA_A],
    );
    const fechamentoA = firstRow(fechA).id;
    const PAG_TC_FLOW = "30000000-0000-4000-8000-000000000017";
    const PAG_TC_ROT = "30000000-0000-4000-8000-000000000018";

    await db.query(
      `INSERT INTO public.pagamentos (id, fechamento_id, valor, status)
       VALUES ($1, $3, 1.00, 'pendente'), ($2, $3, 1.00, 'pendente')`,
      [PAG_TC_FLOW, PAG_TC_ROT, fechamentoA],
    );

    // -------------------------------------------------------------------------
    // A) Ciclo PAG_TC_FLOW: BANK_PROCESSING -> BLOCKED -> DONE com TRANSFER_CREATED atrasado em cada etapa
    // -------------------------------------------------------------------------
    await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_TC_FLOW],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_pg_tc_flow') AS res`,
      [PAG_TC_FLOW],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_pg_tc_flow', null, null, 'k', null, 100, 'BANK_PROCESSING') AS res`,
      [PAG_TC_FLOW, EMPRESA_A],
    );

    // A.1) TRANSFER_CREATED atrasado sobre BANK_PROCESSING (mesmo com API defasada em PENDING e SCHEDULED)
    for (const [idx, statusDefasado] of (["PENDING", "SCHEDULED"] as const).entries()) {
      const resLateBank = await processarWebhookAsaasRequest(
        criarRequest({
          id: `evt_pg_tc_late_bank_${idx}`,
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_pg_tc_flow", externalReference: PAG_TC_FLOW, status: statusDefasado },
        }),
        {
          supabaseAdmin: supabaseAdminPg,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_pg_tc_flow",
            status: statusDefasado,
            value: 1,
            externalReference: PAG_TC_FLOW,
          }),
          webhookToken: WEBHOOK_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resLateBank.status).toBe(200);
      expect(await resLateBank.text()).toBe("ok");
    }

    const stAfterBank = await db.query<{
      status_transferencia: string;
      ativa: boolean;
      concluida_em: string | null;
    }>(
      `SELECT status_transferencia, ativa, concluida_em FROM public.tentativas_transferencia_pix WHERE txid_parceiro = 'tr_pg_tc_flow'`,
    );
    expect(firstRow(stAfterBank)).toEqual({
      status_transferencia: "BANK_PROCESSING",
      ativa: true,
      concluida_em: null,
    });

    // Reenvio duplicado de evt_pg_tc_late_bank_0 -> idempotência real no PostgreSQL sem chamar API
    const getApiDupBank = vi.fn();
    const resDupBank = await processarWebhookAsaasRequest(
      criarRequest({
        id: "evt_pg_tc_late_bank_0",
        event: "TRANSFER_CREATED",
        transfer: { id: "tr_pg_tc_flow", externalReference: PAG_TC_FLOW },
      }),
      {
        supabaseAdmin: supabaseAdminPg,
        obterCobrancaAsaas: vi.fn(),
        obterTransferenciaAsaas: getApiDupBank,
        webhookToken: WEBHOOK_TOKEN,
        asaasApiKey: API_KEY,
      },
    );
    expect(resDupBank.status).toBe(200);
    expect(getApiDupBank).not.toHaveBeenCalled();

    // A.2) Evolui para BLOCKED e envia TRANSFER_CREATED atrasado (API defasada em PENDING)
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_pg_tc_flow', null, 'Bloqueio preventivo em análise', 'k', null, 100, 'BLOCKED') AS res`,
      [PAG_TC_FLOW, EMPRESA_A],
    );

    const resLateBlocked = await processarWebhookAsaasRequest(
      criarRequest({
        id: "evt_pg_tc_late_blocked",
        event: "TRANSFER_CREATED",
        transfer: { id: "tr_pg_tc_flow", externalReference: PAG_TC_FLOW, status: "PENDING" },
      }),
      {
        supabaseAdmin: supabaseAdminPg,
        obterCobrancaAsaas: vi.fn(),
        obterTransferenciaAsaas: vi.fn().mockResolvedValue({
          id: "tr_pg_tc_flow",
          status: "PENDING",
          value: 1,
          externalReference: PAG_TC_FLOW,
        }),
        webhookToken: WEBHOOK_TOKEN,
        asaasApiKey: API_KEY,
      },
    );
    expect(resLateBlocked.status).toBe(200);
    expect(await resLateBlocked.text()).toBe("ok");

    const pagAfterBlocked = await db.query<{
      status: string;
      erro: string | null;
      txid_parceiro: string;
    }>(`SELECT status::text, erro, txid_parceiro FROM public.pagamentos WHERE id = $1`, [
      PAG_TC_FLOW,
    ]);
    expect(firstRow(pagAfterBlocked)).toEqual({
      status: "processando",
      erro: "Bloqueio preventivo em análise",
      txid_parceiro: "tr_pg_tc_flow",
    });

    const tentAfterBlocked = await db.query<{
      status_transferencia: string;
      ativa: boolean;
      concluida_em: string | null;
    }>(
      `SELECT status_transferencia, ativa, concluida_em FROM public.tentativas_transferencia_pix WHERE txid_parceiro = 'tr_pg_tc_flow'`,
    );
    expect(firstRow(tentAfterBlocked)).toEqual({
      status_transferencia: "BLOCKED",
      ativa: true,
      concluida_em: null,
    });

    const resAtivaBlk = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_TC_FLOW],
    );
    expect(firstRow(resAtivaBlk).status).toBe("ativa");

    const movsAntesDone = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1`,
      [PAG_TC_FLOW],
    );
    expect(firstRow(movsAntesDone).total).toBe(0);

    // A.3) Conclui BLOCKED -> DONE e envia TRANSFER_CREATED atrasado (tanto com API = DONE quanto API defasada = PENDING)
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'executado', 'tr_pg_tc_flow', now(), null, 'k', 'Pix TC Flow', 100, 'DONE') AS res`,
      [PAG_TC_FLOW, EMPRESA_A],
    );

    for (const [evtId, statusApi] of [
      ["evt_pg_tc_late_done_api_done", "DONE"],
      ["evt_pg_tc_late_done_api_pending", "PENDING"],
    ] as const) {
      const resLateDone = await processarWebhookAsaasRequest(
        criarRequest({
          id: evtId,
          event: "TRANSFER_CREATED",
          transfer: { id: "tr_pg_tc_flow", externalReference: PAG_TC_FLOW, status: "PENDING" },
        }),
        {
          supabaseAdmin: supabaseAdminPg,
          obterCobrancaAsaas: vi.fn(),
          obterTransferenciaAsaas: vi.fn().mockResolvedValue({
            id: "tr_pg_tc_flow",
            status: statusApi,
            value: 1,
            externalReference: PAG_TC_FLOW,
          }),
          webhookToken: WEBHOOK_TOKEN,
          asaasApiKey: API_KEY,
        },
      );
      expect(resLateDone.status).toBe(200);
      expect(await resLateDone.text()).toBe("ok");
    }

    const pagFinalFlow = await db.query<{
      status: string;
      erro: string | null;
      txid_parceiro: string;
    }>(`SELECT status::text, erro, txid_parceiro FROM public.pagamentos WHERE id = $1`, [
      PAG_TC_FLOW,
    ]);
    expect(firstRow(pagFinalFlow)).toEqual({
      status: "executado",
      erro: null,
      txid_parceiro: "tr_pg_tc_flow",
    });

    const tentFinalFlow = await db.query<{ status_transferencia: string }>(
      `SELECT status_transferencia FROM public.tentativas_transferencia_pix WHERE txid_parceiro = 'tr_pg_tc_flow'`,
    );
    expect(firstRow(tentFinalFlow).status_transferencia).toBe("DONE");

    const movsFinalFlow = await db.query<{ tipo: string; total: number }>(
      `SELECT tipo::text, COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1 GROUP BY tipo`,
      [PAG_TC_FLOW],
    );
    expect(movsFinalFlow.rows).toEqual([{ tipo: "debito", total: 1 }]);

    const resFinalFlow = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_TC_FLOW],
    );
    expect(firstRow(resFinalFlow).status).toBe("consolidada");

    // -------------------------------------------------------------------------
    // B) PAG_TC_ROT: Tentativa #1 rotacionada -> TRANSFER_CREATED atrasado na janela e após Tentativa #2
    // -------------------------------------------------------------------------
    await execComoRole(
      db,
      "authenticated",
      USER_FIN_A,
      `SELECT public.iniciar_processamento_pagamento_pix($1) AS res`,
      [PAG_TC_ROT],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_pg_tc_rot_t1') AS res`,
      [PAG_TC_ROT],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.rotacionar_tentativa_pagamento_pix($1::uuid, 'tr_pg_tc_rot_t1', 'FAILED', $2::text, 100, 'Falha T1') AS res`,
      [PAG_TC_ROT, PAG_TC_ROT],
    );

    // B.1) Na janela pós-rotação (txid_parceiro = NULL): TRANSFER_CREATED da tentativa #1 é bloqueado pela RPC
    const resRotWindow = await processarWebhookAsaasRequest(
      criarRequest({
        id: "evt_pg_tc_rot_window",
        event: "TRANSFER_CREATED",
        transfer: { id: "tr_pg_tc_rot_t1", externalReference: PAG_TC_ROT },
      }),
      {
        supabaseAdmin: supabaseAdminPg,
        obterCobrancaAsaas: vi.fn(),
        obterTransferenciaAsaas: vi.fn().mockResolvedValue({
          id: "tr_pg_tc_rot_t1",
          status: "PENDING",
          value: 1,
          externalReference: PAG_TC_ROT,
        }),
        webhookToken: WEBHOOK_TOKEN,
        asaasApiKey: API_KEY,
      },
    );
    expect(resRotWindow.status).toBe(200);
    expect(await resRotWindow.text()).toBe("revisao_manual");

    const pagWindow = await db.query<{ status: string; txid_parceiro: string | null }>(
      `SELECT status::text, txid_parceiro FROM public.pagamentos WHERE id = $1`,
      [PAG_TC_ROT],
    );
    expect(firstRow(pagWindow)).toEqual({ status: "processando", txid_parceiro: null });

    // B.2) Registra Tentativa #2 em BANK_PROCESSING -> TRANSFER_CREATED da Tentativa #1 não toca Tentativa #2
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.registrar_txid_pagamento_pix($1, 'tr_pg_tc_rot_t2') AS res`,
      [PAG_TC_ROT],
    );
    await execComoRole(
      db,
      "service_role",
      null,
      `SELECT public.efetivar_pagamento_pix_db($1, $2, 'processando', 'tr_pg_tc_rot_t2', null, null, 'k', null, 100, 'BANK_PROCESSING') AS res`,
      [PAG_TC_ROT, EMPRESA_A],
    );

    const resRotAfterT2 = await processarWebhookAsaasRequest(
      criarRequest({
        id: "evt_pg_tc_rot_after_t2",
        event: "TRANSFER_CREATED",
        transfer: { id: "tr_pg_tc_rot_t1", externalReference: PAG_TC_ROT },
      }),
      {
        supabaseAdmin: supabaseAdminPg,
        obterCobrancaAsaas: vi.fn(),
        obterTransferenciaAsaas: vi.fn().mockResolvedValue({
          id: "tr_pg_tc_rot_t1",
          status: "PENDING",
          value: 1,
          externalReference: PAG_TC_ROT,
        }),
        webhookToken: WEBHOOK_TOKEN,
        asaasApiKey: API_KEY,
      },
    );
    expect(resRotAfterT2.status).toBe(200);
    expect(await resRotAfterT2.text()).toBe("revisao_manual");

    // Reenvio duplicado de evt_pg_tc_rot_after_t2 (já em revisao_manual) -> idempotência real sem chamar API
    const getApiDupRot = vi.fn();
    const resDupRot = await processarWebhookAsaasRequest(
      criarRequest({
        id: "evt_pg_tc_rot_after_t2",
        event: "TRANSFER_CREATED",
        transfer: { id: "tr_pg_tc_rot_t1", externalReference: PAG_TC_ROT },
      }),
      {
        supabaseAdmin: supabaseAdminPg,
        obterCobrancaAsaas: vi.fn(),
        obterTransferenciaAsaas: getApiDupRot,
        webhookToken: WEBHOOK_TOKEN,
        asaasApiKey: API_KEY,
      },
    );
    expect(resDupRot.status).toBe(200);
    expect(getApiDupRot).not.toHaveBeenCalled();

    // Verifica integridade completa da Tentativa #2, reserva, movimentos e lease no banco real
    const pagRotFinal = await db.query<{ status: string; txid_parceiro: string }>(
      `SELECT status::text, txid_parceiro FROM public.pagamentos WHERE id = $1`,
      [PAG_TC_ROT],
    );
    expect(firstRow(pagRotFinal)).toEqual({
      status: "processando",
      txid_parceiro: "tr_pg_tc_rot_t2",
    });

    const histRot = await db.query<{
      numero_tentativa: number;
      txid_parceiro: string;
      status_transferencia: string;
      ativa: boolean;
    }>(
      `SELECT numero_tentativa, txid_parceiro, status_transferencia, ativa
       FROM public.tentativas_transferencia_pix
       WHERE pagamento_id = $1
       ORDER BY numero_tentativa ASC`,
      [PAG_TC_ROT],
    );
    expect(histRot.rows).toEqual([
      {
        numero_tentativa: 1,
        txid_parceiro: "tr_pg_tc_rot_t1",
        status_transferencia: "FAILED",
        ativa: false,
      },
      {
        numero_tentativa: 2,
        txid_parceiro: "tr_pg_tc_rot_t2",
        status_transferencia: "BANK_PROCESSING",
        ativa: true,
      },
    ]);

    const resRot = await db.query<{ status: string }>(
      `SELECT status FROM public.reservas_saldo WHERE pagamento_id = $1`,
      [PAG_TC_ROT],
    );
    expect(firstRow(resRot).status).toBe("ativa");

    const movsRot = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.movimentos_saldo WHERE pagamento_id = $1`,
      [PAG_TC_ROT],
    );
    expect(firstRow(movsRot).total).toBe(0);

    const leaseRot = await db.query<{ status: string }>(
      `SELECT status FROM public.webhook_eventos WHERE chave_idempotencia = 'asaas-evt:evt_pg_tc_rot_after_t2'`,
    );
    expect(firstRow(leaseRot).status).toBe("revisao_manual");
  });
});
