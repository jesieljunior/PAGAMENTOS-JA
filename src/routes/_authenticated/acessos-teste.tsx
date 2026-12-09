import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Copy, FlaskConical } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { AppShell } from "@/components/app-shell";
import { EmptyState, LoadingBloco } from "@/components/states";
import { Button } from "@/components/ui/button";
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
import { criarAcessosTeste } from "@/lib/acessos.functions";

export const Route = createFileRoute("/_authenticated/acessos-teste")({
  head: () => ({
    meta: [
      { title: "Acessos de teste | Já" },
      {
        name: "description",
        content: "Crie acessos temporários para validar os três portais da plataforma Já.",
      },
      { property: "og:title", content: "Acessos de teste | Já" },
      {
        property: "og:description",
        content: "Validação dos portais da agência, suporte e administração.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: AcessosTeste,
});

type Acesso = { nome: string; email: string; senha: string };

function AcessosTeste() {
  const { ehAdminMaster, isPending } = useSessao();
  const criarFn = useServerFn(criarAcessosTeste);
  const [empresaId, setEmpresaId] = useState("");
  const [acessos, setAcessos] = useState<Acesso[]>([]);

  const empresas = useQuery({
    queryKey: ["empresas-acessos-teste"],
    enabled: ehAdminMaster,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("empresas")
        .select("id, nome")
        .eq("ativa", true)
        .order("nome");
      if (error) throw error;
      return data;
    },
  });

  const criar = useMutation({
    mutationFn: () => criarFn({ data: { empresaId } }),
    onSuccess: (data) => {
      setAcessos(data);
      toast.success("Três acessos de teste criados.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isPending) {
    return (
      <AppShell titulo="Acessos de teste">
        <LoadingBloco />
      </AppShell>
    );
  }

  if (!ehAdminMaster) {
    return (
      <AppShell titulo="Acessos de teste">
        <EmptyState
          titulo="Área restrita"
          descricao="Somente a administração master cria estes acessos."
        />
      </AppShell>
    );
  }

  return (
    <AppShell titulo="Acessos de teste" descricao="Valide separadamente os três portais">
      <div className="max-w-3xl space-y-6">
        <section className="rounded-xl border border-border bg-card p-5">
          <div>
            <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
              Novo conjunto de teste
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Cria uma agência administradora, um suporte e um administrador master. As senhas são
              exibidas apenas agora.
            </p>
          </div>

          <div className="mt-5 flex flex-col gap-4 sm:flex-row sm:items-end">
            <div className="flex-1 space-y-1.5">
              <Label className="text-xs text-muted-foreground">Agência usada no teste</Label>
              <Select value={empresaId} onValueChange={setEmpresaId}>
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue placeholder="Selecione" />
                </SelectTrigger>
                <SelectContent>
                  {(empresas.data ?? []).map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.nome}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              className="h-9 shrink-0 whitespace-nowrap"
              disabled={!empresaId || criar.isPending}
              onClick={() => criar.mutate()}
            >
              <FlaskConical className="size-4" />
              Criar os 3 acessos
            </Button>
          </div>
        </section>

        {acessos.length ? (
          <section className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
              <div>
                <h2 className="font-display text-base font-semibold tracking-tight text-foreground">
                  Credenciais temporárias
                </h2>
                <p className="text-xs text-muted-foreground">
                  Copie e guarde agora — estas senhas não ficam salvas para visualização futura.
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="h-8 whitespace-nowrap text-xs"
                onClick={() => {
                  navigator.clipboard.writeText(
                    acessos.map((a) => `${a.nome}\n${a.email}\n${a.senha}`).join("\n\n"),
                  );
                  toast.success("Credenciais copiadas.");
                }}
              >
                <Copy className="size-3.5" />
                Copiar todas
              </Button>
            </div>

            <ul className="divide-y divide-border">
              {acessos.map((a) => (
                <li
                  key={a.email}
                  className="flex flex-wrap items-center justify-between gap-3 px-5 py-4"
                >
                  <div className="grid min-w-0 flex-1 gap-1 sm:grid-cols-[11rem_1fr] sm:items-center">
                    <span className="text-sm font-semibold text-foreground">{a.nome}</span>
                    <div className="min-w-0 space-y-0.5">
                      <p className="break-all font-mono text-xs text-foreground">{a.email}</p>
                      <p className="break-all font-mono text-xs text-muted-foreground">{a.senha}</p>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 shrink-0 whitespace-nowrap text-xs"
                    onClick={() => {
                      navigator.clipboard.writeText(`${a.nome}\n${a.email}\n${a.senha}`);
                      toast.success(`Credencial de ${a.nome} copiada.`);
                    }}
                  >
                    <Copy className="size-3.5" />
                    Copiar
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </AppShell>
  );
}
