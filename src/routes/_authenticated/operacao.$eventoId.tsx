import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  Eye,
  Image,
  MapPin,
  Plus,
  Radio,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { hora, ROTULO_METODO, ROTULO_TIPO_PONTO, type TipoPonto } from "@/lib/dominio";
import {
  carregarOperacaoEvento,
  decidirPonto as decidirPontoSeguro,
  lancarPontoManual,
} from "@/lib/operacao.functions";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/operacao/$eventoId")({
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Ponto da equipe — Já" },
      {
        name: "description",
        content:
          "Aprove ou recuse os registros de ponto, lance ponto manual e registre ocorrências da equipe em campo.",
      },
      { property: "og:title", content: "Ponto da equipe — Já" },
      {
        property: "og:description",
        content: "Conferência de presença e ponto durante o evento.",
      },
    ],
  }),
  component: OperacaoEvento,
});

const TIPOS: TipoPonto[] = ["entrada", "inicio_intervalo", "fim_intervalo", "saida"];

interface PontoOperacao {
  id: string;
  tipo: TipoPonto;
  metodo: string;
  registrado_em: string;
  status: string;
  foto_url: string | null;
  gps_lat: number | null;
  gps_lng: number | null;
  fora_horario?: boolean | undefined;
  motivo_recusa?: string | null | undefined;
  selfie_expira_em?: string | null | undefined;
}

interface OcorrenciaOperacao {
  id: string;
  descricao: string;
  criado_em?: string | undefined;
}

interface EscalaOperacao {
  id: string;
  status: string;
  freelancers?: { nome: string; funcao?: string | null | undefined } | null | undefined;
  pontos: PontoOperacao[];
  ocorrencias: OcorrenciaOperacao[];
}

interface EquipeOperacao {
  id: string;
  nome: string;
  escalas: EscalaOperacao[];
}

function OperacaoEvento() {
  const { eventoId } = Route.useParams();
  const queryClient = useQueryClient();
  const { sessao } = useSessao();
  const [evidenciaAberta, setEvidenciaAberta] = useState<{
    url: string | null;
    nome: string;
    funcao?: string | null | undefined;
    registradoEm: string;
    pontoId: string;
    escalaId: string;
    status: string;
    gpsLat?: number | null | undefined;
    gpsLng?: number | null | undefined;
    tipo: TipoPonto;
    metodo: string;
    foraHorario?: boolean | undefined;
  } | null>(null);
  const [manual, setManual] = useState<{ escalaId: string; nome: string } | null>(null);
  const [recusando, setRecusando] = useState<{ pontoId: string; escalaId: string } | null>(null);
  const [ocorrencia, setOcorrencia] = useState<{ escalaId: string; nome: string } | null>(null);
  const [filtro, setFiltro] = useState<
    "todos" | "pendentes" | "presentes" | "concluidos" | "sem_ponto"
  >("todos");
  const [busca, setBusca] = useState("");
  const decidirFn = useServerFn(decidirPontoSeguro);
  const carregarFn = useServerFn(carregarOperacaoEvento);

  const evento = useQuery({
    queryKey: ["evento", eventoId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("eventos")
        .select("id, nome, status, local")
        .eq("id", eventoId)
        .maybeSingle();
      if (error) throw error;
      if (!data) throw new Error("Evento não encontrado.");
      return data;
    },
  });

  const equipes = useQuery<EquipeOperacao[]>({
    queryKey: ["operacao", eventoId],
    queryFn: async (): Promise<EquipeOperacao[]> => {
      try {
        const dados = await carregarFn({ data: { eventoId } });
        if (dados && Array.isArray(dados)) {
          return dados as unknown as EquipeOperacao[];
        }
      } catch (err) {
        console.warn("[operacao] Falha ao carregar via server function, usando query direta:", err);
      }

      const { data, error } = await supabase
        .from("equipes")
        .select(
          "id, nome, escalas(id, status, freelancers(nome, funcao), pontos(id, tipo, metodo, registrado_em, status, foto_url, gps_lat, gps_lng, fora_horario, motivo_recusa, selfie_expira_em), ocorrencias(id, descricao, criado_em))",
        )
        .eq("evento_id", eventoId)
        .order("criado_em");

      if (error) {
        const { data: fallbackData, error: fallbackError } = await supabase
          .from("equipes")
          .select(
            "id, nome, escalas(id, status, freelancers(nome, funcao), pontos(id, tipo, metodo, registrado_em, status, foto_url, gps_lat, gps_lng), ocorrencias(id, descricao, criado_em))",
          )
          .eq("evento_id", eventoId)
          .order("criado_em");

        if (fallbackError) throw fallbackError;
        return (
          (fallbackData ?? []) as unknown as Array<{
            id: string;
            nome: string;
            escalas: Array<{
              id: string;
              status: string;
              freelancers?: { nome: string; funcao?: string | null } | null;
              pontos?: Record<string, unknown>[];
              ocorrencias?: OcorrenciaOperacao[];
            }>;
          }>
        ).map((eq) => ({
          id: eq.id,
          nome: eq.nome,
          escalas: (eq.escalas ?? []).map((es) => ({
            id: es.id,
            status: es.status,
            freelancers: es.freelancers,
            ocorrencias: es.ocorrencias ?? [],
            pontos: (es.pontos ?? []).map((p) => ({
              id: String(p["id"] ?? ""),
              tipo: (p["tipo"] as TipoPonto) ?? "entrada",
              metodo: String(p["metodo"] ?? "manual"),
              registrado_em: String(p["registrado_em"] ?? ""),
              status: String(p["status"] ?? "pendente"),
              foto_url: (p["foto_url"] as string | null) ?? null,
              gps_lat: (p["gps_lat"] as number | null) ?? null,
              gps_lng: (p["gps_lng"] as number | null) ?? null,
              fora_horario: Boolean(p["fora_horario"]),
              motivo_recusa: (p["motivo_recusa"] as string | null) ?? null,
              selfie_expira_em: (p["selfie_expira_em"] as string | null) ?? null,
            })),
          })),
        }));
      }

      return (data ?? []) as unknown as EquipeOperacao[];
    },
    refetchInterval: 5000,
  });

  const invalidar = () => {
    queryClient.invalidateQueries({ queryKey: ["operacao", eventoId] });
    queryClient.invalidateQueries({ queryKey: ["painel"] });
  };

  const decidirPonto = useMutation({
    mutationFn: async ({
      pontoId,
      escalaId,
      status,
      motivo,
    }: {
      pontoId: string;
      escalaId: string;
      status: "aprovado" | "recusado";
      motivo?: string;
    }) => {
      await decidirFn({ data: { pontoId, escalaId, status, motivo } });
    },
    onSuccess: () => {
      invalidar();
      setRecusando(null);
      toast.success("Decisão registrada no histórico.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // Calculate operational metrics across teams
  const todasEscalas = (equipes.data ?? []).flatMap((q) =>
    (q.escalas ?? []).filter((es) => es.status !== "substituido" && es.status !== "recusado"),
  );
  const totalEscalados = todasEscalas.length;
  const totalConcluidos = todasEscalas.filter((es) =>
    (es.pontos ?? []).some((p) => p.tipo === "saida" && p.status !== "recusado"),
  ).length;
  const totalPresentes = todasEscalas.filter(
    (es) =>
      (es.pontos ?? []).some((p) => p.tipo === "entrada" && p.status !== "recusado") &&
      !(es.pontos ?? []).some((p) => p.tipo === "saida" && p.status !== "recusado"),
  ).length;
  const totalComPonto = todasEscalas.filter((es) => (es.pontos ?? []).length > 0).length;
  const todosPontosPendentes = todasEscalas.flatMap((es) =>
    (es.pontos ?? [])
      .filter((p) => p.status === "pendente")
      .map((p) => ({ pontoId: p.id, escalaId: es.id })),
  );
  const totalPendentes = todosPontosPendentes.length;
  const totalOcorrencias = (equipes.data ?? []).reduce(
    (acc, q) =>
      acc + (q.escalas ?? []).reduce((accE, es) => accE + (es.ocorrencias ?? []).length, 0),
    0,
  );

  const aprovarTodos = useMutation({
    mutationFn: async () => {
      if (todosPontosPendentes.length === 0) return;
      for (const item of todosPontosPendentes) {
        await decidirFn({
          data: {
            pontoId: item.pontoId,
            escalaId: item.escalaId,
            status: "aprovado",
          },
        });
      }
    },
    onSuccess: () => {
      invalidar();
      toast.success(`${totalPendentes} ponto(s) aprovado(s) com sucesso.`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function abrirEvidencia(
    p: PontoOperacao,
    nome: string,
    funcao?: string | null | undefined,
    escalaId?: string | undefined,
  ) {
    let fotoUrl = p.foto_url;
    if (fotoUrl) {
      const isDirectUrl =
        fotoUrl.startsWith("data:") ||
        fotoUrl.startsWith("http://") ||
        fotoUrl.startsWith("https://") ||
        fotoUrl.startsWith("blob:");

      if (!isDirectUrl) {
        try {
          const { data, error } = await supabase.storage
            .from("selfies-ponto")
            .createSignedUrl(fotoUrl, 3600);
          if (!error && data?.signedUrl) {
            fotoUrl = data.signedUrl;
          } else {
            const { data: pubData } = supabase.storage.from("selfies-ponto").getPublicUrl(fotoUrl);
            if (pubData?.publicUrl) fotoUrl = pubData.publicUrl;
          }
        } catch {
          // Continua com url original se houver falha
        }
      }
    }

    setEvidenciaAberta({
      url: fotoUrl,
      nome,
      funcao,
      registradoEm: p.registrado_em,
      pontoId: p.id,
      escalaId: escalaId ?? "",
      status: p.status,
      gpsLat: p.gps_lat,
      gpsLng: p.gps_lng,
      tipo: p.tipo,
      metodo: p.metodo,
      foraHorario: p.fora_horario,
    });
  }

  if (evento.isPending) {
    return (
      <AppShell titulo="Operação">
        <LoadingBloco linhas={5} />
      </AppShell>
    );
  }
  if (evento.isError) {
    return (
      <AppShell titulo="Operação">
        <ErrorState error={evento.error} onRetry={() => evento.refetch()} />
      </AppShell>
    );
  }

  const termo = busca.trim().toLowerCase();
  const equipesFiltradas = (equipes.data ?? [])
    .map((q) => {
      const escalasFiltradas = (q.escalas ?? [])
        .filter((es) => es.status !== "substituido" && es.status !== "recusado")
        .filter((es) => {
          const pontosValidos = (es.pontos ?? []).filter((p) => p.status !== "recusado");
          const temSaida = pontosValidos.some((p) => p.tipo === "saida");
          const temEntrada = pontosValidos.some((p) => p.tipo === "entrada");
          if (filtro === "pendentes") {
            return (es.pontos ?? []).some((p) => p.status === "pendente");
          }
          if (filtro === "presentes") return temEntrada && !temSaida;
          if (filtro === "concluidos") return temSaida;
          if (filtro === "sem_ponto") return (es.pontos ?? []).length === 0;
          return true;
        })
        .filter((es) => {
          if (!termo) return true;
          return (
            (es.freelancers?.nome ?? "").toLowerCase().includes(termo) ||
            (es.freelancers?.funcao ?? "").toLowerCase().includes(termo) ||
            q.nome.toLowerCase().includes(termo)
          );
        });

      return { ...q, escalasFiltradas };
    })
    .filter((q) => (filtro === "todos" && !termo) || q.escalasFiltradas.length > 0);

  const filtrosDisponiveis: Array<{
    id: typeof filtro;
    rotulo: string;
    total: number;
  }> = [
    { id: "todos", rotulo: "Todos", total: totalEscalados },
    { id: "pendentes", rotulo: "Pendentes", total: totalPendentes },
    { id: "presentes", rotulo: "Em campo", total: totalPresentes },
    { id: "concluidos", rotulo: "Concluídos", total: totalConcluidos },
    { id: "sem_ponto", rotulo: "Sem ponto", total: totalEscalados - totalComPonto },
  ];

  return (
    <AppShell
      titulo={evento.data.nome}
      descricao={`Operação em campo e folha de ponto${evento.data.local ? ` · ${evento.data.local}` : ""}`}
      acoes={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            asChild
            size="sm"
            variant="ghost"
            className="hidden sm:inline-flex h-9 px-3 text-xs text-muted-foreground hover:text-foreground whitespace-nowrap"
          >
            <Link to="/eventos/$eventoId" params={{ eventoId }}>
              Ver evento
            </Link>
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              invalidar();
              toast.success("Atualizando registros de presença...");
            }}
            disabled={equipes.isFetching}
            className="h-9 px-3 text-xs font-medium whitespace-nowrap"
            title="Sincronizar batidas em tempo real"
          >
            <RefreshCw
              className={cn("size-3.5", equipes.isFetching && "animate-spin")}
              aria-hidden="true"
            />
            <span>{equipes.isFetching ? "Sincronizando..." : "Sincronizar"}</span>
          </Button>

          {totalPendentes > 0 ? (
            <Button
              size="sm"
              onClick={() => aprovarTodos.mutate()}
              disabled={aprovarTodos.isPending}
              className="h-9 px-3.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold whitespace-nowrap"
            >
              <Check className="size-3.5" aria-hidden="true" />
              <span>
                {aprovarTodos.isPending ? "Aprovando..." : `Aprovar todos (${totalPendentes})`}
              </span>
            </Button>
          ) : null}
          <StatusBadge status={evento.data.status} />
        </div>
      }
    >
      <div className="space-y-6">
        {/* Faixa Unificada de Indicadores Operacionais */}
        <section
          aria-label="Indicadores de presença"
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 rounded-xl border border-border bg-card overflow-hidden divide-y sm:divide-y-0 divide-x divide-border/80"
        >
          <div className="p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">Total escalados</p>
            <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
              {totalEscalados}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">Colaboradores no evento</p>
          </div>

          <div className="p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">Em campo</p>
            <div className="mt-2 flex items-baseline gap-2">
              <span
                className={cn(
                  "font-display text-2xl font-bold tracking-tight tabular-nums",
                  totalPresentes > 0 ? "text-primary" : "text-foreground",
                )}
              >
                {totalPresentes}
              </span>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {totalEscalados > 0 ? Math.round((totalPresentes / totalEscalados) * 100) : 0}%
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">Entrada ativa</p>
          </div>

          <div className="p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">Jornadas concluídas</p>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="font-display text-2xl font-bold tracking-tight text-emerald-700 dark:text-emerald-400 tabular-nums">
                {totalConcluidos}
              </span>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">
                {totalEscalados > 0 ? Math.round((totalConcluidos / totalEscalados) * 100) : 0}%
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">Saída registrada</p>
          </div>

          <div className="p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">Pontos a conferir</p>
            <p
              className={cn(
                "mt-2 font-display text-2xl font-bold tracking-tight tabular-nums",
                totalPendentes > 0 ? "text-amber-700 dark:text-amber-400" : "text-foreground",
              )}
            >
              {totalPendentes}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {totalPendentes > 0 ? "Aguardando decisão" : "Sem pendências"}
            </p>
          </div>

          <div className="p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">Ocorrências</p>
            <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
              {totalOcorrencias}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">Registros de campo</p>
          </div>
        </section>

        {/* Barra de Filtros Segmentada e Busca de Colaborador */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div
            role="tablist"
            aria-label="Filtrar colaboradores por status de presença"
            className="inline-flex flex-wrap items-center gap-0.5 rounded-lg bg-muted/70 p-0.5 text-xs"
          >
            {filtrosDisponiveis.map((item) => {
              const ativo = filtro === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={ativo}
                  onClick={() => setFiltro(item.id)}
                  className={cn(
                    "h-8 px-2.5 rounded-md transition-colors text-xs whitespace-nowrap tabular-nums cursor-pointer",
                    ativo
                      ? "bg-card text-foreground font-semibold shadow-2xs"
                      : "text-muted-foreground font-medium hover:text-foreground",
                  )}
                >
                  {item.rotulo} ({item.total})
                </button>
              );
            })}
          </div>

          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              placeholder="Buscar colaborador ou função"
              aria-label="Buscar colaborador ou função"
              value={busca}
              onChange={(e) => setBusca(e.target.value)}
              className="h-9 w-full pl-8 text-xs rounded-lg bg-card"
            />
          </div>
        </div>

        {/* Lista de Equipes e Batidas */}
        {equipes.isPending ? (
          <LoadingBloco linhas={5} />
        ) : equipes.isError ? (
          <ErrorState error={equipes.error} onRetry={() => equipes.refetch()} />
        ) : !equipes.data || equipes.data.length === 0 ? (
          <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
            <EmptyState
              titulo="Sem equipes cadastradas"
              descricao="Monte as equipes e a escala na tela do evento para acompanhar a presença aqui."
              acao={
                <Button asChild size="sm" variant="outline">
                  <Link to="/eventos/$eventoId" params={{ eventoId }}>
                    Ir para equipes do evento
                  </Link>
                </Button>
              }
            />
          </div>
        ) : equipesFiltradas.length === 0 ? (
          <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
            <EmptyState
              titulo="Nenhum colaborador encontrado"
              descricao="Ajuste o filtro de presença ou a busca para visualizar os registros."
              acao={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setFiltro("todos");
                    setBusca("");
                  }}
                >
                  Limpar filtros
                </Button>
              }
            />
          </div>
        ) : (
          <div className="space-y-4">
            {equipesFiltradas.map((q) => (
              <section
                key={q.id}
                className="rounded-xl border border-border bg-card overflow-hidden"
              >
                <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3 sm:px-5 bg-muted/20">
                  <h2 className="font-display text-sm font-semibold text-foreground">{q.nome}</h2>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {q.escalasFiltradas.length}{" "}
                    {q.escalasFiltradas.length === 1 ? "colaborador" : "colaboradores"}
                  </span>
                </div>

                <ul className="divide-y divide-border/80">
                  {q.escalasFiltradas.length === 0 ? (
                    <li className="px-5 py-6 text-center text-xs text-muted-foreground">
                      Nenhum colaborador escalado nesta equipe.
                    </li>
                  ) : (
                    q.escalasFiltradas.map((es) => {
                      const pontosValidos = (es.pontos ?? []).filter(
                        (p) => p.status !== "recusado",
                      );
                      const temSaida = pontosValidos.some((p) => p.tipo === "saida");
                      const temEntrada = pontosValidos.some((p) => p.tipo === "entrada");
                      const temInicioIntervalo = pontosValidos.some(
                        (p) => p.tipo === "inicio_intervalo",
                      );
                      const temFimIntervalo = pontosValidos.some((p) => p.tipo === "fim_intervalo");
                      const isJornadaConcluida = temSaida;
                      const isEmIntervalo = temInicioIntervalo && !temFimIntervalo;
                      const isEmCampo = temEntrada && !temSaida && !isEmIntervalo;

                      return (
                        <li key={es.id} className="p-4 sm:px-5 sm:py-4 space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2.5">
                                <p className="truncate text-sm font-semibold text-foreground">
                                  {es.freelancers?.nome}
                                </p>
                                {isJornadaConcluida ? (
                                  <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                                    <CheckCircle2 className="size-3.5" aria-hidden="true" />
                                    <span>Jornada concluída</span>
                                  </span>
                                ) : isEmIntervalo ? (
                                  <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
                                    <Clock className="size-3.5" aria-hidden="true" />
                                    <span>Em intervalo</span>
                                  </span>
                                ) : isEmCampo ? (
                                  <span className="inline-flex items-center gap-1 text-xs font-medium text-primary">
                                    <Radio className="size-3.5" aria-hidden="true" />
                                    <span>Em campo</span>
                                  </span>
                                ) : (
                                  <StatusBadge status={es.status} />
                                )}
                              </div>
                              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                {es.freelancers?.funcao ?? "Sem função definida"}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-8 px-2.5 text-xs whitespace-nowrap"
                                onClick={() =>
                                  setManual({
                                    escalaId: es.id,
                                    nome: es.freelancers?.nome ?? "",
                                  })
                                }
                              >
                                <Plus className="size-3.5" aria-hidden="true" />
                                <span>Ponto manual</span>
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground whitespace-nowrap"
                                onClick={() =>
                                  setOcorrencia({
                                    escalaId: es.id,
                                    nome: es.freelancers?.nome ?? "",
                                  })
                                }
                              >
                                Ocorrência
                              </Button>
                            </div>
                          </div>

                          {/* Registros de ponto */}
                          {es.pontos.length > 0 ? (
                            <ul className="divide-y divide-border/70 rounded-lg border border-border/80 bg-background/70">
                              {[...es.pontos]
                                .sort(
                                  (a, b) =>
                                    new Date(a.registrado_em).getTime() -
                                    new Date(b.registrado_em).getTime(),
                                )
                                .map((p) => (
                                  <li
                                    key={p.id}
                                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-3 py-2.5 text-xs"
                                  >
                                    <div className="min-w-0 space-y-0.5">
                                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                                        <span className="font-semibold text-foreground">
                                          {ROTULO_TIPO_PONTO[p.tipo]}
                                        </span>
                                        <span className="font-mono text-[11px] font-medium text-foreground tabular-nums">
                                          {hora(p.registrado_em)}
                                        </span>
                                        <span className="text-muted-foreground">
                                          {ROTULO_METODO[p.metodo]}
                                        </span>
                                        {p.fora_horario ? (
                                          <span className="font-medium text-amber-700 dark:text-amber-400">
                                            · Fora do horário
                                          </span>
                                        ) : null}
                                      </div>
                                      {p.motivo_recusa ? (
                                        <p className="text-xs text-destructive">
                                          Motivo da recusa: {p.motivo_recusa}
                                        </p>
                                      ) : null}
                                    </div>

                                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                      <Button
                                        size="sm"
                                        variant="outline"
                                        className="h-8 px-2.5 text-xs font-medium gap-1.5 whitespace-nowrap"
                                        title="Visualizar selfie auditável, horário e localização"
                                        onClick={() =>
                                          void abrirEvidencia(
                                            p,
                                            es.freelancers?.nome ?? "Colaborador",
                                            es.freelancers?.funcao,
                                            es.id,
                                          )
                                        }
                                      >
                                        {p.foto_url ? (
                                          <Image
                                            className="size-3.5 text-primary"
                                            aria-hidden="true"
                                          />
                                        ) : (
                                          <Eye
                                            className="size-3.5 text-muted-foreground"
                                            aria-hidden="true"
                                          />
                                        )}
                                        <span>{p.foto_url ? "Foto & Local" : "Ver Local"}</span>
                                      </Button>

                                      {p.gps_lat != null && p.gps_lng != null ? (
                                        <a
                                          href={`https://www.google.com/maps?q=${p.gps_lat},${p.gps_lng}`}
                                          target="_blank"
                                          rel="noreferrer"
                                          className="inline-flex items-center gap-1 h-8 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground hover:bg-muted transition-colors whitespace-nowrap"
                                          title={`Abrir no Google Maps (${p.gps_lat.toFixed(4)}, ${p.gps_lng.toFixed(4)})`}
                                        >
                                          <MapPin
                                            className="size-3 text-muted-foreground"
                                            aria-hidden="true"
                                          />
                                          <span>GPS</span>
                                          <ExternalLink
                                            className="size-2.5 text-muted-foreground"
                                            aria-hidden="true"
                                          />
                                        </a>
                                      ) : (
                                        <span
                                          className="px-1.5 text-[11px] text-muted-foreground whitespace-nowrap"
                                          title="GPS não informado"
                                        >
                                          Sem GPS
                                        </span>
                                      )}

                                      <StatusBadge status={p.status} />

                                      {p.status === "pendente" ? (
                                        <div className="inline-flex items-center gap-1">
                                          <Button
                                            size="sm"
                                            className="h-8 px-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium whitespace-nowrap"
                                            onClick={() =>
                                              decidirPonto.mutate({
                                                pontoId: p.id,
                                                escalaId: es.id,
                                                status: "aprovado",
                                              })
                                            }
                                            disabled={decidirPonto.isPending}
                                          >
                                            <Check className="size-3.5" aria-hidden="true" />
                                            <span>Aprovar</span>
                                          </Button>
                                          <Button
                                            size="sm"
                                            variant="outline"
                                            className="h-8 w-8 p-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
                                            title="Recusar ponto"
                                            aria-label="Recusar ponto"
                                            onClick={() =>
                                              setRecusando({ pontoId: p.id, escalaId: es.id })
                                            }
                                            disabled={decidirPonto.isPending}
                                          >
                                            <X className="size-3.5" aria-hidden="true" />
                                          </Button>
                                        </div>
                                      ) : null}
                                    </div>
                                  </li>
                                ))}
                            </ul>
                          ) : (
                            <p className="text-xs text-muted-foreground">
                              Nenhum ponto registrado até o momento.
                            </p>
                          )}

                          {/* Ocorrências */}
                          {es.ocorrencias.length > 0 ? (
                            <ul className="space-y-1.5 pt-1">
                              {es.ocorrencias.map((o) => (
                                <li
                                  key={o.id}
                                  className="flex items-start gap-2 text-xs text-muted-foreground"
                                >
                                  <AlertCircle
                                    className="size-3.5 text-amber-600 shrink-0 mt-0.5"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    <strong className="font-medium text-foreground">
                                      Ocorrência:
                                    </strong>{" "}
                                    {o.descricao}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </li>
                      );
                    })
                  )}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>

      <Dialog open={Boolean(manual)} onOpenChange={(o) => !o && setManual(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Ponto manual — {manual?.nome}</DialogTitle>
          </DialogHeader>
          {manual ? (
            <FormPontoManual
              escalaId={manual.escalaId}
              onFechar={() => setManual(null)}
              onSalvo={invalidar}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(recusando)} onOpenChange={(o) => !o && setRecusando(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Recusar ponto</DialogTitle>
          </DialogHeader>
          {recusando ? (
            <FormRecusa
              onCancelar={() => setRecusando(null)}
              onConfirmar={(motivo) =>
                decidirPonto.mutate({ ...recusando, status: "recusado", motivo })
              }
              salvando={decidirPonto.isPending}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(ocorrencia)} onOpenChange={(o) => !o && setOcorrencia(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Ocorrência — {ocorrencia?.nome}</DialogTitle>
          </DialogHeader>
          {ocorrencia ? (
            <FormOcorrencia
              escalaId={ocorrencia.escalaId}
              usuarioId={sessao?.usuario.id ?? null}
              onFechar={() => setOcorrencia(null)}
              onSalvo={invalidar}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(evidenciaAberta)} onOpenChange={(o) => !o && setEvidenciaAberta(null)}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-display flex items-center justify-between gap-2 pr-6 text-base">
              <span className="truncate">Evidência — {evidenciaAberta?.nome}</span>
              {evidenciaAberta ? <StatusBadge status={evidenciaAberta.status} /> : null}
            </DialogTitle>
          </DialogHeader>
          {evidenciaAberta ? (
            <div className="space-y-4 pt-1">
              {/* Metadados do ponto */}
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs rounded-lg border border-border bg-muted/35 px-3 py-2.5">
                <span className="font-semibold text-foreground">
                  {ROTULO_TIPO_PONTO[evidenciaAberta.tipo]}
                </span>
                <span className="text-muted-foreground">·</span>
                <span className="text-muted-foreground">
                  {ROTULO_METODO[evidenciaAberta.metodo]}
                </span>
                <span className="text-muted-foreground">·</span>
                <span className="font-mono text-[11px] text-foreground tabular-nums">
                  {new Date(evidenciaAberta.registradoEm).toLocaleString("pt-BR", {
                    dateStyle: "short",
                    timeStyle: "medium",
                  })}
                </span>
                {evidenciaAberta.foraHorario ? (
                  <span className="font-medium text-amber-700 dark:text-amber-400">
                    · Fora do horário
                  </span>
                ) : null}
              </div>

              {/* Foto do colaborador */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs font-medium text-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <Image className="size-3.5 text-primary" aria-hidden="true" />
                    <span>Selfie de conferência</span>
                  </span>
                  {evidenciaAberta.url ? (
                    <Button
                      asChild
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                    >
                      <a href={evidenciaAberta.url} download={`ponto-${evidenciaAberta.nome}.jpg`}>
                        <Download className="size-3" aria-hidden="true" />
                        <span>Baixar imagem</span>
                      </a>
                    </Button>
                  ) : null}
                </div>

                {evidenciaAberta.url ? (
                  <div className="relative overflow-hidden rounded-xl border border-border bg-muted/30 flex items-center justify-center p-1.5">
                    <img
                      src={evidenciaAberta.url}
                      alt={`Registro de ponto de ${evidenciaAberta.nome}`}
                      className="max-h-[44vh] w-full rounded-lg object-contain"
                    />
                  </div>
                ) : (
                  <div className="p-8 text-center rounded-xl border border-dashed border-border text-muted-foreground text-xs">
                    <Image className="size-7 mx-auto mb-2 opacity-35" aria-hidden="true" />
                    Nenhuma foto associada a este ponto.
                  </div>
                )}
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  A foto é evidência humana de conferência registrada com consentimento do
                  colaborador e não compõe cálculo financeiro.
                </p>
              </div>

              {/* Localização GPS */}
              <div className="space-y-2.5 rounded-xl border border-border bg-card p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground inline-flex items-center gap-1.5">
                    <MapPin className="size-3.5 text-primary" aria-hidden="true" />
                    <span>Localização no momento da marcação</span>
                  </span>
                  {evidenciaAberta.gpsLat != null && evidenciaAberta.gpsLng != null ? (
                    <span className="text-[11px] font-mono text-muted-foreground tabular-nums">
                      {evidenciaAberta.gpsLat.toFixed(5)}, {evidenciaAberta.gpsLng.toFixed(5)}
                    </span>
                  ) : null}
                </div>

                {evidenciaAberta.gpsLat != null && evidenciaAberta.gpsLng != null ? (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      Coordenadas capturadas via geolocalização do dispositivo ao confirmar
                      presença.
                    </p>
                    <Button
                      asChild
                      variant="outline"
                      size="sm"
                      className="w-full h-9 gap-1.5 font-medium text-xs"
                    >
                      <a
                        href={`https://www.google.com/maps?q=${evidenciaAberta.gpsLat},${evidenciaAberta.gpsLng}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <MapPin className="size-3.5 text-primary" aria-hidden="true" />
                        <span>Abrir localização no Google Maps</span>
                        <ExternalLink
                          className="size-3 ml-auto text-muted-foreground"
                          aria-hidden="true"
                        />
                      </a>
                    </Button>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Localização GPS não fornecida pelo navegador ou aparelho no momento do registro.
                  </p>
                )}
              </div>

              {/* Ações de decisão rápida dentro da modal */}
              {evidenciaAberta.status === "pendente" ? (
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2 pt-3 border-t border-border">
                  <Button
                    variant="outline"
                    className="h-9 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                    onClick={() => {
                      const pend = {
                        pontoId: evidenciaAberta.pontoId,
                        escalaId: evidenciaAberta.escalaId,
                      };
                      setEvidenciaAberta(null);
                      setRecusando(pend);
                    }}
                    disabled={decidirPonto.isPending}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                    <span>Recusar ponto</span>
                  </Button>
                  <Button
                    className="h-9 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                    onClick={() => {
                      decidirPonto.mutate({
                        pontoId: evidenciaAberta.pontoId,
                        escalaId: evidenciaAberta.escalaId,
                        status: "aprovado",
                      });
                      setEvidenciaAberta(null);
                    }}
                    disabled={decidirPonto.isPending}
                  >
                    <Check className="size-3.5" aria-hidden="true" />
                    <span>Aprovar registro de ponto</span>
                  </Button>
                </div>
              ) : (
                <div className="flex justify-end pt-2 border-t border-border">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-9"
                    onClick={() => setEvidenciaAberta(null)}
                  >
                    Fechar
                  </Button>
                </div>
              )}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}

function FormPontoManual({
  escalaId,
  onFechar,
  onSalvo,
}: {
  escalaId: string;
  onFechar: () => void;
  onSalvo: () => void;
}) {
  const lancarFn = useServerFn(lancarPontoManual);
  const [tipo, setTipo] = useState<TipoPonto>("entrada");
  const [quando, setQuando] = useState(() =>
    new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16),
  );

  const salvar = useMutation({
    mutationFn: async () => {
      await lancarFn({ data: { escalaId, tipo, registradoEm: new Date(quando).toISOString() } });
    },
    onSuccess: () => {
      toast.success("Ponto lançado.");
      onSalvo();
      onFechar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <form
      className="space-y-4 pt-1"
      onSubmit={(e) => {
        e.preventDefault();
        salvar.mutate();
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="pm-tipo" className="text-xs font-medium text-foreground">
          Tipo de marcação
        </Label>
        <Select value={tipo} onValueChange={(v) => setTipo(v as TipoPonto)}>
          <SelectTrigger id="pm-tipo">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TIPOS.map((t) => (
              <SelectItem key={t} value={t}>
                {ROTULO_TIPO_PONTO[t]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="pm-quando" className="text-xs font-medium text-foreground">
          Data e hora
        </Label>
        <Input
          id="pm-quando"
          type="datetime-local"
          required
          value={quando}
          onChange={(e) => setQuando(e.target.value)}
        />
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        Lançamento manual entra já aprovado, sob responsabilidade do supervisor.
      </p>
      <DialogFooter className="pt-2">
        <Button type="button" variant="outline" onClick={onFechar}>
          Cancelar
        </Button>
        <Button type="submit" disabled={salvar.isPending}>
          {salvar.isPending ? "Lançando..." : "Lançar ponto"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function FormRecusa({
  onCancelar,
  onConfirmar,
  salvando,
}: {
  onCancelar: () => void;
  onConfirmar: (motivo: string) => void;
  salvando: boolean;
}) {
  const [motivo, setMotivo] = useState("");
  return (
    <form
      className="space-y-4 pt-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (!motivo.trim()) return;
        onConfirmar(motivo.trim());
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="motivo-recusa" className="text-xs font-medium text-foreground">
          Motivo da recusa
        </Label>
        <Textarea
          id="motivo-recusa"
          required
          maxLength={500}
          rows={4}
          placeholder="Descreva o motivo para registro no histórico de auditoria..."
          value={motivo}
          onChange={(e) => setMotivo(e.target.value)}
        />
      </div>
      <DialogFooter className="pt-2">
        <Button type="button" variant="outline" onClick={onCancelar}>
          Cancelar
        </Button>
        <Button type="submit" variant="destructive" disabled={salvando || !motivo.trim()}>
          {salvando ? "Recusando..." : "Recusar ponto"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function FormOcorrencia({
  escalaId,
  usuarioId,
  onFechar,
  onSalvo,
}: {
  escalaId: string;
  usuarioId: string | null;
  onFechar: () => void;
  onSalvo: () => void;
}) {
  const [descricao, setDescricao] = useState("");
  const salvar = useMutation({
    mutationFn: async () => {
      const { error } = await supabase.from("ocorrencias").insert({
        escala_id: escalaId,
        registrado_por_id: usuarioId,
        descricao: descricao.trim(),
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Ocorrência registrada.");
      onSalvo();
      onFechar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <form
      className="space-y-4 pt-1"
      onSubmit={(e) => {
        e.preventDefault();
        salvar.mutate();
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="oc-desc" className="text-xs font-medium text-foreground">
          O que aconteceu
        </Label>
        <Textarea
          id="oc-desc"
          required
          rows={4}
          value={descricao}
          onChange={(e) => setDescricao(e.target.value)}
          placeholder="Atraso, saída antecipada, troca de posto…"
        />
      </div>
      <DialogFooter className="pt-2">
        <Button type="button" variant="outline" onClick={onFechar}>
          Cancelar
        </Button>
        <Button type="submit" disabled={salvar.isPending}>
          {salvar.isPending ? "Registrando..." : "Registrar"}
        </Button>
      </DialogFooter>
    </form>
  );
}
