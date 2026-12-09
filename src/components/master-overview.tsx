import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";

import { ErrorState, LoadingBloco } from "@/components/states";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { dataHora, moeda } from "@/lib/dominio";
import { carregarVisaoMaster } from "@/lib/plataforma.functions";

export function MasterOverview() {
  const carregar = useServerFn(carregarVisaoMaster);
  const q = useQuery({ queryKey: ["admin", "visao-global"], queryFn: () => carregar() });
  const [empresaId, setEmpresaId] = useState("todas");

  if (q.isPending) return <LoadingBloco />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;

  const raw = q.data as unknown;

  // Trata caso a server function tenha retornado um payload com erro serializado
  if (
    raw &&
    typeof raw === "object" &&
    "error" in raw &&
    typeof (raw as { error: unknown }).error === "string"
  ) {
    return (
      <ErrorState error={new Error((raw as { error: string }).error)} onRetry={() => q.refetch()} />
    );
  }

  const d = (raw && typeof raw === "object" ? raw : {}) as {
    empresas?: Array<{ id: string; nome: string; ativa: boolean }>;
    eventos?: Array<{ id: string; empresa_id: string; status: string }>;
    colaboradores?: Array<{ id: string; empresa_id: string }>;
    pontos?: unknown[];
    pagamentos?: unknown[];
    movimentos?: Array<{ empresa_id: string; tipo: string; valor: number | string }>;
    cobrancas?: Array<{ empresa_id: string; tipo: string; status: string; valor: number | string }>;
    atendimentos?: Array<{
      id: string;
      empresa_id: string;
      motivo: string;
      iniciado_em: string;
      encerrado_em: string | null;
    }>;
  };

  const empresasLista = Array.isArray(d.empresas) ? d.empresas : [];
  const eventosLista = Array.isArray(d.eventos) ? d.eventos : [];
  const colaboradoresLista = Array.isArray(d.colaboradores) ? d.colaboradores : [];
  const pontosLista = Array.isArray(d.pontos) ? d.pontos : [];
  const pagamentosLista = Array.isArray(d.pagamentos) ? d.pagamentos : [];
  const movimentosLista = Array.isArray(d.movimentos) ? d.movimentos : [];
  const cobrancasLista = Array.isArray(d.cobrancas) ? d.cobrancas : [];
  const atendimentosLista = Array.isArray(d.atendimentos) ? d.atendimentos : [];

  const pertence = (id?: string | null) => empresaId === "todas" || id === empresaId;

  const empresas = empresasLista.filter((e) => pertence(e.id));
  const eventos = eventosLista.filter((e) => pertence(e.empresa_id));

  // Extração defensiva de empresa_id a partir de junções aninhadas ou diretas
  const extrairEmpresaIdDeItem = (item: unknown): string | null => {
    if (!item || typeof item !== "object") return null;
    const it = item as Record<string, unknown>;
    if (typeof it["empresa_id"] === "string") return it["empresa_id"];

    // pontual para pagamentos: fechamentos -> escalas -> equipes -> eventos -> empresa_id
    const fRaw = it["fechamentos"] ?? it["fechamento"];
    const f = Array.isArray(fRaw) ? fRaw[0] : fRaw;
    if (f && typeof f === "object") {
      const fObj = f as Record<string, unknown>;
      const escRaw = fObj["escalas"] ?? fObj["escala"];
      const esc = Array.isArray(escRaw) ? escRaw[0] : escRaw;
      if (esc && typeof esc === "object") {
        const escObj = esc as Record<string, unknown>;
        const eqRaw = escObj["equipes"] ?? escObj["equipe"];
        const eq = Array.isArray(eqRaw) ? eqRaw[0] : eqRaw;
        if (eq && typeof eq === "object") {
          const eqObj = eq as Record<string, unknown>;
          const evRaw = eqObj["eventos"] ?? eqObj["evento"];
          const ev = Array.isArray(evRaw) ? evRaw[0] : evRaw;
          if (
            ev &&
            typeof ev === "object" &&
            typeof (ev as Record<string, unknown>)["empresa_id"] === "string"
          ) {
            return (ev as Record<string, unknown>)["empresa_id"] as string;
          }
        }
      }
    }

    // pontual para pontos: escalas -> equipes -> eventos -> empresa_id
    const escRaw2 = it["escalas"] ?? it["escala"];
    const esc2 = Array.isArray(escRaw2) ? escRaw2[0] : escRaw2;
    if (esc2 && typeof esc2 === "object") {
      const escObj2 = esc2 as Record<string, unknown>;
      const eqRaw2 = escObj2["equipes"] ?? escObj2["equipe"];
      const eq2 = Array.isArray(eqRaw2) ? eqRaw2[0] : eqRaw2;
      if (eq2 && typeof eq2 === "object") {
        const eqObj2 = eq2 as Record<string, unknown>;
        const evRaw2 = eqObj2["eventos"] ?? eqObj2["evento"];
        const ev2 = Array.isArray(evRaw2) ? evRaw2[0] : evRaw2;
        if (
          ev2 &&
          typeof ev2 === "object" &&
          typeof (ev2 as Record<string, unknown>)["empresa_id"] === "string"
        ) {
          return (ev2 as Record<string, unknown>)["empresa_id"] as string;
        }
      }
    }

    return null;
  };

  const pagamentos = pagamentosLista.filter((p) => {
    const empId = extrairEmpresaIdDeItem(p);
    return empId ? pertence(empId) : empresaId === "todas";
  });

  const pontos = pontosLista.filter((p) => {
    const empId = extrairEmpresaIdDeItem(p);
    return empId ? pertence(empId) : empresaId === "todas";
  });

  const movimentos = movimentosLista.filter((m) => pertence(m.empresa_id));
  const saldo = movimentos.reduce(
    (s, m) => s + (m.tipo === "credito" ? 1 : -1) * Number(m.valor || 0),
    0,
  );
  const aPagar = Number(
    pagamentos
      .filter((p: unknown) =>
        ["pendente", "agendado"].includes(String((p as { status?: string })?.status || "")),
      )
      .reduce(
        (s: number, p: unknown) => s + Number((p as { valor?: number | string })?.valor || 0),
        0,
      ),
  );
  const atendimentosFiltrados = atendimentosLista.filter((a) => pertence(a.empresa_id));

  const kpisLinha1 = [
    { label: "Empresas", valor: String(empresas.length), mono: false },
    {
      label: "Ativas / inativas",
      valor: `${empresas.filter((e) => e.ativa).length} / ${empresas.filter((e) => !e.ativa).length}`,
      mono: false,
    },
    { label: "Eventos", valor: String(eventos.length), mono: false },
    {
      label: "Em operação",
      valor: String(eventos.filter((e) => e.status === "em_execucao").length),
      mono: false,
    },
  ];

  const kpisLinha2 = [
    {
      label: "Colaboradores",
      valor: String(colaboradoresLista.filter((p) => pertence(p.empresa_id)).length),
      mono: false,
    },
    {
      label: "Pontos pendentes",
      valor: String(
        pontos.filter((p: unknown) => (p as { status?: string })?.status === "pendente").length,
      ),
      mono: false,
    },
    { label: "Saldo de terceiros", valor: moeda(saldo), mono: true },
    { label: "A pagar", valor: moeda(aPagar), mono: true },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
            Panorama consolidado
          </h2>
          <p className="text-xs text-muted-foreground">
            Filtre por agência ou acompanhe o volume consolidado da plataforma.
          </p>
        </div>
        <Select value={empresaId} onValueChange={setEmpresaId}>
          <SelectTrigger className="h-9 bg-card text-xs sm:w-80">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="todas">Todas as empresas</SelectItem>
            {empresasLista.map((e) => (
              <SelectItem key={e.id} value={e.id}>
                {e.nome}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <dl className="grid divide-y divide-border sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
          {kpisLinha1.map((item) => (
            <div key={item.label} className="p-4 sm:p-5">
              <dt className="text-xs font-medium text-muted-foreground">{item.label}</dt>
              <dd className="mt-1.5 font-display text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                {item.valor}
              </dd>
            </div>
          ))}
        </dl>
        <dl className="grid divide-y divide-border border-t border-border sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
          {kpisLinha2.map((item) => (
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
      </section>

      <div className="grid gap-6 lg:grid-cols-12">
        <section className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-7">
          <div className="flex items-center justify-between border-b border-border px-5 py-4">
            <div>
              <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
                Recargas e saldos por empresa
              </h2>
              <p className="text-xs text-muted-foreground">
                Custódia de terceiros e aportes confirmados.
              </p>
            </div>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {empresas.length} {empresas.length === 1 ? "agência" : "agências"}
            </span>
          </div>

          {empresas.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-muted-foreground">
              Nenhuma agência encontrada para o filtro selecionado.
            </p>
          ) : (
            <>
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground">
                      <th className="px-5 py-2.5 font-medium">Agência</th>
                      <th className="px-5 py-2.5 text-right font-medium">Saldo</th>
                      <th className="px-5 py-2.5 text-right font-medium">Recargas confirmadas</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {empresas.map((e) => {
                      const saldoEmpresa = movimentosLista
                        .filter((m) => m.empresa_id === e.id)
                        .reduce(
                          (s, m) => s + (m.tipo === "credito" ? 1 : -1) * Number(m.valor || 0),
                          0,
                        );
                      const recargas = cobrancasLista
                        .filter(
                          (c) =>
                            c.empresa_id === e.id &&
                            c.tipo === "aporte_agencia" &&
                            c.status === "pago",
                        )
                        .reduce((s, c) => s + Number(c.valor || 0), 0);
                      return (
                        <tr key={e.id} className="transition-colors hover:bg-muted/20">
                          <td className="px-5 py-3 font-medium text-foreground">
                            <span>{e.nome}</span>
                            {!e.ativa ? (
                              <span className="ml-2 text-xs font-normal text-muted-foreground">
                                · Inativa
                              </span>
                            ) : null}
                          </td>
                          <td className="px-5 py-3 text-right font-mono text-xs font-medium text-foreground tabular-nums">
                            {moeda(saldoEmpresa)}
                          </td>
                          <td className="px-5 py-3 text-right font-mono text-xs text-muted-foreground tabular-nums">
                            {moeda(recargas)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <ul className="divide-y divide-border sm:hidden">
                {empresas.map((e) => {
                  const saldoEmpresa = movimentosLista
                    .filter((m) => m.empresa_id === e.id)
                    .reduce(
                      (s, m) => s + (m.tipo === "credito" ? 1 : -1) * Number(m.valor || 0),
                      0,
                    );
                  const recargas = cobrancasLista
                    .filter(
                      (c) =>
                        c.empresa_id === e.id && c.tipo === "aporte_agencia" && c.status === "pago",
                    )
                    .reduce((s, c) => s + Number(c.valor || 0), 0);
                  return (
                    <li key={e.id} className="space-y-1 px-4 py-3.5">
                      <p className="text-sm font-medium text-foreground">{e.nome}</p>
                      <p className="font-mono text-xs text-muted-foreground tabular-nums">
                        Saldo: {moeda(saldoEmpresa)} · Recargas: {moeda(recargas)}
                      </p>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </section>

        <section className="overflow-hidden rounded-xl border border-border bg-card lg:col-span-5">
          <div className="flex items-center justify-between border-b border-border px-5 py-4">
            <div>
              <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
                Atividade de suporte
              </h2>
              <p className="text-xs text-muted-foreground">Atendimentos auditados por agência.</p>
            </div>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {atendimentosFiltrados.length}
            </span>
          </div>

          {atendimentosFiltrados.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-muted-foreground">
              Nenhum atendimento registrado para o filtro atual.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {atendimentosFiltrados.map((a) => (
                <li key={a.id} className="px-5 py-3.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <p className="truncate text-sm font-medium text-foreground">
                      {empresasLista.find((e) => e.id === a.empresa_id)?.nome || "Empresa"}
                    </p>
                    <span
                      className={`shrink-0 text-xs font-medium ${
                        a.encerrado_em ? "text-muted-foreground" : "text-primary"
                      }`}
                    >
                      {a.encerrado_em ? "Encerrado" : "Em atendimento"}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">{a.motivo}</p>
                  <p className="mt-1 font-mono text-[11px] text-muted-foreground tabular-nums">
                    {dataHora(a.iniciado_em)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
