-- ==============================================================================
-- Migração: 20261209150000_financial_rbac_reservations_and_reconciliation.sql
-- Objetivo (Auditoria Pós-ACH-01 a ACH-11):
--   1. Diagnóstico não destrutivo de duplicidades históricas + auditoria de inconsistências (Etapa 6)
--   2. Reserva atômica de saldo por agência (public.reservas_saldo) e serialização por empresa (Etapa 3)
--   3. Separação estrita de privilégios nas RPCs financeiras (service_role para liquidação/reversão/reconciliação) (Etapa 1.1 e 1.2)
--   4. Unificação contábil entre webhook TRANSFER_DONE e fluxo síncrono de Pix (Etapa 4)
--   5. Endurecimento de RLS e REVOKE/GRANT de escrita direta nas 6 tabelas financeiras (Etapa 1.3)
-- ==============================================================================

-- 1. Tabela de auditoria de inconsistências históricas (nunca apaga lançamentos financeiros)
CREATE TABLE IF NOT EXISTS public.auditoria_inconsistencias_financeiras (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tipo_inconsistencia text NOT NULL,
  recurso_tipo text NOT NULL,
  recurso_id text NOT NULL,
  quantidade_registros integer NOT NULL DEFAULT 0,
  detalhes jsonb NOT NULL DEFAULT '{}'::jsonb,
  resolvido boolean NOT NULL DEFAULT false,
  detectado_em timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tipo_inconsistencia, recurso_id)
);

ALTER TABLE public.auditoria_inconsistencias_financeiras ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.auditoria_inconsistencias_financeiras FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.auditoria_inconsistencias_financeiras TO authenticated;
GRANT ALL ON public.auditoria_inconsistencias_financeiras TO service_role;

DROP POLICY IF EXISTS "auditoria_inconsistencias_master_leitura" ON public.auditoria_inconsistencias_financeiras;
CREATE POLICY "auditoria_inconsistencias_master_leitura"
  ON public.auditoria_inconsistencias_financeiras
  FOR SELECT TO authenticated
  USING (public.tem_papel_plataforma(auth.uid(), 'admin_master'));

-- 1.1 Diagnóstico progressivo de duplicidades históricas antes de garantir índice único
DO $$
DECLARE
  v_duplicados_cobranca integer := 0;
  v_duplicados_pag_debito integer := 0;
  v_duplicados_pag_credito integer := 0;
  v_executados_sem_debito integer := 0;
BEGIN
  -- Duplicidades de crédito por cobrança
  INSERT INTO public.auditoria_inconsistencias_financeiras (
    tipo_inconsistencia, recurso_tipo, recurso_id, quantidade_registros, detalhes
  )
  SELECT
    'credito_duplicado_cobranca',
    'cobranca',
    m.cobranca_id::text,
    COUNT(*)::integer,
    jsonb_build_object(
      'movimento_ids', array_agg(m.id ORDER BY m.criado_em),
      'soma_valores', SUM(m.valor)
    )
  FROM public.movimentos_saldo m
  WHERE m.tipo = 'credito'
    AND m.cobranca_id IS NOT NULL
  GROUP BY m.cobranca_id
  HAVING COUNT(*) > 1
  ON CONFLICT (tipo_inconsistencia, recurso_id) DO NOTHING;

  SELECT COUNT(*) INTO v_duplicados_cobranca
  FROM (
    SELECT cobranca_id
    FROM public.movimentos_saldo
    WHERE tipo = 'credito' AND cobranca_id IS NOT NULL
    GROUP BY cobranca_id
    HAVING COUNT(*) > 1
  ) dup;

  IF v_duplicados_cobranca = 0 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_movimentos_cobranca_credito
      ON public.movimentos_saldo (cobranca_id)
      WHERE (tipo = 'credito' AND cobranca_id IS NOT NULL);
  ELSE
    RAISE NOTICE '[AUDITORIA] % cobranca(s) possuem creditos duplicados em movimentos_saldo. Nenhum registro foi apagado; consulte public.auditoria_inconsistencias_financeiras e aplique ajuste contabil antes de criar idx_movimentos_cobranca_credito.', v_duplicados_cobranca;
  END IF;

  -- Duplicidades de débito por pagamento
  INSERT INTO public.auditoria_inconsistencias_financeiras (
    tipo_inconsistencia, recurso_tipo, recurso_id, quantidade_registros, detalhes
  )
  SELECT
    'debito_duplicado_pagamento',
    'pagamento',
    m.pagamento_id::text,
    COUNT(*)::integer,
    jsonb_build_object(
      'movimento_ids', array_agg(m.id ORDER BY m.criado_em),
      'soma_valores', SUM(m.valor)
    )
  FROM public.movimentos_saldo m
  WHERE m.tipo = 'debito'
    AND m.pagamento_id IS NOT NULL
  GROUP BY m.pagamento_id
  HAVING COUNT(*) > 1
  ON CONFLICT (tipo_inconsistencia, recurso_id) DO NOTHING;

  GET DIAGNOSTICS v_duplicados_pag_debito = ROW_COUNT;

  -- Duplicidades de estorno (crédito) por pagamento
  INSERT INTO public.auditoria_inconsistencias_financeiras (
    tipo_inconsistencia, recurso_tipo, recurso_id, quantidade_registros, detalhes
  )
  SELECT
    'estorno_duplicado_pagamento',
    'pagamento',
    m.pagamento_id::text,
    COUNT(*)::integer,
    jsonb_build_object(
      'movimento_ids', array_agg(m.id ORDER BY m.criado_em),
      'soma_valores', SUM(m.valor)
    )
  FROM public.movimentos_saldo m
  WHERE m.tipo = 'credito'
    AND m.pagamento_id IS NOT NULL
  GROUP BY m.pagamento_id
  HAVING COUNT(*) > 1
  ON CONFLICT (tipo_inconsistencia, recurso_id) DO NOTHING;

  GET DIAGNOSTICS v_duplicados_pag_credito = ROW_COUNT;

  -- Pagamentos executados sem débito correspondente no razão
  INSERT INTO public.auditoria_inconsistencias_financeiras (
    tipo_inconsistencia, recurso_tipo, recurso_id, quantidade_registros, detalhes
  )
  SELECT
    'pagamento_executado_sem_debito',
    'pagamento',
    p.id::text,
    1,
    jsonb_build_object(
      'valor', p.valor,
      'txid_parceiro', p.txid_parceiro,
      'executado_em', p.executado_em
    )
  FROM public.pagamentos p
  WHERE p.status = 'executado'
    AND NOT EXISTS (
      SELECT 1 FROM public.movimentos_saldo m
      WHERE m.pagamento_id = p.id AND m.tipo = 'debito'
    )
  ON CONFLICT (tipo_inconsistencia, recurso_id) DO NOTHING;

  GET DIAGNOSTICS v_executados_sem_debito = ROW_COUNT;

  IF v_duplicados_pag_debito > 0 OR v_duplicados_pag_credito > 0 OR v_executados_sem_debito > 0 THEN
    RAISE NOTICE '[AUDITORIA] Inconsistencias historicas registradas em auditoria_inconsistencias_financeiras (debitos_dup=%, estornos_dup=%, exec_sem_debito=%).',
      v_duplicados_pag_debito, v_duplicados_pag_credito, v_executados_sem_debito;
  END IF;
END $$;

-- 2. Tabela de reservas financeiras atômicas por agência e pagamento (Etapa 3)
CREATE TABLE IF NOT EXISTS public.reservas_saldo (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_id uuid NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  pagamento_id uuid NOT NULL REFERENCES public.pagamentos(id) ON DELETE CASCADE,
  valor numeric(12,2) NOT NULL CHECK (valor > 0),
  valor_centavos bigint NOT NULL CHECK (valor_centavos > 0 AND valor_centavos <= 99999999999),
  status text NOT NULL DEFAULT 'ativa' CHECK (status IN ('ativa', 'consolidada', 'liberada')),
  motivo_liberacao text,
  criado_em timestamptz NOT NULL DEFAULT now(),
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  consolidada_em timestamptz,
  liberada_em timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_reservas_saldo_pagamento_ativa_consolidada
  ON public.reservas_saldo (pagamento_id)
  WHERE (status IN ('ativa', 'consolidada'));

CREATE INDEX IF NOT EXISTS idx_reservas_saldo_empresa_ativa
  ON public.reservas_saldo (empresa_id)
  WHERE (status = 'ativa');

CREATE OR REPLACE FUNCTION public.validar_reserva_saldo_integridade()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_empresa_real uuid;
BEGIN
  v_empresa_real := public.empresa_do_pagamento(NEW.pagamento_id);
  IF v_empresa_real IS NULL OR v_empresa_real <> NEW.empresa_id THEN
    RAISE EXCEPTION 'Reserva de saldo deve pertencer à mesma agência do pagamento.';
  END IF;

  IF NEW.valor_centavos <> ROUND(NEW.valor * 100)::bigint THEN
    RAISE EXCEPTION 'Divergência entre valor decimal (%) e valor_centavos (%) na reserva.', NEW.valor, NEW.valor_centavos;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tg_reservas_saldo_integridade ON public.reservas_saldo;
CREATE TRIGGER tg_reservas_saldo_integridade
  BEFORE INSERT OR UPDATE OF empresa_id, pagamento_id, valor, valor_centavos
  ON public.reservas_saldo
  FOR EACH ROW
  EXECUTE FUNCTION public.validar_reserva_saldo_integridade();

ALTER TABLE public.reservas_saldo ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reservas_saldo FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.reservas_saldo TO authenticated;
GRANT ALL ON public.reservas_saldo TO service_role;

DROP POLICY IF EXISTS "reservas_saldo_leitura" ON public.reservas_saldo;
CREATE POLICY "reservas_saldo_leitura"
  ON public.reservas_saldo
  FOR SELECT TO authenticated
  USING (empresa_id = public.empresa_atual() OR public.eh_equipe_plataforma());

-- 2.1 Funções de saldo: saldo_empresa desconta reservas ativas (em centavos inteiros)
CREATE OR REPLACE FUNCTION public.saldo_contabil_empresa(_empresa_id uuid)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_centavos bigint;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    IF auth.uid() IS NULL THEN
      RETURN 0;
    END IF;
    IF _empresa_id IS DISTINCT FROM public.empresa_atual()
       AND NOT public.tem_papel_plataforma(auth.uid(), 'admin_master')
    THEN
      RETURN 0;
    END IF;
  END IF;

  SELECT COALESCE(
    SUM(
      CASE
        WHEN tipo = 'credito' THEN ROUND(valor * 100)::bigint
        ELSE -ROUND(valor * 100)::bigint
      END
    ),
    0
  )
  INTO v_centavos
  FROM public.movimentos_saldo
  WHERE empresa_id = _empresa_id;

  RETURN ROUND((v_centavos::numeric / 100.0), 2);
END;
$$;

CREATE OR REPLACE FUNCTION public.saldo_empresa(_empresa_id uuid)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_contabil_centavos bigint;
  v_reservado_centavos bigint;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    IF auth.uid() IS NULL THEN
      RETURN 0;
    END IF;
    IF _empresa_id IS DISTINCT FROM public.empresa_atual()
       AND NOT public.tem_papel_plataforma(auth.uid(), 'admin_master')
    THEN
      RETURN 0;
    END IF;
  END IF;

  SELECT COALESCE(
    SUM(
      CASE
        WHEN tipo = 'credito' THEN ROUND(valor * 100)::bigint
        ELSE -ROUND(valor * 100)::bigint
      END
    ),
    0
  )
  INTO v_contabil_centavos
  FROM public.movimentos_saldo
  WHERE empresa_id = _empresa_id;

  SELECT COALESCE(SUM(valor_centavos), 0)
  INTO v_reservado_centavos
  FROM public.reservas_saldo
  WHERE empresa_id = _empresa_id
    AND status = 'ativa';

  RETURN ROUND(((v_contabil_centavos - v_reservado_centavos)::numeric / 100.0), 2);
END;
$$;

REVOKE ALL ON FUNCTION public.saldo_contabil_empresa(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.saldo_contabil_empresa(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.saldo_empresa(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.saldo_empresa(uuid) TO authenticated, service_role;

-- 3. Etapa 1.1 — liquidar_cobranca_funding_asaas EXCLUSIVA de service_role
CREATE OR REPLACE FUNCTION public.liquidar_cobranca_funding_asaas(
  _parceiro_cobranca_id text,
  _valor_confirmado numeric,
  _referencia_externa text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cobranca RECORD;
  v_taxa RECORD;
  v_valor_confirmado_centavos bigint;
  v_valor_cobranca_centavos bigint;
  v_valor_taxa_centavos bigint := 0;
  v_valor_credito_centavos bigint;
  v_valor_credito numeric(12,2);
  v_tem_credito boolean;
BEGIN
  -- Exclusiva de service_role (backend confiável após consulta positiva ao Asaas)
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: liquidação de cobrança permitida somente via backend confiável (service_role).';
  END IF;

  IF _parceiro_cobranca_id IS NULL OR length(trim(_parceiro_cobranca_id)) = 0 THEN
    RAISE EXCEPTION 'Identificador da cobrança no parceiro é obrigatório.';
  END IF;

  IF _valor_confirmado IS NULL OR _valor_confirmado <= 0 THEN
    RAISE EXCEPTION 'Valor confirmado pelo parceiro é obrigatório e deve ser positivo.';
  END IF;

  IF (_valor_confirmado * 100) <> TRUNC(_valor_confirmado * 100) THEN
    RAISE EXCEPTION 'Valor confirmado possui mais de duas casas decimais.';
  END IF;

  v_valor_confirmado_centavos := ROUND(_valor_confirmado * 100)::bigint;
  IF v_valor_confirmado_centavos < 1 OR v_valor_confirmado_centavos > 99999999999 THEN
    RAISE EXCEPTION 'Valor confirmado fora do limite monetário seguro.';
  END IF;

  SELECT id, empresa_id, valor, status, descricao, parceiro_cobranca_id
  INTO v_cobranca
  FROM public.cobrancas
  WHERE parceiro_cobranca_id = _parceiro_cobranca_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Cobrança não localizada.');
  END IF;

  -- Serializa operações contábeis da mesma agência
  PERFORM pg_advisory_xact_lock(hashtextextended('saldo_empresa:' || v_cobranca.empresa_id::text, 0));

  v_valor_cobranca_centavos := ROUND(v_cobranca.valor * 100)::bigint;

  IF _referencia_externa IS NOT NULL
     AND length(trim(_referencia_externa)) > 0
     AND trim(_referencia_externa) <> v_cobranca.id::text
  THEN
    INSERT INTO public.logs_auditoria (
      empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
    ) VALUES (
      v_cobranca.empresa_id,
      'sistema',
      'cobranca_referencia_divergente_alerta',
      'cobranca',
      v_cobranca.id::text,
      'alerta',
      jsonb_build_object(
        'parceiro_cobranca_id', _parceiro_cobranca_id,
        'referencia_esperada', v_cobranca.id::text,
        'referencia_recebida', _referencia_externa
      )
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'referencia_divergente',
      'erro', 'Referência externa recebida diverge da cobrança cadastrada.'
    );
  END IF;

  IF v_cobranca.status = 'cancelado' THEN
    INSERT INTO public.logs_auditoria (
      empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
    ) VALUES (
      v_cobranca.empresa_id,
      'sistema',
      'cobranca_pagamento_apos_cancelamento_alerta',
      'cobranca',
      v_cobranca.id::text,
      'alerta',
      jsonb_build_object(
        'parceiro_cobranca_id', _parceiro_cobranca_id,
        'valor_confirmado_centavos', v_valor_confirmado_centavos
      )
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'cobranca_cancelada',
      'erro', 'Cobrança cancelada recebeu confirmação de pagamento e requer conciliação manual.'
    );
  END IF;

  IF v_valor_confirmado_centavos <> v_valor_cobranca_centavos THEN
    INSERT INTO public.logs_auditoria (
      empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
    ) VALUES (
      v_cobranca.empresa_id,
      'sistema',
      'cobranca_valor_divergente_alerta',
      'cobranca',
      v_cobranca.id::text,
      'alerta',
      jsonb_build_object(
        'parceiro_cobranca_id', _parceiro_cobranca_id,
        'valor_esperado_centavos', v_valor_cobranca_centavos,
        'valor_confirmado_centavos', v_valor_confirmado_centavos
      )
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'valor_divergente',
      'erro', format(
        'Valor confirmado pelo Asaas (%s) diverge do valor da cobrança (%s).',
        ROUND(v_valor_confirmado_centavos::numeric / 100.0, 2),
        ROUND(v_valor_cobranca_centavos::numeric / 100.0, 2)
      )
    );
  END IF;

  -- Verifica se crédito já existe (mesmo se status já estiver 'pago')
  SELECT EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE cobranca_id = v_cobranca.id AND tipo = 'credito'
  ) INTO v_tem_credito;

  IF v_cobranca.status = 'pago' AND v_tem_credito THEN
    RETURN jsonb_build_object(
      'ok', true,
      'ja_paga', true,
      'credito_verificado', true,
      'cobranca_id', v_cobranca.id
    );
  END IF;

  -- Verifica taxa pendente legada sem jamais permitir crédito negativo
  SELECT id, valor
  INTO v_taxa
  FROM public.taxas_plataforma
  WHERE cobranca_id = v_cobranca.id
    AND status = 'pendente'
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    v_valor_taxa_centavos := ROUND(COALESCE(v_taxa.valor, 0) * 100)::bigint;
    IF v_valor_taxa_centavos > v_valor_cobranca_centavos THEN
      INSERT INTO public.logs_auditoria (
        empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
      ) VALUES (
        v_cobranca.empresa_id,
        'sistema',
        'cobranca_taxa_superior_alerta',
        'cobranca',
        v_cobranca.id::text,
        'alerta',
        jsonb_build_object(
          'cobranca_valor_centavos', v_valor_cobranca_centavos,
          'taxa_valor_centavos', v_valor_taxa_centavos
        )
      );
      RETURN jsonb_build_object(
        'ok', false,
        'motivo', 'taxa_superior_cobranca',
        'erro', 'Taxa associada excede o valor da cobrança; liquidação bloqueada para auditoria.'
      );
    END IF;
  END IF;

  v_valor_credito_centavos := v_valor_cobranca_centavos - v_valor_taxa_centavos;
  v_valor_credito := ROUND(v_valor_credito_centavos::numeric / 100.0, 2);

  IF v_cobranca.status <> 'pago' THEN
    UPDATE public.cobrancas
    SET status = 'pago',
        pago_em = COALESCE(pago_em, now())
    WHERE id = v_cobranca.id;
  END IF;

  IF NOT v_tem_credito THEN
    INSERT INTO public.movimentos_saldo (
      empresa_id,
      tipo,
      valor,
      descricao,
      cobranca_id
    ) VALUES (
      v_cobranca.empresa_id,
      'credito',
      v_valor_credito,
      'Cobrança paga — ' || v_cobranca.descricao,
      v_cobranca.id
    );
  END IF;

  UPDATE public.fundings
  SET status = 'available',
      valor_disponivel = v_valor_credito,
      referencia_parceiro = _parceiro_cobranca_id
  WHERE cobranca_id = v_cobranca.id
    AND status = 'pending';

  IF v_taxa.id IS NOT NULL THEN
    UPDATE public.taxas_plataforma
    SET status = 'cobrada'
    WHERE id = v_taxa.id;
  END IF;

  INSERT INTO public.logs_auditoria (
    empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_cobranca.empresa_id,
    'sistema',
    'cobranca_funding_liquidada_asaas',
    'cobranca',
    v_cobranca.id::text,
    'sucesso',
    jsonb_build_object(
      'parceiro_cobranca_id', _parceiro_cobranca_id,
      'valor_confirmado_centavos', v_valor_confirmado_centavos,
      'valor_credito_centavos', v_valor_credito_centavos
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'cobranca_id', v_cobranca.id,
    'valor_credito', v_valor_credito,
    'valor_credito_centavos', v_valor_credito_centavos
  );
END;
$$;

-- 4. Etapa 3 & 1.2 — iniciar_processamento_pagamento_pix com reserva atômica por agência
CREATE OR REPLACE FUNCTION public.iniciar_processamento_pagamento_pix(_pagamento_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_empresa_pagamento uuid;
  v_valor_centavos bigint;
  v_contabil_centavos bigint;
  v_reservado_centavos bigint;
  v_disponivel_centavos bigint;
  v_reserva_id uuid;
BEGIN
  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não localizado ou fechamento desvinculado.');
  END IF;

  -- Rejeita explicitamente anon ou chamadas sem auth.uid() que não sejam service_role
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Acesso negado: autenticação obrigatória.';
    END IF;

    IF NOT public.eh_equipe_plataforma() THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.usuarios u
        WHERE u.id = auth.uid()
          AND u.empresa_id = v_empresa_pagamento
          AND u.ativo = true
      ) THEN
        RAISE EXCEPTION 'Acesso negado: usuário não possui vínculo ativo com a agência do pagamento.';
      END IF;

      IF NOT (
        public.tem_capacidade(auth.uid(), 'financeiro.gerenciar')
        OR public.has_role(auth.uid(), 'admin')
      ) THEN
        RAISE EXCEPTION 'Acesso negado: permissão de gestão financeira necessária para processar Pix.';
      END IF;
    END IF;
  END IF;

  -- Ordem determinística de bloqueio: empresa -> pagamento -> reserva (evita deadlock e corrida entre pagamentos distintos)
  PERFORM pg_advisory_xact_lock(hashtextextended('saldo_empresa:' || v_empresa_pagamento::text, 0));
  PERFORM 1 FROM public.empresas WHERE id = v_empresa_pagamento FOR UPDATE;

  SELECT id, valor, status, fechamento_id, chave_idempotencia, txid_parceiro
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  IF v_pagamento.status = 'executado' THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento já executado anteriormente.');
  END IF;

  IF v_pagamento.status = 'processando' THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento já está sendo processado.');
  END IF;

  IF v_pagamento.status = 'aguardando_aprovacao' THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento aguarda aprovação de segurança no Asaas.');
  END IF;

  IF v_pagamento.status = 'reconciliacao_pendente' THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento aguarda reconciliação no Asaas antes de qualquer nova tentativa.');
  END IF;

  IF v_pagamento.status NOT IN ('pendente', 'agendado', 'falhou') THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Status do pagamento não permite processamento: ' || v_pagamento.status::text);
  END IF;

  -- Impede nova reserva se já houver débito contábil ou reserva ativa/consolidada
  IF EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento já possui débito registrado no razão.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.reservas_saldo
    WHERE pagamento_id = _pagamento_id AND status IN ('ativa', 'consolidada')
  ) THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento já possui reserva financeira ativa ou consolidada.');
  END IF;

  IF v_pagamento.valor IS NULL OR v_pagamento.valor < 0.01 OR (v_pagamento.valor * 100) <> TRUNC(v_pagamento.valor * 100) THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Valor do pagamento inválido ou com mais de duas casas decimais.');
  END IF;

  v_valor_centavos := ROUND(v_pagamento.valor * 100)::bigint;
  IF v_valor_centavos < 1 OR v_valor_centavos > 99999999999 THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Valor do pagamento fora do limite permitido.');
  END IF;

  -- Cálculo atômico do saldo disponível em centavos descontando reservas ativas
  SELECT COALESCE(
    SUM(
      CASE
        WHEN tipo = 'credito' THEN ROUND(valor * 100)::bigint
        ELSE -ROUND(valor * 100)::bigint
      END
    ),
    0
  )
  INTO v_contabil_centavos
  FROM public.movimentos_saldo
  WHERE empresa_id = v_empresa_pagamento;

  SELECT COALESCE(SUM(valor_centavos), 0)
  INTO v_reservado_centavos
  FROM public.reservas_saldo
  WHERE empresa_id = v_empresa_pagamento
    AND status = 'ativa';

  v_disponivel_centavos := v_contabil_centavos - v_reservado_centavos;

  IF v_disponivel_centavos < v_valor_centavos THEN
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'saldo_insuficiente',
      'saldo_disponivel_centavos', v_disponivel_centavos,
      'valor_necessario_centavos', v_valor_centavos,
      'erro', format(
        'Saldo insuficiente: disponível R$ %s, necessário R$ %s. Adicione saldo para continuar.',
        to_char(ROUND(v_disponivel_centavos::numeric / 100.0, 2), 'FM999999990.00'),
        to_char(ROUND(v_valor_centavos::numeric / 100.0, 2), 'FM999999990.00')
      )
    );
  END IF;

  -- Reserva financeira exclusiva para este pagamento
  INSERT INTO public.reservas_saldo (
    empresa_id,
    pagamento_id,
    valor,
    valor_centavos,
    status
  ) VALUES (
    v_empresa_pagamento,
    _pagamento_id,
    ROUND(v_valor_centavos::numeric / 100.0, 2),
    v_valor_centavos,
    'ativa'
  )
  RETURNING id INTO v_reserva_id;

  UPDATE public.pagamentos
  SET status = 'processando',
      atualizado_em = now()
  WHERE id = _pagamento_id;

  INSERT INTO public.logs_auditoria (
    empresa_id, ator_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_empresa_pagamento,
    COALESCE(auth.uid(), '00000000-0000-0000-0000-000000000000'::uuid),
    CASE WHEN auth.role() = 'service_role' THEN 'sistema' ELSE 'organizacao' END,
    'pagamento_pix_reserva_criada',
    'pagamento',
    _pagamento_id::text,
    'sucesso',
    jsonb_build_object(
      'reserva_id', v_reserva_id,
      'valor_centavos', v_valor_centavos,
      'saldo_disponivel_apos_centavos', v_disponivel_centavos - v_valor_centavos
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'pagamento_id', _pagamento_id,
    'reserva_id', v_reserva_id,
    'status_anterior', v_pagamento.status::text,
    'valor', ROUND(v_valor_centavos::numeric / 100.0, 2),
    'valor_centavos', v_valor_centavos,
    'saldo_disponivel_apos_centavos', v_disponivel_centavos - v_valor_centavos
  );
END;
$$;

-- 5. Etapa 3 & 1.2 — Liberar reserva com segurança (falha 4xx confirmada ou ausência comprovada após reconciliação completa)
CREATE OR REPLACE FUNCTION public.liberar_reserva_pagamento_pix(
  _pagamento_id uuid,
  _status_final text,
  _motivo text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_empresa_pagamento uuid;
  v_reservas_liberadas integer := 0;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: liberação de reserva permitida somente via service_role.';
  END IF;

  IF _status_final NOT IN ('falhou', 'pendente') THEN
    RAISE EXCEPTION 'Status final inválido para liberação de reserva: %', _status_final;
  END IF;

  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não localizado.');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('saldo_empresa:' || v_empresa_pagamento::text, 0));
  PERFORM 1 FROM public.empresas WHERE id = v_empresa_pagamento FOR UPDATE;

  SELECT id, status, txid_parceiro
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  IF v_pagamento.status IN ('executado', 'estornado') THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento em estado terminal não pode ter reserva liberada.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento já possui débito contábil; utilize reversão/estorno.');
  END IF;

  IF _status_final = 'pendente' AND COALESCE(trim(v_pagamento.txid_parceiro), '') <> '' THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento já possui identificador de transferência no Asaas; não pode voltar para pendente.');
  END IF;

  UPDATE public.reservas_saldo
  SET status = 'liberada',
      motivo_liberacao = _motivo,
      liberada_em = now(),
      atualizado_em = now()
  WHERE pagamento_id = _pagamento_id
    AND status = 'ativa';

  GET DIAGNOSTICS v_reservas_liberadas = ROW_COUNT;

  UPDATE public.pagamentos
  SET status = _status_final::public.status_pagamento,
      erro = CASE WHEN _status_final = 'pendente' THEN NULL ELSE _motivo END,
      atualizado_em = now()
  WHERE id = _pagamento_id;

  INSERT INTO public.logs_auditoria (
    empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_empresa_pagamento,
    'sistema',
    'pagamento_pix_reserva_liberada',
    'pagamento',
    _pagamento_id::text,
    'sucesso',
    jsonb_build_object(
      'status_final', _status_final,
      'motivo', _motivo,
      'reservas_liberadas', v_reservas_liberadas
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'status', _status_final,
    'reservas_liberadas', v_reservas_liberadas
  );
END;
$$;

-- 6. Etapa 1.2 & 3 — marcar_pagamento_reconciliacao_pendente EXCLUSIVA de service_role (mantém reserva ativa)
CREATE OR REPLACE FUNCTION public.marcar_pagamento_reconciliacao_pendente(
  _pagamento_id uuid,
  _motivo text,
  _txid text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_empresa_pagamento uuid;
  v_txid_limpo text := NULLIF(trim(COALESCE(_txid, '')), '');
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: marcação de reconciliação pendente permitida somente via service_role.';
  END IF;

  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não localizado.');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('saldo_empresa:' || v_empresa_pagamento::text, 0));
  PERFORM 1 FROM public.empresas WHERE id = v_empresa_pagamento FOR UPDATE;

  SELECT id, status, txid_parceiro
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  IF v_pagamento.status IN ('executado', 'estornado') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'erro', 'Pagamento já está em estado terminal: ' || v_pagamento.status::text
    );
  END IF;

  -- Reserva financeira permanece ATIVA para proteger o saldo até a reconciliação definitiva
  UPDATE public.pagamentos
  SET status = 'reconciliacao_pendente',
      txid_parceiro = COALESCE(v_txid_limpo, txid_parceiro),
      parceiro_transferencia_id = COALESCE(v_txid_limpo, parceiro_transferencia_id),
      erro = _motivo,
      atualizado_em = now()
  WHERE id = _pagamento_id;

  INSERT INTO public.logs_auditoria (
    empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_empresa_pagamento,
    'sistema',
    'pagamento_pix_reconciliacao_pendente',
    'pagamento',
    _pagamento_id::text,
    'alerta',
    jsonb_build_object(
      'motivo', _motivo,
      'txid', COALESCE(v_txid_limpo, v_pagamento.txid_parceiro)
    )
  );

  RETURN jsonb_build_object('ok', true, 'status', 'reconciliacao_pendente');
END;
$$;

-- 7. Etapa 4 & 1.2 — Consolidação transacional única de Pix (usada por webhook TRANSFER_DONE e fluxo síncrono)
-- Remove assinatura antiga (8 args) para eliminar qualquer overload ou GRANT residual a authenticated
DROP FUNCTION IF EXISTS public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text);

CREATE OR REPLACE FUNCTION public.efetivar_pagamento_pix_db(
  _pagamento_id uuid,
  _empresa_id uuid,
  _status_final text,
  _txid text,
  _executado_em timestamptz,
  _erro text,
  _chave_pix text,
  _descricao_debito text,
  _valor_confirmado_centavos bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_status_enum public.status_pagamento;
  v_status_destino public.status_pagamento;
  v_empresa_pagamento uuid;
  v_valor_pagamento_centavos bigint;
  v_txid_limpo text := NULLIF(trim(COALESCE(_txid, '')), '');
  v_tem_debito boolean;
  v_debito_inserido boolean := false;
BEGIN
  -- Exclusiva de service_role (backend confiável / webhook / reconciliação)
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: consolidação contábil de Pix permitida somente via service_role.';
  END IF;

  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não localizado.');
  END IF;

  IF _empresa_id IS NOT NULL AND _empresa_id <> v_empresa_pagamento THEN
    RAISE EXCEPTION 'Acesso negado: empresa informada divergente da organização dona do pagamento.';
  END IF;

  IF _status_final NOT IN ('processando', 'aguardando_aprovacao', 'executado') THEN
    RAISE EXCEPTION 'Status final inválido para efetivação de Pix: %', _status_final;
  END IF;
  v_status_enum := _status_final::public.status_pagamento;

  -- Ordem determinística de bloqueio: empresa -> pagamento -> reserva -> movimentos_saldo
  PERFORM pg_advisory_xact_lock(hashtextextended('saldo_empresa:' || v_empresa_pagamento::text, 0));
  PERFORM 1 FROM public.empresas WHERE id = v_empresa_pagamento FOR UPDATE;

  SELECT id, valor, status, txid_parceiro, executado_em, chave_pix_destino
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  IF v_pagamento.status = 'estornado' THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento estornado não pode ser efetivado novamente.');
  END IF;

  v_valor_pagamento_centavos := ROUND(v_pagamento.valor * 100)::bigint;

  -- Validação exata de valor em centavos quando informado pelo provedor
  IF _valor_confirmado_centavos IS NOT NULL AND _valor_confirmado_centavos <> v_valor_pagamento_centavos THEN
    INSERT INTO public.logs_auditoria (
      empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
    ) VALUES (
      v_empresa_pagamento,
      'sistema',
      'pagamento_pix_valor_divergente_alerta',
      'pagamento',
      _pagamento_id::text,
      'alerta',
      jsonb_build_object(
        'valor_esperado_centavos', v_valor_pagamento_centavos,
        'valor_confirmado_centavos', _valor_confirmado_centavos,
        'txid', COALESCE(v_txid_limpo, v_pagamento.txid_parceiro)
      )
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'valor_divergente',
      'erro', 'Valor confirmado no provedor diverge do valor do pagamento.'
    );
  END IF;

  -- Validação de identidade da transferência (impede associar txid distinto ao mesmo pagamento)
  IF v_pagamento.txid_parceiro IS NOT NULL
     AND length(trim(v_pagamento.txid_parceiro)) > 0
     AND v_txid_limpo IS NOT NULL
     AND v_pagamento.txid_parceiro <> v_txid_limpo
  THEN
    INSERT INTO public.logs_auditoria (
      empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
    ) VALUES (
      v_empresa_pagamento,
      'sistema',
      'pagamento_pix_txid_divergente_alerta',
      'pagamento',
      _pagamento_id::text,
      'alerta',
      jsonb_build_object(
        'txid_atual', v_pagamento.txid_parceiro,
        'txid_recebido', v_txid_limpo
      )
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_divergente',
      'erro', 'Identificador da transferência no provedor diverge do já associado ao pagamento.'
    );
  END IF;

  IF v_status_enum = 'executado' AND COALESCE(v_txid_limpo, NULLIF(trim(COALESCE(v_pagamento.txid_parceiro, '')), '')) IS NULL THEN
    RAISE EXCEPTION 'Pagamento não pode ser marcado como executado sem txid confirmado do provedor.';
  END IF;

  -- Se já estava executado, nunca regride status (ex.: chamada síncrona 'processando' após webhook 'executado')
  IF v_pagamento.status = 'executado' THEN
    v_status_destino := 'executado'::public.status_pagamento;
  ELSE
    v_status_destino := v_status_enum;
  END IF;

  -- Garante exatamente um débito no razão ANTES de concluir (mesmo se o pagamento já estava 'executado')
  SELECT EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  ) INTO v_tem_debito;

  IF NOT v_tem_debito THEN
    INSERT INTO public.movimentos_saldo (
      empresa_id,
      tipo,
      valor,
      descricao,
      pagamento_id
    ) VALUES (
      v_empresa_pagamento,
      'debito',
      ROUND(v_valor_pagamento_centavos::numeric / 100.0, 2),
      COALESCE(NULLIF(trim(COALESCE(_descricao_debito, '')), ''), 'Pix enviado ao colaborador'),
      _pagamento_id
    );
    v_debito_inserido := true;
  END IF;

  -- Consolida a reserva financeira na mesma transação
  UPDATE public.reservas_saldo
  SET status = 'consolidada',
      consolidada_em = COALESCE(consolidada_em, now()),
      atualizado_em = now()
  WHERE pagamento_id = _pagamento_id
    AND status = 'ativa';

  UPDATE public.pagamentos
  SET status = v_status_destino,
      txid_parceiro = COALESCE(v_txid_limpo, txid_parceiro),
      parceiro_transferencia_id = COALESCE(v_txid_limpo, parceiro_transferencia_id),
      executado_em = CASE
        WHEN v_status_destino = 'executado' THEN COALESCE(executado_em, _executado_em, now())
        ELSE COALESCE(_executado_em, executado_em)
      END,
      erro = CASE WHEN v_status_destino = 'executado' THEN NULL ELSE _erro END,
      chave_pix_destino = COALESCE(_chave_pix, chave_pix_destino),
      atualizado_em = now()
  WHERE id = _pagamento_id;

  -- Invariante absoluta: nunca permite status executado sem débito correspondente no razão
  IF v_status_destino = 'executado' AND NOT EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  ) THEN
    RAISE EXCEPTION 'Invariante violada: pagamento executado sem débito correspondente em movimentos_saldo.';
  END IF;

  INSERT INTO public.logs_auditoria (
    empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_empresa_pagamento,
    'sistema',
    'pagamento_pix_consolidado',
    'pagamento',
    _pagamento_id::text,
    'sucesso',
    jsonb_build_object(
      'status_anterior', v_pagamento.status::text,
      'status_destino', v_status_destino::text,
      'txid', COALESCE(v_txid_limpo, v_pagamento.txid_parceiro),
      'valor_centavos', v_valor_pagamento_centavos,
      'debito_inserido', v_debito_inserido
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'status', v_status_destino::text,
    'ja_executado', (v_pagamento.status = 'executado'),
    'debito_verificado', true,
    'debito_inserido', v_debito_inserido
  );
END;
$$;

-- 8. Etapa 4 & 1.2 — Reversão / Estorno transacional EXCLUSIVA de service_role
CREATE OR REPLACE FUNCTION public.reverter_transferencia_pagamento_pix(
  _pagamento_id uuid,
  _status_final text,
  _motivo text,
  _descricao_credito text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_mov_debito RECORD;
  v_status_enum public.status_pagamento;
  v_desc text;
  v_empresa_pagamento uuid;
  v_estornado boolean := false;
  v_reservas_liberadas integer := 0;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: reversão/estorno de Pix permitido somente via service_role.';
  END IF;

  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  IF _status_final NOT IN ('falhou', 'estornado') THEN
    RAISE EXCEPTION 'Status final inválido para reversão de Pix: %', _status_final;
  END IF;
  v_status_enum := _status_final::public.status_pagamento;

  PERFORM pg_advisory_xact_lock(hashtextextended('saldo_empresa:' || v_empresa_pagamento::text, 0));
  PERFORM 1 FROM public.empresas WHERE id = v_empresa_pagamento FOR UPDATE;

  SELECT id, valor, status
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  -- Não permite marcar pagamento já executado como 'falhou' (apenas 'estornado')
  IF v_pagamento.status = 'executado' AND v_status_enum = 'falhou' THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento executado não pode regredir para falhou.');
  END IF;

  -- Libera qualquer reserva ativa pendente
  UPDATE public.reservas_saldo
  SET status = 'liberada',
      motivo_liberacao = _motivo,
      liberada_em = now(),
      atualizado_em = now()
  WHERE pagamento_id = _pagamento_id
    AND status = 'ativa';
  GET DIAGNOSTICS v_reservas_liberadas = ROW_COUNT;

  -- Atualiza status apenas se não estiver tentando rebaixar 'estornado' para 'falhou'
  IF NOT (v_pagamento.status = 'estornado' AND v_status_enum <> 'estornado') THEN
    UPDATE public.pagamentos
    SET status = v_status_enum,
        erro = _motivo,
        atualizado_em = now()
    WHERE id = _pagamento_id;
  END IF;

  -- Verifica se houve débito original e garante crédito de devolução único
  SELECT id, empresa_id, valor
  INTO v_mov_debito
  FROM public.movimentos_saldo
  WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  LIMIT 1;

  IF FOUND THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.movimentos_saldo
      WHERE pagamento_id = _pagamento_id AND tipo = 'credito'
    ) THEN
      v_desc := COALESCE(_descricao_credito, 'Estorno de Pix (' || _status_final || ')');
      INSERT INTO public.movimentos_saldo (
        empresa_id,
        tipo,
        valor,
        descricao,
        pagamento_id
      ) VALUES (
        v_empresa_pagamento,
        'credito',
        v_mov_debito.valor,
        v_desc,
        _pagamento_id
      );
      v_estornado := true;
    END IF;
  END IF;

  INSERT INTO public.logs_auditoria (
    empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_empresa_pagamento,
    'sistema',
    'pagamento_pix_revertido',
    'pagamento',
    _pagamento_id::text,
    'sucesso',
    jsonb_build_object(
      'status_anterior', v_pagamento.status::text,
      'status_final', CASE WHEN v_pagamento.status = 'estornado' THEN 'estornado' ELSE v_status_enum::text END,
      'motivo', _motivo,
      'estornado', v_estornado,
      'reservas_liberadas', v_reservas_liberadas
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'status', CASE WHEN v_pagamento.status = 'estornado' THEN 'estornado' ELSE v_status_enum::text END,
    'estornado', v_estornado,
    'ja_estornado', (v_pagamento.status = 'estornado'),
    'reservas_liberadas', v_reservas_liberadas
  );
END;
$$;

-- 9. Reforço do trigger da máquina de estados de pagamentos (exige txid para status 'executado')
CREATE OR REPLACE FUNCTION public.tg_validar_transicao_pagamento()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status = 'executado' AND COALESCE(trim(NEW.txid_parceiro), '') = '' THEN
    RAISE EXCEPTION 'Pagamento não pode assumir status executado sem txid confirmado do provedor.';
  END IF;

  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'executado' AND NEW.status <> 'estornado' THEN
    RAISE EXCEPTION 'Transição inválida de pagamento: % -> %', OLD.status, NEW.status;
  END IF;

  IF OLD.status = 'estornado' THEN
    RAISE EXCEPTION 'Transição inválida de pagamento estornado: % -> %', OLD.status, NEW.status;
  END IF;

  IF OLD.status = 'falhou' AND NEW.status = 'executado' AND COALESCE(trim(NEW.txid_parceiro), '') = '' THEN
    RAISE EXCEPTION 'Transição inválida: pagamento falhou não pode virar executado sem confirmação do provedor.';
  END IF;

  IF OLD.status = 'reconciliacao_pendente' AND NEW.status = 'processando' AND COALESCE(trim(NEW.txid_parceiro), '') = '' THEN
    RAISE EXCEPTION 'Pagamento em reconciliação pendente exige confirmação no provedor antes de novo envio.';
  END IF;

  RETURN NEW;
END;
$$;

-- 10. Etapa 1.2 — REVOKE/GRANT explícito em TODAS as RPCs financeiras
REVOKE ALL ON FUNCTION public.adquirir_lease_webhook(text, text, jsonb, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adquirir_lease_webhook(text, text, jsonb, integer, integer, text) TO service_role;

REVOKE ALL ON FUNCTION public.concluir_lease_webhook(text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.concluir_lease_webhook(text, uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.liquidar_cobranca_funding_asaas(text, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.liquidar_cobranca_funding_asaas(text, numeric, text) TO service_role;

REVOKE ALL ON FUNCTION public.liquidar_fatura_plataforma_asaas(uuid, text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.liquidar_fatura_plataforma_asaas(uuid, text, numeric) TO service_role;

REVOKE ALL ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint) TO service_role;

REVOKE ALL ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.marcar_pagamento_reconciliacao_pendente(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marcar_pagamento_reconciliacao_pendente(uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.liberar_reserva_pagamento_pix(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.liberar_reserva_pagamento_pix(uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.iniciar_processamento_pagamento_pix(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.iniciar_processamento_pagamento_pix(uuid) TO authenticated, service_role;

-- 11. Etapa 1.3 — Remoção de políticas antigas de escrita ampla e REVOKE de escrita direta nas 6 tabelas financeiras

-- 11.1 movimentos_saldo (razão financeiro imutável pelo cliente)
DROP POLICY IF EXISTS "movimentos_all" ON public.movimentos_saldo;
DROP POLICY IF EXISTS "movimentos_financeiro_escrita" ON public.movimentos_saldo;
DROP POLICY IF EXISTS "plataforma le movimentos" ON public.movimentos_saldo;
DROP POLICY IF EXISTS "movimentos_leitura" ON public.movimentos_saldo;
CREATE POLICY "movimentos_leitura"
  ON public.movimentos_saldo
  FOR SELECT TO authenticated
  USING (empresa_id = public.empresa_atual() OR public.eh_equipe_plataforma());

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.movimentos_saldo FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.movimentos_saldo TO authenticated;
GRANT ALL ON public.movimentos_saldo TO service_role;

-- 11.2 taxas_plataforma
DROP POLICY IF EXISTS "taxas_all" ON public.taxas_plataforma;
DROP POLICY IF EXISTS "taxas_financeiro_escrita" ON public.taxas_plataforma;
DROP POLICY IF EXISTS "plataforma le taxas" ON public.taxas_plataforma;
DROP POLICY IF EXISTS "taxas_leitura" ON public.taxas_plataforma;
CREATE POLICY "taxas_leitura"
  ON public.taxas_plataforma
  FOR SELECT TO authenticated
  USING (empresa_id = public.empresa_atual() OR public.eh_equipe_plataforma());

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.taxas_plataforma FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.taxas_plataforma TO authenticated;
GRANT ALL ON public.taxas_plataforma TO service_role;

-- 11.3 faturas_plataforma
DROP POLICY IF EXISTS "faturas_leitura" ON public.faturas_plataforma;
CREATE POLICY "faturas_leitura"
  ON public.faturas_plataforma
  FOR SELECT TO authenticated
  USING (empresa_id = public.empresa_atual() OR public.tem_papel_plataforma(auth.uid(), 'admin_master'));

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.faturas_plataforma FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.faturas_plataforma TO authenticated;
GRANT ALL ON public.faturas_plataforma TO service_role;

-- 11.4 fundings (escrita exclusivamente via server functions autenticadas / service_role)
DROP POLICY IF EXISTS "fundings_financeiro_escrita" ON public.fundings;
DROP POLICY IF EXISTS "fundings_financeiro_escrita_forte" ON public.fundings;
DROP POLICY IF EXISTS "fundings_leitura" ON public.fundings;
CREATE POLICY "fundings_leitura"
  ON public.fundings
  FOR SELECT TO authenticated
  USING (empresa_id = public.empresa_atual() OR public.eh_equipe_plataforma());

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.fundings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.fundings TO authenticated;
GRANT ALL ON public.fundings TO service_role;

-- 11.5 cobrancas (escrita exclusivamente via server functions autenticadas / service_role)
DROP POLICY IF EXISTS "cobrancas_all" ON public.cobrancas;
DROP POLICY IF EXISTS "cobrancas_financeiro_escrita" ON public.cobrancas;
DROP POLICY IF EXISTS "plataforma le cobrancas" ON public.cobrancas;
DROP POLICY IF EXISTS "cobrancas_leitura" ON public.cobrancas;
CREATE POLICY "cobrancas_leitura"
  ON public.cobrancas
  FOR SELECT TO authenticated
  USING (empresa_id = public.empresa_atual() OR public.eh_equipe_plataforma());

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.cobrancas FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.cobrancas TO authenticated;
GRANT ALL ON public.cobrancas TO service_role;

-- 11.6 pagamentos (escrita exclusivamente via server functions autenticadas / service_role)
DROP POLICY IF EXISTS "pagamentos_all" ON public.pagamentos;
DROP POLICY IF EXISTS "pagamentos_financeiro_escrita" ON public.pagamentos;
DROP POLICY IF EXISTS "pagamentos_financeiro_escrita_forte" ON public.pagamentos;
DROP POLICY IF EXISTS "plataforma le pagamentos" ON public.pagamentos;
DROP POLICY IF EXISTS "pagamentos_leitura" ON public.pagamentos;
CREATE POLICY "pagamentos_leitura"
  ON public.pagamentos
  FOR SELECT TO authenticated
  USING (public.empresa_do_fechamento(fechamento_id) = public.empresa_atual() OR public.eh_equipe_plataforma());

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.pagamentos FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.pagamentos TO authenticated;
GRANT ALL ON public.pagamentos TO service_role;

-- 11.7 webhook_eventos (tabela interna do backend)
REVOKE ALL ON public.webhook_eventos FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.webhook_eventos TO service_role;
