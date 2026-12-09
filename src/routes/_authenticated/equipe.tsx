import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Copy, UserPlus } from "lucide-react";
import { useState } from "react";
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
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { criarAcessoEquipe } from "@/lib/acessos.functions";
import { ROTULO_PAPEL, type PapelUsuario } from "@/lib/dominio";

export const Route = createFileRoute("/_authenticated/equipe")({
  head: () => ({
    meta: [
      { title: "Equipe e acessos | Já" },
      {
        name: "description",
        content: "Gerencie os acessos e responsabilidades da equipe da agência.",
      },
      { property: "og:title", content: "Equipe e acessos | Já" },
      { property: "og:description", content: "Acessos e responsabilidades da equipe da agência." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Equipe,
});

type Credencial = { nome: string; email: string; senha: string };

function Equipe() {
  const { empresaId, pode } = useSessao();
  const queryClient = useQueryClient();
  const criarFn = useServerFn(criarAcessoEquipe);
  const [nome, setNome] = useState("");
  const [email, setEmail] = useState("");
  const [papel, setPapel] = useState<PapelUsuario>("supervisor");
  const [credencial, setCredencial] = useState<Credencial | null>(null);

  const q = useQuery({
    queryKey: ["equipe-acessos", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data: usuarios, error } = await supabase
        .from("usuarios")
        .select("id, nome, email, ativo")
        .eq("empresa_id", empresaId ?? "")
        .order("nome");
      if (error) throw error;
      const ids = usuarios.map((u) => u.id);
      const { data: papeis, error: erroPapeis } = ids.length
        ? await supabase.from("user_roles").select("user_id, role").in("user_id", ids)
        : { data: [], error: null };
      if (erroPapeis) throw erroPapeis;
      return usuarios.map((u) => ({
        ...u,
        papeis: (papeis ?? []).filter((p) => p.user_id === u.id).map((p) => p.role),
      }));
    },
  });

  const criar = useMutation({
    mutationFn: () => criarFn({ data: { nome, email, papel } }),
    onSuccess: (data) => {
      setCredencial(data);
      setNome("");
      setEmail("");
      queryClient.invalidateQueries({ queryKey: ["equipe-acessos"] });
      toast.success("Acesso criado.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (!pode("configuracoes.gerenciar")) {
    return (
      <AppShell titulo="Equipe e acessos">
        <div className="rounded-xl border border-border bg-card p-6 sm:p-8">
          <EmptyState
            titulo="Área restrita"
            descricao="Somente administradores da organização gerenciam acessos internos."
          />
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell
      titulo="Equipe e acessos"
      descricao="Contas internas, supervisores e permissões operacionais da organização"
    >
      <div className="grid gap-6 xl:grid-cols-[23rem_1fr] items-start">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!nome.trim() || !email.trim()) return;
            criar.mutate();
          }}
          className="space-y-4 rounded-xl border border-border bg-card p-5"
        >
          <div className="border-b border-border/80 pb-3.5">
            <h2 className="font-display text-sm font-semibold text-foreground">Novo acesso</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              A senha temporária é exibida uma única vez após a criação da conta.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="equipe-nome" className="text-xs font-medium">
              Nome completo
            </Label>
            <Input
              id="equipe-nome"
              required
              value={nome}
              onChange={(e) => setNome(e.target.value)}
              placeholder="Nome do integrante"
              className="h-9 text-xs"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="equipe-email" className="text-xs font-medium">
              E-mail de acesso
            </Label>
            <Input
              id="equipe-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="usuario@empresa.com.br"
              className="h-9 text-xs"
            />
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs font-medium">Responsabilidade</Label>
            <Select value={papel} onValueChange={(v) => setPapel(v as PapelUsuario)}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(ROTULO_PAPEL).map(([v, r]) => (
                  <SelectItem key={v} value={v}>
                    {r}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <Button
            type="submit"
            className="w-full h-9 text-xs font-semibold"
            disabled={criar.isPending || !nome.trim() || !email.trim()}
          >
            <UserPlus className="size-3.5" aria-hidden="true" />
            <span>{criar.isPending ? "Criando acesso..." : "Criar acesso"}</span>
          </Button>

          {credencial ? (
            <div className="space-y-2.5 rounded-xl border border-border bg-muted/35 p-3.5 text-xs">
              <p className="font-semibold text-foreground">Credenciais temporárias</p>
              <div className="space-y-1 font-mono text-[11px]">
                <p className="break-all text-foreground">{credencial.email}</p>
                <p className="break-all font-semibold text-primary">{credencial.senha}</p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 px-2.5 text-xs"
                onClick={() => {
                  navigator.clipboard.writeText(`${credencial.email}\n${credencial.senha}`);
                  toast.success("Credenciais copiadas.");
                }}
              >
                <Copy className="size-3.5" aria-hidden="true" />
                <span>Copiar credenciais</span>
              </Button>
            </div>
          ) : null}
        </form>

        <section className="rounded-xl border border-border bg-card overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-4 sm:px-5">
            <h2 className="font-display text-sm font-semibold text-foreground">
              Pessoas com acesso
            </h2>
            <span className="text-xs text-muted-foreground tabular-nums">
              {(q.data ?? []).length} conta(s)
            </span>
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
            <div className="p-6 sm:p-8">
              <EmptyState
                titulo="Nenhum acesso cadastrado"
                descricao="Crie o primeiro acesso para liberar o uso da plataforma à equipe interna."
              />
            </div>
          ) : (
            <ul className="divide-y divide-border/70">
              {q.data.map((u) => (
                <li
                  key={u.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-3.5 sm:px-5 transition-colors hover:bg-muted/30"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-foreground">{u.nome}</p>
                    <p className="truncate font-mono text-xs text-muted-foreground">{u.email}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {u.papeis.map((p) => (
                      <span
                        key={p}
                        className="inline-flex items-center rounded-md border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-foreground whitespace-nowrap"
                      >
                        {ROTULO_PAPEL[p]}
                      </span>
                    ))}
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
