-- ==============================================================================
-- Migração: 20261209180000_financial_identity_and_reconciliation_hardening.sql
-- Objetivo (Rodada Final de Segurança Financeira):
--   1. Suporte persistente a 'revisao_manual' em webhook_eventos + RPC de auditoria
--      idempotente de divergências (public.registrar_divergencia_financeira)
--   2. P0 — Referência externa obrigatória (sem DEFAULT NULL) em
--      public.liquidar_cobranca_funding_asaas(text, numeric, text)
--   3. P1 — Valor confirmado em centavos obrigatório (sem DEFAULT NULL) para
--      status 'executado' em public.efetivar_pagamento_pix_db + preservação de
--      reserva ativa enquanto transferência estiver em andamento
--   4. P1 — Persistência confirmada de txid via public.registrar_txid_pagamento_pix
--   5. P1 — Integridade completa de estornos/falhas em
--      public.reverter_transferencia_pagamento_pix (exige txid, externalReference
--      exata e status oficial compatível do Asaas; remove overload antigo de 4 args)
--   6. P1 — Monitoramento auditável de reservas antigas sem liberação automática
--      (public.monitorar_reservas_saldo_antigas)
--   7. REVOKE/GRANT explícitos em 100% das funções criadas/redefinidas
-- ==============================================================================

-- 1. Expansão controlada do check de status de webhook_eventos para 'revisao_manual'
ALTER TABLE public.webhook_eventos
  DROP CONSTRAINT IF EXISTS webhook_eventos_status_check;

ALTER TABLE public.webhook_eventos
  ADD CONSTRAINT webhook_eventos_status_check
  CHECK (status IN ('processando', 'processado', 'falha', 'falhou', 'revisao_manual'));

-- 1.1 Lease atômico de webhook: eventos já em 'revisao_manual' não entram em loop infinito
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

  SELECT id, status, tentativas, lease_token, lease_expira_em, atualizado_em
  INTO v_existente
  FROM public.webhook_eventos
  WHERE chave_idempotencia = _chave_idempotencia
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'acao', 'erro_concorrencia');
  END IF;

  IF v_existente.status IN ('processado', 'revisao_manual') THEN
    RETURN jsonb_build_object(
      'ok', true,
      'acao', 'ja_processado',
      'status_atual', v_existente.status,
      'evento_id', v_existente.id
    );
  END IF;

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

  IF _status NOT IN ('processado', 'falhou', 'revisao_manual') THEN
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

-- 1.2 Registro persistente e idempotente de divergências financeiras (service_role)
CREATE OR REPLACE FUNCTION public.registrar_divergencia_financeira(
  _tipo_inconsistencia text,
  _recurso_tipo text,
  _recurso_id text,
  _detalhes jsonb DEFAULT '{}'::jsonb,
  _empresa_id uuid DEFAULT NULL,
  _acao_auditoria text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tipo text := NULLIF(trim(COALESCE(_tipo_inconsistencia, '')), '');
  v_recurso_tipo text := NULLIF(trim(COALESCE(_recurso_tipo, '')), '');
  v_recurso_id text := NULLIF(trim(COALESCE(_recurso_id, '')), '');
  v_empresa_resolvida uuid := _empresa_id;
  v_inconsistencia_id uuid;
  v_recurso_uuid uuid;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: registro de divergência financeira permitido somente via service_role.';
  END IF;

  IF v_tipo IS NULL OR v_recurso_tipo IS NULL OR v_recurso_id IS NULL THEN
    RAISE EXCEPTION 'Parâmetros obrigatórios ausentes para registro de divergência financeira.';
  END IF;

  -- Tenta resolver empresa automaticamente para pagamentos/cobranças quando não informada
  IF v_empresa_resolvida IS NULL THEN
    BEGIN
      v_recurso_uuid := v_recurso_id::uuid;
      IF v_recurso_tipo = 'pagamento' THEN
        v_empresa_resolvida := public.empresa_do_pagamento(v_recurso_uuid);
      ELSIF v_recurso_tipo = 'cobranca' THEN
        SELECT empresa_id INTO v_empresa_resolvida
        FROM public.cobrancas
        WHERE id = v_recurso_uuid;
      ELSIF v_recurso_tipo = 'fatura_plataforma' THEN
        SELECT empresa_id INTO v_empresa_resolvida
        FROM public.faturas_plataforma
        WHERE id = v_recurso_uuid;
      END IF;
    EXCEPTION WHEN invalid_text_representation THEN
      v_empresa_resolvida := NULL;
    END;
  END IF;

  INSERT INTO public.auditoria_inconsistencias_financeiras (
    tipo_inconsistencia,
    recurso_tipo,
    recurso_id,
    quantidade_registros,
    detalhes,
    resolvido,
    detectado_em
  ) VALUES (
    v_tipo,
    v_recurso_tipo,
    v_recurso_id,
    1,
    COALESCE(_detalhes, '{}'::jsonb),
    false,
    now()
  )
  ON CONFLICT (tipo_inconsistencia, recurso_id) DO UPDATE
  SET quantidade_registros = public.auditoria_inconsistencias_financeiras.quantidade_registros + 1,
      detalhes = COALESCE(public.auditoria_inconsistencias_financeiras.detalhes, '{}'::jsonb)
        || COALESCE(EXCLUDED.detalhes, '{}'::jsonb)
        || jsonb_build_object('ultima_ocorrencia_em', now()),
      resolvido = false,
      detectado_em = now()
  RETURNING id INTO v_inconsistencia_id;

  IF v_empresa_resolvida IS NOT NULL THEN
    INSERT INTO public.logs_auditoria (
      empresa_id,
      ator_contexto,
      acao,
      recurso_tipo,
      recurso_id,
      resultado,
      detalhes
    ) VALUES (
      v_empresa_resolvida,
      'sistema',
      COALESCE(NULLIF(trim(COALESCE(_acao_auditoria, '')), ''), v_tipo || '_alerta'),
      v_recurso_tipo,
      v_recurso_id,
      'alerta',
      COALESCE(_detalhes, '{}'::jsonb) || jsonb_build_object('inconsistencia_id', v_inconsistencia_id)
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'inconsistencia_id', v_inconsistencia_id,
    'empresa_id', v_empresa_resolvida
  );
END;
$$;

-- 2. P0 — liquidar_cobranca_funding_asaas com _referencia_externa OBRIGATÓRIA (sem DEFAULT NULL)
DROP FUNCTION IF EXISTS public.liquidar_cobranca_funding_asaas(text, numeric, text);

CREATE FUNCTION public.liquidar_cobranca_funding_asaas(
  _parceiro_cobranca_id text,
  _valor_confirmado numeric,
  _referencia_externa text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cobranca RECORD;
  v_taxa RECORD;
  v_parceiro_limpo text := NULLIF(trim(COALESCE(_parceiro_cobranca_id, '')), '');
  v_ref_limpa text := NULLIF(trim(COALESCE(_referencia_externa, '')), '');
  v_valor_confirmado_centavos bigint;
  v_valor_cobranca_centavos bigint;
  v_valor_taxa_centavos bigint := 0;
  v_valor_credito_centavos bigint;
  v_valor_credito numeric(12,2);
  v_tem_credito boolean;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: liquidação de cobrança permitida somente via backend confiável (service_role).';
  END IF;

  IF v_parceiro_limpo IS NULL THEN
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
  WHERE parceiro_cobranca_id = v_parceiro_limpo
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Cobrança não localizada.');
  END IF;

  -- Serializa operações contábeis da mesma agência
  PERFORM pg_advisory_xact_lock(hashtextextended('saldo_empresa:' || v_cobranca.empresa_id::text, 0));

  -- P0: Referência externa obrigatória (rejeita NULL ou vazia)
  IF v_ref_limpa IS NULL THEN
    PERFORM public.registrar_divergencia_financeira(
      'cobranca_referencia_ausente',
      'cobranca',
      v_cobranca.id::text,
      jsonb_build_object(
        'parceiro_cobranca_id', v_parceiro_limpo,
        'referencia_esperada', v_cobranca.id::text,
        'referencia_recebida', _referencia_externa
      ),
      v_cobranca.empresa_id,
      'cobranca_referencia_ausente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'referencia_ausente',
      'erro', 'Referência externa obrigatória ausente ou vazia na liquidação da cobrança.'
    );
  END IF;

  -- P0: Igualdade exata entre parceiro_cobranca_id e externalReference === cobrancas.id
  IF trim(COALESCE(v_cobranca.parceiro_cobranca_id, '')) <> v_parceiro_limpo
     OR v_ref_limpa <> v_cobranca.id::text
  THEN
    PERFORM public.registrar_divergencia_financeira(
      'cobranca_referencia_divergente',
      'cobranca',
      v_cobranca.id::text,
      jsonb_build_object(
        'parceiro_cobranca_id', v_parceiro_limpo,
        'parceiro_cobranca_id_esperado', v_cobranca.parceiro_cobranca_id,
        'referencia_esperada', v_cobranca.id::text,
        'referencia_recebida', v_ref_limpa
      ),
      v_cobranca.empresa_id,
      'cobranca_referencia_divergente_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'referencia_divergente',
      'erro', 'Referência externa recebida diverge da cobrança cadastrada.'
    );
  END IF;

  v_valor_cobranca_centavos := ROUND(v_cobranca.valor * 100)::bigint;

  IF v_cobranca.status = 'cancelado' THEN
    PERFORM public.registrar_divergencia_financeira(
      'cobranca_pagamento_apos_cancelamento',
      'cobranca',
      v_cobranca.id::text,
      jsonb_build_object(
        'parceiro_cobranca_id', v_parceiro_limpo,
        'valor_confirmado_centavos', v_valor_confirmado_centavos
      ),
      v_cobranca.empresa_id,
      'cobranca_pagamento_apos_cancelamento_alerta'
    );
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'cobranca_cancelada',
      'erro', 'Cobrança cancelada recebeu confirmação de pagamento e requer conciliação manual.'
    );
  END IF;

  IF v_valor_confirmado_centavos <> v_valor_cobranca_centavos THEN
    PERFORM public.registrar_divergencia_financeira(
      'cobranca_valor_divergente',
      'cobranca',
      v_cobranca.id::text,
      jsonb_build_object(
        'parceiro_cobranca_id', v_parceiro_limpo,
        'valor_esperado_centavos', v_valor_cobranca_centavos,
        'valor_confirmado_centavos', v_valor_confirmado_centavos
      ),
      v_cobranca.empresa_id,
      'cobranca_valor_divergente_alerta'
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
      PERFORM public.registrar_divergencia_financeira(
        'cobranca_taxa_superior',
        'cobranca',
        v_cobranca.id::text,
        jsonb_build_object(
          'cobranca_valor_centavos', v_valor_cobranca_centavos,
          'taxa_valor_centavos', v_valor_taxa_centavos
        ),
        v_cobranca.empresa_id,
        'cobranca_taxa_superior_alerta'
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
      referencia_parceiro = v_parceiro_limpo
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
      'parceiro_cobranca_id', v_parceiro_limpo,
      'referencia_externa', v_ref_limpa,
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

-- 3. P1 — efetivar_pagamento_pix_db com _valor_confirmado_centavos OBRIGATÓRIO para 'executado'
--    (remove DEFAULT NULL e preserva reserva ativa enquanto status != 'executado')
DROP FUNCTION IF EXISTS public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint);

CREATE FUNCTION public.efetivar_pagamento_pix_db(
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

  -- Ordem determinística de bloqueio: empresa -> pagamento -> reserva -> movimentos_saldo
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

  -- P1: Para 'executado', _valor_confirmado_centavos é estritamente obrigatório (jamais usa valor do banco como substituto)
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

  -- Validação exata de centavos quando informado (sempre obrigatório quando executado)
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

  -- Validação de identidade da transferência (impede associar txid distinto ao mesmo pagamento)
  IF v_pagamento.txid_parceiro IS NOT NULL
     AND length(trim(v_pagamento.txid_parceiro)) > 0
     AND v_txid_limpo IS NOT NULL
     AND v_pagamento.txid_parceiro <> v_txid_limpo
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

  IF v_status_enum = 'executado'
     AND COALESCE(v_txid_limpo, NULLIF(trim(COALESCE(v_pagamento.txid_parceiro, '')), '')) IS NULL
  THEN
    RAISE EXCEPTION 'Pagamento não pode ser marcado como executado sem txid confirmado do provedor.';
  END IF;

  -- Se já estava executado, nunca regride status (ex.: chamada síncrona 'processando' após webhook 'executado')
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

  -- Consolidação contábil (débito + reserva consolidada) ocorre SOMENTE quando status destino = 'executado'.
  -- Para 'processando' e 'aguardando_aprovacao', a reserva permanece ATIVA protegendo o saldo.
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
          'txid', COALESCE(v_txid_limpo, v_pagamento.txid_parceiro),
          'valor_confirmado_centavos', _valor_confirmado_centavos,
          'observacao', 'Transferência confirmada no Asaas consolidada sem reserva prévia ativa.'
        ),
        v_empresa_pagamento,
        'pagamento_consolidado_sem_reserva_alerta'
      );
    END IF;
  END IF;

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

-- 4. P1 — Persistência confirmada do identificador da transferência (txid) via service_role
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

  SELECT id, status, txid_parceiro
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'nao_encontrada', 'erro', 'Pagamento não encontrado.');
  END IF;

  IF v_pagamento.txid_parceiro IS NOT NULL
     AND length(trim(v_pagamento.txid_parceiro)) > 0
     AND v_pagamento.txid_parceiro <> v_txid_limpo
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
      'erro', 'Pagamento já possui outro txid persistido.'
    );
  END IF;

  IF v_pagamento.status NOT IN ('processando', 'reconciliacao_pendente', 'aguardando_aprovacao', 'executado') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'motivo', 'status_invalido',
      'erro', 'Status atual do pagamento não permite vinculação de txid: ' || v_pagamento.status::text
    );
  END IF;

  UPDATE public.pagamentos
  SET txid_parceiro = v_txid_limpo,
      parceiro_transferencia_id = v_txid_limpo,
      atualizado_em = now()
  WHERE id = _pagamento_id;
  GET DIAGNOSTICS v_atualizados = ROW_COUNT;

  IF v_atualizados <> 1 THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Falha ao confirmar persistência do txid.');
  END IF;

  RETURN jsonb_build_object('ok', true, 'txid', v_txid_limpo, 'persistido', true);
END;
$$;

-- 5. P1 — Integridade estrita de estornos e falhas (remove overload antigo de 4 argumentos)
DROP FUNCTION IF EXISTS public.reverter_transferencia_pagamento_pix(uuid, text, text, text);

CREATE FUNCTION public.reverter_transferencia_pagamento_pix(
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

  -- Exige confirmação oficial de identidade (txid + externalReference === pagamento_id)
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
     AND v_pagamento.txid_parceiro <> v_txid_limpo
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

  -- Impede que falha (FAILED/CANCELLED) seja tratada como estorno (estornado) ou vice-versa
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

  -- Não permite marcar pagamento já executado como 'falhou' (apenas 'estornado')
  IF v_pagamento.status = 'executado' AND v_status_enum = 'falhou' THEN
    RETURN jsonb_build_object('ok', false, 'motivo', 'transicao_invalida', 'erro', 'Pagamento executado não pode regredir para falhou.');
  END IF;

  -- Idempotência estrita: se já estornado, jamais gera novo crédito nem altera estado
  IF v_pagamento.status = 'estornado' THEN
    RETURN jsonb_build_object(
      'ok', true,
      'status', 'estornado',
      'estornado', false,
      'ja_estornado', true,
      'reservas_liberadas', 0
    );
  END IF;

  -- Somente após comprovar identidade e estado oficial definitivo, libera a reserva ativa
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

  -- Se houve débito contábil original, credita exatamente o valor do débito UMA única vez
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

-- 6. P1 — Monitoramento de reservas ativas prolongadas (gera alertas auditáveis, NUNCA libera automaticamente)
CREATE OR REPLACE FUNCTION public.monitorar_reservas_saldo_antigas(
  _limite_minutos integer DEFAULT 30
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limite integer := GREATEST(1, COALESCE(_limite_minutos, 30));
  v_rec RECORD;
  v_alertas integer := 0;
  v_itens jsonb := '[]'::jsonb;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Acesso negado: monitoramento de reservas antigas permitido somente via service_role.';
  END IF;

  FOR v_rec IN
    SELECT
      r.id AS reserva_id,
      r.empresa_id,
      r.pagamento_id,
      r.valor,
      r.valor_centavos,
      r.criado_em,
      p.status AS status_pagamento,
      p.txid_parceiro,
      EXTRACT(EPOCH FROM (now() - r.criado_em))::integer AS idade_segundos
    FROM public.reservas_saldo r
    JOIN public.pagamentos p ON p.id = r.pagamento_id
    WHERE r.status = 'ativa'
      AND r.criado_em <= (now() - make_interval(mins => v_limite))
    ORDER BY r.criado_em ASC
  LOOP
    PERFORM public.registrar_divergencia_financeira(
      'reserva_saldo_prolongada',
      'pagamento',
      v_rec.pagamento_id::text,
      jsonb_build_object(
        'reserva_id', v_rec.reserva_id,
        'valor_centavos', v_rec.valor_centavos,
        'status_pagamento', v_rec.status_pagamento::text,
        'txid_parceiro', v_rec.txid_parceiro,
        'idade_segundos', v_rec.idade_segundos,
        'limite_minutos', v_limite,
        'acao_automatica', 'nenhuma_reserva_mantida_ativa'
      ),
      v_rec.empresa_id,
      'reserva_saldo_prolongada_alerta'
    );

    v_alertas := v_alertas + 1;
    v_itens := v_itens || jsonb_build_array(
      jsonb_build_object(
        'reserva_id', v_rec.reserva_id,
        'pagamento_id', v_rec.pagamento_id,
        'empresa_id', v_rec.empresa_id,
        'valor_centavos', v_rec.valor_centavos,
        'status_pagamento', v_rec.status_pagamento::text,
        'txid_parceiro', v_rec.txid_parceiro,
        'idade_segundos', v_rec.idade_segundos
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'limite_minutos', v_limite,
    'alertas_registrados', v_alertas,
    'reservas_liberadas', 0,
    'reservas', v_itens
  );
END;
$$;

-- 7. REVOKE / GRANT explícito em TODAS as funções criadas ou redefinidas nesta migration
REVOKE ALL ON FUNCTION public.adquirir_lease_webhook(text, text, jsonb, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adquirir_lease_webhook(text, text, jsonb, integer, integer, text) TO service_role;

REVOKE ALL ON FUNCTION public.concluir_lease_webhook(text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.concluir_lease_webhook(text, uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.registrar_divergencia_financeira(text, text, text, jsonb, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_divergencia_financeira(text, text, text, jsonb, uuid, text) TO service_role;

REVOKE ALL ON FUNCTION public.liquidar_cobranca_funding_asaas(text, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.liquidar_cobranca_funding_asaas(text, numeric, text) TO service_role;

REVOKE ALL ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, bigint) TO service_role;

REVOKE ALL ON FUNCTION public.registrar_txid_pagamento_pix(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_txid_pagamento_pix(uuid, text) TO service_role;

REVOKE ALL ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.monitorar_reservas_saldo_antigas(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.monitorar_reservas_saldo_antigas(integer) TO service_role;
