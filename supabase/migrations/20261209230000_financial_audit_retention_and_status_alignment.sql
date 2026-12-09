-- ==============================================================================
-- Migração: 20261209230000_financial_audit_retention_and_status_alignment.sql
-- Objetivo (Rodada de Retenção de Auditoria, Estados Pix e Conciliação Manual):
--   1. Correção P1 (Retenção permanente do histórico Pix):
--      - Substitui ON DELETE CASCADE em public.tentativas_transferencia_pix
--        (pagamento_id e empresa_id) por ON DELETE RESTRICT de forma segura e
--        idempotente, impedindo que exclusões físicas apaguem histórico Pix.
--      - Bloqueia DELETE físico em public.tentativas_transferencia_pix por
--        privilégios SQL e trigger dedicado (preservação permanente).
--   2. Correção P2 (Alinhamento dos status oficiais do Asaas):
--      - Amplia CHECK de tentativas_transferencia_pix.status_transferencia para
--        incluir IN_PROCESSING e SCHEDULED além dos demais status oficiais.
--      - Rejeita status não suportados em atualizar_status_tentativa_pagamento_pix.
--      - Remove overload legado de 9 args de efetivar_pagamento_pix_db e cria
--        assinatura de 10 args com _status_oficial_asaas obrigatório, exigindo
--        coerência entre status da aplicação e status oficial e preservando o
--        status real do Asaas (sem rebaixar para PENDING genérico).
--   3. Proteção contra webhooks atrasados de tentativas Pix antigas/encerradas:
--      - efetivar_pagamento_pix_db, reverter_transferencia_pagamento_pix e
--        marcar_pagamento_reconciliacao_pendente rejeitam eventos de tentativas
--        já encerradas (ativa = false), preservando tentativa atual, reserva e
--        razão contábil, com auditoria persistente.
--   4. Correção P1 (Conciliação manual de faturas SaaS):
--      - Reforça validação independente de justificativa (5..500 chars após trim)
--        em public.conciliar_fatura_plataforma_manual mantendo autorização
--        exclusiva de admin_master via public.tem_papel_plataforma e service_role.
-- ==============================================================================

-- ==============================================================================
-- 1. P1 — Preservação permanente de public.tentativas_transferencia_pix
-- ==============================================================================

-- 1.1 Substituir qualquer FK ON DELETE CASCADE em pagamento_id e empresa_id por ON DELETE RESTRICT
-- sem deixar constraints duplicadas (seguro sobre bases já migradas por 20261209210000)
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'tentativas_transferencia_pix'
      AND c.contype = 'f'
      AND c.confrelid IN ('public.pagamentos'::regclass, 'public.empresas'::regclass)
  LOOP
    EXECUTE format(
      'ALTER TABLE public.tentativas_transferencia_pix DROP CONSTRAINT IF EXISTS %I',
      v_con.conname
    );
  END LOOP;
END;
$$;

ALTER TABLE public.tentativas_transferencia_pix
  ADD CONSTRAINT tentativas_transferencia_pix_pagamento_id_fkey
    FOREIGN KEY (pagamento_id) REFERENCES public.pagamentos(id) ON DELETE RESTRICT,
  ADD CONSTRAINT tentativas_transferencia_pix_empresa_id_fkey
    FOREIGN KEY (empresa_id) REFERENCES public.empresas(id) ON DELETE RESTRICT;

-- 1.2 Proibição explícita de DELETE físico no histórico de tentativas Pix
CREATE OR REPLACE FUNCTION public.impedir_exclusao_tentativas_transferencia_pix()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'Exclusão física de histórico em public.tentativas_transferencia_pix é proibida para preservar rastreabilidade financeira.';
END;
$$;

DROP TRIGGER IF EXISTS tg_impedir_delete_tentativas_transferencia_pix
  ON public.tentativas_transferencia_pix;
CREATE TRIGGER tg_impedir_delete_tentativas_transferencia_pix
  BEFORE DELETE
  ON public.tentativas_transferencia_pix
  FOR EACH ROW
  EXECUTE FUNCTION public.impedir_exclusao_tentativas_transferencia_pix();

-- Reafirma RLS e privilégios mínimos (sem DELETE nem mesmo para service_role)
ALTER TABLE public.tentativas_transferencia_pix ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tentativas_transferencia_pix FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.tentativas_transferencia_pix TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.tentativas_transferencia_pix TO service_role;

-- ==============================================================================
-- 2. P2 — Alinhamento da constraint CHECK de status_transferencia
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
      'PENDING',
      'BANK_PROCESSING',
      'IN_PROCESSING',
      'SCHEDULED',
      'AWAITING_CRITICAL_ACTION_AUTHORIZATION',
      'DONE',
      'CONFIRMED',
      'FAILED',
      'CANCELLED',
      'REVERSED',
      'REFUNDED',
      'UNKNOWN'
    )
  );

-- ==============================================================================
-- 3. P2 — atualizar_status_tentativa_pagamento_pix: lista unificada + rejeição de inválidos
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
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: atualização de tentativa Pix permitida somente via service_role.';
  END IF;

  IF v_txid_limpo IS NULL THEN
    RAISE EXCEPTION 'Identificador da transferência (txid) é obrigatório.';
  END IF;

  IF v_status_norm NOT IN (
    'PENDING',
    'BANK_PROCESSING',
    'IN_PROCESSING',
    'SCHEDULED',
    'AWAITING_CRITICAL_ACTION_AUTHORIZATION',
    'DONE',
    'CONFIRMED',
    'FAILED',
    'CANCELLED',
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

  -- Tentativa encerrada não pode regressar nem ser reativada por atualização tardia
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

  v_eh_terminal := v_status_norm IN ('DONE', 'CONFIRMED', 'FAILED', 'CANCELLED', 'REVERSED', 'REFUNDED');
  v_desativar := v_status_norm IN ('FAILED', 'CANCELLED', 'REVERSED', 'REFUNDED');

  UPDATE public.tentativas_transferencia_pix
  SET status_transferencia = CASE
        WHEN status_transferencia IN ('DONE', 'CONFIRMED') AND v_status_norm NOT IN ('DONE', 'CONFIRMED', 'REVERSED', 'REFUNDED')
          THEN status_transferencia
        ELSE v_status_norm
      END,
      motivo_falha = COALESCE(_motivo_falha, motivo_falha),
      ultima_consulta_em = now(),
      concluida_em = CASE WHEN v_eh_terminal THEN COALESCE(concluida_em, now()) ELSE concluida_em END,
      ativa = CASE WHEN v_desativar THEN false ELSE ativa END,
      atualizado_em = now()
  WHERE id = v_tentativa.id;

  RETURN jsonb_build_object('ok', true, 'txid', v_txid_limpo, 'status_transferencia', v_status_norm);
END;
$$;

-- ==============================================================================
-- 4. P2 + Seção 6 — efetivar_pagamento_pix_db com _status_oficial_asaas obrigatório (10 args)
--    Remove overload legado de 9 args para impedir consolidação sem status oficial.
-- ==============================================================================
DROP FUNCTION IF EXISTS public.efetivar_pagamento_pix_db(
  uuid, uuid, text, text, timestamptz, text, text, text, bigint
);

CREATE FUNCTION public.efetivar_pagamento_pix_db(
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

  -- Validação estrita do status oficial retornado pelo Asaas (rejeita estados não suportados)
  IF v_status_oficial NOT IN (
    'PENDING',
    'BANK_PROCESSING',
    'IN_PROCESSING',
    'SCHEDULED',
    'AWAITING_CRITICAL_ACTION_AUTHORIZATION',
    'DONE',
    'CONFIRMED',
    'FAILED',
    'CANCELLED',
    'REVERSED',
    'REFUNDED',
    'UNKNOWN'
  ) THEN
    RAISE EXCEPTION 'Status oficial do Asaas não suportado para efetivação de Pix: %', COALESCE(_status_oficial_asaas, 'NULL');
  END IF;

  -- Coerência obrigatória entre status da aplicação (_status_final) e status oficial do Asaas
  IF (v_status_enum = 'executado' AND v_status_oficial NOT IN ('DONE', 'CONFIRMED'))
     OR (v_status_enum = 'aguardando_aprovacao' AND v_status_oficial <> 'AWAITING_CRITICAL_ACTION_AUTHORIZATION')
     OR (v_status_enum = 'processando' AND v_status_oficial NOT IN ('PENDING', 'BANK_PROCESSING', 'IN_PROCESSING', 'SCHEDULED'))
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
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento estornado não pode ser efetivado novamente.');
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

  -- Proteção contra eventos atrasados de tentativas antigas ou TXID de outro pagamento (Seção 6)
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

  IF v_pagamento.status = 'executado' THEN
    v_status_destino := 'executado'::public.status_pagamento;
  ELSE
    v_status_destino := v_status_enum;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  ) INTO v_tem_debito;

  SELECT EXISTS (
    SELECT 1 FROM public.reservas_saldo
    WHERE pagamento_id = _pagamento_id AND status IN ('ativa', 'consolidada')
  ) INTO v_tinha_reserva_previa;

  IF v_status_destino = 'executado' THEN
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

  -- Preserva o status oficial REAL retornado pelo Asaas em tentativas_transferencia_pix
  -- (sem substituir BANK_PROCESSING / IN_PROCESSING / SCHEDULED / CONFIRMED por valor genérico)
  IF v_txid_efetivo IS NOT NULL THEN
    UPDATE public.tentativas_transferencia_pix
    SET status_transferencia = CASE
          WHEN status_transferencia IN ('DONE', 'CONFIRMED') AND v_status_oficial NOT IN ('DONE', 'CONFIRMED')
            THEN status_transferencia
          ELSE v_status_oficial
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
        ultima_consulta_em,
        concluida_em
      ) VALUES (
        _pagamento_id,
        v_empresa_pagamento,
        v_proximo_numero,
        v_txid_efetivo,
        _pagamento_id::text,
        v_valor_pagamento_centavos,
        v_status_oficial,
        true,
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
      erro = CASE WHEN v_status_destino = 'executado' THEN NULL ELSE _erro END,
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
      'status_oficial_asaas', v_status_oficial,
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
    'status_oficial_asaas', v_status_oficial,
    'ja_executado', (v_pagamento.status = 'executado'),
    'debito_verificado', (v_status_destino = 'executado'),
    'debito_inserido', v_debito_inserido,
    'reserva_preservada', (v_status_destino <> 'executado')
  );
END;
$$;

-- ==============================================================================
-- 5. Seção 6 — Endurecimento de reverter_transferencia_pagamento_pix contra
--    webhooks atrasados de tentativas já encerradas (mesmo após rotação de TXID)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.reverter_transferencia_pagamento_pix(
  _pagamento_id uuid,
  _status_final text,
  _motivo text,
  _descricao_credito text,
  _txid_confirmado text,
  _referencia_externa text,
  _status_oficial_asaas text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagamento RECORD;
  v_mov_debito RECORD;
  v_tentativa_existente RECORD;
  v_existe_tentativa_posterior boolean := false;
  v_status_enum public.status_pagamento;
  v_status_oficial text := upper(trim(COALESCE(_status_oficial_asaas, '')));
  v_txid_limpo text := NULLIF(trim(COALESCE(_txid_confirmado, '')), '');
  v_ref_limpa text := NULLIF(trim(COALESCE(_referencia_externa, '')), '');
  v_desc text;
  v_empresa_pagamento uuid;
  v_estornado boolean := false;
  v_reservas_liberadas integer := 0;
  v_proximo_numero integer;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: reversão/estorno de Pix permitido somente via service_role.';
  END IF;

  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Pagamento não encontrado.');
  END IF;

  IF _status_final NOT IN ('falhou', 'estornado') THEN
    RAISE EXCEPTION 'Status final inválido para reversão de Pix: %', _status_final;
  END IF;
  v_status_enum := _status_final::public.status_pagamento;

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

  IF v_txid_limpo IS NULL THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_reversao_sem_txid',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object('status_final', _status_final, 'status_oficial_asaas', v_status_oficial),
      v_empresa_pagamento,
      'pagamento_pix_reversao_sem_txid_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_ausente',
      'erro', 'Identificador confirmado da transferência no Asaas é obrigatório para reverter ou estornar.'
    );
  END IF;

  IF v_ref_limpa IS NULL OR v_ref_limpa <> _pagamento_id::text THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_reversao_referencia_divergente',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_confirmado', v_txid_limpo,
        'referencia_esperada', _pagamento_id::text,
        'referencia_recebida', _referencia_externa,
        'status_oficial_asaas', v_status_oficial
      ),
      v_empresa_pagamento,
      'pagamento_pix_reversao_referencia_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'referencia_divergente',
      'erro', 'Referência externa ausente ou divergente; reversão/estorno bloqueado e reserva mantida.'
    );
  END IF;

  -- Proteção contra eventos atrasados de tentativas antigas/encerradas ou TXID de outro pagamento
  SELECT id, pagamento_id, numero_tentativa, status_transferencia, ativa
  INTO v_tentativa_existente
  FROM public.tentativas_transferencia_pix
  WHERE txid_parceiro = v_txid_limpo
  FOR UPDATE;

  IF FOUND THEN
    IF v_tentativa_existente.pagamento_id <> _pagamento_id THEN
      PERFORM public.registrar_divergencia_financeira(
        'pagamento_pix_reversao_txid_outro_pagamento',
        'pagamento',
        _pagamento_id::text,
        jsonb_build_object(
          'txid_confirmado', v_txid_limpo,
          'outro_pagamento_id', v_tentativa_existente.pagamento_id,
          'status_oficial_asaas', v_status_oficial
        ),
        v_empresa_pagamento,
        'pagamento_pix_reversao_txid_outro_pagamento_alerta'
      );
      RETURN jsonb_build_object(
        'ok', false,
        'motivo', 'txid_outro_pagamento',
        'erro', 'Identificador da transferência pertence a outro pagamento.'
      );
    END IF;

    IF NOT v_tentativa_existente.ativa THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.tentativas_transferencia_pix
        WHERE pagamento_id = _pagamento_id
          AND numero_tentativa > v_tentativa_existente.numero_tentativa
      ) INTO v_existe_tentativa_posterior;

      -- Só permite no-op idempotente se o pagamento já está estornado na mesma tentativa final (sem rotação)
      IF v_pagamento.status = 'estornado'
         AND v_status_enum = 'estornado'
         AND NOT v_existe_tentativa_posterior
         AND NULLIF(trim(COALESCE(v_pagamento.txid_parceiro, '')), '') = v_txid_limpo
      THEN
        RETURN jsonb_build_object(
          'ok', true,
          'status', 'estornado',
          'estornado', false,
          'ja_estornado', true,
          'reservas_liberadas', 0
        );
      END IF;

      -- Em qualquer caso após rotação (ou divergência com tentativa encerrada), bloqueia sem tocar reserva/tentativa atual
      IF v_existe_tentativa_posterior
         OR NULLIF(trim(COALESCE(v_pagamento.txid_parceiro, '')), '') IS DISTINCT FROM v_txid_limpo
         OR EXISTS (
           SELECT 1 FROM public.reservas_saldo
           WHERE pagamento_id = _pagamento_id AND status = 'ativa'
         )
         OR v_pagamento.status NOT IN ('falhou', 'estornado')
      THEN
        PERFORM public.registrar_divergencia_financeira(
          'pagamento_pix_reversao_tentativa_encerrada',
          'pagamento',
          _pagamento_id::text,
          jsonb_build_object(
            'txid_antigo', v_txid_limpo,
            'numero_tentativa_antiga', v_tentativa_existente.numero_tentativa,
            'status_tentativa_antiga', v_tentativa_existente.status_transferencia,
            'txid_atual_pagamento', v_pagamento.txid_parceiro,
            'status_pagamento_atual', v_pagamento.status::text,
            'status_final_solicitado', _status_final,
            'status_oficial_asaas', v_status_oficial,
            'existe_tentativa_posterior', v_existe_tentativa_posterior
          ),
          v_empresa_pagamento,
          'pagamento_pix_reversao_tentativa_encerrada_alerta'
        );
        RETURN jsonb_build_object(
          'ok', false,
          'motivo', 'txid_tentativa_encerrada',
          'erro', 'Evento atrasado referente a tentativa Pix já encerrada não pode reverter ou alterar a tentativa atual.'
        );
      END IF;
    END IF;
  END IF;

  IF v_pagamento.txid_parceiro IS NOT NULL
     AND length(trim(v_pagamento.txid_parceiro)) > 0
     AND trim(v_pagamento.txid_parceiro) <> v_txid_limpo
  THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_reversao_txid_divergente',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_atual', v_pagamento.txid_parceiro,
        'txid_recebido', v_txid_limpo,
        'status_oficial_asaas', v_status_oficial
      ),
      v_empresa_pagamento,
      'pagamento_pix_reversao_txid_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_divergente',
      'erro', 'Identificador da transferência diverge do pagamento original; operação bloqueada.'
    );
  END IF;

  IF v_status_enum = 'estornado' AND v_status_oficial NOT IN ('REVERSED', 'REFUNDED') THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_estorno_status_incompativel',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'status_final', _status_final,
        'status_oficial_asaas', v_status_oficial,
        'txid_confirmado', v_txid_limpo
      ),
      v_empresa_pagamento,
      'pagamento_pix_estorno_status_incompativel_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'status_oficial_incompativel',
      'erro', 'Estorno exige status oficial REVERSED ou REFUNDED no Asaas.'
    );
  END IF;

  IF v_status_enum = 'falhou' AND v_status_oficial NOT IN ('FAILED', 'CANCELLED') THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_falha_status_incompativel',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'status_final', _status_final,
        'status_oficial_asaas', v_status_oficial,
        'txid_confirmado', v_txid_limpo
      ),
      v_empresa_pagamento,
      'pagamento_pix_falha_status_incompativel_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'status_oficial_incompativel',
      'erro', 'Falha de transferência exige status oficial FAILED ou CANCELLED no Asaas.'
    );
  END IF;

  IF v_pagamento.status = 'executado' AND v_status_enum = 'falhou' THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'transicao_invalida', 'erro', 'Pagamento executado não pode regredir para falhou.');
  END IF;

  IF v_pagamento.status = 'estornado' THEN
    RETURN jsonb_build_object(
      'ok', true,
      'status', 'estornado',
      'estornado', false,
      'ja_estornado', true,
      'reservas_liberadas', 0
    );
  END IF;

  -- Atualiza/arquiva tentativa em tentativas_transferencia_pix preservando o histórico
  UPDATE public.tentativas_transferencia_pix
  SET status_transferencia = v_status_oficial,
      ativa = false,
      motivo_falha = COALESCE(_motivo, motivo_falha),
      ultima_consulta_em = now(),
      concluida_em = COALESCE(concluida_em, now()),
      atualizado_em = now()
  WHERE pagamento_id = _pagamento_id
    AND txid_parceiro = v_txid_limpo;

  IF NOT FOUND AND NOT EXISTS (
    SELECT 1 FROM public.tentativas_transferencia_pix WHERE txid_parceiro = v_txid_limpo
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
      v_txid_limpo,
      _pagamento_id::text,
      ROUND(v_pagamento.valor * 100)::bigint,
      v_status_oficial,
      false,
      _motivo,
      now(),
      now()
    );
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
  SET status = v_status_enum,
      txid_parceiro = COALESCE(txid_parceiro, v_txid_limpo),
      parceiro_transferencia_id = COALESCE(parceiro_transferencia_id, v_txid_limpo),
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
      v_desc := COALESCE(NULLIF(trim(COALESCE(_descricao_credito, '')), ''), 'Estorno de Pix (' || _status_final || ')');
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
      'status_final', v_status_enum::text,
      'status_oficial_asaas', v_status_oficial,
      'txid_confirmado', v_txid_limpo,
      'motivo', _motivo,
      'estornado', v_estornado,
      'valor_estornado', CASE WHEN v_estornado THEN v_mov_debito.valor ELSE NULL END,
      'reservas_liberadas', v_reservas_liberadas
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'status', v_status_enum::text,
    'estornado', v_estornado,
    'ja_estornado', false,
    'reservas_liberadas', v_reservas_liberadas
  );
END;
$$;

-- ==============================================================================
-- 6. Seção 6 — Endurecimento de marcar_pagamento_reconciliacao_pendente para
--    não reatribuir TXID de tentativa já encerrada após rotação
-- ==============================================================================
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
  v_txid_atual text;
  v_tentativa_existente RECORD;
  v_proximo_numero integer;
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

  SELECT id, valor, status, txid_parceiro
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

  v_txid_atual := NULLIF(trim(COALESCE(v_pagamento.txid_parceiro, '')), '');

  -- NUNCA sobrescrever um TXID existente por outro diferente
  IF v_txid_atual IS NOT NULL AND v_txid_limpo IS NOT NULL AND v_txid_atual <> v_txid_limpo THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_txid_conflito_reconciliacao',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_preservado', v_txid_atual,
        'txid_recebido', v_txid_limpo,
        'motivo_solicitacao', _motivo
      ),
      v_empresa_pagamento,
      'pagamento_pix_txid_conflito_reconciliacao_alerta'
    );

    UPDATE public.pagamentos
    SET status = 'reconciliacao_pendente',
        erro = format('Conflito de TXID (%s vs %s) — requer revisão manual. %s', v_txid_atual, v_txid_limpo, COALESCE(_motivo, '')),
        atualizado_em = now()
    WHERE id = _pagamento_id;

    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_divergente',
      'conflito_txid', true,
      'status', 'reconciliacao_pendente',
      'txid_preservado', v_txid_atual,
      'txid_recebido', v_txid_limpo,
      'erro', 'Conflito de TXID detectado: o identificador original foi preservado e o pagamento encaminhado para revisão manual.'
    );
  END IF;

  IF v_txid_atual IS NULL AND v_txid_limpo IS NOT NULL THEN
    SELECT id, pagamento_id, numero_tentativa, ativa, status_transferencia
    INTO v_tentativa_existente
    FROM public.tentativas_transferencia_pix
    WHERE txid_parceiro = v_txid_limpo
    LIMIT 1;

    IF FOUND THEN
      IF v_tentativa_existente.pagamento_id <> _pagamento_id THEN
        PERFORM public.registrar_divergencia_financeira(
          'pagamento_pix_txid_outro_pagamento',
          'pagamento',
          _pagamento_id::text,
          jsonb_build_object(
            'txid_recebido', v_txid_limpo,
            'outro_pagamento_id', v_tentativa_existente.pagamento_id,
            'motivo_solicitacao', _motivo
          ),
          v_empresa_pagamento,
          'pagamento_pix_txid_outro_pagamento_alerta'
        );

        UPDATE public.pagamentos
        SET status = 'reconciliacao_pendente',
            erro = format('TXID %s pertence a outro pagamento — requer revisão manual.', v_txid_limpo),
            atualizado_em = now()
        WHERE id = _pagamento_id;

        RETURN jsonb_build_object(
          'ok', false,
          'motivo', 'txid_outro_pagamento',
          'conflito_txid', true,
          'status', 'reconciliacao_pendente',
          'erro', 'TXID recebido pertence a outro pagamento; registro protegido para revisão manual.'
        );
      END IF;

      IF NOT v_tentativa_existente.ativa THEN
        PERFORM public.registrar_divergencia_financeira(
          'pagamento_pix_reconciliacao_tentativa_encerrada',
          'pagamento',
          _pagamento_id::text,
          jsonb_build_object(
            'txid_antigo', v_txid_limpo,
            'numero_tentativa_antiga', v_tentativa_existente.numero_tentativa,
            'status_tentativa_antiga', v_tentativa_existente.status_transferencia,
            'motivo_solicitacao', _motivo
          ),
          v_empresa_pagamento,
          'pagamento_pix_reconciliacao_tentativa_encerrada_alerta'
        );
        RETURN jsonb_build_object(
          'ok', false,
          'motivo', 'txid_tentativa_encerrada',
          'conflito_txid', true,
          'erro', 'TXID informado pertence a tentativa Pix já encerrada; tentativa atual preservada.'
        );
      END IF;
    ELSE
      IF NOT EXISTS (
        SELECT 1 FROM public.tentativas_transferencia_pix
        WHERE pagamento_id = _pagamento_id AND ativa = true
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
          ativa
        ) VALUES (
          _pagamento_id,
          v_empresa_pagamento,
          v_proximo_numero,
          v_txid_limpo,
          _pagamento_id::text,
          ROUND(v_pagamento.valor * 100)::bigint,
          'UNKNOWN',
          true
        );
      END IF;
    END IF;
  END IF;

  UPDATE public.pagamentos
  SET status = 'reconciliacao_pendente',
      txid_parceiro = COALESCE(v_txid_atual, v_txid_limpo),
      parceiro_transferencia_id = COALESCE(v_txid_atual, v_txid_limpo),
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
      'txid', COALESCE(v_txid_atual, v_txid_limpo)
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'reconciliacao_pendente',
    'txid', COALESCE(v_txid_atual, v_txid_limpo)
  );
END;
$$;

-- ==============================================================================
-- 7. P1 — Reforço independente de justificativa (5..500 chars) em conciliar_fatura_plataforma_manual
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.conciliar_fatura_plataforma_manual(
  _fatura_id uuid,
  _ator_id uuid,
  _justificativa text,
  _valor numeric,
  _metodo text DEFAULT 'manual'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_fatura RECORD;
  v_assinatura_id uuid;
  v_assinaturas_count integer;
  v_justificativa_limpa text := NULLIF(trim(COALESCE(_justificativa, '')), '');
  v_metodo_limpo text := COALESCE(NULLIF(trim(COALESCE(_metodo, '')), ''), 'manual');
  v_valor_centavos bigint;
  v_total_centavos bigint;
  v_conciliado_em timestamptz := now();
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Conciliação manual de fatura SaaS permitida somente via backend confiável (service_role).';
  END IF;

  IF _ator_id IS NULL OR NOT public.tem_papel_plataforma(_ator_id, 'admin_master') THEN
    RAISE EXCEPTION 'Acesso negado: conciliação manual de fatura exige administrador master da plataforma.';
  END IF;

  IF v_justificativa_limpa IS NULL
     OR length(v_justificativa_limpa) < 5
     OR length(v_justificativa_limpa) > 500
  THEN
    RAISE EXCEPTION 'Justificativa detalhada é obrigatória (entre 5 e 500 caracteres) para conciliação manual de fatura SaaS.';
  END IF;

  IF _valor IS NULL OR _valor <= 0 OR (_valor * 100) <> TRUNC(_valor * 100) THEN
    RAISE EXCEPTION 'Valor informado para conciliação manual é inválido.';
  END IF;

  v_valor_centavos := ROUND(_valor * 100)::bigint;

  SELECT id, empresa_id, assinatura_id, plano_id, status, total, referencia_provedor
  INTO v_fatura
  FROM public.faturas_plataforma
  WHERE id = _fatura_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Fatura SaaS não encontrada.');
  END IF;

  v_total_centavos := ROUND(v_fatura.total * 100)::bigint;
  IF v_valor_centavos <> v_total_centavos THEN
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'valor_divergente',
      'erro', 'Valor informado na conciliação manual diverge do total da fatura.'
    );
  END IF;

  IF v_fatura.status IN ('pago', 'paga') THEN
    RETURN jsonb_build_object('ok', true, 'ja_paga', true, 'fatura_id', _fatura_id);
  END IF;

  IF v_fatura.status NOT IN ('pendente', 'vencida', 'aguardando_pagamento', 'em_aberto') THEN
    RAISE EXCEPTION 'Status da fatura não permite conciliação manual: %', v_fatura.status;
  END IF;

  IF v_fatura.assinatura_id IS NOT NULL THEN
    SELECT id
    INTO v_assinatura_id
    FROM public.assinaturas
    WHERE id = v_fatura.assinatura_id
      AND empresa_id = v_fatura.empresa_id
      AND plano_id = v_fatura.plano_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Assinatura vinculada à fatura não corresponde à empresa e ao plano.';
    END IF;
  ELSE
    SELECT count(*), (array_agg(id))[1]
    INTO v_assinaturas_count, v_assinatura_id
    FROM public.assinaturas
    WHERE empresa_id = v_fatura.empresa_id
      AND plano_id = v_fatura.plano_id
      AND status = 'pendente';

    IF v_assinaturas_count <> 1 THEN
      RAISE EXCEPTION 'Não foi possível resolver uma única assinatura pendente para a fatura (encontradas: %).',
        v_assinaturas_count;
    END IF;

    PERFORM 1
    FROM public.assinaturas
    WHERE id = v_assinatura_id
    FOR UPDATE;
  END IF;

  UPDATE public.faturas_plataforma
  SET status = 'pago',
      provedor = 'manual',
      referencia_provedor = COALESCE(NULLIF(trim(COALESCE(referencia_provedor, '')), ''), 'manual_' || v_metodo_limpo || '_' || _fatura_id::text),
      pago_em = v_conciliado_em,
      atualizado_em = v_conciliado_em
  WHERE id = _fatura_id;

  UPDATE public.assinaturas
  SET status = 'ativa', atualizado_em = v_conciliado_em
  WHERE id = v_assinatura_id
    AND empresa_id = v_fatura.empresa_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assinatura da fatura não foi encontrada para ativação.';
  END IF;

  INSERT INTO public.logs_auditoria (
    empresa_id, ator_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_fatura.empresa_id,
    _ator_id,
    'plataforma',
    'fatura_plataforma_conciliada_manual',
    'fatura_plataforma',
    _fatura_id::text,
    'sucesso',
    jsonb_build_object(
      'tipo_liquidacao', 'manual',
      'ator_id', _ator_id,
      'justificativa', v_justificativa_limpa,
      'metodo', v_metodo_limpo,
      'valor', ROUND(v_valor_centavos::numeric / 100.0, 2),
      'valor_centavos', v_valor_centavos,
      'conciliado_em', v_conciliado_em
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'tipo_liquidacao', 'manual',
    'fatura_id', _fatura_id,
    'empresa_id', v_fatura.empresa_id,
    'ator_id', _ator_id,
    'conciliado_em', v_conciliado_em
  );
END;
$$;

-- ==============================================================================
-- 8. REVOKE ALL / GRANT EXECUTE explícitos em 100% das funções criadas/alteradas
-- ==============================================================================
REVOKE ALL ON FUNCTION public.impedir_exclusao_tentativas_transferencia_pix() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.atualizar_status_tentativa_pagamento_pix(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atualizar_status_tentativa_pagamento_pix(uuid, text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint, text) TO service_role;

REVOKE ALL ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.marcar_pagamento_reconciliacao_pendente(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marcar_pagamento_reconciliacao_pendente(uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.conciliar_fatura_plataforma_manual(uuid, uuid, text, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.conciliar_fatura_plataforma_manual(uuid, uuid, text, numeric, text) TO service_role;
