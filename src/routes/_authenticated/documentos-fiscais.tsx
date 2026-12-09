import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Download, FileUp, Search, ShieldCheck } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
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
import { Textarea } from "@/components/ui/textarea";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { dataHora, moeda } from "@/lib/dominio";
import { cn } from "@/lib/utils";

type Tipo = Database["public"]["Enums"]["tipo_documento_fiscal"];
const TIPOS: Record<Tipo, string> = {
  nfse: "NFS-e (serviço)",
  nfe: "NF-e / DANFE (mercadoria)",
  rpa: "RPA",
  receipt: "Recibo",
  other: "Outro",
};
const STATUS = {
  pending: "Pendente",
  received: "Recebido",
  validated_manually: "Validado",
  rejected: "Rejeitado",
  cancelled: "Cancelado",
} as const;

export const Route = createFileRoute("/_authenticated/documentos-fiscais")({
  head: () => ({
    meta: [
      { title: "Documentos fiscais | Já" },
      {
        name: "description",
        content: "Registro e armazenamento privado de notas, DANFE, RPA e recibos da operação.",
      },
      { property: "og:title", content: "Documentos fiscais | Já" },
      {
        property: "og:description",
        content: "Arquivo privado de documentos fiscais e comprovantes da operação.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: DocumentosFiscais,
});

function DocumentosFiscais() {
  const { empresaId, sessao, pode } = useSessao();
  const qc = useQueryClient();
  const [tipo, setTipo] = useState<Tipo>("nfse");
  const [numero, setNumero] = useState("");
  const [emissor, setEmissor] = useState("");
  const [valor, setValor] = useState("");
  const [competencia, setCompetencia] = useState("");
  const [observacoes, setObservacoes] = useState("");
  const [arquivo, setArquivo] = useState<File | null>(null);
  const [busca, setBusca] = useState("");

  const q = useQuery({
    queryKey: ["documentos-fiscais", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase
        .from("documentos_fiscais")
        .select("*")
        .eq("empresa_id", empresaId ?? "")
        .order("criado_em", { ascending: false });
      if (error) throw error;
      return data;
    },
  });

  const salvar = useMutation({
    mutationFn: async () => {
      if (!empresaId || !sessao?.usuario.id) throw new Error("Sessão inválida.");
      if (!arquivo) throw new Error("Selecione o arquivo.");
      if (arquivo.size > 10 * 1024 * 1024) throw new Error("O arquivo deve ter até 10 MB.");
      const seguro = arquivo.name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g, "-");
      const caminho = `${empresaId}/${crypto.randomUUID()}/${seguro}`;
      const upload = await supabase.storage
        .from("documentos-fiscais")
        .upload(caminho, arquivo, { contentType: arquivo.type, upsert: false });
      if (upload.error) throw upload.error;
      const { error } = await supabase.from("documentos_fiscais").insert({
        empresa_id: empresaId,
        tipo,
        status: "received",
        numero: numero || null,
        emissor_nome: emissor || null,
        competencia: competencia || null,
        valor: valor ? Number(valor.replace(",", ".")) : null,
        observacoes: observacoes || null,
        arquivo_caminho: caminho,
        arquivo_nome: arquivo.name,
        arquivo_tipo: arquivo.type || null,
        criado_por: sessao.usuario.id,
      });
      if (error) {
        await supabase.storage.from("documentos-fiscais").remove([caminho]);
        throw error;
      }
    },
    onSuccess: () => {
      setNumero("");
      setEmissor("");
      setValor("");
      setCompetencia("");
      setObservacoes("");
      setArquivo(null);
      qc.invalidateQueries({ queryKey: ["documentos-fiscais"] });
      toast.success("Documento arquivado.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  async function baixar(caminho: string | null): Promise<void> {
    if (!caminho) return;
    const { data, error } = await supabase.storage
      .from("documentos-fiscais")
      .createSignedUrl(caminho, 60);
    if (error) {
      toast.error(error.message);
      return;
    }
    const a = document.createElement("a");
    a.href = data.signedUrl;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.click();
  }

  const documentos = useMemo(() => q.data ?? [], [q.data]);
  const filtrados = useMemo(() => {
    const termo = busca.trim().toLowerCase();
    if (!termo) return documentos;
    return documentos.filter(
      (d) =>
        TIPOS[d.tipo].toLowerCase().includes(termo) ||
        (d.numero ?? "").toLowerCase().includes(termo) ||
        (d.emissor_nome ?? "").toLowerCase().includes(termo) ||
        (d.arquivo_nome ?? "").toLowerCase().includes(termo),
    );
  }, [documentos, busca]);

  const permitido = pode("financeiro.gerenciar") || pode("cadastros.gerenciar");
  if (!permitido) {
    return (
      <AppShell titulo="Documentos fiscais">
        <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
          <EmptyState
            titulo="Área restrita"
            descricao="Seu perfil não tem acesso aos documentos fiscais."
          />
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell
      titulo="Documentos fiscais"
      descricao="Arquivo privado de notas, DANFE, RPA e recibos; sem emissão automática ou cálculo de tributos"
    >
      <div className="grid gap-6 xl:grid-cols-[24rem_1fr] items-start">
        <form
          className="space-y-4 rounded-xl border border-border bg-card p-5"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            salvar.mutate();
          }}
        >
          <div className="flex items-start gap-3 border-b border-border/80 pb-3.5">
            <ShieldCheck className="mt-0.5 size-4 text-primary shrink-0" aria-hidden="true" />
            <div>
              <h2 className="font-display text-sm font-semibold text-foreground">
                Arquivar documento
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Aceita PDF, XML ou imagem de até 10 MB.
              </p>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs font-medium text-foreground">Tipo</Label>
            <Select value={tipo} onValueChange={(v) => setTipo(v as Tipo)}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(TIPOS).map(([v, l]) => (
                  <SelectItem key={v} value={v}>
                    {l}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="doc-numero" className="text-xs font-medium text-foreground">
                Número
              </Label>
              <Input
                id="doc-numero"
                value={numero}
                onChange={(e) => setNumero(e.target.value)}
                className="h-9 text-xs font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="doc-competencia" className="text-xs font-medium text-foreground">
                Competência
              </Label>
              <Input
                id="doc-competencia"
                type="date"
                value={competencia}
                onChange={(e) => setCompetencia(e.target.value)}
                className="h-9 text-xs font-mono"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="doc-emissor" className="text-xs font-medium text-foreground">
              Emissor
            </Label>
            <Input
              id="doc-emissor"
              value={emissor}
              onChange={(e) => setEmissor(e.target.value)}
              placeholder="Razão social ou nome do prestador"
              className="h-9 text-xs"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="doc-valor" className="text-xs font-medium text-foreground">
              Valor (R$)
            </Label>
            <Input
              id="doc-valor"
              inputMode="decimal"
              value={valor}
              onChange={(e) => setValor(e.target.value)}
              placeholder="0,00"
              className="h-9 text-xs font-mono tabular-nums"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="doc-arquivo" className="text-xs font-medium text-foreground">
              Arquivo
            </Label>
            <Input
              id="doc-arquivo"
              type="file"
              required
              accept=".pdf,.xml,image/*"
              onChange={(e) => setArquivo(e.target.files?.[0] ?? null)}
              className="h-9 text-xs"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="doc-obs" className="text-xs font-medium text-foreground">
              Observações
            </Label>
            <Textarea
              id="doc-obs"
              rows={3}
              value={observacoes}
              onChange={(e) => setObservacoes(e.target.value)}
              placeholder="Referência do evento ou nota complementar..."
              className="text-xs"
            />
          </div>

          <Button
            className="w-full h-9 text-xs font-semibold"
            disabled={salvar.isPending || !arquivo}
          >
            <FileUp className="size-3.5" aria-hidden="true" />
            <span>{salvar.isPending ? "Arquivando..." : "Arquivar documento"}</span>
          </Button>
        </form>

        <section className="rounded-xl border border-border bg-card overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <div className="flex items-baseline gap-2">
              <h2 className="font-display text-sm font-semibold text-foreground">
                Documentos arquivados
              </h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {filtrados.length}
                {filtrados.length !== documentos.length ? ` de ${documentos.length}` : ""}
              </span>
            </div>

            {documentos.length > 0 ? (
              <div className="relative w-full sm:w-60">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  placeholder="Buscar nota, número ou emissor"
                  aria-label="Buscar documento fiscal"
                  value={busca}
                  onChange={(e) => setBusca(e.target.value)}
                  className="h-9 w-full pl-8 text-xs rounded-lg bg-background"
                />
              </div>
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
          ) : filtrados.length === 0 ? (
            <div className="p-6 sm:p-8">
              <EmptyState
                titulo={busca.trim() ? "Nenhum documento encontrado" : "Nenhum documento arquivado"}
                descricao={
                  busca.trim()
                    ? "Limpe a busca para visualizar todos os documentos arquivados."
                    : "Os documentos fiscais e comprovantes enviados aparecerão listados aqui."
                }
              />
            </div>
          ) : (
            <ul className="divide-y divide-border/70">
              {filtrados.map((d) => (
                <li
                  key={d.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 sm:px-5 transition-colors hover:bg-muted/30"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="truncate text-sm font-semibold text-foreground">
                      {TIPOS[d.tipo]}
                      {d.numero ? ` · nº ${d.numero}` : ""}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {d.emissor_nome || "Emissor não informado"} ·{" "}
                      <span className="font-mono text-[11px] tabular-nums">
                        {dataHora(d.criado_em)}
                      </span>
                      {d.valor != null ? (
                        <>
                          {" · "}
                          <span className="font-mono font-semibold text-foreground tabular-nums">
                            {moeda(d.valor)}
                          </span>
                        </>
                      ) : null}
                    </p>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {d.arquivo_nome}
                    </p>
                  </div>

                  <div className="flex items-center justify-end gap-2.5 shrink-0">
                    <span
                      className={cn(
                        "inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
                        d.status === "validated_manually"
                          ? "bg-emerald-50 text-emerald-700 border border-emerald-200/80"
                          : d.status === "rejected" || d.status === "cancelled"
                            ? "bg-red-50 text-red-700 border border-red-200/80"
                            : "bg-muted text-foreground border border-border",
                      )}
                    >
                      {STATUS[d.status]}
                    </span>
                    {d.arquivo_caminho ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 px-2.5 text-xs whitespace-nowrap"
                        onClick={() => baixar(d.arquivo_caminho)}
                      >
                        <Download className="size-3.5" aria-hidden="true" />
                        <span>Baixar</span>
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </AppShell>
  );
}
