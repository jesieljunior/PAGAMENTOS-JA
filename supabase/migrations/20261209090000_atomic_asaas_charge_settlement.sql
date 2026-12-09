-- Liquidação transacional de cobranças de saldo/cliente via Asaas.

-- Garante que o provedor usado pela RPC exista também em bancos
-- reconstruídos somente a partir do histórico de migrations.
ALTER TABLE public.cobrancas
  ADD COLUMN IF NOT EXISTS provedor_pagamento text;

UPDATE public.cobrancas
SET provedor_pagamento = 'asaas'
WHERE provedor_pagamento IS NULL;

ALTER TABLE public.cobrancas
  ALTER COLUMN provedor_pagamento SET DEFAULT 'asaas',
  ALTER COLUMN provedor_pagamento SET NOT NULL;

-- Alinha colunas que já existem no schema/tipos atuais, mas não estavam
-- presentes nas migrations históricas do repositório.
ALTER TABLE public.fundings
  ADD COLUMN IF NOT EXISTS provedor_pagamento text;

UPDATE public.fundings
SET provedor_pagamento = 'asaas'
WHERE provedor_pagamento IS NULL;

ALTER TABLE public.fundings
  ALTER COLUMN provedor_pagamento SET DEFAULT 'asaas',
  ALTER COLUMN provedor_pagamento SET NOT NULL;

ALTER TABLE public.taxas_plataforma
  ADD COLUMN IF NOT EXISTS cobranca_id uuid
  REFERENCES public.cobrancas(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_taxas_plataforma_cobranca
  ON public.taxas_plataforma (cobranca_id);

-- Toda a operação ocorre em uma transação PostgreSQL: cobrança, funding,
-- taxa e movimento contábil. A linha da cobrança serializa callbacks concorrentes.

-- Alinha a tabela de idempotência ao contrato já usado pelo endpoint. A
-- migration histórica criava somente status processado/falha e não continha
-- campos de provedor, tentativas ou erro.
ALTER TABLE public.webhook_eventos
  ADD COLUMN IF NOT EXISTS provedor text,
  ADD COLUMN IF NOT EXISTS tentativas integer,
  ADD COLUMN IF NOT EXISTS erro text;

UPDATE public.webhook_eventos
SET provedor = 'asaas'
WHERE provedor IS NULL;

UPDATE public.webhook_eventos
SET tentativas = 0
WHERE tentativas IS NULL;

ALTER TABLE public.webhook_eventos
  ALTER COLUMN provedor SET DEFAULT 'asaas',
  ALTER COLUMN provedor SET NOT NULL,
  ALTER COLUMN tentativas SET DEFAULT 0,
  ALTER COLUMN tentativas SET NOT NULL;

ALTER TABLE public.webhook_eventos
  DROP CONSTRAINT IF EXISTS webhook_eventos_status_check;

ALTER TABLE public.webhook_eventos
  ADD CONSTRAINT webhook_eventos_status_check
  CHECK (status IN ('processando', 'processado', 'falhou', 'falha'));

CREATE INDEX IF NOT EXISTS idx_webhook_eventos_provedor_status_criado
  ON public.webhook_eventos (provedor, status, criado_em DESC);

-- A chave de idempotência não pode ser reservada por usuários comuns:
-- somente o webhook autenticado com service_role pode criar/alterar eventos.
DROP POLICY IF EXISTS webhook_eventos_insercao ON public.webhook_eventos;
REVOKE INSERT, UPDATE, DELETE ON public.webhook_eventos FROM anon, authenticated;
GRANT SELECT ON public.webhook_eventos TO authenticated;
GRANT ALL ON public.webhook_eventos TO service_role;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.movimentos_saldo
    WHERE cobranca_id IS NOT NULL AND tipo = 'credito'
    GROUP BY cobranca_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Existem créditos duplicados por cobranca_id em movimentos_saldo. Reconcilie-os antes de aplicar esta migration.';
  END IF;
END;
$$;

DO $$
BEGIN
  IF EXISTS (
    SELECT cobranca_id
    FROM public.movimentos_saldo
    WHERE cobranca_id IS NOT NULL AND tipo = 'credito'
    GROUP BY cobranca_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Existem créditos contábeis duplicados por cobrança. Reconcilie-os antes de aplicar esta migration.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_movimentos_credito_cobranca
  ON public.movimentos_saldo (cobranca_id)
  WHERE cobranca_id IS NOT NULL AND tipo = 'credito';

DO $$
BEGIN
  IF EXISTS (
    SELECT pagamento_id
    FROM public.movimentos_saldo
    WHERE pagamento_id IS NOT NULL AND tipo = 'debito'
    GROUP BY pagamento_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Existem débitos duplicados por pagamento_id em movimentos_saldo. Reconcilie-os antes de aplicar esta migration.';
  END IF;

  IF EXISTS (
    SELECT pagamento_id
    FROM public.movimentos_saldo
    WHERE pagamento_id IS NOT NULL AND tipo = 'credito'
    GROUP BY pagamento_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Existem créditos de reversão duplicados por pagamento_id em movimentos_saldo. ' ||
      'Reconcilie-os antes de aplicar esta migration.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_movimentos_debito_pagamento
  ON public.movimentos_saldo (pagamento_id)
  WHERE pagamento_id IS NOT NULL AND tipo = 'debito';

CREATE UNIQUE INDEX IF NOT EXISTS uq_movimentos_credito_pagamento
  ON public.movimentos_saldo (pagamento_id)
  WHERE pagamento_id IS NOT NULL AND tipo = 'credito';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.fundings
    WHERE cobranca_id IS NOT NULL
    GROUP BY cobranca_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Existem múltiplos fundings para a mesma cobrança. Reconcilie-os antes de aplicar esta migration.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fundings_cobranca
  ON public.fundings (cobranca_id)
  WHERE cobranca_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT provedor_pagamento, parceiro_cobranca_id
    FROM public.cobrancas
    WHERE parceiro_cobranca_id IS NOT NULL
      AND provedor_pagamento IS NOT NULL
    GROUP BY provedor_pagamento, parceiro_cobranca_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'IDs de cobrança do mesmo provedor estão associados a múltiplas cobranças locais; reconcilie antes da migration.';
  END IF;

  IF EXISTS (
    SELECT provedor, referencia_provedor
    FROM public.faturas_plataforma
    WHERE referencia_provedor IS NOT NULL
      AND provedor IS NOT NULL
    GROUP BY provedor, referencia_provedor
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Referências de fatura do mesmo provedor estão duplicadas; reconcilie antes da migration.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_cobrancas_provedor_parceiro
  ON public.cobrancas (provedor_pagamento, parceiro_cobranca_id)
  WHERE provedor_pagamento IS NOT NULL AND parceiro_cobranca_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_faturas_provedor_referencia
  ON public.faturas_plataforma (provedor, referencia_provedor)
  WHERE provedor IS NOT NULL AND referencia_provedor IS NOT NULL;

-- Identifica cada tentativa de transferência separadamente. Eventos de uma
-- tentativa anterior não podem alterar uma tentativa nova do mesmo pagamento.
ALTER TABLE public.pagamentos
  ADD COLUMN IF NOT EXISTS referencia_transferencia_ativa text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pagamentos_referencia_transferencia_ativa
  ON public.pagamentos (referencia_transferencia_ativa)
  WHERE referencia_transferencia_ativa IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT parceiro_transferencia_id
    FROM public.pagamentos
    WHERE parceiro_transferencia_id IS NOT NULL
    GROUP BY parceiro_transferencia_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Existem IDs de transferência Asaas associados a mais de um pagamento. Reconcilie-os antes de aplicar esta migration.';
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pagamentos_parceiro_transferencia_id
  ON public.pagamentos (parceiro_transferencia_id)
  WHERE parceiro_transferencia_id IS NOT NULL;

-- A RPC SaaS existente grava 'pago' e o webhook grava 'vencida',
-- mas a constraint original aceitava apenas 'paga' e 'atrasada'.
-- Mantém os valores legados e inclui os estados efetivamente usados.
ALTER TABLE public.faturas_plataforma
  DROP CONSTRAINT IF EXISTS faturas_plataforma_status_check;

ALTER TABLE public.faturas_plataforma
  ADD CONSTRAINT faturas_plataforma_status_check
  CHECK (status IN (
    'pendente',
    'paga',
    'pago',
    'atrasada',
    'vencida',
    'cancelada',
    'falha',
    'aguardando_pagamento'
  ));

CREATE OR REPLACE FUNCTION public.liquidar_cobranca_asaas(
  _cobranca_id uuid,
  _parceiro_id text,
  _valor numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cobranca record;
  v_funding record;
  v_taxa_total numeric(12,2) := 0;
  v_tem_taxa_pendente boolean := false;
  v_qtd_fundings integer := 0;
  v_valor_liquido numeric(12,2);
  v_movimento record;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Liquidação de cobrança permitida somente por service_role.';
  END IF;

  IF _cobranca_id IS NULL
     OR _parceiro_id IS NULL
     OR length(trim(_parceiro_id)) = 0
     OR _valor IS NULL
     OR _valor <= 0 THEN
    RAISE EXCEPTION 'Identificador, referência do Asaas e valor positivo são obrigatórios.';
  END IF;

  IF _valor <> round(_valor, 2) THEN
    RAISE EXCEPTION 'Valor recebido deve possuir precisão máxima de duas casas decimais.';
  END IF;

  SELECT id, empresa_id, tipo, descricao, valor, status,
         parceiro_cobranca_id, provedor_pagamento, pago_em
    INTO v_cobranca
  FROM public.cobrancas
  WHERE id = _cobranca_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Cobrança não encontrada.');
  END IF;

  IF v_cobranca.provedor_pagamento IS NOT NULL
     AND v_cobranca.provedor_pagamento <> 'asaas' THEN
    RAISE EXCEPTION 'Cobrança local já está vinculada a outro provedor de pagamento.';
  END IF;

  IF v_cobranca.parceiro_cobranca_id IS NOT NULL
     AND v_cobranca.parceiro_cobranca_id IS DISTINCT FROM _parceiro_id THEN
    RAISE EXCEPTION 'Cobrança já vinculada a outro pagamento do Asaas; requer reconciliação.';
  END IF;

  IF round(_valor, 2) <> round(v_cobranca.valor, 2) THEN
    RAISE EXCEPTION 'Valor recebido (%) diverge do valor da cobrança (%).', _valor, v_cobranca.valor;
  END IF;

  IF v_cobranca.status NOT IN ('rascunho', 'aguardando_pagamento', 'vencido', 'pago') THEN
    RAISE EXCEPTION 'Status local não permite liquidação: %', v_cobranca.status;
  END IF;

  -- Taxas pertencem à mesma empresa da cobrança; não aceitar vínculos cruzados.
  IF EXISTS (
    SELECT 1
    FROM public.taxas_plataforma
    WHERE cobranca_id = _cobranca_id
      AND empresa_id IS DISTINCT FROM v_cobranca.empresa_id
  ) THEN
    RAISE EXCEPTION 'Taxa vinculada à cobrança pertence a outra empresa.';
  END IF;

  -- Pode haver mais de uma taxa vinculada à cobrança. Bloqueia todas e
  -- considera a soma das taxas pendentes/cobradas, sem escolher uma linha arbitrária.
  PERFORM id
  FROM public.taxas_plataforma
  WHERE cobranca_id = _cobranca_id
  FOR UPDATE;

  SELECT
    COALESCE(
      SUM(CASE WHEN status IN ('pendente', 'cobrada') THEN valor ELSE 0 END),
      0
    ),
    COALESCE(bool_or(status = 'pendente'), false)
  INTO v_taxa_total, v_tem_taxa_pendente
  FROM public.taxas_plataforma
  WHERE cobranca_id = _cobranca_id;

  v_valor_liquido := round(v_cobranca.valor - v_taxa_total, 2);

  IF v_cobranca.status <> 'pago' AND v_valor_liquido <= 0 THEN
    RAISE EXCEPTION 'Taxas da plataforma consomem todo o valor recebido ou excedem a cobrança.';
  END IF;

  IF v_cobranca.tipo = 'aporte_agencia' THEN
    SELECT count(*) INTO v_qtd_fundings
    FROM public.fundings
    WHERE cobranca_id = _cobranca_id;

    IF v_qtd_fundings <> 1 THEN
      RAISE EXCEPTION 'Aporte deve possuir exatamente um funding vinculado; encontrados: %.', v_qtd_fundings;
    END IF;

    SELECT id, empresa_id, valor_total, valor_disponivel,
           valor_reservado, valor_utilizado, valor_devolvido,
           status, referencia_parceiro, provedor_pagamento
      INTO v_funding
    FROM public.fundings
    WHERE cobranca_id = _cobranca_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Funding vinculado à cobrança não foi encontrado.';
    END IF;

    IF v_funding.provedor_pagamento IS DISTINCT FROM 'asaas' THEN
      RAISE EXCEPTION 'Funding vinculado a outro provedor ou sem provedor Asaas confirmado.';
    END IF;

    IF v_funding.empresa_id IS DISTINCT FROM v_cobranca.empresa_id
       OR round(v_funding.valor_total, 2) <> round(v_cobranca.valor, 2) THEN
      RAISE EXCEPTION 'Funding não corresponde à empresa ou ao valor da cobrança.';
    END IF;

    IF v_cobranca.status <> 'pago' AND v_funding.status <> 'pending' THEN
      RAISE EXCEPTION 'Funding não está pendente: %.', v_funding.status;
    END IF;

    IF v_cobranca.status <> 'pago'
       AND (v_funding.valor_disponivel <> 0
         OR v_funding.valor_reservado <> 0
         OR v_funding.valor_utilizado <> 0
         OR v_funding.valor_devolvido <> 0) THEN
      RAISE EXCEPTION 'Funding pendente já possui movimentação de saldo; requer reconciliação.';
    END IF;
  END IF;

  IF v_cobranca.status = 'pago' THEN
    IF v_cobranca.parceiro_cobranca_id IS DISTINCT FROM _parceiro_id THEN
      RAISE EXCEPTION 'Cobrança consta paga sem vínculo com esta cobrança do Asaas; requer reconciliação.';
    END IF;

    -- Não aceitar "já pago" como sucesso se o razão contábil não estiver íntegro.
    SELECT id, valor, empresa_id INTO v_movimento
    FROM public.movimentos_saldo
    WHERE cobranca_id = _cobranca_id AND tipo = 'credito';

    IF NOT FOUND
       OR v_movimento.empresa_id IS DISTINCT FROM v_cobranca.empresa_id
       OR v_movimento.valor <= 0 THEN
      RAISE EXCEPTION 'Cobrança consta paga, mas o crédito contábil diverge; requer reconciliação.';
    END IF;

    -- O movimento é a referência do líquido já liquidado. Não recalcular o
    -- valor com taxas mutáveis em reentregas de um pagamento concluído.
    v_valor_liquido := v_movimento.valor;
    IF v_cobranca.tipo = 'aporte_agencia'
       AND (
         v_funding.status NOT IN (
           'available',
           'partially_reserved',
           'reserved',
           'consumed',
           'refund_pending',
           'refunded'
         )
         OR round(v_funding.valor_total, 2) <> round(v_cobranca.valor, 2)
         OR round(
           COALESCE(v_funding.valor_disponivel, 0)
           + COALESCE(v_funding.valor_reservado, 0)
           + COALESCE(v_funding.valor_utilizado, 0)
           + COALESCE(v_funding.valor_devolvido, 0),
           2
         ) <> v_valor_liquido
         OR v_funding.referencia_parceiro IS DISTINCT FROM _parceiro_id
       ) THEN
      RAISE EXCEPTION 'Cobrança consta paga, mas o funding diverge; requer reconciliação.';
    END IF;

    RETURN jsonb_build_object('ok', true, 'ja_liquidada', true, 'cobranca_id', _cobranca_id);
  END IF;

  IF v_valor_liquido > 0 THEN
    INSERT INTO public.movimentos_saldo (
      empresa_id, tipo, valor, descricao, cobranca_id
    ) VALUES (
      v_cobranca.empresa_id,
      'credito',
      v_valor_liquido,
      'Cobrança paga — ' || v_cobranca.descricao,
      _cobranca_id
    );
  END IF;

  IF v_cobranca.tipo = 'aporte_agencia' THEN
    UPDATE public.fundings
    SET status = 'available',
        valor_disponivel = v_valor_liquido,
        referencia_parceiro = _parceiro_id,
        atualizado_em = now()
    WHERE id = v_funding.id;
  END IF;

  IF v_tem_taxa_pendente THEN
    UPDATE public.taxas_plataforma
    SET status = 'cobrada',
        atualizado_em = now()
    WHERE cobranca_id = _cobranca_id AND status = 'pendente';
  END IF;

  UPDATE public.cobrancas
  SET status = 'pago',
      provedor_pagamento = 'asaas',
      parceiro_cobranca_id = _parceiro_id,
      pago_em = coalesce(pago_em, now()),
      atualizado_em = now()
  WHERE id = _cobranca_id;

  RETURN jsonb_build_object(
    'ok', true,
    'cobranca_id', _cobranca_id,
    'empresa_id', v_cobranca.empresa_id,
    'valor_bruto', v_cobranca.valor,
    'valor_creditado', v_valor_liquido
  );
END;
$$;

REVOKE ALL ON FUNCTION public.liquidar_cobranca_asaas(uuid, text, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.liquidar_cobranca_asaas(uuid, text, numeric)
  TO service_role;


-- A rotina de fechamento V2 marca faturas vencidas como 'atrasada'.
-- Permite liquidá-las quando o pagamento efetivamente chega, sem reabrir
-- os estados terminais cancelados/falhos.

CREATE OR REPLACE FUNCTION public.liquidar_fatura_plataforma_asaas(
  _fatura_id uuid,
  _parceiro_id text,
  _valor numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_fatura RECORD;
  v_assinatura_id uuid;
  v_assinaturas_count integer;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Liquidação de fatura SaaS permitida somente por serviço autenticado.';
  END IF;

  IF _parceiro_id IS NULL OR length(trim(_parceiro_id)) = 0 THEN
    RAISE EXCEPTION 'Identificador da cobrança no provedor é obrigatório.';
  END IF;

  IF _valor IS NULL OR _valor <= 0 THEN
    RAISE EXCEPTION 'Valor confirmado pelo provedor é obrigatório.';
  END IF;

  IF _valor <> round(_valor, 2) THEN
    RAISE EXCEPTION 'Valor confirmado deve possuir precisão máxima de duas casas decimais.';
  END IF;

  SELECT id, empresa_id, assinatura_id, plano_id, status, total, referencia_provedor, provedor
  INTO v_fatura
  FROM public.faturas_plataforma
  WHERE id = _fatura_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Fatura SaaS não encontrada.');
  END IF;

  IF round(_valor, 2) <> round(v_fatura.total, 2) THEN
    RAISE EXCEPTION 'Valor recebido (%) diverge do total da fatura (%).', _valor, v_fatura.total;
  END IF;

  IF v_fatura.provedor IS NOT NULL AND v_fatura.provedor <> 'asaas' THEN
    RAISE EXCEPTION 'Fatura vinculada a outro provedor de pagamento.';
  END IF;

  IF v_fatura.referencia_provedor IS NOT NULL
     AND v_fatura.referencia_provedor IS DISTINCT FROM _parceiro_id THEN
    RAISE EXCEPTION 'Fatura já vinculada a outra cobrança do Asaas; requer reconciliação.';
  END IF;

  IF v_fatura.status IN ('pago', 'paga') THEN
    IF v_fatura.referencia_provedor IS DISTINCT FROM _parceiro_id THEN
      RAISE EXCEPTION 'Fatura já liquidada com outra cobrança do Asaas; requer reconciliação.';
    END IF;

    -- Confirma o vínculo histórico sem reativar nem exigir que a assinatura
    -- continue ativa: ela pode ter sido cancelada após a quitação desta fatura.
    IF v_fatura.assinatura_id IS NOT NULL THEN
      SELECT id
      INTO v_assinatura_id
      FROM public.assinaturas
      WHERE id = v_fatura.assinatura_id
        AND empresa_id = v_fatura.empresa_id
        AND plano_id = v_fatura.plano_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Fatura paga sem assinatura correspondente; requer reconciliação.';
      END IF;
    ELSE
      RAISE EXCEPTION
        'Fatura paga legada sem assinatura_id; não é seguro inferir a assinatura pelo estado atual. Requer reconciliação manual.';
    END IF;

    RETURN jsonb_build_object('ok', true, 'ja_paga', true, 'fatura_id', _fatura_id);
  END IF;

  IF v_fatura.status NOT IN ('pendente', 'atrasada', 'vencida', 'aguardando_pagamento') THEN
    RAISE EXCEPTION 'Status da fatura não permite liquidação: %', v_fatura.status;
  END IF;

  -- Resolve exatamente uma assinatura vinculada à fatura.
  -- Faturas legadas sem assinatura_id só podem prosseguir quando houver
  -- uma única assinatura pendente para a mesma empresa e plano.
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
      referencia_provedor = _parceiro_id,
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
    empresa_id, ator_id, ator_contexto, acao, recurso_tipo, recurso_id, resultado, detalhes
  ) VALUES (
    v_fatura.empresa_id,
    '00000000-0000-0000-0000-000000000000',
    'sistema',
    'fatura_plataforma_liquidada_asaas',
    'fatura_plataforma',
    _fatura_id::text,
    'sucesso',
    jsonb_build_object('provedor', 'asaas', 'parceiro_id', _parceiro_id, 'valor', _valor)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'fatura_id', _fatura_id,
    'empresa_id', v_fatura.empresa_id,
    'total', v_fatura.total
  );
END;
$$;

REVOKE ALL ON FUNCTION public.liquidar_fatura_plataforma_asaas(uuid, text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.liquidar_fatura_plataforma_asaas(uuid, text, numeric) TO service_role;


-- Eventos de transferência fora de ordem não podem regredir um Pix executado
-- para falhou. Estorno é uma transição distinta e continua permitido.
DROP FUNCTION IF EXISTS public.reverter_transferencia_pagamento_pix(uuid, text, text, text);
DROP FUNCTION IF EXISTS public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text);

CREATE OR REPLACE FUNCTION public.reverter_transferencia_pagamento_pix(
  _pagamento_id uuid,
  _status_final text,
  _motivo text,
  _descricao_credito text,
  _transfer_id text,
  _referencia_tentativa text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pagamento record;
  v_mov_debito record;
  v_mov_credito record;
  v_status_enum public.status_pagamento;
  v_empresa_real uuid;
  v_tem_debito boolean := false;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Reversão de transferência permitida somente por service_role.';
  END IF;

  IF _status_final NOT IN ('falhou', 'estornado') THEN
    RAISE EXCEPTION 'Estado final de transferência inválido.';
  END IF;

  IF _transfer_id IS NULL
     OR btrim(_transfer_id) = ''
     OR _referencia_tentativa IS NULL
     OR btrim(_referencia_tentativa) = '' THEN
    RAISE EXCEPTION 'ID remoto e referência da tentativa são obrigatórios para reversão.';
  END IF;

  SELECT id, valor, status, referencia_transferencia_ativa,
         parceiro_transferencia_id, txid_parceiro
    INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  v_empresa_real := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_real IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento sem empresa vinculada.');
  END IF;

  IF _referencia_tentativa IS NULL
     OR (
       v_pagamento.referencia_transferencia_ativa IS DISTINCT FROM _referencia_tentativa
       AND NOT (
         v_pagamento.referencia_transferencia_ativa IS NULL
         AND _referencia_tentativa = _pagamento_id::text
       )
     ) THEN
    RETURN jsonb_build_object(
      'ok', true,
      'ignorado', true,
      'status', v_pagamento.status::text,
      'motivo', 'tentativa_substituida'
    );
  END IF;

  IF (v_pagamento.parceiro_transferencia_id IS NOT NULL
      AND v_pagamento.parceiro_transferencia_id IS DISTINCT FROM _transfer_id)
     OR (v_pagamento.txid_parceiro IS NOT NULL
      AND v_pagamento.txid_parceiro IS DISTINCT FROM _transfer_id) THEN
    RAISE EXCEPTION 'ID remoto diverge da transferência já vinculada ao pagamento.';
  END IF;

  -- A chamada só é feita pelo webhook após consultar o estado atual no Asaas.
  -- Portanto, um estado FAILED/CANCELLED atual pode corrigir um DONE local atrasado.

  IF v_pagamento.status = 'estornado' AND _status_final = 'falhou' THEN
    UPDATE public.pagamentos
    SET txid_parceiro = COALESCE(_transfer_id, txid_parceiro),
        parceiro_transferencia_id = COALESCE(_transfer_id, parceiro_transferencia_id)
    WHERE id = _pagamento_id;
    RETURN jsonb_build_object('ok', true, 'ignorado', true, 'motivo', 'transferencia_ja_estornada');
  END IF;

  v_status_enum := _status_final::public.status_pagamento;

  UPDATE public.pagamentos
  SET status = v_status_enum,
      erro = _motivo,
      txid_parceiro = COALESCE(_transfer_id, txid_parceiro),
      parceiro_transferencia_id = COALESCE(_transfer_id, parceiro_transferencia_id),
      executado_em = CASE WHEN _status_final = 'falhou' THEN NULL ELSE executado_em END,
      atualizado_em = now()
  WHERE id = _pagamento_id;

  SELECT id, valor, empresa_id
    INTO v_mov_debito
  FROM public.movimentos_saldo
  WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  FOR UPDATE;
  v_tem_debito := FOUND;

  IF v_tem_debito THEN
    IF v_mov_debito.empresa_id IS DISTINCT FROM v_empresa_real OR v_mov_debito.valor <= 0 THEN
      RAISE EXCEPTION 'Débito original do Pix pertence a outra empresa ou possui valor inválido.';
    END IF;

    INSERT INTO public.movimentos_saldo (
      empresa_id, tipo, valor, descricao, pagamento_id
    ) VALUES (
      v_empresa_real,
      'credito',
      v_mov_debito.valor,
      COALESCE(_descricao_credito, 'Estorno de Pix (' || _status_final || ')'),
      _pagamento_id
    )
    ON CONFLICT DO NOTHING;

    SELECT id, valor, empresa_id
      INTO v_mov_credito
    FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'credito'
    FOR UPDATE;

    IF NOT FOUND
       OR v_mov_credito.empresa_id IS DISTINCT FROM v_empresa_real
       OR round(v_mov_credito.valor, 2) <> round(v_mov_debito.valor, 2) THEN
      RAISE EXCEPTION 'Crédito de reversão existente diverge do débito original; requer reconciliação.';
    END IF;
  ELSE
    SELECT id, valor, empresa_id
      INTO v_mov_credito
    FROM public.movimentos_saldo
    WHERE pagamento_id = _pagamento_id AND tipo = 'credito'
    FOR UPDATE;

    IF FOUND THEN
      RAISE EXCEPTION 'Existe crédito de reversão sem débito original; requer reconciliação.';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'status', v_status_enum::text,
    'estornado', _status_final = 'estornado' AND v_tem_debito
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reverter_transferencia_pagamento_pix(uuid, text, text, text, text, text)
  TO service_role;

DROP FUNCTION IF EXISTS public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text);

CREATE FUNCTION public.efetivar_pagamento_pix_db(
  _pagamento_id uuid,
  _empresa_id uuid,
  _status_final text,
  _txid text,
  _executado_em timestamptz,
  _erro text,
  _chave_pix text,
  _descricao_debito text,
  _referencia_tentativa text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pagamento RECORD;
  v_mov_debito RECORD;
  v_status_enum public.status_pagamento;
  v_empresa_real uuid;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Efetivação contábil de Pix permitida somente por service_role.';
  END IF;

  IF _txid IS NULL
     OR btrim(_txid) = ''
     OR _referencia_tentativa IS NULL
     OR btrim(_referencia_tentativa) = '' THEN
    RAISE EXCEPTION 'ID remoto e referência da tentativa são obrigatórios para efetivação.';
  END IF;

  -- 1. Consulta e validação da empresa real do pagamento
  v_empresa_real := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_real IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não localizado.');
  END IF;

  -- 2. Rejeição explícita de qualquer _empresa_id divergente da empresa real
  IF _empresa_id IS NOT NULL AND _empresa_id <> v_empresa_real THEN
    RAISE EXCEPTION 'Acesso negado: empresa informada divergente da organização dona do pagamento.';
  END IF;

  -- 3. Validação de usuário autenticado, vínculo ativo e permissão financeira
  IF auth.uid() IS NOT NULL THEN
    IF NOT (public.eh_equipe_plataforma()) THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.usuarios u
        WHERE u.id = auth.uid()
          AND u.empresa_id = v_empresa_real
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

  SELECT id, valor, status, referencia_transferencia_ativa,
         parceiro_transferencia_id, txid_parceiro
  INTO v_pagamento
  FROM public.pagamentos
  WHERE id = _pagamento_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não encontrado.');
  END IF;

  IF _referencia_tentativa IS NOT NULL
     AND v_pagamento.referencia_transferencia_ativa IS DISTINCT FROM _referencia_tentativa
     AND NOT (
       v_pagamento.referencia_transferencia_ativa IS NULL
       AND _referencia_tentativa = _pagamento_id::text
     ) THEN
    RETURN jsonb_build_object(
      'ok', true,
      'ignorado', true,
      'status', v_pagamento.status::text,
      'motivo', 'tentativa_substituida'
    );
  END IF;

  IF _txid IS NOT NULL
     AND ((v_pagamento.parceiro_transferencia_id IS NOT NULL
           AND v_pagamento.parceiro_transferencia_id IS DISTINCT FROM _txid)
       OR (v_pagamento.txid_parceiro IS NOT NULL
           AND v_pagamento.txid_parceiro IS DISTINCT FROM _txid)) THEN
    RAISE EXCEPTION 'ID remoto diverge da transferência já vinculada ao pagamento.';
  END IF;

  -- Estados terminais não podem ser regredidos por uma resposta antiga do POST.
  IF v_pagamento.status = 'estornado' THEN
    RETURN jsonb_build_object('ok', true, 'ignorado', true, 'status', 'estornado');
  END IF;

  IF v_pagamento.status = 'executado' AND _status_final <> 'executado' THEN
    RETURN jsonb_build_object('ok', true, 'ignorado', true, 'status', 'executado');
  END IF;

  -- Uma tentativa ativa pode sair de 'falhou' se a consulta atual ao Asaas
  -- confirmar que ela ainda está pendente/em processamento. Tentativas antigas
  -- já foram excluídas pela validação da referência acima.

  -- Status inválido é erro explícito; nunca rebaixa silenciosamente para pendente.
  BEGIN
    IF _status_final NOT IN ('executado', 'processando', 'aguardando_aprovacao') THEN
      RAISE EXCEPTION 'Status final não permitido para efetivação de débito Pix: %.', _status_final;
    END IF;

    v_status_enum := _status_final::public.status_pagamento;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Status final inválido para pagamento: %', _status_final;
  END;

  UPDATE public.pagamentos
  SET status = v_status_enum,
      txid_parceiro = _txid,
      parceiro_transferencia_id = _txid,
      executado_em = _executado_em,
      erro = _erro,
      chave_pix_destino = _chave_pix,
      atualizado_em = now()
  WHERE id = _pagamento_id;

  -- Um débito por pagamento. Reentregas validam o movimento existente;
  -- nunca aceitam silenciosamente valor ou empresa divergentes.
  SELECT id, valor, empresa_id
    INTO v_mov_debito
  FROM public.movimentos_saldo
  WHERE pagamento_id = _pagamento_id AND tipo = 'debito'
  FOR UPDATE;

  IF FOUND THEN
    IF v_mov_debito.empresa_id IS DISTINCT FROM v_empresa_real
       OR round(v_mov_debito.valor, 2) <> round(v_pagamento.valor, 2) THEN
      RAISE EXCEPTION 'Débito existente diverge da empresa ou do valor do pagamento; requer reconciliação.';
    END IF;
  ELSE
    INSERT INTO public.movimentos_saldo (
      empresa_id,
      tipo,
      valor,
      descricao,
      pagamento_id
    ) VALUES (
      v_empresa_real,
      'debito',
      v_pagamento.valor,
      _descricao_debito,
      _pagamento_id
    );
  END IF;

  RETURN jsonb_build_object('ok', true, 'status', v_status_enum::text);
END;
$$;

REVOKE ALL ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.efetivar_pagamento_pix_db(uuid, uuid, text, text, timestamptz, text, text, text, text)
  TO service_role;


CREATE OR REPLACE FUNCTION public.iniciar_processamento_pagamento_pix(_pagamento_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pagamento RECORD;
  v_empresa_real uuid;
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated'
     AND auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Operação permitida somente para usuário autenticado ou serviço.';
  END IF;

  IF auth.role() = 'authenticated' AND auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sessão autenticada sem identificador de usuário.';
  END IF;

  -- 1. Consulta e validação da empresa real do pagamento
  v_empresa_real := public.empresa_do_pagamento(_pagamento_id);
  IF v_empresa_real IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'erro', 'Pagamento não localizado ou desvinculado de fechamento válido.');
  END IF;

  -- 2. Validação estrita de autenticação, tenant e permissão financeira
  IF auth.uid() IS NOT NULL THEN
    IF NOT (public.eh_equipe_plataforma()) THEN
      -- Verifica vínculo ativo com a empresa do pagamento
      IF NOT EXISTS (
        SELECT 1 FROM public.usuarios u
        WHERE u.id = auth.uid()
          AND u.empresa_id = v_empresa_real
          AND u.ativo = true
      ) THEN
        RAISE EXCEPTION 'Acesso negado: usuário não possui vínculo ativo com a agência do pagamento.';
      END IF;

      -- Verifica capacidade financeira ou role admin
      IF NOT (
        public.tem_capacidade(auth.uid(), 'financeiro.gerenciar')
        OR public.has_role(auth.uid(), 'admin')
      ) THEN
        RAISE EXCEPTION 'Acesso negado: permissão de gestão financeira necessária para processar Pix.';
      END IF;
    END IF;
  END IF;

  -- Bloqueio pessimista de linha (FOR UPDATE)
  SELECT id, valor, status, fechamento_id, chave_idempotencia,
         parceiro_transferencia_id, txid_parceiro, referencia_transferencia_ativa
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

  IF v_pagamento.status = 'falhou'
     AND v_pagamento.referencia_transferencia_ativa IS NULL THEN
    RETURN jsonb_build_object(
      'ok', false,
      'erro', 'Pagamento legado sem referência de tentativa Asaas. Reconcilie antes de reenviar.'
    );
  END IF;

  IF v_pagamento.status NOT IN ('pendente', 'agendado', 'falhou') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'erro', 'Status do pagamento não permite processamento: ' || v_pagamento.status::text
    );
  END IF;

  -- Transição atômica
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

REVOKE ALL ON FUNCTION public.iniciar_processamento_pagamento_pix(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.iniciar_processamento_pagamento_pix(uuid)
  TO authenticated, service_role;

