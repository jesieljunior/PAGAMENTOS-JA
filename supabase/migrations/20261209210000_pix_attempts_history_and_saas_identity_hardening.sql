-- ==============================================================================
-- Migração: 20261209210000_pix_attempts_history_and_saas_identity_hardening.sql
-- Objetivo (Rodada de Integridade Financeira e Reconciliação Asaas):
--   1. Parte 3 (P1) — Tabela public.tentativas_transferencia_pix com histórico
--      completo de tentativas, unicidade de txid entre pagamentos e única
--      tentativa ativa por pagamento; backfill não destrutivo de legados.
--   2. Parte 3 (P1) — Controle transacional de TXID e rotação controlada:
--      - public.registrar_txid_pagamento_pix(uuid, text)
--      - public.atualizar_status_tentativa_pagamento_pix(uuid, text, text, text)
--      - public.rotacionar_tentativa_pagamento_pix(uuid, text, text, text, bigint, text)
--      - Correção de public.marcar_pagamento_reconciliacao_pendente para NUNCA
--        sobrescrever txid existente por outro txid divergente.
--      - Sincronização de tentativas em efetivar_pagamento_pix_db e
--        reverter_transferencia_pagamento_pix.
--   3. Parte 2 (P1) — Endurecimento de public.liquidar_fatura_plataforma_asaas
--      com _referencia_externa obrigatória (sem DEFAULT NULL) e remoção do
--      overload legado de 3 argumentos; criação de RPC dedicada
--      public.conciliar_fatura_plataforma_manual para conciliação administrativa
--      autorizada e auditada.
--   4. Parte 5 — REVOKE ALL / GRANT EXECUTE explícitos e RLS estrita.
-- ==============================================================================

-- ==============================================================================
-- 1. Tabela de histórico de tentativas de transferência Pix
-- ==============================================================================
CREATE TABLE IF NOT EXISTS public.tentativas_transferencia_pix (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pagamento_id uuid NOT NULL REFERENCES public.pagamentos(id) ON DELETE CASCADE,
  empresa_id uuid NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  numero_tentativa integer NOT NULL CHECK (numero_tentativa >= 1),
  txid_parceiro text NOT NULL CHECK (length(trim(txid_parceiro)) > 0),
  referencia_externa text NOT NULL CHECK (length(trim(referencia_externa)) > 0),
  valor_centavos bigint NOT NULL CHECK (valor_centavos > 0 AND valor_centavos <= 99999999999),
  status_transferencia text NOT NULL DEFAULT 'PENDING' CHECK (
    status_transferencia IN (
      'PENDING',
      'BANK_PROCESSING',
      'AWAITING_CRITICAL_ACTION_AUTHORIZATION',
      'DONE',
      'CONFIRMED',
      'FAILED',
      'CANCELLED',
      'REVERSED',
      'REFUNDED',
      'UNKNOWN'
    )
  ),
  ativa boolean NOT NULL DEFAULT true,
  motivo_falha text,
  criado_em timestamptz NOT NULL DEFAULT now(),
  ultima_consulta_em timestamptz,
  concluida_em timestamptz,
  atualizado_em timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pagamento_id, numero_tentativa)
);

-- Impede que o mesmo txid do Asaas seja associado a pagamentos diferentes
CREATE UNIQUE INDEX IF NOT EXISTS idx_tentativas_pix_txid_unique
  ON public.tentativas_transferencia_pix (txid_parceiro);

-- Garante no máximo uma tentativa ativa por pagamento (mesmo sob concorrência)
CREATE UNIQUE INDEX IF NOT EXISTS idx_tentativas_pix_pagamento_ativa_unique
  ON public.tentativas_transferencia_pix (pagamento_id)
  WHERE (ativa = true);

CREATE INDEX IF NOT EXISTS idx_tentativas_pix_pagamento_numero
  ON public.tentativas_transferencia_pix (pagamento_id, numero_tentativa DESC);

CREATE OR REPLACE FUNCTION public.validar_tentativa_transferencia_pix_integridade()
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
    RAISE EXCEPTION 'Tentativa de transferência Pix deve pertencer à mesma agência do pagamento.';
  END IF;

  IF trim(NEW.referencia_externa) <> NEW.pagamento_id::text THEN
    RAISE EXCEPTION 'Referência externa da tentativa Pix (%) deve corresponder ao pagamento (%).',
      NEW.referencia_externa, NEW.pagamento_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tg_tentativas_transferencia_pix_integridade
  ON public.tentativas_transferencia_pix;
CREATE TRIGGER tg_tentativas_transferencia_pix_integridade
  BEFORE INSERT OR UPDATE OF empresa_id, pagamento_id, referencia_externa
  ON public.tentativas_transferencia_pix
  FOR EACH ROW
  EXECUTE FUNCTION public.validar_tentativa_transferencia_pix_integridade();

ALTER TABLE public.tentativas_transferencia_pix ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tentativas_transferencia_pix FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.tentativas_transferencia_pix TO authenticated;
GRANT ALL ON public.tentativas_transferencia_pix TO service_role;

DROP POLICY IF EXISTS "tentativas_transferencia_pix_leitura" ON public.tentativas_transferencia_pix;
CREATE POLICY "tentativas_transferencia_pix_leitura"
  ON public.tentativas_transferencia_pix
  FOR SELECT TO authenticated
  USING (empresa_id = public.empresa_atual() OR public.eh_equipe_plataforma());

-- Backfill não destrutivo de pagamentos legados com txid_parceiro já preenchido.
-- Se houver txids duplicados em pagamentos históricos, registra na auditoria sem apagar nada.
DO $$
DECLARE
  v_dup RECORD;
  v_pag RECORD;
  v_emp uuid;
  v_centavos bigint;
  v_status_tr text;
BEGIN
  FOR v_dup IN
    SELECT trim(txid_parceiro) AS txid, array_agg(id ORDER BY criado_em) AS pag_ids, COUNT(*)::integer AS qtd
    FROM public.pagamentos
    WHERE txid_parceiro IS NOT NULL AND length(trim(txid_parceiro)) > 0
    GROUP BY trim(txid_parceiro)
    HAVING COUNT(*) > 1
  LOOP
    INSERT INTO public.auditoria_inconsistencias_financeiras (
      tipo_inconsistencia, recurso_tipo, recurso_id, quantidade_registros, detalhes
    ) VALUES (
      'txid_duplicado_pagamentos_legado',
      'transferencia',
      v_dup.txid,
      v_dup.qtd,
      jsonb_build_object('pagamento_ids', v_dup.pag_ids)
    )
    ON CONFLICT (tipo_inconsistencia, recurso_id) DO NOTHING;
  END LOOP;

  FOR v_pag IN
    SELECT p.id, p.valor, p.status, trim(p.txid_parceiro) AS txid, p.erro, p.criado_em, p.executado_em
    FROM public.pagamentos p
    WHERE p.txid_parceiro IS NOT NULL
      AND length(trim(p.txid_parceiro)) > 0
      AND NOT EXISTS (
        SELECT 1 FROM public.tentativas_transferencia_pix t
        WHERE t.pagamento_id = p.id OR t.txid_parceiro = trim(p.txid_parceiro)
      )
      AND (
        SELECT COUNT(*) FROM public.pagamentos p2
        WHERE trim(COALESCE(p2.txid_parceiro, '')) = trim(p.txid_parceiro)
      ) = 1
  LOOP
    v_emp := public.empresa_do_pagamento(v_pag.id);
    v_centavos := ROUND(COALESCE(v_pag.valor, 0) * 100)::bigint;
    IF v_emp IS NOT NULL AND v_centavos > 0 AND v_centavos <= 99999999999 THEN
      v_status_tr := CASE v_pag.status::text
        WHEN 'executado' THEN 'DONE'
        WHEN 'estornado' THEN 'REVERSED'
        WHEN 'falhou' THEN 'FAILED'
        WHEN 'aguardando_aprovacao' THEN 'AWAITING_CRITICAL_ACTION_AUTHORIZATION'
        ELSE 'PENDING'
      END;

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
        criado_em,
        concluida_em
      ) VALUES (
        v_pag.id,
        v_emp,
        1,
        v_pag.txid,
        v_pag.id::text,
        v_centavos,
        v_status_tr,
        (v_pag.status::text NOT IN ('falhou', 'estornado')),
        CASE WHEN v_pag.status::text IN ('falhou', 'estornado') THEN v_pag.erro ELSE NULL END,
        COALESCE(v_pag.criado_em, now()),
        CASE WHEN v_pag.status::text IN ('executado', 'falhou', 'estornado') THEN COALESCE(v_pag.executado_em, now()) ELSE NULL END
      )
      ON CONFLICT DO NOTHING;
    ELSE
      INSERT INTO public.auditoria_inconsistencias_financeiras (
        tipo_inconsistencia, recurso_tipo, recurso_id, quantidade_registros, detalhes
      ) VALUES (
        'pagamento_legado_incompativel_tentativa',
        'pagamento',
        v_pag.id::text,
        1,
        jsonb_build_object('txid', v_pag.txid, 'valor', v_pag.valor, 'empresa_resolvida', v_emp)
      )
      ON CONFLICT (tipo_inconsistencia, recurso_id) DO NOTHING;
    END IF;
  END LOOP;
END $$;

-- ==============================================================================
-- 2. RPCs seguras de histórico de tentativas e controle estrito de TXID
-- ==============================================================================

-- 2.1 Registrar TXID com persistência confirmada e rastreio na tabela de tentativas
CREATE OR REPLACE FUNCTION public.registrar_txid_pagamento_pix(
  _pagamento_id uuid,
  _txid text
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
  v_valor_centavos bigint;
  v_outro_pagamento uuid;
  v_tentativa_existente RECORD;
  v_tentativa_ativa RECORD;
  v_proximo_numero integer;
  v_atualizados integer := 0;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: registro de txid permitido somente via service_role.';
  END IF;

  IF v_txid_limpo IS NULL THEN
    RAISE EXCEPTION 'Identificador da transferência (txid) é obrigatório.';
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

  -- Impede vincular um txid que já pertence a outro pagamento
  SELECT pagamento_id INTO v_outro_pagamento
  FROM public.tentativas_transferencia_pix
  WHERE txid_parceiro = v_txid_limpo
    AND pagamento_id <> _pagamento_id
  LIMIT 1;

  IF v_outro_pagamento IS NULL THEN
    SELECT id INTO v_outro_pagamento
    FROM public.pagamentos
    WHERE txid_parceiro = v_txid_limpo
      AND id <> _pagamento_id
    LIMIT 1;
  END IF;

  IF v_outro_pagamento IS NOT NULL THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_txid_outro_pagamento',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_recebido', v_txid_limpo,
        'outro_pagamento_id', v_outro_pagamento
      ),
      v_empresa_pagamento,
      'pagamento_pix_txid_outro_pagamento_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_outro_pagamento',
      'erro', 'Identificador da transferência já está vinculado a outro pagamento.'
    );
  END IF;

  -- Bloqueia sobrescrita silenciosa de txid diferente do já ativo no pagamento
  IF v_pagamento.txid_parceiro IS NOT NULL
     AND length(trim(v_pagamento.txid_parceiro)) > 0
     AND trim(v_pagamento.txid_parceiro) <> v_txid_limpo
  THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_txid_divergente',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_atual', v_pagamento.txid_parceiro,
        'txid_recebido', v_txid_limpo
      ),
      v_empresa_pagamento,
      'pagamento_pix_txid_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_divergente',
      'erro', 'Pagamento já possui outro txid persistido; substituição exige rotação controlada após confirmação de falha.'
    );
  END IF;

  IF v_pagamento.status NOT IN ('processando', 'reconciliacao_pendente', 'aguardando_aprovacao', 'executado') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'status_invalido',
      'erro', 'Status atual do pagamento não permite vinculação de txid: ' || v_pagamento.status::text
    );
  END IF;

  v_valor_centavos := ROUND(v_pagamento.valor * 100)::bigint;

  -- Verifica se este txid já foi registrado no histórico deste pagamento (idempotência ou reuso indevido de tentativa encerrada)
  SELECT id, numero_tentativa, ativa, status_transferencia
  INTO v_tentativa_existente
  FROM public.tentativas_transferencia_pix
  WHERE pagamento_id = _pagamento_id
    AND txid_parceiro = v_txid_limpo
  FOR UPDATE;

  IF FOUND THEN
    IF NOT v_tentativa_existente.ativa THEN
      PERFORM public.registrar_divergencia_financeira(
        'pagamento_pix_txid_tentativa_encerrada',
        'pagamento',
        _pagamento_id::text,
        jsonb_build_object(
          'txid_recebido', v_txid_limpo,
          'numero_tentativa', v_tentativa_existente.numero_tentativa,
          'status_transferencia', v_tentativa_existente.status_transferencia
        ),
        v_empresa_pagamento,
        'pagamento_pix_txid_tentativa_encerrada_alerta'
      );
      RETURN jsonb_build_object(
        'ok', false,
        'motivo', 'txid_tentativa_encerrada',
        'erro', 'Este txid pertence a uma tentativa anterior encerrada e não pode ser reativado.'
      );
    END IF;

    UPDATE public.pagamentos
    SET txid_parceiro = v_txid_limpo,
        parceiro_transferencia_id = v_txid_limpo,
        atualizado_em = now()
    WHERE id = _pagamento_id;

    RETURN jsonb_build_object(
      'ok', true,
      'txid', v_txid_limpo,
      'persistido', true,
      'idempotente', true,
      'numero_tentativa', v_tentativa_existente.numero_tentativa
    );
  END IF;

  -- Impede criar segunda tentativa ativa se ainda existir outra tentativa ativa registrada
  SELECT id, numero_tentativa, txid_parceiro
  INTO v_tentativa_ativa
  FROM public.tentativas_transferencia_pix
  WHERE pagamento_id = _pagamento_id
    AND ativa = true
  FOR UPDATE;

  IF FOUND THEN
    PERFORM public.registrar_divergencia_financeira(
      'pagamento_pix_tentativa_ativa_conflitante',
      'pagamento',
      _pagamento_id::text,
      jsonb_build_object(
        'txid_ativo', v_tentativa_ativa.txid_parceiro,
        'numero_tentativa_ativa', v_tentativa_ativa.numero_tentativa,
        'txid_recebido', v_txid_limpo
      ),
      v_empresa_pagamento,
      'pagamento_pix_tentativa_ativa_conflitante_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'txid_divergente',
      'erro', 'Já existe uma tentativa ativa registrada para este pagamento.'
    );
  END IF;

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
    v_valor_centavos,
    'PENDING',
    true
  );

  UPDATE public.pagamentos
  SET txid_parceiro = v_txid_limpo,
      parceiro_transferencia_id = v_txid_limpo,
      atualizado_em = now()
  WHERE id = _pagamento_id;
  GET DIAGNOSTICS v_atualizados = ROW_COUNT;

  IF v_atualizados <> 1 THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Falha ao confirmar persistência do txid.');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'txid', v_txid_limpo,
    'persistido', true,
    'idempotente', false,
    'numero_tentativa', v_proximo_numero
  );
END;
$$;

-- 2.2 Atualizar consulta/status de uma tentativa específica sem trocar TXID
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
  v_eh_terminal boolean;
  v_desativar boolean;
  v_atualizadas integer := 0;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: atualização de tentativa Pix permitida somente via service_role.';
  END IF;

  IF v_txid_limpo IS NULL THEN
    RAISE EXCEPTION 'Identificador da transferência (txid) é obrigatório.';
  END IF;

  IF v_status_norm NOT IN (
    'PENDING', 'BANK_PROCESSING', 'AWAITING_CRITICAL_ACTION_AUTHORIZATION',
    'DONE', 'CONFIRMED', 'FAILED', 'CANCELLED', 'REVERSED', 'REFUNDED', 'UNKNOWN'
  ) THEN
    v_status_norm := 'UNKNOWN';
  END IF;

  v_empresa_pagamento := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_pagamento IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Pagamento não localizado.');
  END IF;

  v_eh_terminal := v_status_norm IN ('DONE', 'CONFIRMED', 'FAILED', 'CANCELLED', 'REVERSED', 'REFUNDED');
  v_desativar := v_status_norm IN ('FAILED', 'CANCELLED', 'REVERSED', 'REFUNDED');

  UPDATE public.tentativas_transferencia_pix
  SET status_transferencia = v_status_norm,
      motivo_falha = COALESCE(_motivo_falha, motivo_falha),
      ultima_consulta_em = now(),
      concluida_em = CASE WHEN v_eh_terminal THEN COALESCE(concluida_em, now()) ELSE concluida_em END,
      ativa = CASE WHEN v_desativar THEN false ELSE ativa END,
      atualizado_em = now()
  WHERE pagamento_id = _pagamento_id
    AND txid_parceiro = v_txid_limpo;

  GET DIAGNOSTICS v_atualizadas = ROW_COUNT;

  IF v_atualizadas = 0 THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'tentativa_nao_encontrada', 'erro', 'Tentativa Pix não localizada para atualização.');
  END IF;

  RETURN jsonb_build_object('ok', true, 'txid', v_txid_limpo, 'status_transferencia', v_status_norm);
END;
$$;

-- 2.3 Rotação controlada e transacional de tentativa após confirmação oficial de FAILED ou CANCELLED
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

  -- Somente FAILED ou CANCELLED comprovados autorizam rotação para nova tentativa
  -- REVERSED/REFUNDED seguem estorno; PENDING/BANK_PROCESSING/2FA bloqueiam nova tentativa!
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
      'erro', 'Somente transferências confirmadas como FAILED ou CANCELLED no Asaas autorizam nova tentativa.'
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

  -- Se o pagamento possui outro txid ativo diferente do informado, bloqueia rotação!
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

  -- Arquiva a tentativa anterior preservando o histórico completo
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

-- 2.4 Correção de marcar_pagamento_reconciliacao_pendente: NUNCA sobrescrever TXID existente por outro diferente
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
  v_outro_pagamento uuid;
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

  -- Regra obrigatória (Parte 3): NUNCA sobrescrever um TXID existente por outro diferente!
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

    -- Protege em reconciliacao_pendente preservando o TXID original e a reserva ativa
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

  -- Se o pagamento ainda não tinha TXID e um novo foi informado, valida unicidade antes de registrar
  IF v_txid_atual IS NULL AND v_txid_limpo IS NOT NULL THEN
    SELECT pagamento_id INTO v_outro_pagamento
    FROM public.tentativas_transferencia_pix
    WHERE txid_parceiro = v_txid_limpo
      AND pagamento_id <> _pagamento_id
    LIMIT 1;

    IF v_outro_pagamento IS NOT NULL THEN
      PERFORM public.registrar_divergencia_financeira(
        'pagamento_pix_txid_outro_pagamento',
        'pagamento',
        _pagamento_id::text,
        jsonb_build_object(
          'txid_recebido', v_txid_limpo,
          'outro_pagamento_id', v_outro_pagamento,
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

    IF NOT EXISTS (
      SELECT 1 FROM public.tentativas_transferencia_pix
      WHERE pagamento_id = _pagamento_id AND txid_parceiro = v_txid_limpo
    ) AND NOT EXISTS (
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

  -- Reserva financeira permanece ATIVA; txid_parceiro só é preenchido quando estava nulo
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

-- 2.5 Sincronização de tentativas em efetivar_pagamento_pix_db (mantém todas as proteções de 20261209180000)
CREATE OR REPLACE FUNCTION public.efetivar_pagamento_pix_db(
  _pagamento_id uuid,
  _empresa_id uuid,
  _status_final text,
  _txid text,
  _executado_em timestamptz,
  _erro text,
  _chave_pix text,
  _descricao_debito text,
  _valor_confirmado_centavos bigint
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
  v_txid_efetivo text;
  v_status_tentativa text;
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
          'txid', COALESCE(v_txid_limpo, v_pagamento.txid_parceiro)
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
        'txid', COALESCE(v_txid_limpo, v_pagamento.txid_parceiro)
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
        'txid_recebido', v_txid_limpo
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
          'observacao', 'Transferência confirmada no Asaas consolidada sem reserva prévia ativa.'
        ),
        v_empresa_pagamento,
        'pagamento_consolidado_sem_reserva_alerta'
      );
    END IF;
  END IF;

  -- Atualiza ou cria o registro de tentativa correspondente em tentativas_transferencia_pix
  IF v_txid_efetivo IS NOT NULL THEN
    v_status_tentativa := CASE v_status_destino::text
      WHEN 'executado' THEN 'DONE'
      WHEN 'aguardando_aprovacao' THEN 'AWAITING_CRITICAL_ACTION_AUTHORIZATION'
      ELSE 'PENDING'
    END;

    UPDATE public.tentativas_transferencia_pix
    SET status_transferencia = v_status_tentativa,
        ultima_consulta_em = now(),
        concluida_em = CASE WHEN v_status_destino = 'executado' THEN COALESCE(concluida_em, _executado_em, now()) ELSE concluida_em END,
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
        v_status_tentativa,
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
    'ja_executado', (v_pagamento.status = 'executado'),
    'debito_verificado', (v_status_destino = 'executado'),
    'debito_inserido', v_debito_inserido,
    'reserva_preservada', (v_status_destino <> 'executado')
  );
END;
$$;

-- 2.6 Sincronização de tentativas em reverter_transferencia_pagamento_pix (mantém 7 args)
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
-- 3. Parte 2 (P1) — Endurecimento da liquidação de faturas SaaS + conciliação manual
-- ==============================================================================

-- Remove assinatura legada (3 argumentos) que não exigia _referencia_externa
DROP FUNCTION IF EXISTS public.liquidar_fatura_plataforma_asaas(uuid, text, numeric);

CREATE FUNCTION public.liquidar_fatura_plataforma_asaas(
  _fatura_id uuid,
  _parceiro_id text,
  _valor numeric,
  _referencia_externa text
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
  v_parceiro_limpo text := NULLIF(trim(COALESCE(_parceiro_id, '')), '');
  v_ref_limpa text := NULLIF(trim(COALESCE(_referencia_externa, '')), '');
  v_valor_centavos bigint;
  v_total_centavos bigint;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Liquidação de fatura SaaS permitida somente por serviço autenticado (service_role).';
  END IF;

  IF v_parceiro_limpo IS NULL THEN
    RAISE EXCEPTION 'Identificador da cobrança no provedor é obrigatório.';
  END IF;

  IF _valor IS NULL OR _valor <= 0 THEN
    RAISE EXCEPTION 'Valor confirmado pelo provedor é obrigatório e deve ser positivo.';
  END IF;

  IF (_valor * 100) <> TRUNC(_valor * 100) THEN
    RAISE EXCEPTION 'Valor confirmado possui mais de duas casas decimais.';
  END IF;

  v_valor_centavos := ROUND(_valor * 100)::bigint;
  IF v_valor_centavos < 1 OR v_valor_centavos > 99999999999 THEN
    RAISE EXCEPTION 'Valor confirmado fora do limite monetário seguro.';
  END IF;

  SELECT id, empresa_id, assinatura_id, plano_id, status, total, referencia_provedor
  INTO v_fatura
  FROM public.faturas_plataforma
  WHERE id = _fatura_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Fatura SaaS não encontrada.');
  END IF;

  -- Referência externa obrigatória e exatamente igual ao ID interno da fatura
  IF v_ref_limpa IS NULL THEN
    PERFORM public.registrar_divergencia_financeira(
      'fatura_plataforma_referencia_ausente',
      'fatura_plataforma',
      _fatura_id::text,
      jsonb_build_object(
        'parceiro_id', v_parceiro_limpo,
        'referencia_esperada', _fatura_id::text,
        'referencia_recebida', _referencia_externa
      ),
      v_fatura.empresa_id,
      'fatura_plataforma_referencia_ausente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'referencia_ausente',
      'erro', 'Referência externa obrigatória ausente ou vazia na liquidação da fatura SaaS.'
    );
  END IF;

  IF v_ref_limpa <> _fatura_id::text THEN
    PERFORM public.registrar_divergencia_financeira(
      'fatura_plataforma_referencia_divergente',
      'fatura_plataforma',
      _fatura_id::text,
      jsonb_build_object(
        'parceiro_id', v_parceiro_limpo,
        'referencia_esperada', _fatura_id::text,
        'referencia_recebida', v_ref_limpa
      ),
      v_fatura.empresa_id,
      'fatura_plataforma_referencia_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'referencia_divergente',
      'erro', 'Referência externa recebida diverge do identificador interno da fatura SaaS.'
    );
  END IF;

  v_total_centavos := ROUND(v_fatura.total * 100)::bigint;

  IF v_valor_centavos <> v_total_centavos THEN
    PERFORM public.registrar_divergencia_financeira(
      'fatura_plataforma_valor_divergente',
      'fatura_plataforma',
      _fatura_id::text,
      jsonb_build_object(
        'parceiro_id', v_parceiro_limpo,
        'valor_esperado_centavos', v_total_centavos,
        'valor_confirmado_centavos', v_valor_centavos
      ),
      v_fatura.empresa_id,
      'fatura_plataforma_valor_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'valor_divergente',
      'erro', format(
        'Valor recebido (%s) diverge do total da fatura (%s).',
        ROUND(v_valor_centavos::numeric / 100.0, 2),
        ROUND(v_total_centavos::numeric / 100.0, 2)
      )
    );
  END IF;

  IF v_fatura.status IN ('pago', 'paga') THEN
    RETURN jsonb_build_object('ok', true, 'ja_paga', true, 'fatura_id', _fatura_id);
  END IF;

  IF v_fatura.status NOT IN ('pendente', 'vencida', 'aguardando_pagamento', 'em_aberto') THEN
    RAISE EXCEPTION 'Status da fatura não permite liquidação: %', v_fatura.status;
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
      referencia_provedor = v_parceiro_limpo,
      provedor = 'asaas',
      pago_em = now(),
      atualizado_em = now()
  WHERE id = _fatura_id;

  UPDATE public.assinaturas
  SET status = 'ativa', atualizado_em = now()
  WHERE id = v_assinatura_id
    AND empresa_id = v_fatura.empresa_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assinatura da fatura não foi encontrada para ativação.';
  END IF;

  INSERT INTO public.logs_auditoria (
    empresa_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_fatura.empresa_id,
    'sistema',
    'fatura_plataforma_liquidada_asaas',
    'fatura_plataforma',
    _fatura_id::text,
    'sucesso',
    jsonb_build_object(
      'provedor', 'asaas',
      'parceiro_id', v_parceiro_limpo,
      'referencia_externa', v_ref_limpa,
      'valor', ROUND(v_valor_centavos::numeric / 100.0, 2),
      'valor_centavos', v_valor_centavos
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'fatura_id', _fatura_id,
    'empresa_id', v_fatura.empresa_id,
    'total', v_fatura.total,
    'valor_centavos', v_valor_centavos
  );
END;
$$;

-- 3.1 Fluxo dedicado de conciliação manual por administrador da plataforma (separado da liquidação Asaas)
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

  IF v_justificativa_limpa IS NULL OR length(v_justificativa_limpa) < 5 THEN
    RAISE EXCEPTION 'Justificativa detalhada é obrigatória para conciliação manual de fatura SaaS.';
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
-- 4. REVOKE ALL / GRANT EXECUTE explícitos em 100% das funções desta migration
-- ==============================================================================
REVOKE ALL ON FUNCTION public.registrar_txid_pagamento_pix(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_txid_pagamento_pix(uuid, text) TO service_role;

REVOKE ALL ON FUNCTION public.atualizar_status_tentativa_pagamento_pix(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atualizar_status_tentativa_pagamento_pix(uuid, text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.rotacionar_tentativa_pagamento_pix(uuid, text, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rotacionar_tentativa_pagamento_pix(uuid, text, text, text, bigint, text) TO service_role;

REVOKE ALL ON FUNCTION public.marcar_pagamento_reconciliacao_pendente(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marcar_pagamento_reconciliacao_pendente(uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint) TO service_role;

REVOKE ALL ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.liquidar_fatura_plataforma_asaas(uuid, text, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.liquidar_fatura_plataforma_asaas(uuid, text, numeric, text) TO service_role;

REVOKE ALL ON FUNCTION public.conciliar_fatura_plataforma_manual(uuid, uuid, text, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.conciliar_fatura_plataforma_manual(uuid, uuid, text, numeric, text) TO service_role;
