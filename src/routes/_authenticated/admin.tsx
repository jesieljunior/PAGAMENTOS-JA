import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Plus, Search } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { AlertaAsaasExpiracao } from "@/components/alerta-asaas-expiracao";
import { AppShell } from "@/components/app-shell";
import { MasterOverview } from "@/components/master-overview";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
import { StatusBadge } from "@/components/status-badge";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { RECURSOS_PLANO, temRecurso } from "@/lib/cobranca-v2";
import { moeda } from "@/lib/dominio";
import { revisarCadastroFiscal } from "@/lib/fiscal.functions";
import { alterarAtivacaoSuporte } from "@/lib/plataforma.functions";

export const Route = createFileRoute("/_authenticated/admin")({
  head: () => ({
    meta: [
      { title: "Administração Já" },
      {
        name: "description",
        content:
          "Gestão das agências assinantes: planos, períodos de teste, cupons, bloqueios e receita da plataforma.",
      },
      { property: "og:title", content: "Administração Já" },
      {
        property: "og:description",
        content: "Planos, trials, cupons, bloqueios e receita da plataforma.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Admin,
});

const numero = (v: string) => {
  const n = Number(v.replace(",", "."));
  return Number.isFinite(n) ? n : 0;
};

function Admin() {
  const { ehAdminMaster, isPending } = useSessao();

  if (isPending) {
    return (
      <AppShell titulo="Administração Já">
        <LoadingBloco />
      </AppShell>
    );
  }

  if (!ehAdminMaster) {
    return (
      <AppShell titulo="Administração Já">
        <EmptyState
          titulo="Área restrita"
          descricao="Somente a administração da plataforma Já tem acesso a esta página."
        />
      </AppShell>
    );
  }

  return (
    <AppShell
      titulo="Administração Já"
      descricao="Agências, planos, cupons e receita da plataforma"
    >
      <AlertaAsaasExpiracao />

      <Tabs defaultValue="visao" className="space-y-6">
        <div className="overflow-x-auto pb-1">
          <TabsList className="inline-flex h-10 w-max min-w-full items-center justify-start gap-1 rounded-xl border border-border bg-card p-1 sm:w-auto sm:min-w-0">
            <TabsTrigger value="visao" className="whitespace-nowrap">
              Visão global
            </TabsTrigger>
            <TabsTrigger value="agencias" className="whitespace-nowrap">
              Agências
            </TabsTrigger>
            <TabsTrigger value="planos" className="whitespace-nowrap">
              Planos
            </TabsTrigger>
            <TabsTrigger value="cupons" className="whitespace-nowrap">
              Cupons
            </TabsTrigger>
            <TabsTrigger value="receita" className="whitespace-nowrap">
              Receita
            </TabsTrigger>
            <TabsTrigger value="equipe" className="whitespace-nowrap">
              Equipe
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="visao" className="mt-0">
          <MasterOverview />
        </TabsContent>
        <TabsContent value="agencias" className="mt-0">
          <Agencias />
        </TabsContent>
        <TabsContent value="planos" className="mt-0">
          <Planos />
        </TabsContent>
        <TabsContent value="cupons" className="mt-0">
          <Cupons />
        </TabsContent>
        <TabsContent value="receita" className="mt-0">
          <Receita />
        </TabsContent>
        <TabsContent value="equipe" className="mt-0">
          <Equipe />
        </TabsContent>
      </Tabs>
    </AppShell>
  );
}

function Agencias() {
  const queryClient = useQueryClient();
  const revisarFiscalFn = useServerFn(revisarCadastroFiscal);
  const [filtro, setFiltro] = useState("");

  const q = useQuery({
    queryKey: ["admin", "agencias"],
    queryFn: async () => {
      const [empresas, assinaturas, planos] = await Promise.all([
        supabase.from("empresas").select("*").order("criado_em", { ascending: false }),
        supabase.from("assinaturas").select("*"),
        supabase.from("planos").select("*").order("ordem"),
      ]);
      if (empresas.error) throw empresas.error;
      if (assinaturas.error) throw assinaturas.error;
      if (planos.error) throw planos.error;
      const usos = await Promise.all(
        empresas.data.map(async (empresa) => {
          const resultado = await supabase.rpc("resumo_uso_empresa", { _empresa_id: empresa.id });
          return [empresa.id, resultado.data?.[0] ?? null] as const;
        }),
      );
      return {
        empresas: empresas.data,
        assinaturas: assinaturas.data,
        planos: planos.data,
        usos: new Map(usos),
      };
    },
  });

  const salvarAssinatura = useMutation({
    mutationFn: async ({
      empresaId,
      patch,
    }: {
      empresaId: string;
      patch: Record<string, unknown>;
    }) => {
      const { error } = await supabase
        .from("assinaturas")
        .upsert({ empresa_id: empresaId, ...patch }, { onConflict: "empresa_id" });
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin"] });
      toast.success("Assinatura atualizada.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const alternarAtiva = useMutation({
    mutationFn: async ({ id, ativa }: { id: string; ativa: boolean }) => {
      const { error } = await supabase.from("empresas").update({ ativa }).eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin"] });
      toast.success("Situação da agência atualizada.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const revisarFiscal = useMutation({
    mutationFn: ({
      empresaId,
      decisao,
    }: {
      empresaId: string;
      decisao: "validado" | "rejeitado";
    }) => revisarFiscalFn({ data: { empresaId, decisao } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin", "agencias"] });
      toast.success("Cadastro fiscal revisado.");
    },
    onError: (error: Error) => toast.error(error.message),
  });

  if (q.isPending) return <LoadingBloco />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  if (q.data.empresas.length === 0)
    return <EmptyState titulo="Nenhuma agência" descricao="Ainda não há agências cadastradas." />;

  const termo = filtro.trim().toLowerCase();
  const empresasFiltradas = termo
    ? q.data.empresas.filter(
        (e) =>
          e.nome.toLowerCase().includes(termo) ||
          (e.cnpj ?? "").toLowerCase().includes(termo) ||
          (e.razao_social ?? "").toLowerCase().includes(termo),
      )
    : q.data.empresas;

  const pendentesFiscal = q.data.empresas.filter((e) => e.fiscal_status === "pendente").length;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={filtro}
            onChange={(e) => setFiltro(e.target.value)}
            placeholder="Filtrar por nome, razão social ou CNPJ..."
            className="h-9 bg-card pl-9 text-xs"
          />
        </div>
        <p className="text-xs text-muted-foreground tabular-nums">
          {empresasFiltradas.length} de {q.data.empresas.length}{" "}
          {q.data.empresas.length === 1 ? "agência" : "agências"}
          {pendentesFiscal > 0 ? ` · ${pendentesFiscal} revisão fiscal pendente` : ""}
        </p>
      </div>

      {empresasFiltradas.length === 0 ? (
        <EmptyState
          titulo="Nenhuma agência encontrada"
          descricao="Ajuste o termo de busca para visualizar as agências cadastradas."
        />
      ) : (
        <ul className="space-y-4">
          {empresasFiltradas.map((e) => {
            const a = q.data.assinaturas.find((x) => x.empresa_id === e.id);
            const uso = q.data.usos.get(e.id);
            return (
              <li key={e.id} className="overflow-hidden rounded-xl border border-border bg-card">
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border/70 px-5 py-4">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate font-display text-base font-semibold tracking-tight text-foreground">
                        {e.nome}
                      </p>
                      <span
                        className={`text-xs font-medium ${
                          e.ativa ? "text-emerald-700" : "text-muted-foreground"
                        }`}
                      >
                        · {e.ativa ? "Ativa" : "Inativa"}
                      </span>
                    </div>
                    <p className="truncate text-xs text-muted-foreground">
                      <span className="font-mono">{e.cnpj || "Sem CNPJ"}</span> ·{" "}
                      {a?.status ?? "sem assinatura"}
                      {a?.trial_ate ? ` · teste até ${a.trial_ate}` : ""}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Fiscal: <span className="font-medium text-foreground">{e.fiscal_status}</span>{" "}
                      ·{" "}
                      {[e.razao_social, e.municipio, e.uf].filter(Boolean).join(" · ") ||
                        "dados incompletos"}
                    </p>
                    {uso ? (
                      <p className="font-mono text-xs text-muted-foreground tabular-nums">
                        Ciclo atual: {uso.participacoes_usadas} participações ·{" "}
                        {uso.participacoes_excedentes} excedentes · {uso.clt_ativos} CLT ativos
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    {e.fiscal_status === "pendente" ? (
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-8 whitespace-nowrap text-xs"
                          disabled={revisarFiscal.isPending}
                          onClick={() =>
                            revisarFiscal.mutate({ empresaId: e.id, decisao: "rejeitado" })
                          }
                        >
                          Rejeitar fiscal
                        </Button>
                        <Button
                          size="sm"
                          className="h-8 whitespace-nowrap text-xs"
                          disabled={revisarFiscal.isPending}
                          onClick={() =>
                            revisarFiscal.mutate({ empresaId: e.id, decisao: "validado" })
                          }
                        >
                          Validar fiscal
                        </Button>
                      </div>
                    ) : null}

                    <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                      Ativa
                      <Switch
                        checked={e.ativa}
                        onCheckedChange={(v) => alternarAtiva.mutate({ id: e.id, ativa: v })}
                      />
                    </label>
                  </div>
                </div>

                <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground">Plano</Label>
                    <Select
                      value={a?.plano_id ?? ""}
                      onValueChange={(v) =>
                        salvarAssinatura.mutate({ empresaId: e.id, patch: { plano_id: v } })
                      }
                    >
                      <SelectTrigger className="h-9 text-xs">
                        <SelectValue placeholder="Selecione" />
                      </SelectTrigger>
                      <SelectContent>
                        {q.data.planos.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.nome}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <Label className="text-xs text-muted-foreground">Teste grátis até</Label>
                      <div className="flex items-center gap-1">
                        {[7, 15, 30].map((dias) => (
                          <button
                            key={dias}
                            type="button"
                            title={`Estender teste grátis por mais ${dias} dias`}
                            onClick={() => {
                              const novaData = new Date();
                              novaData.setDate(novaData.getDate() + dias);
                              const iso = novaData.toISOString().slice(0, 10);
                              salvarAssinatura.mutate({
                                empresaId: e.id,
                                patch: { trial_ate: iso },
                              });
                            }}
                            className="rounded-md border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-muted-foreground transition-colors hover:border-primary hover:bg-primary hover:text-primary-foreground"
                          >
                            +{dias}d
                          </button>
                        ))}
                      </div>
                    </div>
                    <Input
                      type="date"
                      className="h-9 font-mono text-xs tabular-nums"
                      defaultValue={a?.trial_ate ? a.trial_ate.slice(0, 10) : ""}
                      onBlur={(ev) =>
                        salvarAssinatura.mutate({
                          empresaId: e.id,
                          patch: { trial_ate: ev.target.value || null },
                        })
                      }
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground">
                      Mensalidade própria (R$)
                    </Label>
                    <Input
                      inputMode="decimal"
                      placeholder="usar do plano"
                      className="h-9 font-mono text-xs tabular-nums"
                      defaultValue={a?.mensalidade_override ?? ""}
                      onBlur={(ev) =>
                        salvarAssinatura.mutate({
                          empresaId: e.id,
                          patch: {
                            mensalidade_override: ev.target.value ? numero(ev.target.value) : null,
                          },
                        })
                      }
                    />
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Planos() {
  const queryClient = useQueryClient();
  const [nome, setNome] = useState("");

  const q = useQuery({
    queryKey: ["admin", "planos"],
    queryFn: async () => {
      const { data, error } = await supabase.from("planos").select("*").order("ordem");
      if (error) throw error;
      return data;
    },
  });

  const salvar = useMutation({
    mutationFn: async ({
      id,
      patch,
    }: {
      id: string;
      patch: Database["public"]["Tables"]["planos"]["Update"];
    }) => {
      const { error } = await supabase.from("planos").update(patch).eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin"] });
      toast.success("Plano atualizado.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const criar = useMutation({
    mutationFn: async () => {
      if (nome.trim().length < 2) throw new Error("Dê um nome ao plano.");
      const { error } = await supabase.from("planos").insert({ nome: nome.trim() });
      if (error) throw error;
    },
    onSuccess: () => {
      setNome("");
      queryClient.invalidateQueries({ queryKey: ["admin"] });
      toast.success("Plano criado.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (q.isPending) return <LoadingBloco />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;

  return (
    <div className="space-y-5">
      <section className="rounded-xl border border-border bg-card p-4 sm:p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <Input
            placeholder="Nome do novo plano"
            value={nome}
            onChange={(e) => setNome(e.target.value)}
            className="h-9 text-sm"
          />
          <Button
            className="h-9 shrink-0 whitespace-nowrap"
            disabled={criar.isPending}
            onClick={() => criar.mutate()}
          >
            <Plus className="size-4" />
            Criar plano
          </Button>
        </div>
      </section>

      <ul className="space-y-4">
        {q.data.map((p) => (
          <li key={p.id} className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 px-5 py-4">
              <div>
                <p className="font-display text-base font-semibold tracking-tight text-foreground">
                  {p.nome}
                </p>
                <p className="font-mono text-xs text-muted-foreground tabular-nums">
                  {moeda(p.mensalidade)}/mês · {p.participacoes_incluidas} participações incluídas
                </p>
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                Disponível
                <Switch
                  checked={p.ativo}
                  onCheckedChange={(v) => salvar.mutate({ id: p.id, patch: { ativo: v } })}
                />
              </label>
            </div>

            <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-5">
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">Mensalidade (R$)</Label>
                <Input
                  inputMode="decimal"
                  className="h-9 font-mono text-xs tabular-nums"
                  defaultValue={String(p.mensalidade)}
                  onBlur={(e) =>
                    salvar.mutate({ id: p.id, patch: { mensalidade: numero(e.target.value) } })
                  }
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">Dias de teste</Label>
                <Input
                  inputMode="numeric"
                  className="h-9 font-mono text-xs tabular-nums"
                  defaultValue={String(p.dias_trial)}
                  onBlur={(e) =>
                    salvar.mutate({
                      id: p.id,
                      patch: { dias_trial: Math.trunc(numero(e.target.value)) },
                    })
                  }
                />
              </div>
              {(
                [
                  ["participacoes_incluidas", "Participações incluídas"],
                  ["valor_excedente", "Excedente por participação (R$)"],
                  ["limite_eventos_ciclo", "Eventos por ciclo"],
                  ["limite_pessoas_evento", "Pessoas por evento"],
                  ["limite_clt", "CLT ativos"],
                  ["limite_supervisores", "Supervisores"],
                  ["retencao_evidencias_dias", "Retenção de evidências (dias)"],
                  ["aviso_vendas_acima", "Avisar vendas acima de"],
                ] as const
              ).map(([campo, label]) => (
                <div key={campo} className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{label}</Label>
                  <Input
                    type="number"
                    min={0}
                    step={campo === "valor_excedente" ? "0.01" : "1"}
                    placeholder="Sem limite"
                    className="h-9 font-mono text-xs tabular-nums"
                    defaultValue={p[campo] ?? ""}
                    onBlur={(e) => {
                      const nullable =
                        campo !== "participacoes_incluidas" && campo !== "valor_excedente";
                      const valor =
                        e.target.value === "" && nullable ? null : Number(e.target.value);
                      if (
                        valor !== null &&
                        (!Number.isFinite(valor) ||
                          valor < 0 ||
                          (campo !== "valor_excedente" && !Number.isInteger(valor)))
                      ) {
                        toast.error("Valor inválido.");
                        return;
                      }
                      salvar.mutate({ id: p.id, patch: { [campo]: valor } });
                    }}
                  />
                </div>
              ))}
            </div>

            <div className="border-t border-border/70 bg-muted/20 px-5 py-4">
              <p className="mb-3 text-xs font-medium text-muted-foreground">Recursos incluídos</p>
              <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
                {RECURSOS_PLANO.map((r) => (
                  <label
                    key={r.chave}
                    className="flex cursor-pointer items-center justify-between gap-3 text-xs text-foreground"
                  >
                    <span>{r.rotulo}</span>
                    <Switch
                      checked={temRecurso(p.recursos, r.chave)}
                      onCheckedChange={(v) =>
                        salvar.mutate({
                          id: p.id,
                          patch: {
                            recursos: { ...(p.recursos as Record<string, boolean>), [r.chave]: v },
                          },
                        })
                      }
                    />
                  </label>
                ))}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Cupons() {
  const queryClient = useQueryClient();
  const [codigo, setCodigo] = useState("");
  const [tipo, setTipo] = useState("percentual");
  const [valor, setValor] = useState("");
  const [validade, setValidade] = useState("");

  const q = useQuery({
    queryKey: ["admin", "cupons"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("cupons")
        .select("*")
        .order("criado_em", { ascending: false });
      if (error) throw error;
      return data;
    },
  });

  const criar = useMutation({
    mutationFn: async () => {
      if (codigo.trim().length < 3) throw new Error("Informe um código.");
      const { error } = await supabase.from("cupons").insert({
        codigo: codigo.trim().toUpperCase(),
        tipo,
        valor: numero(valor),
        validade: validade || null,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      setCodigo("");
      setValor("");
      setValidade("");
      queryClient.invalidateQueries({ queryKey: ["admin"] });
      toast.success("Cupom criado.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const alternar = useMutation({
    mutationFn: async ({ id, ativo }: { id: string; ativo: boolean }) => {
      const { error } = await supabase.from("cupons").update({ ativo }).eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["admin"] }),
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="space-y-5">
      <section className="rounded-xl border border-border bg-card p-5">
        <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
          Novo cupom
        </h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Código</Label>
            <Input
              value={codigo}
              onChange={(e) => setCodigo(e.target.value)}
              placeholder="EXEMPLO20"
              className="h-9 font-mono text-xs uppercase"
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Tipo</Label>
            <Select value={tipo} onValueChange={setTipo}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="percentual">Desconto em %</SelectItem>
                <SelectItem value="valor">Desconto em R$</SelectItem>
                <SelectItem value="isencao">Isenção total</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Valor</Label>
            <Input
              inputMode="decimal"
              value={valor}
              onChange={(e) => setValor(e.target.value)}
              className="h-9 font-mono text-xs tabular-nums"
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Validade</Label>
            <Input
              type="date"
              value={validade}
              onChange={(e) => setValidade(e.target.value)}
              className="h-9 font-mono text-xs tabular-nums"
            />
          </div>
          <div className="flex items-end">
            <Button
              className="h-9 w-full whitespace-nowrap"
              disabled={criar.isPending}
              onClick={() => criar.mutate()}
            >
              Criar cupom
            </Button>
          </div>
        </div>
      </section>

      {q.isPending ? (
        <LoadingBloco />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.length === 0 ? (
        <EmptyState titulo="Nenhum cupom" descricao="Crie um cupom para liberar desconto." />
      ) : (
        <section className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
            <h3 className="font-display text-sm font-semibold text-foreground">
              Cupons cadastrados
            </h3>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {q.data.length}
            </span>
          </div>
          <ul className="divide-y divide-border">
            {q.data.map((c) => (
              <li
                key={c.id}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 transition-colors hover:bg-muted/20"
              >
                <div className="min-w-0">
                  <p className="truncate font-mono text-sm font-semibold text-foreground">
                    {c.codigo}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
                    {c.tipo} · {c.valor} · usos {c.usos}
                    {c.validade ? ` · até ${c.validade}` : ""}
                  </p>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                  Ativo
                  <Switch
                    checked={c.ativo}
                    onCheckedChange={(v) => alternar.mutate({ id: c.id, ativo: v })}
                  />
                </label>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Receita() {
  const q = useQuery({
    queryKey: ["admin", "receita-v2"],
    queryFn: async () => {
      const [faturas, custos, assinaturas, historico, planos] = await Promise.all([
        supabase
          .from("faturas_plataforma")
          .select("*, empresas(nome)")
          .order("ciclo_inicio", { ascending: false }),
        supabase.from("custos_meio_pagamento").select("custo"),
        supabase.from("assinaturas").select("plano_id, mensalidade_override, status"),
        supabase
          .from("assinaturas_historico")
          .select("empresa_id, plano_anterior_id, plano_novo_id"),
        supabase.from("planos").select("id, codigo, mensalidade"),
      ]);
      for (const r of [faturas, custos, assinaturas, historico, planos]) if (r.error) throw r.error;
      return {
        faturas: faturas.data ?? [],
        custos: custos.data ?? [],
        assinaturas: assinaturas.data ?? [],
        historico: historico.data ?? [],
        planos: planos.data ?? [],
      };
    },
  });
  if (q.isPending) return <LoadingBloco />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;

  const pagas = q.data.faturas.filter((f) => f.status === "paga");
  const receita = pagas.reduce((s, f) => s + Number(f.total), 0);
  const variavel = pagas.reduce((s, f) => s + Number(f.valor_excedente_total), 0);
  const mrr = q.data.assinaturas
    .filter((a) => a.status === "ativa")
    .reduce(
      (s, a) =>
        s +
        Number(
          a.mensalidade_override ??
            q.data.planos.find((p) => p.id === a.plano_id)?.mensalidade ??
            0,
        ),
      0,
    );
  const free = q.data.planos.find((p) => p.codigo === "free")?.id;
  const convertidas = new Set(
    q.data.historico
      .filter((h) => h.plano_anterior_id === free && h.plano_novo_id && h.plano_novo_id !== free)
      .map((h) => h.empresa_id),
  ).size;
  const custoGatewayTotal = q.data.custos.reduce((s, c) => s + Number(c.custo), 0);

  return (
    <div className="space-y-6">
      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <dl className="grid divide-y divide-border sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
          {[
            { label: "MRR contratado", valor: moeda(mrr), mono: true },
            { label: "SaaS recebido", valor: moeda(receita), mono: true },
            { label: "Excedentes brutos recebidos", valor: moeda(variavel), mono: true },
            { label: "Conversões Free → pago", valor: String(convertidas), mono: false },
          ].map((item) => (
            <div key={item.label} className="p-4 sm:p-5">
              <dt className="text-xs font-medium text-muted-foreground">{item.label}</dt>
              <dd
                className={`mt-1.5 text-xl font-semibold tracking-tight text-foreground tabular-nums ${
                  item.mono ? "font-mono" : "font-display text-2xl"
                }`}
              >
                {item.valor}
              </dd>
            </div>
          ))}
        </dl>
        <div className="border-t border-border bg-muted/25 px-5 py-3 text-xs text-muted-foreground">
          Custos do gateway:{" "}
          <span className="font-mono font-medium text-foreground tabular-nums">
            {moeda(custoGatewayTotal)}
          </span>{" "}
          · Recursos de trabalhadores não entram na receita SaaS.
        </div>
      </section>

      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
              Faturas da plataforma
            </h2>
            <p className="text-xs text-muted-foreground">
              Histórico de ciclos fechados e assinaturas das agências.
            </p>
          </div>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {q.data.faturas.length}
          </span>
        </div>

        {q.data.faturas.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-muted-foreground">
            Nenhuma fatura SaaS emitida até o momento.
          </p>
        ) : (
          <>
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground">
                    <th className="px-5 py-2.5 font-medium">Agência</th>
                    <th className="px-5 py-2.5 font-medium">Plano</th>
                    <th className="px-5 py-2.5 text-right font-medium">Participações</th>
                    <th className="px-5 py-2.5 text-right font-medium">Total</th>
                    <th className="px-5 py-2.5 text-right font-medium">Situação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {q.data.faturas.map((f) => (
                    <tr key={f.id} className="transition-colors hover:bg-muted/20">
                      <td className="px-5 py-3 font-medium text-foreground">
                        {f.empresas?.nome ?? "—"}
                      </td>
                      <td className="px-5 py-3 text-muted-foreground">{f.plano_nome}</td>
                      <td className="px-5 py-3 text-right font-mono text-xs text-muted-foreground tabular-nums">
                        {f.participacoes_usadas}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs font-medium text-foreground tabular-nums">
                        {moeda(f.total)}
                      </td>
                      <td className="px-5 py-3 text-right">
                        <StatusBadge status={f.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <ul className="divide-y divide-border sm:hidden">
              {q.data.faturas.map((f) => (
                <li key={f.id} className="flex items-start justify-between gap-3 px-4 py-3.5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">
                      {f.empresas?.nome ?? "—"}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                      {f.plano_nome} · {f.participacoes_usadas} participações
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="font-mono text-xs font-semibold text-foreground tabular-nums">
                      {moeda(f.total)}
                    </p>
                    <div className="mt-1">
                      <StatusBadge status={f.status} />
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <TaxasPagamento />
    </div>
  );
}

function TaxasPagamento() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["admin", "taxas-meio"],
    queryFn: async () => {
      const r = await supabase.from("taxas_meio_pagamento").select("*").order("rotulo");
      if (r.error) throw r.error;
      return r.data;
    },
  });
  const salvar = useMutation({
    mutationFn: async ({ id, taxa }: { id: string; taxa: number }) => {
      if (!Number.isFinite(taxa) || taxa < 0 || taxa >= 1) throw new Error("Taxa inválida.");
      const r = await supabase.from("taxas_meio_pagamento").update({ taxa }).eq("id", id);
      if (r.error) throw r.error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "taxas-meio"] });
      toast.success("Custo atualizado.");
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <section className="rounded-xl border border-border bg-card p-5">
      <div>
        <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
          Custos do meio de pagamento
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Percentuais operacionais registrados separadamente da receita SaaS.
        </p>
      </div>
      <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {q.data?.map((t) => (
          <div key={t.id} className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">{t.rotulo} (%)</Label>
            <Input
              type="number"
              min={0}
              max={99.99}
              step="0.01"
              className="h-9 font-mono text-xs tabular-nums"
              defaultValue={(t.taxa * 100).toFixed(2)}
              onBlur={(e) => salvar.mutate({ id: t.id, taxa: Number(e.target.value) / 100 })}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

function Equipe() {
  const queryClient = useQueryClient();
  const ativarFn = useServerFn(alterarAtivacaoSuporte);
  const ativar = useMutation({
    mutationFn: (data: { usuarioId: string; ativo: boolean }) => ativarFn({ data }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["admin"] }),
    onError: (e: Error) => toast.error(e.message),
  });
  const [userId, setUserId] = useState("");
  const [papel, setPapel] = useState("suporte");

  const q = useQuery({
    queryKey: ["admin", "equipe"],
    queryFn: async () => {
      const [membros, usuarios] = await Promise.all([
        supabase.from("plataforma_usuarios").select("*"),
        supabase.from("usuarios").select("id,nome,email,ativo"),
      ]);
      if (membros.error) throw membros.error;
      if (usuarios.error) throw usuarios.error;
      return membros.data.map((m) => ({
        ...m,
        usuarios: usuarios.data.find((u) => u.id === m.user_id) ?? null,
      }));
    },
  });

  const adicionar = useMutation({
    mutationFn: async () => {
      if (!userId.trim()) throw new Error("Informe o identificador do usuário.");
      const { error } = await supabase
        .from("plataforma_usuarios")
        .insert({ user_id: userId.trim(), papel: papel as "admin_master" | "suporte" });
      if (error) throw error;
    },
    onSuccess: () => {
      setUserId("");
      queryClient.invalidateQueries({ queryKey: ["admin"] });
      toast.success("Pessoa adicionada à equipe da plataforma Já.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const remover = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("plataforma_usuarios").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["admin"] }),
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div className="grid gap-6 lg:grid-cols-12">
      <section className="h-fit rounded-xl border border-border bg-card p-5 lg:col-span-5">
        <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
          Adicionar à equipe
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Vincule uma conta existente como suporte ou administração master.
        </p>

        <div className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Identificador do usuário</Label>
            <Input
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
              placeholder="cole aqui o id da conta"
              className="h-9 font-mono text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Papel</Label>
            <Select value={papel} onValueChange={setPapel}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="suporte">Suporte</SelectItem>
                <SelectItem value="admin_master">Administração</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Button
            className="h-9 w-full whitespace-nowrap sm:w-auto"
            disabled={adicionar.isPending}
            onClick={() => adicionar.mutate()}
          >
            Adicionar
          </Button>
        </div>
      </section>

      <section className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-7">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
              Membros da plataforma
            </h2>
            <p className="text-xs text-muted-foreground">
              Contas com acesso administrativo ou de suporte auditado.
            </p>
          </div>
          {q.data ? (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {q.data.length}
            </span>
          ) : null}
        </div>

        {q.isPending ? (
          <div className="p-5">
            <LoadingBloco />
          </div>
        ) : q.isError ? (
          <div className="p-5">
            <ErrorState error={q.error} onRetry={() => q.refetch()} />
          </div>
        ) : q.data.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-muted-foreground">
            Nenhum membro vinculado à equipe da plataforma.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {q.data.map((m) => {
              const usuario = m.usuarios as {
                nome?: string;
                email?: string;
                ativo?: boolean;
              } | null;
              return (
                <li
                  key={m.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 transition-colors hover:bg-muted/20"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">
                      {usuario?.email ?? m.user_id}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {m.papel === "admin_master" ? "Administração" : "Suporte"}
                      {m.papel === "suporte" && usuario
                        ? ` · ${usuario.ativo ? "Ativo" : "Desativado"}`
                        : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {m.papel === "suporte" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 whitespace-nowrap text-xs"
                        disabled={ativar.isPending}
                        onClick={() =>
                          ativar.mutate({ usuarioId: m.user_id, ativo: !m.usuarios?.ativo })
                        }
                      >
                        {m.usuarios?.ativo ? "Desativar" : "Ativar"}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 whitespace-nowrap text-xs text-muted-foreground hover:text-destructive"
                      onClick={() => remover.mutate(m.id)}
                    >
                      Remover
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
