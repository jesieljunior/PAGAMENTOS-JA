-- ==============================================================================
-- Migração: 20261209235000_asaas_official_transfer_status_and_events_alignment.sql
-- Objetivo (Rodada Corretiva — Alinhamento Oficial de Status e Webhooks Asaas):
--   1. Atualiza dinamicamente a constraint CHECK de
--      public.tentativas_transferencia_pix.status_transferencia (sem duplicatas)
--      para incluir oficialmente o status BLOCKED documentado pelo Asaas,
--      mantendo separados em comentários explícitos:
--        - 7 status oficiais atuais de GET /v3/transfers/{id}:
--          PENDING, SCHEDULED, BANK_PROCESSING, BLOCKED, DONE, CANCELLED, FAILED
--        - 5 status de segurança/compatibilidade legada:
--          AWAITING_CRITICAL_ACTION_AUTHORIZATION, IN_PROCESSING, CONFIRMED,
--          REVERSED, REFUNDED
--        - 1 marcador interno exclusivo do banco (não oficial do Asaas):
--          UNKNOWN
--   2. Atualiza public.atualizar_status_tentativa_pagamento_pix(uuid, text, text, text)
--      para aceitar BLOCKED, manter BLOCKED como tentativa ativa (sem conclusão ou
--      desativação), preservar bloqueio de tentativas encerradas e impedir regressão
--      de estados terminais (DONE/CONFIRMED) ou regressão tardia BANK_PROCESSING/
--      IN_PROCESSING/BLOCKED -> PENDING/SCHEDULED.
--   3. Atualiza public.efetivar_pagamento_pix_db (mantendo exatamente a assinatura
--      única de 10 argumentos, sem criar overloads) para:
--        - Aceitar BLOCKED exclusivamente com _status_final = 'processando'
--          (rejeitando BLOCKED com 'executado' como status_oficial_incompativel).
--        - Garantir 0 débitos, 0 créditos, 0 estornos e reserva ativa em BLOCKED e
--          demais estados intermediários.
--        - Impedir regressão de pagamentos já executados/falhos/estornados por
--          eventos intermediários atrasados (PENDING, SCHEDULED, BANK_PROCESSING, BLOCKED).
--        - Impedir regressão tardia de BANK_PROCESSING/IN_PROCESSING/BLOCKED para
--          PENDING/SCHEDULED em tentativas_transferencia_pix e preservar pagamentos.erro
--          quando regressão intermediária é ignorada.
--        - Permitir evolução limpa BLOCKED -> DONE (executado com débito único e
--          consolidação de reserva) e BLOCKED -> BANK_PROCESSING.
--   4. Atualiza public.rotacionar_tentativa_pagamento_pix (mesma assinatura única de
--      6 argumentos) documentando explicitamente que BLOCKED não permite rotação de
--      TXID (somente FAILED ou CANCELLED oficiais).
--   5. Reafirma REVOKE ALL / GRANT EXECUTE TO service_role em todas as funções
--      alteradas e preservação permanente de tentativas_transferencia_pix (RLS +
--      sem DELETE).
-- ==============================================================================

-- ==============================================================================
-- 1. Atualização idempotente e sem duplicatas da constraint CHECK status_transferencia
-- ==============================================================================
DO $$
DECLARE
  v_chk RECORD;
BEGIN
  FOR v_chk IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'tentativas_transferencia_pix'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status_transferencia%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.tentativas_transferencia_pix DROP CONSTRAINT IF EXISTS %I',
      v_chk.conname
    );
  END LOOP;
END;
$$;

ALTER TABLE public.tentativas_transferencia_pix
  ADD CONSTRAINT tentativas_transferencia_pix_status_transferencia_check
  CHECK (
    status_transferencia IN (
      -- Status oficiais atuais de GET /v3/transfers/{id} (Asaas API v3):
      'PENDING',
      'SCHEDULED',
      'BANK_PROCESSING',
      'BLOCKED',
      'DONE',
      'CANCELLED',
      'FAILED',
      -- Camada separada de segurança (2FA) e compatibilidade legada:
      'AWAITING_CRITICAL_ACTION_AUTHORIZATION',
      'IN_PROCESSING',
      'CONFIRMED',
      'REVERSED',
      'REFUNDED',
      -- Marcador interno exclusivo da persistência (NÃO é status oficial do Asaas):
      'UNKNOWN'
    )
  );

-- ==============================================================================
-- 2. atualizar_status_tentativa_pagamento_pix (4 args — sem overload)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.atualizar_status_tentativa_pagamento_pix(
  _pagamento_id uuid,
  _txid text,
  _status_oficial_asaas text,
  _motivo_falha text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_empresa_pagamento uuid;
  v_txid_limpo text := NULLIF(trim(COALESCE(_txid, '')), '');
  v_status_norm text := upper(trim(COALESCE(_status_oficial_asaas, '')));
  v_tentativa RECORD;
  v_eh_terminal boolean;
  v_desativar boolean;
  v_regressao_ignorada boolean := false;
  v_status_persistido text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: atualização de tentativa Pix permitida somente via service_role.';
  END IF;

  IF v_txid_limpo IS NULL THEN
    RAISE EXCEPTION 'Identificador da transferência (txid) é obrigatório.';
  END IF;

  IF v_status_norm NOT IN (
    'PENDING',
    'SCHEDULED',
    'BANK_PROCESSING',
    'BLOCKED',
    'DONE',
    'CANCELLED',
    'FAILED',
    'AWAITING_CRITICAL_ACTION_AUTHORIZATION',
    'IN_PROCESSING',
    'CONFIRMED',
    'REVERSED',
    'REFUNDED',
    'UNKNOWN'
  ) THEN
    RAISE EXCEPTION 'Status oficial do Asaas não suportado para tentativa Pix: %', COALESCE(_status_oficial_asaas, 'NULL');
  END IF;

  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Pagamento não localizado.');
  END IF;

  SELECT id, numero_tentativa, status_transferencia, ativa
  INTO v_tentativa
  FROM public.tentativas_transferencia_pix
  WHERE pagamento_id = _pagamento_id
    AND txid_parceiro = v_txid_limpo
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'tentativa_nao_encontrada', 'erro', 'Tentativa Pix não localizada para atualização.');
  END IF;

  -- Tentativa encerrada nunca regride nem é reativada por evento tardio
  IF NOT v_tentativa.ativa THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_atualizacao_tentativa_encerrada',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid', v_txid_limpo,
        'numero_tentativa', v_tentativa.numero_tentativa,
        'status_atual', v_tentativa.status_transferencia,
        'status_recebido', v_status_norm
      ),
      v_empresa_pagamento,
      'pagamento_pix_atualizacao_tentativa_encerrada_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_tentativa_encerrada',
      'erro', 'Tentativa Pix já encerrada não pode ter seu status alterado.'
    );
  END IF;

  -- Proteção contra regressão de estado terminal ou regressão tardia intermediária
  -- (ex.: DONE -> PENDING/BLOCKED ou BANK_PROCESSING/BLOCKED -> PENDING/SCHEDULED)
  IF (v_tentativa.status_transferencia IN ('DONE', 'CONFIRMED')
        AND v_status_norm NOT IN ('DONE', 'CONFIRMED', 'REVERSED', 'REFUNDED'))
     OR (v_tentativa.status_transferencia IN ('BANK_PROCESSING', 'IN_PROCESSING', 'BLOCKED')
        AND v_status_norm IN ('PENDING', 'SCHEDULED'))
  THEN
    v_regressao_ignorada := true;
    v_status_persistido := v_tentativa.status_transferencia;
  ELSE
    v_status_persistido := v_status_norm;
  END IF;

  -- BLOCKED NÃO é terminal e NÃO desativa a tentativa
  v_eh_terminal := v_status_persistido IN ('DONE', 'CONFIRMED', 'FAILED', 'CANCELLED', 'REVERSED', 'REFUNDED');
  v_desativar := v_status_persistido IN ('FAILED', 'CANCELLED', 'REVERSED', 'REFUNDED');

  UPDATE public.tentativas_transferencia_pix
  SET status_transferencia = v_status_persistido,
      motivo_falha = CASE
        WHEN v_regressao_ignorada THEN motivo_falha
        ELSE COALESCE(_motivo_falha, motivo_falha)
      END,
      ultima_consulta_em = now(),
      concluida_em = CASE WHEN v_eh_terminal THEN COALESCE(concluida_em, now()) ELSE concluida_em END,
      ativa = CASE WHEN v_desativar THEN false ELSE ativa END,
      atualizado_em = now()
  WHERE id = v_tentativa.id;

  RETURN jsonb_build_object(
    'ok', true,
    'txid', v_txid_limpo,
    'status_transferencia', v_status_persistido,
    'regressao_ignorada', v_regressao_ignorada
  );
END;
$$;

-- ==============================================================================
-- 3. efetivar_pagamento_pix_db (10 args — mesma assinatura única, sem overload)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.efetivar_pagamento_pix_db(
  _pagamento_id uuid,
  _empresa_id uuid,
  _status_final text,
  _txid text,
  _executado_em timestamptz,
  _erro text,
  _chave_pix text,
  _descricao_debito text,
  _valor_confirmado_centavos bigint,
  _status_oficial_asaas text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_tentativa_existente RECORD;
  v_status_enum public.status_pagamento;
  v_status_destino public.status_pagamento;
  v_status_oficial text := upper(trim(COALESCE(_status_oficial_asaas, '')));
  v_status_tentativa_atual text := NULL;
  v_status_tentativa_destino text;
  v_regressao_ignorada boolean := false;
  v_empresa_pagamento uuid;
  v_valor_pagamento_centavos bigint;
  v_txid_limpo text := NULLIF(trim(COALESCE(_txid, '')), '');
  v_txid_efetivo text;
  v_proximo_numero integer;
  v_tem_debito boolean;
  v_debito_inserido boolean := false;
  v_reservas_consolidadas integer := 0;
  v_tinha_reserva_previa boolean := false;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: consolidação contábil de Pix permitida somente via service_role.';
  END IF;

  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Pagamento não localizado.');
  END IF;

  IF _empresa_id IS NOT NULL AND _empresa_id <> v_empresa_pagamento THEN
    RAISE EXCEPTION 'Acesso negado: empresa informada divergente da organização dona do pagamento.';
  END IF;

  IF _status_final NOT IN ('processando', 'aguardando_aprovacao', 'executado') THEN
    RAISE EXCEPTION 'Status final inválido para efetivação de Pix: %', _status_final;
  END IF;
  v_status_enum := _status_final::public.status_pagamento;

  -- Validação estrita do status oficial retornado pelo Asaas (rejeita valores não suportados)
  IF v_status_oficial NOT IN (
    'PENDING',
    'SCHEDULED',
    'BANK_PROCESSING',
    'BLOCKED',
    'DONE',
    'CANCELLED',
    'FAILED',
    'AWAITING_CRITICAL_ACTION_AUTHORIZATION',
    'IN_PROCESSING',
    'CONFIRMED',
    'REVERSED',
    'REFUNDED',
    'UNKNOWN'
  ) THEN
    RAISE EXCEPTION 'Status oficial do Asaas não suportado para efetivação de Pix: %', COALESCE(_status_oficial_asaas, 'NULL');
  END IF;

  -- Coerência obrigatória entre status da aplicação (_status_final) e status oficial do Asaas:
  -- BLOCKED só é permitido com _status_final = 'processando' (jamais 'executado'!).
  IF (v_status_enum = 'executado' AND v_status_oficial NOT IN ('DONE', 'CONFIRMED'))
     OR (v_status_enum = 'aguardando_aprovacao' AND v_status_oficial <> 'AWAITING_CRITICAL_ACTION_AUTHORIZATION')
     OR (v_status_enum = 'processando' AND v_status_oficial NOT IN ('PENDING', 'SCHEDULED', 'BANK_PROCESSING', 'IN_PROCESSING', 'BLOCKED'))
  THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_status_oficial_incompativel',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'status_final', _status_final,
        'status_oficial_asaas', v_status_oficial,
        'txid', v_txid_limpo
      ),
      v_empresa_pagamento,
      'pagamento_pix_status_oficial_incompativel_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'status_oficial_incompativel',
      'erro', format('Status oficial do Asaas (%s) incompatível com o status de efetivação (%s).', v_status_oficial, _status_final)
    );
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('saldo_empresa:' || v_empresa_pagamento::text, 0));
  PERFORM 1 FROM public.empresas WHERE id = v_empresa_pagamento FOR UPDATE;

  SELECT id, valor, status, txid_parceiro, executado_em, chave_pix_destino
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Pagamento não encontrado.');
  END IF;

  IF v_pagamento.status = 'estornado' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'status_terminal',
      'erro', 'Pagamento estornado não pode ser efetivado novamente.'
    );
  END IF;

  -- Pagamento definitivamente falho não pode regredir para intermediário via evento atrasado
  IF v_pagamento.status = 'falhou' AND v_status_enum <> 'executado' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'status_terminal',
      'erro', 'Pagamento já falhou e não pode regredir para estado intermediário.'
    );
  END IF;

  v_valor_pagamento_centavos := ROUND(v_pagamento.valor * 100)::bigint;

  IF v_status_enum = 'executado' THEN
    IF _valor_confirmado_centavos IS NULL
       OR _valor_confirmado_centavos <= 0
       OR _valor_confirmado_centavos > 99999999999
    THEN
      PERFORM public.registrar_divergencia_financeira(
        'pagamento_pix_valor_confirmado_ausente',
        'pagamento',
        _pagamento_id::text,
        jsonb_build_object(
          'valor_esperado_centavos', v_valor_pagamento_centavos,
          'valor_confirmado_centavos', _valor_confirmado_centavos,
          'txid', COALESCE(v_txid_limpo, v_pagamento.txid_parceiro),
          'status_oficial_asaas', v_status_oficial
        ),
        v_empresa_pagamento,
        'pagamento_pix_valor_confirmado_ausente_alerta'
      );
      RETURN jsonb_build_object(
        'ok', false,
        'motivo', 'valor_confirmado_obrigatorio',
        'erro', 'Valor confirmado em centavos pelo provedor é obrigatório, positivo e dentro do limite seguro para consolidar pagamento executado.'
      );
    END IF;
  ELSIF _valor_confirmado_centavos IS NOT NULL
        AND (_valor_confirmado_centavos <= 0 OR _valor_confirmado_centavos > 99999999999)
  THEN
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'valor_confirmado_invalido',
      'erro', 'Valor confirmado em centavos fora do limite monetário seguro.'
    );
  END IF;

  IF _valor_confirmado_centavos IS NOT NULL AND _valor_confirmado_centavos <> v_valor_pagamento_centavos THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_valor_divergente',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'valor_esperado_centavos', v_valor_pagamento_centavos,
        'valor_confirmado_centavos', _valor_confirmado_centavos,
        'txid', COALESCE(v_txid_limpo, v_pagamento.txid_parceiro),
        'status_oficial_asaas', v_status_oficial
      ),
      v_empresa_pagamento,
      'pagamento_pix_valor_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'valor_divergente',
      'erro', 'Valor confirmado no provedor diverge do valor do pagamento.'
    );
  END IF;

  -- Proteção contra eventos atrasados de tentativas antigas ou TXID de outro pagamento
  IF v_txid_limpo IS NOT NULL THEN
    SELECT id, pagamento_id, numero_tentativa, status_transferencia, ativa
    INTO v_tentativa_existente
    FROM public.tentativas_transferencia_pix
    WHERE txid_parceiro = v_txid_limpo
    FOR UPDATE;

    IF FOUND THEN
      IF v_tentativa_existente.pagamento_id <> _pagamento_id THEN
        PERFORM public.registrar_divergencia_financeira(
          'pagamento_pix_txid_outro_pagamento',
          'pagamento',
          _pagamento_id::text,
          jsonb_build_object(
            'txid_recebido', v_txid_limpo,
            'outro_pagamento_id', v_tentativa_existente.pagamento_id,
            'status_oficial_asaas', v_status_oficial
          ),
          v_empresa_pagamento,
          'pagamento_pix_txid_outro_pagamento_alerta'
        );
        RETURN jsonb_build_object(
          'ok', false,
          'motivo', 'txid_outro_pagamento',
          'erro', 'Identificador da transferência pertence a outro pagamento.'
        );
      END IF;

      IF NOT v_tentativa_existente.ativa THEN
        PERFORM public.registrar_divergencia_financeira(
          'pagamento_pix_webhook_tentativa_encerrada',
          'pagamento',
          _pagamento_id::text,
          jsonb_build_object(
            'txid_antigo', v_txid_limpo,
            'numero_tentativa_antiga', v_tentativa_existente.numero_tentativa,
            'status_tentativa_antiga', v_tentativa_existente.status_transferencia,
            'txid_atual_pagamento', v_pagamento.txid_parceiro,
            'status_pagamento_atual', v_pagamento.status::text,
            'status_oficial_recebido', v_status_oficial
          ),
          v_empresa_pagamento,
          'pagamento_pix_webhook_tentativa_encerrada_alerta'
        );
        RETURN jsonb_build_object(
          'ok', false,
          'motivo', 'txid_tentativa_encerrada',
          'erro', 'Evento referente a tentativa Pix anterior já encerrada; tentativa atual e reserva preservadas.'
        );
      END IF;

      v_status_tentativa_atual := v_tentativa_existente.status_transferencia;
    END IF;
  END IF;

  IF v_pagamento.txid_parceiro IS NOT NULL
     AND length(trim(v_pagamento.txid_parceiro)) > 0
     AND v_txid_limpo IS NOT NULL
     AND trim(v_pagamento.txid_parceiro) <> v_txid_limpo
  THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_txid_divergente',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_atual', v_pagamento.txid_parceiro,
        'txid_recebido', v_txid_limpo,
        'status_oficial_asaas', v_status_oficial
      ),
      v_empresa_pagamento,
      'pagamento_pix_txid_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_divergente',
      'erro', 'Identificador da transferência no provedor diverge do já associado ao pagamento.'
    );
  END IF;

  v_txid_efetivo := COALESCE(v_txid_limpo, NULLIF(trim(COALESCE(v_pagamento.txid_parceiro, '')), ''));

  IF v_status_enum = 'executado' AND v_txid_efetivo IS NULL THEN
    RAISE EXCEPTION 'Pagamento não pode ser marcado como executado sem txid confirmado do provedor.';
  END IF;

  -- Se o pagamento já está executado e chegou evento intermediário atrasado (PENDING, BLOCKED, etc.),
  -- mantém 'executado' intacto sem gerar novo débito nem regredir status_transferencia.
  IF v_pagamento.status = 'executado' THEN
    v_status_destino := 'executado'::public.status_pagamento;
    IF v_status_enum <> 'executado' THEN
      v_regressao_ignorada := true;
    END IF;
  ELSE
    v_status_destino := v_status_enum;
  END IF;

  -- Se a tentativa ainda não foi lida (v_txid_limpo nulo, usando txid do pagamento), busca para checar monotonicidade
  IF v_status_tentativa_atual IS NULL AND v_txid_efetivo IS NOT NULL THEN
    SELECT status_transferencia
    INTO v_status_tentativa_atual
    FROM public.tentativas_transferencia_pix
    WHERE pagamento_id = _pagamento_id
      AND txid_parceiro = v_txid_efetivo
    FOR UPDATE;
  END IF;

  -- Regra de monotonicidade para status_transferencia:
  -- 1. DONE/CONFIRMED jamais regride para status intermediário.
  -- 2. BANK_PROCESSING/IN_PROCESSING/BLOCKED jamais regride para PENDING/SCHEDULED por evento atrasado.
  IF (v_status_tentativa_atual IN ('DONE', 'CONFIRMED')
        AND v_status_oficial NOT IN ('DONE', 'CONFIRMED'))
     OR (v_status_tentativa_atual IN ('BANK_PROCESSING', 'IN_PROCESSING', 'BLOCKED')
        AND v_status_oficial IN ('PENDING', 'SCHEDULED'))
     OR (v_pagamento.status = 'executado' AND v_status_oficial NOT IN ('DONE', 'CONFIRMED'))
  THEN
    v_regressao_ignorada := true;
    v_status_tentativa_destino := COALESCE(v_status_tentativa_atual, 'DONE');
  ELSE
    v_status_tentativa_destino := v_status_oficial;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  ) INTO v_tem_debito;

  SELECT EXISTS (
    SELECT 1 FROM public.reservas_saldo
    WHERE pagamento_id = _pagamento_id AND status IN ('ativa', 'consolidada')
  ) INTO v_tinha_reserva_previa;

  -- Somente quando efetivamente consolidando 'executado' (e não em no-op de regressão tardia)
  IF v_status_destino = 'executado' AND NOT v_regressao_ignorada THEN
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
        ROUND(_valor_confirmado_centavos::numeric / 100.0, 2),
        COALESCE(NULLIF(trim(COALESCE(_descricao_debito, '')), ''), 'Pix enviado ao colaborador'),
        _pagamento_id
      );
      v_debito_inserido := true;
    END IF;

    UPDATE public.reservas_saldo
    SET status = 'consolidada',
        consolidada_em = COALESCE(consolidada_em, now()),
        atualizado_em = now()
    WHERE pagamento_id = _pagamento_id
      AND status = 'ativa';
    GET DIAGNOSTICS v_reservas_consolidadas = ROW_COUNT;

    IF NOT v_tinha_reserva_previa AND v_debito_inserido THEN
      PERFORM public.registrar_divergencia_financeira(
        'pagamento_consolidado_sem_reserva',
        'pagamento',
        _pagamento_id::text,
        jsonb_build_object(
          'txid', v_txid_efetivo,
          'valor_confirmado_centavos', _valor_confirmado_centavos,
          'status_oficial_asaas', v_status_oficial,
          'observacao', 'Transferência confirmada no Asaas consolidada sem reserva prévia ativa.'
        ),
        v_empresa_pagamento,
        'pagamento_consolidado_sem_reserva_alerta'
      );
    END IF;
  END IF;

  -- Preserva o status oficial REAL retornado pelo Asaas (inclusive BLOCKED, BANK_PROCESSING, SCHEDULED)
  -- respeitando monotonicidade contra eventos intermediários atrasados.
  IF v_txid_efetivo IS NOT NULL THEN
    UPDATE public.tentativas_transferencia_pix
    SET status_transferencia = v_status_tentativa_destino,
        motivo_falha = CASE
          WHEN v_status_destino = 'executado' THEN NULL
          WHEN v_regressao_ignorada THEN motivo_falha
          WHEN v_status_tentativa_destino = 'BLOCKED' THEN COALESCE(_erro, motivo_falha)
          ELSE motivo_falha
        END,
        ultima_consulta_em = now(),
        concluida_em = CASE
          WHEN v_status_destino = 'executado' THEN COALESCE(concluida_em, _executado_em, now())
          ELSE concluida_em
        END,
        atualizado_em = now()
    WHERE pagamento_id = _pagamento_id
      AND txid_parceiro = v_txid_efetivo;

    IF NOT FOUND AND NOT EXISTS (
      SELECT 1 FROM public.tentativas_transferencia_pix WHERE txid_parceiro = v_txid_efetivo
    ) AND NOT EXISTS (
      SELECT 1 FROM public.tentativas_transferencia_pix WHERE pagamento_id = _pagamento_id AND ativa = true
    ) THEN
      SELECT COALESCE(MAX(numero_tentativa), 0) + 1
      INTO v_proximo_numero
      FROM public.tentativas_transferencia_pix
      WHERE pagamento_id = _pagamento_id;

      INSERT INTO public.tentativas_transferencia_pix (
        pagamento_id,
        empresa_id,
        numero_tentativa,
        txid_parceiro,
        referencia_externa,
        valor_centavos,
        status_transferencia,
        ativa,
        motivo_falha,
        ultima_consulta_em,
        concluida_em
      ) VALUES (
        _pagamento_id,
        v_empresa_pagamento,
        v_proximo_numero,
        v_txid_efetivo,
        _pagamento_id::text,
        v_valor_pagamento_centavos,
        v_status_tentativa_destino,
        true,
        CASE WHEN v_status_tentativa_destino = 'BLOCKED' THEN _erro ELSE NULL END,
        now(),
        CASE WHEN v_status_destino = 'executado' THEN COALESCE(_executado_em, now()) ELSE NULL END
      );
    END IF;
  END IF;

  UPDATE public.pagamentos
  SET status = v_status_destino,
      txid_parceiro = COALESCE(v_txid_efetivo, txid_parceiro),
      parceiro_transferencia_id = COALESCE(v_txid_efetivo, parceiro_transferencia_id),
      executado_em = CASE
        WHEN v_status_destino = 'executado' THEN COALESCE(executado_em, _executado_em, now())
        ELSE COALESCE(_executado_em, executado_em)
      END,
      erro = CASE
        WHEN v_status_destino = 'executado' THEN NULL
        WHEN v_regressao_ignorada THEN erro
        ELSE _erro
      END,
      chave_pix_destino = COALESCE(_chave_pix, chave_pix_destino),
      atualizado_em = now()
  WHERE id = _pagamento_id;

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
      'status_oficial_asaas', v_status_tentativa_destino,
      'status_recebido_asaas', v_status_oficial,
      'regressao_ignorada', v_regressao_ignorada,
      'txid', v_txid_efetivo,
      'valor_centavos', v_valor_pagamento_centavos,
      'valor_confirmado_centavos', _valor_confirmado_centavos,
      'debito_inserido', v_debito_inserido,
      'reservas_consolidadas', v_reservas_consolidadas
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'status', v_status_destino::text,
    'status_oficial_asaas', v_status_tentativa_destino,
    'regressao_ignorada', v_regressao_ignorada,
    'ja_executado', (v_pagamento.status = 'executado'),
    'debito_verificado', (v_status_destino = 'executado'),
    'debito_inserido', v_debito_inserido,
    'reserva_preservada', (v_status_destino <> 'executado')
  );
END;
$$;

-- ==============================================================================
-- 4. rotacionar_tentativa_pagamento_pix (6 args — reafirma bloqueio explícito para BLOCKED)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.rotacionar_tentativa_pagamento_pix(
  _pagamento_id uuid,
  _txid_anterior text,
  _status_oficial_anterior text,
  _referencia_externa text,
  _valor_confirmado_centavos bigint,
  _motivo_falha text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_empresa_pagamento uuid;
  v_txid_limpo text := NULLIF(trim(COALESCE(_txid_anterior, '')), '');
  v_status_norm text := upper(trim(COALESCE(_status_oficial_anterior, '')));
  v_ref_limpa text := NULLIF(trim(COALESCE(_referencia_externa, '')), '');
  v_valor_pagamento_centavos bigint;
  v_tentativa RECORD;
  v_proximo_numero integer;
  v_numero_arquivado integer;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: rotação de tentativa Pix permitida somente via service_role.';
  END IF;

  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Pagamento não localizado.');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('saldo_empresa:' || v_empresa_pagamento::text, 0));
  PERFORM 1 FROM public.empresas WHERE id = v_empresa_pagamento FOR UPDATE;

  SELECT id, valor, status, txid_parceiro
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Pagamento não encontrado.');
  END IF;

  -- Somente FAILED ou CANCELLED comprovados autorizam rotação para nova tentativa.
  -- BLOCKED, PENDING, SCHEDULED, BANK_PROCESSING, 2FA, REVERSED e REFUNDED são estritamente bloqueados!
  IF v_status_norm NOT IN ('FAILED', 'CANCELLED') THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_rotacao_status_incompativel',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_anterior', v_txid_limpo,
        'status_oficial_anterior', v_status_norm
      ),
      v_empresa_pagamento,
      'pagamento_pix_rotacao_status_incompativel_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'status_nao_permite_rotacao',
      'erro', 'Somente transferências confirmadas como FAILED ou CANCELLED no Asaas autorizam nova tentativa (BLOCKED e demais estados mantêm a tentativa protegida).'
    );
  END IF;

  IF v_txid_limpo IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'txid_ausente', 'erro', 'TXID da tentativa anterior é obrigatório.');
  END IF;

  IF v_ref_limpa IS NULL OR v_ref_limpa <> _pagamento_id::text THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_rotacao_referencia_divergente',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_anterior', v_txid_limpo,
        'referencia_esperada', _pagamento_id::text,
        'referencia_recebida', _referencia_externa
      ),
      v_empresa_pagamento,
      'pagamento_pix_rotacao_referencia_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'referencia_divergente',
      'erro', 'Referência externa da transferência anterior diverge do pagamento.'
    );
  END IF;

  v_valor_pagamento_centavos := ROUND(v_pagamento.valor * 100)::bigint;
  IF _valor_confirmado_centavos IS NULL OR _valor_confirmado_centavos <> v_valor_pagamento_centavos THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_rotacao_valor_divergente',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_anterior', v_txid_limpo,
        'valor_esperado_centavos', v_valor_pagamento_centavos,
        'valor_confirmado_centavos', _valor_confirmado_centavos
      ),
      v_empresa_pagamento,
      'pagamento_pix_rotacao_valor_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'valor_divergente',
      'erro', 'Valor da tentativa anterior diverge do pagamento original.'
    );
  END IF;

  IF v_pagamento.status IN ('executado', 'estornado') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'status_terminal',
      'erro', 'Pagamento em estado terminal não permite rotação de tentativa.'
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  ) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'debito_existente',
      'erro', 'Pagamento já possui débito contábil registrado; nova tentativa bloqueada.'
    );
  END IF;

  IF v_pagamento.txid_parceiro IS NOT NULL
     AND length(trim(v_pagamento.txid_parceiro)) > 0
     AND trim(v_pagamento.txid_parceiro) <> v_txid_limpo
  THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_rotacao_txid_divergente',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_atual', v_pagamento.txid_parceiro,
        'txid_informado', v_txid_limpo
      ),
      v_empresa_pagamento,
      'pagamento_pix_rotacao_txid_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_divergente',
      'erro', 'TXID informado para rotação diverge do TXID atualmente vinculado ao pagamento.'
    );
  END IF;

  SELECT id, numero_tentativa
  INTO v_tentativa
  FROM public.tentativas_transferencia_pix
  WHERE pagamento_id = _pagamento_id
    AND txid_parceiro = v_txid_limpo
  FOR UPDATE;

  IF FOUND THEN
    UPDATE public.tentativas_transferencia_pix
    SET status_transferencia = v_status_norm,
        ativa = false,
        motivo_falha = COALESCE(_motivo_falha, motivo_falha),
        ultima_consulta_em = now(),
        concluida_em = COALESCE(concluida_em, now()),
        atualizado_em = now()
    WHERE id = v_tentativa.id;
    v_numero_arquivado := v_tentativa.numero_tentativa;
  ELSE
    SELECT COALESCE(MAX(numero_tentativa), 0) + 1
    INTO v_proximo_numero
    FROM public.tentativas_transferencia_pix
    WHERE pagamento_id = _pagamento_id;

    INSERT INTO public.tentativas_transferencia_pix (
      pagamento_id,
      empresa_id,
      numero_tentativa,
      txid_parceiro,
      referencia_externa,
      valor_centavos,
      status_transferencia,
      ativa,
      motivo_falha,
      ultima_consulta_em,
      concluida_em
    ) VALUES (
      _pagamento_id,
      v_empresa_pagamento,
      v_proximo_numero,
      v_txid_limpo,
      _pagamento_id::text,
      v_valor_pagamento_centavos,
      v_status_norm,
      false,
      _motivo_falha,
      now(),
      now()
    );
    v_numero_arquivado := v_proximo_numero;
  END IF;

  -- Libera o ponteiro ativo em pagamentos mantendo o histórico intacto em tentativas_transferencia_pix
  UPDATE public.pagamentos
  SET txid_parceiro = NULL,
      parceiro_transferencia_id = NULL,
      atualizado_em = now()
  WHERE id = _pagamento_id;

  INSERT INTO public.logs_auditoria (
    empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_empresa_pagamento,
    'sistema',
    'pagamento_pix_tentativa_rotacionada',
    'pagamento',
    _pagamento_id::text,
    'sucesso',
    jsonb_build_object(
      'txid_anterior_arquivado', v_txid_limpo,
      'numero_tentativa_arquivada', v_numero_arquivado,
      'status_oficial_anterior', v_status_norm,
      'motivo_falha', _motivo_falha
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'txid_anterior_arquivado', v_txid_limpo,
    'numero_tentativa_arquivada', v_numero_arquivado,
    'pronto_para_nova_tentativa', true
  );
END;
$$;

-- ==============================================================================
-- 5. Reafirmação explícita de privilégios mínimos e RLS (sem DELETE)
-- ==============================================================================
ALTER TABLE public.tentativas_transferencia_pix ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tentativas_transferencia_pix FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.tentativas_transferencia_pix TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.tentativas_transferencia_pix TO service_role;

REVOKE ALL ON FUNCTION public.atualizar_status_tentativa_pagamento_pix(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atualizar_status_tentativa_pagamento_pix(uuid, text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint, text) TO service_role;

REVOKE ALL ON FUNCTION public.rotacionar_tentativa_pagamento_pix(uuid, text, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rotacionar_tentativa_pagamento_pix(uuid, text, text, text, bigint, text) TO service_role;
