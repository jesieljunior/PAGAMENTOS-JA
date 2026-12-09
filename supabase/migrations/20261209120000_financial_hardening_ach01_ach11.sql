-- ==============================================================================
-- Migração: 20261209120000_financial_hardening_ach01_ach11.sql
-- Objetivo:
--   1. Adicionar estado 'reconciliacao_pendente' ao enum status_pagamento (ACH-11)
--   2. Criar índice único parcial em movimentos_saldo(cobranca_id) para crédito (ACH-02)
--   3. Implementar lease atômico com token exclusivo em webhook_eventos (ACH-07, ACH-10)
--   4. Criar RPC atômica liquidar_cobranca_funding_asaas com conferência de valor (ACH-02, ACH-03, ACH-08)
--   5. Endurecer RPCs de Pix e adicionar triggers de máquina de estados no PostgreSQL (ACH-05, ACH-11)
-- ==============================================================================

-- 1. Expansão do enum status_pagamento para resultado desconhecido (reconciliação)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_enum e
    JOIN pg_type t ON e.enumtypid = t.oid
    WHERE t.typname = 'status_pagamento'
      AND e.enumlabel = 'reconciliacao_pendente'
  ) THEN
    ALTER TYPE public.status_pagamento ADD VALUE 'reconciliacao_pendente';
  END IF;
END $$;

-- 2. Índice único parcial em movimentos_saldo para impedir crédito duplicado por cobrança
CREATE UNIQUE INDEX IF NOT EXISTS idx_movimentos_cobranca_credito
  ON public.movimentos_saldo (cobranca_id)
  WHERE (tipo = 'credito' AND cobranca_id IS NOT NULL);

-- 3. Colunas de lease exclusivo e rastreabilidade em webhook_eventos
ALTER TABLE public.webhook_eventos
  ADD COLUMN IF NOT EXISTS lease_token uuid,
  ADD COLUMN IF NOT EXISTS lease_expira_em timestamptz,
  ADD COLUMN IF NOT EXISTS evento_provedor_id text;

CREATE INDEX IF NOT EXISTS idx_webhook_eventos_lease_expira
  ON public.webhook_eventos (status, lease_expira_em)
  WHERE status = 'processando';

CREATE INDEX IF NOT EXISTS idx_webhook_eventos_provedor_id
  ON public.webhook_eventos (evento_provedor_id)
  WHERE evento_provedor_id IS NOT NULL;

-- 3.1 RPC atômica para aquisição/retomada de lease de webhook com token exclusivo
CREATE OR REPLACE FUNCTION public.adquirir_lease_webhook(
  _chave_idempotencia text,
  _evento text,
  _payload jsonb,
  _lease_segundos integer DEFAULT 300,
  _max_tentativas integer DEFAULT 5,
  _evento_provedor_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lease_token uuid := gen_random_uuid();
  v_expira timestamptz := now() + make_interval(secs => GREATEST(30, LEAST(_lease_segundos, 3600)));
  v_existente RECORD;
  v_inserido_id uuid;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Aquisição de lease de webhook permitida somente por service_role.';
  END IF;

  INSERT INTO public.webhook_eventos (
    chave_idempotencia,
    evento,
    payload,
    status,
    tentativas,
    lease_token,
    lease_expira_em,
    evento_provedor_id,
    erro,
    atualizado_em
  ) VALUES (
    _chave_idempotencia,
    _evento,
    COALESCE(_payload, '{}'::jsonb),
    'processando',
    1,
    v_lease_token,
    v_expira,
    NULLIF(trim(COALESCE(_evento_provedor_id, '')), ''),
    NULL,
    now()
  )
  ON CONFLICT (chave_idempotencia) DO NOTHING
  RETURNING id INTO v_inserido_id;

  IF v_inserido_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', true,
      'acao', 'processar',
      'evento_id', v_inserido_id,
      'lease_token', v_lease_token,
      'tentativas', 1
    );
  END IF;

  -- Conflito: bloqueia a linha para decisão atômica de retomada
  SELECT id, status, tentativas, lease_token, lease_expira_em, atualizado_em
  INTO v_existente
  FROM public.webhook_eventos
  WHERE chave_idempotencia = _chave_idempotencia
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'acao', 'erro_concorrencia');
  END IF;

  IF v_existente.status = 'processado' THEN
    RETURN jsonb_build_object('ok', true, 'acao', 'ja_processado', 'evento_id', v_existente.id);
  END IF;

  -- Ainda sob lease ativo de outra instância
  IF v_existente.status = 'processando'
     AND COALESCE(v_existente.lease_expira_em, v_existente.atualizado_em + interval '5 minutes') > now()
  THEN
    RETURN jsonb_build_object('ok', true, 'acao', 'em_processamento', 'evento_id', v_existente.id);
  END IF;

  IF COALESCE(v_existente.tentativas, 1) >= _max_tentativas THEN
    UPDATE public.webhook_eventos
    SET status = 'falhou',
        lease_token = NULL,
        lease_expira_em = NULL,
        erro = format('Limite de tentativas excedido (%s). Requer reconciliação manual.', COALESCE(v_existente.tentativas, 1)),
        atualizado_em = now()
    WHERE id = v_existente.id;

    RETURN jsonb_build_object(
      'ok', false,
      'acao', 'limite_excedido',
      'evento_id', v_existente.id,
      'tentativas', COALESCE(v_existente.tentativas, 1)
    );
  END IF;

  -- Retoma com novo lease exclusivo e incremento atômico de tentativas
  UPDATE public.webhook_eventos
  SET status = 'processando',
      tentativas = COALESCE(v_existente.tentativas, 1) + 1,
      lease_token = v_lease_token,
      lease_expira_em = v_expira,
      erro = NULL,
      atualizado_em = now()
  WHERE id = v_existente.id;

  RETURN jsonb_build_object(
    'ok', true,
    'acao', 'processar',
    'evento_id', v_existente.id,
    'lease_token', v_lease_token,
    'tentativas', COALESCE(v_existente.tentativas, 1) + 1
  );
END;
$$;

-- 3.2 RPC atômica para concluir/falhar o lease verificando posse do token
CREATE OR REPLACE FUNCTION public.concluir_lease_webhook(
  _chave_idempotencia text,
  _lease_token uuid,
  _status text,
  _erro text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Conclusão de lease de webhook permitida somente por service_role.';
  END IF;

  IF _status NOT IN ('processado', 'falhou') THEN
    RAISE EXCEPTION 'Status final de webhook inválido: %', _status;
  END IF;

  UPDATE public.webhook_eventos
  SET status = _status,
      erro = CASE WHEN _status = 'processado' THEN NULL ELSE _erro END,
      lease_token = NULL,
      lease_expira_em = NULL,
      atualizado_em = now()
  WHERE chave_idempotencia = _chave_idempotencia
    AND lease_token = _lease_token;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'lease_perdido');
  END IF;

  RETURN jsonb_build_object('ok', true, 'status', _status);
END;
$$;

-- 4. RPC atômica para liquidação de cobrança de funding / cliente com conferência de valor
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
  v_valor_taxa numeric := 0;
  v_valor_credito numeric;
BEGIN
  IF _parceiro_cobranca_id IS NULL OR length(trim(_parceiro_cobranca_id)) = 0 THEN
    RAISE EXCEPTION 'Identificador da cobrança no parceiro é obrigatório.';
  END IF;

  IF _valor_confirmado IS NULL OR _valor_confirmado <= 0 THEN
    RAISE EXCEPTION 'Valor confirmado pelo parceiro é obrigatório e deve ser positivo.';
  END IF;

  -- Bloqueio pessimista da cobrança para impedir duplo crédito concorrente
  SELECT id, empresa_id, valor, status, descricao, parceiro_cobranca_id
  INTO v_cobranca
  FROM public.cobrancas
  WHERE parceiro_cobranca_id = _parceiro_cobranca_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Cobrança não localizada.');
  END IF;

  -- Autorização: service_role ou usuário autenticado com vínculo ativo e permissão financeira na agência
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Acesso negado: autenticação obrigatória.';
    END IF;

    IF NOT public.eh_equipe_plataforma() THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.usuarios u
        WHERE u.id = auth.uid()
          AND u.empresa_id = v_cobranca.empresa_id
          AND u.ativo = true
      ) THEN
        RAISE EXCEPTION 'Acesso negado: usuário sem vínculo ativo com a agência da cobrança.';
      END IF;

      IF NOT (
        public.tem_capacidade(auth.uid(), 'financeiro.gerenciar')
        OR public.has_role(auth.uid(), 'admin')
      ) THEN
        RAISE EXCEPTION 'Acesso negado: permissão financeira necessária para liquidar cobrança.';
      END IF;
    END IF;
  END IF;

  -- Validação de referência externa quando presente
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

  -- Idempotência: cobrança já liquidada
  IF v_cobranca.status = 'pago' THEN
    RETURN jsonb_build_object('ok', true, 'ja_paga', true, 'cobranca_id', v_cobranca.id);
  END IF;

  -- Cobrança cancelada não é reativada automaticamente (QA-026)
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
        'valor_confirmado', _valor_confirmado
      )
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'cobranca_cancelada',
      'erro', 'Cobrança cancelada recebeu confirmação de pagamento e requer conciliação manual.'
    );
  END IF;

  -- Conferência obrigatória de igualdade de valor em centavos (ACH-03 / ACH-08 / QA-021)
  IF round(_valor_confirmado, 2) <> round(v_cobranca.valor, 2) THEN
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
        'valor_esperado', round(v_cobranca.valor, 2),
        'valor_confirmado', round(_valor_confirmado, 2)
      )
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'valor_divergente',
      'erro', format(
        'Valor confirmado pelo Asaas (%s) diverge do valor da cobrança (%s).',
        round(_valor_confirmado, 2),
        round(v_cobranca.valor, 2)
      )
    );
  END IF;

  -- Verifica taxa pendente legada sem jamais permitir crédito negativo (QA-022)
  SELECT id, valor
  INTO v_taxa
  FROM public.taxas_plataforma
  WHERE cobranca_id = v_cobranca.id
    AND status = 'pendente'
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    v_valor_taxa := COALESCE(v_taxa.valor, 0);
    IF round(v_valor_taxa, 2) > round(v_cobranca.valor, 2) THEN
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
          'cobranca_valor', round(v_cobranca.valor, 2),
          'taxa_valor', round(v_valor_taxa, 2)
        )
      );
      RETURN jsonb_build_object(
        'ok', false,
        'motivo', 'taxa_superior_cobranca',
        'erro', 'Taxa associada excede o valor da cobrança; liquidação bloqueada para auditoria.'
      );
    END IF;
  END IF;

  v_valor_credito := round(v_cobranca.valor - v_valor_taxa, 2);

  UPDATE public.cobrancas
  SET status = 'pago',
      pago_em = COALESCE(pago_em, now())
  WHERE id = v_cobranca.id;

  IF NOT EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE cobranca_id = v_cobranca.id AND tipo = 'credito'
  ) THEN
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
      'valor_confirmado', round(_valor_confirmado, 2),
      'valor_credito', v_valor_credito
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'cobranca_id', v_cobranca.id,
    'valor_credito', v_valor_credito
  );
END;
$$;

-- 5. RPC para marcar pagamento em reconciliação pendente (resultado desconhecido / ACH-11)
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
BEGIN
  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não localizado.');
  END IF;

  IF auth.uid() IS NOT NULL THEN
    IF NOT public.eh_equipe_plataforma() THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.usuarios u
        WHERE u.id = auth.uid()
          AND u.empresa_id = v_empresa_pagamento
          AND u.ativo = true
      ) THEN
        RAISE EXCEPTION 'Acesso negado: usuário sem vínculo ativo com a agência do pagamento.';
      END IF;

      IF NOT (
        public.tem_capacidade(auth.uid(), 'financeiro.gerenciar')
        OR public.has_role(auth.uid(), 'admin')
      ) THEN
        RAISE EXCEPTION 'Acesso negado: permissão financeira necessária.';
      END IF;
    END IF;
  END IF;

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

  UPDATE public.pagamentos
  SET status = 'reconciliacao_pendente',
      txid_parceiro = COALESCE(_txid, txid_parceiro),
      parceiro_transferencia_id = COALESCE(_txid, parceiro_transferencia_id),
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
    jsonb_build_object('motivo', _motivo, 'txid', COALESCE(_txid, v_pagamento.txid_parceiro))
  );

  RETURN jsonb_build_object('ok', true, 'status', 'reconciliacao_pendente');
END;
$$;

-- 6. Endurecimento das RPCs existentes de Pix (bloqueio explícito de reconciliacao_pendente e remoção de fallback silencioso de enum)
CREATE OR REPLACE FUNCTION public.iniciar_processamento_pagamento_pix(_pagamento_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_empresa_pagamento uuid;
BEGIN
  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não localizado ou fechamento desvinculado.');
  END IF;

  IF auth.uid() IS NOT NULL THEN
    IF NOT (public.eh_equipe_plataforma()) THEN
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

  SELECT id, valor, status, fechamento_id, chave_idempotencia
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

  IF v_pagamento.status = 'reconciliacao_pendente' THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento aguarda reconciliação no Asaas antes de qualquer nova tentativa.');
  END IF;

  IF v_pagamento.status NOT IN ('pendente', 'agendado', 'falhou') THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Status do pagamento não permite processamento: ' || v_pagamento.status::text);
  END IF;

  UPDATE public.pagamentos
  SET status = 'processando',
      atualizado_em = now()
  WHERE id = _pagamento_id;

  RETURN jsonb_build_object(
    'ok', true,
    'pagamento_id', _pagamento_id,
    'status_anterior', v_pagamento.status::text,
    'valor', v_pagamento.valor
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.efetivar_pagamento_pix_db(
  _pagamento_id uuid,
  _empresa_id uuid,
  _status_final text,
  _txid text,
  _executado_em timestamptz,
  _erro text,
  _chave_pix text,
  _descricao_debito text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_status_enum public.status_pagamento;
  v_empresa_pagamento uuid;
BEGIN
  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não localizado.');
  END IF;

  IF _empresa_id IS NOT NULL AND _empresa_id <> v_empresa_pagamento THEN
    RAISE EXCEPTION 'Acesso negado: empresa informada divergente da organização dona do pagamento.';
  END IF;

  IF auth.uid() IS NOT NULL THEN
    IF NOT (public.eh_equipe_plataforma()) THEN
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
        RAISE EXCEPTION 'Acesso negado: permissão financeira necessária para efetivar pagamentos.';
      END IF;
    END IF;
  END IF;

  IF _status_final NOT IN ('processando', 'aguardando_aprovacao', 'executado') THEN
    RAISE EXCEPTION 'Status final inválido para efetivação de Pix: %', _status_final;
  END IF;
  v_status_enum := _status_final::public.status_pagamento;

  SELECT id, valor, status, txid_parceiro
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

  IF v_pagamento.status = 'executado' THEN
    -- Idempotente se já executado
    RETURN jsonb_build_object('ok', true, 'status', 'executado', 'ja_executado', true);
  END IF;

  UPDATE public.pagamentos
  SET status = v_status_enum,
      txid_parceiro = COALESCE(_txid, txid_parceiro),
      parceiro_transferencia_id = COALESCE(_txid, parceiro_transferencia_id),
      executado_em = COALESCE(_executado_em, executado_em),
      erro = _erro,
      chave_pix_destino = COALESCE(_chave_pix, chave_pix_destino),
      atualizado_em = now()
  WHERE id = _pagamento_id;

  IF NOT EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  ) THEN
    INSERT INTO public.movimentos_saldo (
      empresa_id,
      tipo,
      valor,
      descricao,
      pagamento_id
    ) VALUES (
      v_empresa_pagamento,
      'debito',
      v_pagamento.valor,
      _descricao_debito,
      _pagamento_id
    );
  END IF;

  RETURN jsonb_build_object('ok', true, 'status', v_status_enum::text);
END;
$$;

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
BEGIN
  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  IF auth.uid() IS NOT NULL THEN
    IF NOT (public.eh_equipe_plataforma()) THEN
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
        RAISE EXCEPTION 'Acesso negado: permissão financeira necessária para reverter pagamentos.';
      END IF;
    END IF;
  END IF;

  IF _status_final NOT IN ('falhou', 'estornado') THEN
    RAISE EXCEPTION 'Status final inválido para reversão de Pix: %', _status_final;
  END IF;
  v_status_enum := _status_final::public.status_pagamento;

  SELECT id, valor, status
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  -- Não rebaixa pagamento já estornado para 'falhou'
  IF v_pagamento.status = 'estornado' AND v_status_enum <> 'estornado' THEN
    RETURN jsonb_build_object('ok', true, 'status', 'estornado', 'estornado', false, 'ja_estornado', true);
  END IF;

  -- Não permite marcar pagamento já executado como 'falhou' (apenas 'estornado' via TRANSFER_REVERSED)
  IF v_pagamento.status = 'executado' AND v_status_enum = 'falhou' THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento executado não pode regredir para falhou.');
  END IF;

  UPDATE public.pagamentos
  SET status = v_status_enum,
      erro = _motivo,
      atualizado_em = now()
  WHERE id = _pagamento_id;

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

  RETURN jsonb_build_object('ok', true, 'status', v_status_enum::text, 'estornado', v_estornado);
END;
$$;

-- 7. Triggers de máquina de estados no PostgreSQL (ACH-05, QA-045 a QA-050)
CREATE OR REPLACE FUNCTION public.tg_validar_transicao_pagamento()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;

  -- Executado é terminal salvo estorno explícito (TRANSFER_REVERSED)
  IF OLD.status = 'executado' AND NEW.status <> 'estornado' THEN
    RAISE EXCEPTION 'Transição inválida de pagamento: % -> %', OLD.status, NEW.status;
  END IF;

  -- Estornado é terminal (não pode voltar para executado/processando/pendente)
  IF OLD.status = 'estornado' THEN
    RAISE EXCEPTION 'Transição inválida de pagamento estornado: % -> %', OLD.status, NEW.status;
  END IF;

  -- Falhou não pode saltar diretamente para executado sem txid confirmado do provedor
  IF OLD.status = 'falhou' AND NEW.status = 'executado' AND COALESCE(trim(NEW.txid_parceiro), '') = '' THEN
    RAISE EXCEPTION 'Transição inválida: pagamento falhou não pode virar executado sem confirmação do provedor.';
  END IF;

  -- Reconciliação pendente não pode entrar em processando cegamente
  IF OLD.status = 'reconciliacao_pendente' AND NEW.status = 'processando' AND COALESCE(trim(NEW.txid_parceiro), '') = '' THEN
    RAISE EXCEPTION 'Pagamento em reconciliação pendente exige confirmação no provedor antes de novo envio.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tg_guard_pagamentos_state_machine ON public.pagamentos;
CREATE TRIGGER tg_guard_pagamentos_state_machine
  BEFORE UPDATE OF status ON public.pagamentos
  FOR EACH ROW
  EXECUTE FUNCTION public.tg_validar_transicao_pagamento();

CREATE OR REPLACE FUNCTION public.tg_validar_transicao_cobranca()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;

  -- Cobrança paga nunca pode regredir para vencido, aguardando_pagamento ou rascunho (ACH-05)
  IF OLD.status = 'pago' AND NEW.status IN ('vencido', 'aguardando_pagamento', 'rascunho') THEN
    RAISE EXCEPTION 'Transição inválida de cobrança já paga: % -> %', OLD.status, NEW.status;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tg_guard_cobrancas_state_machine ON public.cobrancas;
CREATE TRIGGER tg_guard_cobrancas_state_machine
  BEFORE UPDATE OF status ON public.cobrancas
  FOR EACH ROW
  EXECUTE FUNCTION public.tg_validar_transicao_cobranca();

CREATE OR REPLACE FUNCTION public.tg_validar_transicao_fatura_plataforma()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;

  -- Fatura SaaS paga nunca pode regredir para vencida/pendente (ACH-05)
  IF OLD.status IN ('pago', 'paga') AND NEW.status IN ('vencida', 'pendente', 'aguardando_pagamento') THEN
    RAISE EXCEPTION 'Transição inválida de fatura SaaS já paga: % -> %', OLD.status, NEW.status;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tg_guard_faturas_plataforma_state_machine ON public.faturas_plataforma;
CREATE TRIGGER tg_guard_faturas_plataforma_state_machine
  BEFORE UPDATE OF status ON public.faturas_plataforma
  FOR EACH ROW
  EXECUTE FUNCTION public.tg_validar_transicao_fatura_plataforma();

-- 8. Privilégios restritos nas novas e atualizadas RPCs
REVOKE ALL ON FUNCTION public.adquirir_lease_webhook(text, text, jsonb, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adquirir_lease_webhook(text, text, jsonb, integer, integer, text) TO service_role;

REVOKE ALL ON FUNCTION public.concluir_lease_webhook(text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.concluir_lease_webhook(text, uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.liquidar_cobranca_funding_asaas(text, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.liquidar_cobranca_funding_asaas(text, numeric, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.marcar_pagamento_reconciliacao_pendente(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marcar_pagamento_reconciliacao_pendente(uuid, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.iniciar_processamento_pagamento_pix(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.iniciar_processamento_pagamento_pix(uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text) TO authenticated, service_role;
