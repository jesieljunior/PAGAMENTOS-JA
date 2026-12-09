import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { CheckCircle2, Copy, CreditCard, Eye, EyeOff, Lock, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/app-shell";
import { ErrorState, LoadingBloco } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { moeda, type Configuracao } from "@/lib/dominio";
import {
  obterConfiguracaoMercadoPago,
  salvarCredenciaisMercadoPago,
} from "@/lib/mercadopago.functions";

export const Route = createFileRoute("/_authenticated/configuracoes")({
  head: () => ({
    meta: [
      { title: "Configurações da agência — Já" },
      {
        name: "description",
        content:
          "Defina as regras da operação: selfie e GPS no check-in, confirmação de presença, substituição de freelancer e ocorrências.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { property: "og:title", content: "Configurações da agência — Já" },
      {
        property: "og:description",
        content: "Regras de check-in, confirmação, substituição e ocorrências.",
      },
    ],
  }),
  component: Configuracoes,
});

const CAMPOS: {
  chave: keyof Pick<
    Configuracao,
    | "checkin_exige_selfie"
    | "checkin_exige_gps"
    | "escala_exige_confirmacao_presenca"
    | "substituicao_habilitada"
    | "ocorrencias_habilitadas"
  >;
  titulo: string;
  descricao: string;
}[] = [
  {
    chave: "checkin_exige_selfie",
    titulo: "Selfie de conferência no check-in",
    descricao:
      "O colaborador envia uma foto com consentimento explícito como evidência humana de presença.",
  },
  {
    chave: "checkin_exige_gps",
    titulo: "Localização no check-in",
    descricao: "O registro de ponto exige a captura de coordenadas do dispositivo.",
  },
  {
    chave: "escala_exige_confirmacao_presenca",
    titulo: "Exigir confirmação de presença",
    descricao: "O evento só avança para Pronto quando a equipe escalada confirmar participação.",
  },
  {
    chave: "substituicao_habilitada",
    titulo: "Permitir substituição",
    descricao: "A coordenação pode substituir um colaborador que recusou ou faltou.",
  },
  {
    chave: "ocorrencias_habilitadas",
    titulo: "Registro de ocorrências",
    descricao: "Supervisores podem registrar ocorrências operacionais durante o evento.",
  },
];

function Configuracoes() {
  const { empresaId } = useSessao();
  const queryClient = useQueryClient();

  const q = useQuery({
    queryKey: ["configuracoes", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      if (!empresaId) throw new Error("Agência não encontrada.");
      const { data, error } = await supabase
        .from("configuracoes")
        .select("*")
        .eq("empresa_id", empresaId)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const plano = useQuery({
    queryKey: ["configuracoes", "plano", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      if (!empresaId) throw new Error("Agência não encontrada.");
      const { data, error } = await supabase.rpc("resumo_uso_empresa", {
        _empresa_id: empresaId,
      });
      if (error) throw error;
      return data?.[0] ?? null;
    },
  });

  const empresa = useQuery({
    queryKey: ["configuracoes", "empresa", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("empresas")
        .select(
          "id, cnpj, razao_social, regime_fiscal, municipio, uf, codigo_servico, fiscal_status",
        )
        .eq("id", empresaId ?? "")
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const salvar = useMutation({
    mutationFn: async (patch: Partial<Configuracao>) => {
      if (!empresaId) throw new Error("Agência não encontrada.");
      const { error } = await supabase
        .from("configuracoes")
        .update(patch)
        .eq("empresa_id", empresaId);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["configuracoes"] });
      toast.success("Configuração atualizada.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <AppShell
      titulo="Configurações"
      descricao="Regras operacionais, retenção de evidências, gateway e dados fiscais"
    >
      <div className="max-w-3xl space-y-6">
        {q.isPending ? (
          <LoadingBloco linhas={5} />
        ) : q.isError ? (
          <ErrorState error={q.error} onRetry={() => q.refetch()} />
        ) : q.data ? (
          <section className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="border-b border-border px-5 py-4">
              <h2 className="font-display text-sm font-semibold text-foreground">
                Regras operacionais
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Definições aplicadas por padrão em todos os eventos e escalas da organização.
              </p>
            </div>

            <ul className="divide-y divide-border/70">
              {CAMPOS.map((campo) => (
                <li
                  key={campo.chave}
                  className="flex items-center justify-between gap-4 px-5 py-3.5"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{campo.titulo}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{campo.descricao}</p>
                  </div>
                  <Switch
                    checked={q.data?.[campo.chave] ?? false}
                    disabled={salvar.isPending}
                    onCheckedChange={(v) => salvar.mutate({ [campo.chave]: v })}
                  />
                </li>
              ))}
            </ul>

            <div className="border-t border-border bg-muted/20 px-5 py-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <Label htmlFor="selfie-retencao" className="text-sm font-medium text-foreground">
                    Retenção das selfies de conferência (dias)
                  </Label>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Prazo entre 30 e 365 dias. As evidências são removidas automaticamente após o
                    vencimento.
                  </p>
                </div>
                <Input
                  id="selfie-retencao"
                  type="number"
                  min={30}
                  max={365}
                  className="h-9 w-28 font-mono text-xs bg-card shrink-0"
                  defaultValue={q.data.selfie_retencao_dias}
                  onBlur={(event) => {
                    const dias = Number(event.currentTarget.value);
                    if (!Number.isInteger(dias) || dias < 30 || dias > 365) {
                      toast.error("Informe um prazo entre 30 e 365 dias.");
                      event.currentTarget.value = String(q.data?.selfie_retencao_dias ?? 90);
                      return;
                    }
                    if (dias !== q.data?.selfie_retencao_dias)
                      salvar.mutate({ selfie_retencao_dias: dias });
                  }}
                />
              </div>
            </div>
          </section>
        ) : null}

        {plano.data ? <PlanoCobranca plano={plano.data} /> : null}
        <IntegracaoMercadoPago />
        {empresa.data ? <CadastroFiscal empresa={empresa.data} /> : null}
      </div>
    </AppShell>
  );
}

function CadastroFiscal({
  empresa,
}: {
  empresa: {
    id: string;
    cnpj: string;
    razao_social: string | null;
    regime_fiscal: string | null;
    municipio: string | null;
    uf: string | null;
    codigo_servico: string | null;
    fiscal_status: string;
  };
}) {
  const queryClient = useQueryClient();
  const [razaoSocial, setRazaoSocial] = useState(empresa.razao_social ?? "");
  const [regimeFiscal, setRegimeFiscal] = useState(empresa.regime_fiscal ?? "");
  const [municipio, setMunicipio] = useState(empresa.municipio ?? "");
  const [uf, setUf] = useState(empresa.uf ?? "");
  const [codigoServico, setCodigoServico] = useState(empresa.codigo_servico ?? "");

  const enviar = useMutation({
    mutationFn: async () => {
      if (![razaoSocial, regimeFiscal, municipio, uf, codigoServico].every((v) => v.trim())) {
        throw new Error("Preencha todos os dados fiscais para enviar à análise.");
      }
      if (uf.trim().length !== 2) throw new Error("UF deve ter duas letras.");
      const { error } = await supabase
        .from("empresas")
        .update({
          razao_social: razaoSocial.trim(),
          regime_fiscal: regimeFiscal.trim(),
          municipio: municipio.trim(),
          uf: uf.trim().toUpperCase(),
          codigo_servico: codigoServico.trim(),
          fiscal_status: "pendente",
        })
        .eq("id", empresa.id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["configuracoes", "empresa"] });
      toast.success("Cadastro fiscal enviado para análise.");
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return (
    <section className="rounded-xl border border-border bg-card p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/80 pb-3.5">
        <div>
          <h2 className="font-display text-sm font-semibold text-foreground">
            Cadastro fiscal da organização
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Dados cadastrais necessários para validação da conta e liberação de repasses.
          </p>
        </div>
        <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-foreground">
          {empresa.fiscal_status}
        </span>
      </div>

      <div className="grid gap-3.5 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">CNPJ</Label>
          <Input value={empresa.cnpj} disabled className="h-9 text-xs font-mono" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">Razão social</Label>
          <Input
            value={razaoSocial}
            onChange={(e) => setRazaoSocial(e.target.value)}
            className="h-9 text-xs"
          />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">Regime fiscal</Label>
          <Input
            value={regimeFiscal}
            onChange={(e) => setRegimeFiscal(e.target.value)}
            className="h-9 text-xs"
          />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">Município</Label>
          <Input
            value={municipio}
            onChange={(e) => setMunicipio(e.target.value)}
            className="h-9 text-xs"
          />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">UF</Label>
          <Input
            maxLength={2}
            value={uf}
            onChange={(e) => setUf(e.target.value.toUpperCase())}
            className="h-9 text-xs uppercase"
          />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">Código de serviço</Label>
          <Input
            value={codigoServico}
            onChange={(e) => setCodigoServico(e.target.value)}
            className="h-9 text-xs font-mono"
          />
        </div>
      </div>

      <div className="pt-1">
        <Button
          size="sm"
          className="h-9 px-4 text-xs font-semibold"
          disabled={enviar.isPending || empresa.fiscal_status === "validado"}
          onClick={() => enviar.mutate()}
        >
          {empresa.fiscal_status === "validado"
            ? "Cadastro validado"
            : enviar.isPending
              ? "Enviando..."
              : "Enviar para análise"}
        </Button>
      </div>
    </section>
  );
}

function PlanoCobranca({
  plano,
}: {
  plano: {
    plano_nome: string | null;
    mensalidade: number;
    participacoes_incluidas: number;
    valor_excedente: number;
  };
}) {
  return (
    <section className="rounded-xl border border-border bg-card overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border px-5 py-4">
        <h2 className="font-display text-sm font-semibold text-foreground">
          Plano {plano.plano_nome ?? "Já"}
        </h2>
        <Link
          to="/plano"
          className="text-xs font-semibold text-primary hover:underline whitespace-nowrap"
        >
          Gerenciar plano e faturas
        </Link>
      </div>
      <dl className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-border/80">
        <div className="p-4 sm:p-5">
          <dt className="text-xs text-muted-foreground">Mensalidade</dt>
          <dd className="mt-1.5 font-display text-lg font-bold text-foreground tabular-nums">
            {moeda(plano.mensalidade)}
          </dd>
        </div>
        <div className="p-4 sm:p-5">
          <dt className="text-xs text-muted-foreground">Participações incluídas</dt>
          <dd className="mt-1.5 font-display text-lg font-bold text-foreground tabular-nums">
            {plano.participacoes_incluidas}
          </dd>
        </div>
        <div className="p-4 sm:p-5">
          <dt className="text-xs text-muted-foreground">Excedente por participação</dt>
          <dd className="mt-1.5 font-display text-lg font-bold text-foreground tabular-nums">
            {moeda(plano.valor_excedente)}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function IntegracaoMercadoPago() {
  const queryClient = useQueryClient();
  const obterFn = useServerFn(obterConfiguracaoMercadoPago);
  const salvarFn = useServerFn(salvarCredenciaisMercadoPago);

  const [applicationId, setApplicationId] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [ambiente, setAmbiente] = useState<"sandbox" | "producao">("sandbox");
  const [mostrarToken, setMostrarToken] = useState(false);
  const [mostrarLegado, setMostrarLegado] = useState(false);

  useQuery({
    queryKey: ["mercado-pago-config"],
    queryFn: () => obterFn(),
  });

  const salvar = useMutation({
    mutationFn: () =>
      salvarFn({
        data: {
          applicationId: applicationId.trim(),
          accessToken: accessToken.trim(),
          ambiente,
        },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["mercado-pago-config"] });
      setAccessToken("");
      toast.success("Credenciais arquivadas com sucesso.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const asaasWebhookUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/public/webhooks/asaas`
      : "https://ja.swali.com.br/api/public/webhooks/asaas";

  return (
    <section className="rounded-xl border border-border bg-card p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/80 pb-3.5">
        <div>
          <div className="flex items-center gap-2">
            <CreditCard className="size-4 text-primary" aria-hidden="true" />
            <h2 className="font-display text-sm font-semibold text-foreground">
              Gateway financeiro unificado — Asaas v3
            </h2>
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            Tesouraria, cobranças de clientes, repasses Pix e faturas de planos operam pelo
            ecossistema Asaas.
          </p>
        </div>

        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
          <CheckCircle2 className="size-3.5" aria-hidden="true" />
          <span>Asaas ativo</span>
        </span>
      </div>

      <div className="space-y-3 text-xs text-muted-foreground">
        <p className="font-medium text-foreground inline-flex items-center gap-1.5">
          <ShieldCheck className="size-4 text-primary" aria-hidden="true" />
          <span>Segregação financeira e conciliação idempotente</span>
        </p>
        <p className="leading-relaxed">
          Os repasses Pix aos colaboradores e as faturas de assinatura do SaaS operam de forma
          segregada, com conciliação automática por webhooks idempotentes e isolamento por
          organização.
        </p>
        <div className="space-y-1.5 pt-1">
          <Label className="text-xs text-foreground font-medium">
            URL oficial do webhook Asaas
          </Label>
          <div className="flex items-center gap-2">
            <Input
              readOnly
              value={asaasWebhookUrl}
              className="h-9 font-mono text-xs bg-muted/40 cursor-pointer"
              onClick={() => {
                navigator.clipboard.writeText(asaasWebhookUrl);
                toast.success("URL de webhook do Asaas copiada.");
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-9 px-3 shrink-0 text-xs"
              onClick={() => {
                navigator.clipboard.writeText(asaasWebhookUrl);
                toast.success("URL de webhook do Asaas copiada.");
              }}
            >
              <Copy className="size-3.5" aria-hidden="true" />
              <span>Copiar</span>
            </Button>
          </div>
        </div>
      </div>

      <div className="rounded-lg border border-border bg-muted/25 p-3.5 text-xs text-muted-foreground space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">
            Mercado Pago: integração descontinuada
          </span>
          <button
            type="button"
            className="text-xs font-medium text-primary hover:underline cursor-pointer"
            onClick={() => setMostrarLegado(!mostrarLegado)}
          >
            {mostrarLegado ? "Ocultar detalhes legados" : "Ver detalhes legados"}
          </button>
        </div>
        <p className="leading-relaxed">
          A cobrança de mensalidades e os repasses agora utilizam exclusivamente o Asaas.
        </p>

        {mostrarLegado ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              salvar.mutate();
            }}
            className="space-y-3 pt-3 border-t border-border"
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="mp-app-id" className="text-xs">
                  Application ID legado
                </Label>
                <Input
                  id="mp-app-id"
                  placeholder="Ex.: 123456789012345"
                  value={applicationId}
                  onChange={(e) => setApplicationId(e.target.value)}
                  className="h-9 text-xs font-mono bg-card"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="mp-ambiente" className="text-xs">
                  Ambiente
                </Label>
                <Select
                  value={ambiente}
                  onValueChange={(v) => setAmbiente(v as "sandbox" | "producao")}
                >
                  <SelectTrigger id="mp-ambiente" className="h-9 text-xs bg-card">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sandbox">Sandbox</SelectItem>
                    <SelectItem value="producao">Produção</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="mp-access-token" className="text-xs">
                  Token de acesso legado
                </Label>
                <button
                  type="button"
                  className="text-xs text-primary inline-flex items-center gap-1 hover:underline cursor-pointer"
                  onClick={() => setMostrarToken(!mostrarToken)}
                >
                  {mostrarToken ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                  <span>{mostrarToken ? "Ocultar" : "Mostrar"}</span>
                </button>
              </div>
              <div className="relative">
                <Input
                  id="mp-access-token"
                  type={mostrarToken ? "text" : "password"}
                  placeholder="APP_USR-... ou TEST-..."
                  value={accessToken}
                  onChange={(e) => setAccessToken(e.target.value)}
                  className="h-9 pr-9 text-xs font-mono bg-card"
                />
                <Lock className="size-3.5 absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
              </div>
            </div>

            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={salvar.isPending}
              className="h-8 text-xs"
            >
              {salvar.isPending ? "Salvando..." : "Salvar arquivo legado"}
            </Button>
          </form>
        ) : null}
      </div>
    </section>
  );
}
