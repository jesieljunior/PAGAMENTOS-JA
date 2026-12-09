import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Search } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/app-shell";
import { ErrorState, LoadingBloco } from "@/components/states";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { dataHora, moeda } from "@/lib/dominio";
import {
  encerrarAtendimentoSuporte,
  iniciarAtendimentoSuporte,
  listarDadosSuporte,
  localizarEmpresasSuporte,
} from "@/lib/suporte.functions";

export const Route = createFileRoute("/_authenticated/suporte")({
  head: () => ({
    meta: [
      { title: "Atendimento por empresa — Já" },
      {
        name: "description",
        content: "Atendimentos operacionais limitados e auditados por empresa.",
      },
      { property: "og:title", content: "Atendimento por empresa — Já" },
      {
        property: "og:description",
        content: "Consulta operacional de uma empresa por atendimento.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Suporte,
});

function Suporte() {
  const qc = useQueryClient();
  const localizar = useServerFn(localizarEmpresasSuporte);
  const iniciar = useServerFn(iniciarAtendimentoSuporte);
  const encerrar = useServerFn(encerrarAtendimentoSuporte);
  const [busca, setBusca] = useState("");
  const [motivo, setMotivo] = useState("");

  const q = useQuery({
    queryKey: ["suporte", "empresas", busca],
    queryFn: () => localizar({ data: { busca } }),
  });

  const inicio = useMutation({
    mutationFn: (empresaId: string) => iniciar({ data: { empresaId, motivo } }),
    onSuccess: () => {
      setMotivo("");
      qc.invalidateQueries({ queryKey: ["suporte"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const fim = useMutation({
    mutationFn: (atendimentoId: string) => encerrar({ data: { atendimentoId } }),
    onSuccess: async () => {
      await qc.cancelQueries({ queryKey: ["suporte", "dados"] });
      qc.removeQueries({ queryKey: ["suporte", "dados"] });
      qc.invalidateQueries({ queryKey: ["suporte", "empresas"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const atendimento = q.data?.atendimento;
  const empresa = q.data?.empresas.find((e) => e.id === atendimento?.empresa_id);

  return (
    <AppShell
      titulo="Suporte Já"
      descricao={
        empresa
          ? `Atendimento auditado: ${empresa.nome}`
          : "Consulta operacional auditada por agência"
      }
    >
      {q.isPending ? (
        <LoadingBloco />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : atendimento ? (
        <div className="space-y-6">
          <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-card p-4 sm:p-5">
            <div className="min-w-0">
              <p className="text-xs font-medium text-primary">Atendimento em andamento</p>
              <h2 className="mt-0.5 truncate font-display text-lg font-semibold tracking-tight text-foreground">
                {empresa?.nome}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {atendimento.motivo} ·{" "}
                <span className="font-mono tabular-nums">{dataHora(atendimento.iniciado_em)}</span>
              </p>
            </div>
            <Button
              variant="outline"
              className="h-9 whitespace-nowrap"
              disabled={fim.isPending}
              onClick={() => fim.mutate(atendimento.id)}
            >
              Encerrar atendimento
            </Button>
          </section>

          <Dados key={atendimento.id} atendimentoId={atendimento.id} />
        </div>
      ) : (
        <div className="space-y-6">
          <section className="rounded-xl border border-border bg-card p-5">
            <div className="mb-4">
              <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
                Abrir atendimento auditado
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Localize a agência alvo e registre a finalidade antes de consultar os dados
                operacionais.
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="busca" className="text-xs text-muted-foreground">
                  Pesquisar empresa por nome ou CNPJ
                </Label>
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    id="busca"
                    className="h-9 pl-9 text-sm"
                    placeholder="Digite ao menos 3 caracteres..."
                    value={busca}
                    onChange={(e) => setBusca(e.target.value)}
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="motivo" className="text-xs text-muted-foreground">
                  Finalidade do atendimento
                </Label>
                <Input
                  id="motivo"
                  className="h-9 text-sm"
                  placeholder="Ex.: Auditoria de pontos do evento X"
                  value={motivo}
                  onChange={(e) => setMotivo(e.target.value)}
                />
              </div>
            </div>
            {motivo.trim().length > 0 && motivo.trim().length < 5 ? (
              <p className="mt-2 text-xs text-muted-foreground">
                Informe ao menos 5 caracteres na finalidade para liberar o início do atendimento.
              </p>
            ) : null}
          </section>

          {busca.trim().length < 3 ? (
            <div className="rounded-xl border border-dashed border-border bg-card/50 px-6 py-10 text-center text-sm text-muted-foreground">
              Digite ao menos 3 caracteres no campo de busca para localizar a empresa alvo.
            </div>
          ) : q.data.empresas.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-card/50 px-6 py-10 text-center text-sm text-muted-foreground">
              Nenhuma agência localizada com este termo de busca.
            </div>
          ) : (
            <section className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                <h3 className="font-display text-sm font-semibold text-foreground">
                  Agências localizadas
                </h3>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {q.data.empresas.length}
                </span>
              </div>
              <ul className="divide-y divide-border">
                {q.data.empresas.map((e) => (
                  <li
                    key={e.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 transition-colors hover:bg-muted/20"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">{e.nome}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        <span className="font-mono">{e.cnpj || "Sem CNPJ"}</span> ·{" "}
                        <span className={e.ativa ? "text-emerald-700" : "text-muted-foreground"}>
                          {e.ativa ? "Ativa" : "Inativa"}
                        </span>
                      </p>
                    </div>
                    <Button
                      size="sm"
                      className="h-9 whitespace-nowrap"
                      disabled={inicio.isPending || motivo.trim().length < 5}
                      onClick={() => inicio.mutate(e.id)}
                    >
                      Iniciar atendimento
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </AppShell>
  );
}

function Dados({ atendimentoId }: { atendimentoId: string }) {
  const listar = useServerFn(listarDadosSuporte);
  const q = useQuery({
    queryKey: ["suporte", "dados", atendimentoId],
    queryFn: () => listar({ data: { atendimentoId } }),
  });

  if (q.isPending) return <LoadingBloco />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;

  const d = q.data;
  const pontosPendentes = d.pontos.filter((p) => p.status === "pendente").length;

  return (
    <div className="space-y-6">
      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <dl className="grid grid-cols-2 divide-y divide-border lg:grid-cols-4 lg:divide-x lg:divide-y-0">
          {[
            ["Eventos", d.eventos.length],
            ["Equipes", d.equipes.length],
            ["Colaboradores", d.colaboradores.length],
            ["Pontos pendentes", pontosPendentes],
          ].map(([label, valor]) => (
            <div key={String(label)} className="p-4 sm:p-5">
              <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
              <dd className="mt-1.5 font-display text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                {valor}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <Tabs defaultValue="eventos" className="space-y-4">
        <div className="overflow-x-auto pb-1">
          <TabsList className="inline-flex h-10 w-max min-w-full items-center justify-start gap-1 rounded-xl border border-border bg-card p-1 sm:w-auto sm:min-w-0">
            <TabsTrigger value="eventos" className="whitespace-nowrap">
              Eventos
            </TabsTrigger>
            <TabsTrigger value="pessoas" className="whitespace-nowrap">
              Colaboradores
            </TabsTrigger>
            <TabsTrigger value="pontos" className="whitespace-nowrap">
              Pontos
            </TabsTrigger>
            <TabsTrigger value="financeiro" className="whitespace-nowrap">
              Diagnóstico financeiro
            </TabsTrigger>
            <TabsTrigger value="ocorrencias" className="whitespace-nowrap">
              Ocorrências
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="eventos" className="mt-0">
          <section className="overflow-hidden rounded-xl border border-border bg-card">
            {d.eventos.length === 0 ? (
              <p className="px-5 py-8 text-center text-sm text-muted-foreground">
                Nenhum evento encontrado nesta agência.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {d.eventos.map((e) => (
                  <li
                    key={e.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 text-sm transition-colors hover:bg-muted/20"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">{e.nome}</p>
                      <p className="mt-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                        {dataHora(e.data_inicio)}
                      </p>
                    </div>
                    <StatusBadge status={e.status} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </TabsContent>

        <TabsContent value="pessoas" className="mt-0">
          <section className="overflow-hidden rounded-xl border border-border bg-card">
            {d.colaboradores.length === 0 ? (
              <p className="px-5 py-8 text-center text-sm text-muted-foreground">
                Nenhum colaborador cadastrado nesta agência.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {d.colaboradores.map((p) => (
                  <li
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 text-sm transition-colors hover:bg-muted/20"
                  >
                    <span className="font-medium text-foreground">{p.nome}</span>
                    <span className="text-xs text-muted-foreground">
                      {p.funcao || "Sem função"} · {p.tipo_vinculo}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </TabsContent>

        <TabsContent value="pontos" className="mt-0">
          <section className="overflow-hidden rounded-xl border border-border bg-card">
            {d.pontos.length === 0 ? (
              <p className="px-5 py-8 text-center text-sm text-muted-foreground">
                Nenhum registro de ponto localizado.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {d.pontos.map((p) => (
                  <li
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 text-sm transition-colors hover:bg-muted/20"
                  >
                    <div>
                      <span className="font-medium text-foreground">{p.tipo}</span>
                      <span className="ml-2 font-mono text-xs text-muted-foreground tabular-nums">
                        · {dataHora(p.registrado_em)}
                      </span>
                    </div>
                    <StatusBadge status={p.status} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </TabsContent>

        <TabsContent value="financeiro" className="mt-0 space-y-5">
          <section className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h3 className="font-display text-sm font-semibold text-foreground">Fechamentos</h3>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {d.fechamentos.length}
              </span>
            </div>
            {d.fechamentos.length === 0 ? (
              <p className="px-5 py-6 text-center text-xs text-muted-foreground">
                Nenhum fechamento registrado.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {d.fechamentos.map((f) => (
                  <li
                    key={f.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm"
                  >
                    <span className="font-mono text-xs text-foreground tabular-nums">
                      {f.horas_trabalhadas} h · {moeda(f.valor_calculado)}
                    </span>
                    <StatusBadge status={f.status} />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h3 className="font-display text-sm font-semibold text-foreground">Pagamentos</h3>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {d.pagamentos.length}
              </span>
            </div>
            {d.pagamentos.length === 0 ? (
              <p className="px-5 py-6 text-center text-xs text-muted-foreground">
                Nenhum pagamento registrado.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {d.pagamentos.map((p) => (
                  <li
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm"
                  >
                    <div className="min-w-0">
                      <span className="font-mono text-xs font-medium text-foreground tabular-nums">
                        {moeda(p.valor)}
                      </span>
                      {p.erro ? (
                        <span className="ml-2 text-xs text-red-700">· {p.erro}</span>
                      ) : null}
                    </div>
                    <StatusBadge status={p.status} />
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h3 className="font-display text-sm font-semibold text-foreground">Cobranças</h3>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {d.cobrancas.length}
              </span>
            </div>
            {d.cobrancas.length === 0 ? (
              <p className="px-5 py-6 text-center text-xs text-muted-foreground">
                Nenhuma cobrança registrada.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {d.cobrancas.map((c) => (
                  <li
                    key={c.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm"
                  >
                    <span className="text-sm text-foreground">
                      {c.descricao} ·{" "}
                      <span className="font-mono text-xs font-medium tabular-nums">
                        {moeda(c.valor)}
                      </span>
                    </span>
                    <StatusBadge status={c.status} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </TabsContent>

        <TabsContent value="ocorrencias" className="mt-0">
          <section className="overflow-hidden rounded-xl border border-border bg-card">
            {d.ocorrencias.length === 0 ? (
              <p className="px-5 py-8 text-center text-sm text-muted-foreground">
                Nenhuma ocorrência registrada.
              </p>
            ) : (
              <ul className="divide-y divide-border">
                {d.ocorrencias.map((o) => (
                  <li key={o.id} className="px-5 py-3.5 text-sm">
                    <p className="text-foreground">{o.descricao}</p>
                    <p className="mt-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                      {dataHora(o.criado_em)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </TabsContent>
      </Tabs>
    </div>
  );
}
