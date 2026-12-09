import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Download, FileSpreadsheet, Pencil, Plus, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import * as XLSX from "xlsx";

import { AppShell } from "@/components/app-shell";
import { EmptyState, ErrorState, LoadingBloco } from "@/components/states";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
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
import { Switch } from "@/components/ui/switch";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { AVISO_CLT } from "@/lib/cobranca-v2";
import {
  formatarCpf,
  ROTULO_TIPO_VINCULO,
  soDigitos,
  type Freelancer,
  type TipoVinculo,
} from "@/lib/dominio";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/freelancers")({
  head: () => ({
    meta: [
      { title: "Freelancers — Já" },
      {
        name: "description",
        content:
          "Cadastro de freelancers da agência com CPF, função e chave Pix usada no pagamento após o fechamento do evento.",
      },
      { property: "og:title", content: "Freelancers — Já" },
      {
        property: "og:description",
        content: "Equipe freelancer da agência: dados, função e chave Pix.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Freelancers,
});

function FormFreelancer({
  freelancer,
  onFechar,
}: {
  freelancer?: Freelancer;
  onFechar: () => void;
}) {
  const { empresaId } = useSessao();
  const queryClient = useQueryClient();
  const [nome, setNome] = useState(freelancer?.nome ?? "");
  const [cpf, setCpf] = useState(formatarCpf(freelancer?.cpf ?? ""));
  const [telefone, setTelefone] = useState(freelancer?.telefone ?? "");
  const [funcao, setFuncao] = useState(freelancer?.funcao ?? "");
  const [chavePix, setChavePix] = useState(freelancer?.chave_pix ?? "");
  const [tipoVinculo, setTipoVinculo] = useState<TipoVinculo>(
    freelancer?.tipo_vinculo === "clt" ? "clt" : "frela",
  );
  const [salarioMensal, setSalarioMensal] = useState(
    freelancer?.salario_mensal != null ? String(freelancer.salario_mensal) : "",
  );
  const [ativo, setAtivo] = useState(freelancer?.ativo ?? true);

  const salvar = useMutation({
    mutationFn: async () => {
      const digitos = soDigitos(cpf);
      if (digitos.length !== 11) throw new Error("CPF deve ter 11 dígitos.");
      const salarioInformado = salarioMensal ? Number(salarioMensal.replace(",", ".")) : null;
      const salario = tipoVinculo === "clt" ? salarioInformado : null;
      if (tipoVinculo === "clt" && (!salario || salario <= 0)) {
        throw new Error("Informe o salário mensal do colaborador CLT.");
      }
      const payload = {
        nome: nome.trim(),
        cpf: digitos,
        telefone: telefone.trim() || null,
        funcao: funcao.trim() || null,
        chave_pix: chavePix.trim(),
        tipo_vinculo: tipoVinculo,
        salario_mensal: salario,
        ativo,
      };
      if (!empresaId) throw new Error("Agência não identificada.");
      const { error } = freelancer
        ? await supabase.from("freelancers").update(payload).eq("id", freelancer.id)
        : await supabase.from("freelancers").insert({ ...payload, empresa_id: empresaId });
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["freelancers"] });
      toast.success(freelancer ? "Freelancer atualizado." : "Freelancer cadastrado.");
      onFechar();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        salvar.mutate();
      }}
      className="space-y-4 pt-1"
    >
      <div className="space-y-1.5">
        <Label htmlFor="f-nome" className="text-xs font-medium">
          Nome completo
        </Label>
        <Input
          id="f-nome"
          required
          value={nome}
          onChange={(e) => setNome(e.target.value)}
          className="h-9 text-xs"
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">Tipo de vínculo</Label>
          <Select value={tipoVinculo} onValueChange={(v) => setTipoVinculo(v as TipoVinculo)}>
            <SelectTrigger className="h-9 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(ROTULO_TIPO_VINCULO) as TipoVinculo[]).map((tipo) => (
                <SelectItem key={tipo} value={tipo}>
                  {ROTULO_TIPO_VINCULO[tipo]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="f-salario" className="text-xs font-medium">
            Salário mensal (CLT)
          </Label>
          <Input
            id="f-salario"
            inputMode="decimal"
            disabled={tipoVinculo !== "clt"}
            value={tipoVinculo === "clt" ? salarioMensal : ""}
            onChange={(e) => setSalarioMensal(e.target.value)}
            placeholder={tipoVinculo === "clt" ? "0,00" : "Não se aplica"}
            className="h-9 text-xs font-mono"
          />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="f-cpf" className="text-xs font-medium">
            CPF
          </Label>
          <Input
            id="f-cpf"
            required
            inputMode="numeric"
            value={cpf}
            onChange={(e) => setCpf(formatarCpf(e.target.value))}
            className="h-9 text-xs font-mono"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="f-tel" className="text-xs font-medium">
            Telefone
          </Label>
          <Input
            id="f-tel"
            value={telefone}
            onChange={(e) => setTelefone(e.target.value)}
            className="h-9 text-xs"
          />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="f-funcao" className="text-xs font-medium">
            Função
          </Label>
          <Input
            id="f-funcao"
            placeholder="Garçom, recepção, montagem…"
            value={funcao}
            onChange={(e) => setFuncao(e.target.value)}
            className="h-9 text-xs"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="f-pix" className="text-xs font-medium">
            Chave Pix
          </Label>
          <Input
            id="f-pix"
            required
            value={chavePix}
            onChange={(e) => setChavePix(e.target.value)}
            className="h-9 text-xs font-mono"
          />
        </div>
      </div>
      <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
        <Label htmlFor="f-ativo" className="text-xs font-normal text-foreground">
          Disponível para escala
        </Label>
        <Switch id="f-ativo" checked={ativo} onCheckedChange={setAtivo} />
      </div>
      <DialogFooter className="pt-2">
        <Button type="button" variant="outline" onClick={onFechar}>
          Cancelar
        </Button>
        <Button type="submit" disabled={salvar.isPending}>
          {salvar.isPending ? "Salvando..." : "Salvar colaborador"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function Freelancers() {
  const { empresaId } = useSessao();
  const queryClient = useQueryClient();
  const [busca, setBusca] = useState("");
  const [soAtivos, setSoAtivos] = useState(true);
  const [novo, setNovo] = useState(false);
  const [editando, setEditando] = useState<Freelancer | null>(null);
  const [importando, setImportando] = useState(false);

  function baixarModelo() {
    const planilha = XLSX.utils.json_to_sheet([
      {
        nome: "Maria da Silva",
        cpf: "00000000000",
        telefone: "11999999999",
        funcao: "Recepção",
        chave_pix: "maria@exemplo.com",
        tipo_vinculo: "frela",
        salario_mensal: "",
      },
      {
        nome: "João de Souza",
        cpf: "11111111111",
        telefone: "11988888888",
        funcao: "Produção",
        chave_pix: "joao@exemplo.com",
        tipo_vinculo: "clt",
        salario_mensal: 2500,
      },
    ]);
    const arquivo = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(arquivo, planilha, "Colaboradores");
    XLSX.writeFile(arquivo, "modelo-colaboradores-ja.xlsx");
  }

  async function importarArquivo(file: File) {
    setImportando(true);
    try {
      if (!empresaId) throw new Error("Organização não encontrada.");
      const recurso = await supabase.rpc("recurso_habilitado", {
        _empresa_id: empresaId,
        _recurso: "importacao_excel",
      });
      if (recurso.error || !recurso.data)
        throw new Error("Importação Excel indisponível no seu plano. Faça upgrade em Plano e uso.");
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const primeiraAba = workbook.Sheets[workbook.SheetNames[0] ?? ""];
      if (!primeiraAba) throw new Error("A planilha não possui uma aba válida.");
      const linhas = XLSX.utils.sheet_to_json<Record<string, unknown>>(primeiraAba, {
        defval: "",
      });
      if (!linhas.length) throw new Error("A planilha não possui colaboradores.");

      const registros = linhas.map((linha, index) => {
        const tipo = String(linha["tipo_vinculo"] || "frela").toLowerCase();
        const salarioInformado =
          linha["salario_mensal"] === "" ? null : Number(linha["salario_mensal"]);
        const salario = tipo === "clt" ? salarioInformado : null;
        const cpf = soDigitos(String(linha["cpf"]));
        if (
          !String(linha["nome"]).trim() ||
          cpf.length !== 11 ||
          !String(linha["chave_pix"]).trim()
        ) {
          throw new Error(`Linha ${index + 2}: nome, CPF e chave Pix são obrigatórios.`);
        }
        if (tipo !== "frela" && tipo !== "clt") {
          throw new Error(`Linha ${index + 2}: tipo_vinculo deve ser frela ou clt.`);
        }
        if (tipo === "clt" && (!salario || salario <= 0)) {
          throw new Error(`Linha ${index + 2}: salário mensal é obrigatório para CLT.`);
        }
        return {
          empresa_id: empresaId,
          nome: String(linha["nome"]).trim(),
          cpf,
          telefone: String(linha["telefone"]).trim() || null,
          funcao: String(linha["funcao"]).trim() || null,
          chave_pix: String(linha["chave_pix"]).trim(),
          tipo_vinculo: tipo,
          salario_mensal: salario,
          ativo: true,
        };
      });
      const { error } = await supabase.from("freelancers").insert(registros);
      if (error) throw error;
      toast.success(`${registros.length} colaborador(es) importado(s).`);
      queryClient.invalidateQueries({ queryKey: ["freelancers"] });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Falha ao importar a planilha.");
    } finally {
      setImportando(false);
    }
  }

  const q = useQuery({
    queryKey: ["freelancers", empresaId],
    enabled: Boolean(empresaId),
    queryFn: async () => {
      const { data, error } = await supabase.from("freelancers").select("*").order("nome");
      if (error) throw error;
      return data;
    },
  });

  const todos = useMemo(() => q.data ?? [], [q.data]);
  const metricas = useMemo(
    () => ({
      total: todos.length,
      ativos: todos.filter((f) => f.ativo).length,
      clt: todos.filter((f) => f.tipo_vinculo === "clt").length,
    }),
    [todos],
  );

  const termo = busca.trim().toLowerCase();
  const lista = useMemo(
    () =>
      todos.filter(
        (f) =>
          (!soAtivos || f.ativo) &&
          (!termo ||
            f.nome.toLowerCase().includes(termo) ||
            (f.funcao ?? "").toLowerCase().includes(termo) ||
            (soDigitos(termo).length > 0 && f.cpf.includes(soDigitos(termo)))),
      ),
    [todos, soAtivos, termo],
  );

  return (
    <AppShell
      titulo="Freelancers"
      descricao={`Equipe disponível para escala · ${AVISO_CLT}`}
      acoes={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={baixarModelo}
            className="h-9 px-3 text-xs whitespace-nowrap"
          >
            <Download className="size-3.5" aria-hidden="true" />
            <span>Modelo Excel</span>
          </Button>
          <label className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted whitespace-nowrap">
            <FileSpreadsheet className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span>{importando ? "Importando..." : "Importar Excel"}</span>
            <input
              className="sr-only"
              type="file"
              accept=".xlsx,.xls"
              disabled={importando}
              onChange={(e) => {
                const arquivo = e.target.files?.[0];
                if (arquivo) void importarArquivo(arquivo);
                e.currentTarget.value = "";
              }}
            />
          </label>
          <Dialog open={novo} onOpenChange={setNovo}>
            <DialogTrigger asChild>
              <Button
                size="sm"
                className="h-9 px-3.5 text-xs font-semibold gap-1.5 rounded-lg whitespace-nowrap shrink-0"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>Novo colaborador</span>
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle className="font-display">Novo colaborador</DialogTitle>
              </DialogHeader>
              <FormFreelancer onFechar={() => setNovo(false)} />
            </DialogContent>
          </Dialog>
        </div>
      }
    >
      {q.isPending ? (
        <LoadingBloco linhas={5} />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : (
        <div className="space-y-6">
          {/* Resumo */}
          <section
            aria-label="Resumo de colaboradores"
            className="grid grid-cols-1 sm:grid-cols-3 rounded-xl border border-border bg-card overflow-hidden divide-y sm:divide-y-0 sm:divide-x divide-border/80"
          >
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Total cadastrado</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {metricas.total}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Base da organização</p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Disponíveis para escala</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {metricas.ativos}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Colaboradores ativos</p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Vínculo operacional</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {metricas.total - metricas.clt}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                Freelancers · {metricas.clt} CLT
              </p>
            </div>
          </section>

          {/* Tabela / Lista */}
          <section className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
              <div className="flex items-baseline gap-2">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Base de colaboradores
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {lista.length}
                  {lista.length !== todos.length ? ` de ${todos.length}` : ""}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="relative flex-1 sm:flex-initial">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    type="search"
                    placeholder="Buscar por nome, função ou CPF"
                    aria-label="Buscar colaborador"
                    value={busca}
                    onChange={(e) => setBusca(e.target.value)}
                    className="h-9 w-full sm:w-64 pl-8 text-xs rounded-lg bg-background"
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground whitespace-nowrap cursor-pointer">
                  <Switch checked={soAtivos} onCheckedChange={setSoAtivos} />
                  <span>Somente ativos</span>
                </label>
              </div>
            </div>

            {lista.length === 0 ? (
              <div className="p-6 sm:p-8">
                <EmptyState
                  titulo={termo ? "Nenhum colaborador encontrado" : "Nenhum colaborador cadastrado"}
                  descricao={
                    termo
                      ? "Limpe a busca ou desative o filtro de ativos para ver todos os cadastros."
                      : "Cadastre freelancers manualmente ou importe sua planilha Excel para começar a escalar."
                  }
                />
              </div>
            ) : (
              <>
                {/* Mobile */}
                <ul className="md:hidden divide-y divide-border/70">
                  {lista.map((f) => (
                    <li key={f.id} className="flex items-center justify-between gap-3 p-4">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-foreground">
                          {f.nome}
                          {!f.ativo ? (
                            <span className="ml-2 text-xs font-normal text-muted-foreground">
                              (inativo)
                            </span>
                          ) : null}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {[
                            ROTULO_TIPO_VINCULO[f.tipo_vinculo === "clt" ? "clt" : "frela"],
                            f.funcao,
                            formatarCpf(f.cpf),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                        <p className="truncate font-mono text-[11px] text-muted-foreground">
                          Pix: {f.chave_pix}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setEditando(f)}
                        aria-label={`Editar ${f.nome}`}
                        className="h-9 w-9 p-0 shrink-0"
                      >
                        <Pencil className="size-3.5" aria-hidden="true" />
                      </Button>
                    </li>
                  ))}
                </ul>

                {/* Desktop */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                      <tr>
                        <th className="px-5 py-3 font-medium">Colaborador</th>
                        <th className="px-3 py-3 font-medium">Vínculo</th>
                        <th className="px-3 py-3 font-medium">Função</th>
                        <th className="px-3 py-3 font-medium">CPF</th>
                        <th className="px-3 py-3 font-medium">Chave Pix</th>
                        <th className="px-3 py-3 font-medium">Situação</th>
                        <th className="px-5 py-3 font-medium text-right">Ações</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {lista.map((f) => (
                        <tr key={f.id} className="hover:bg-muted/35 transition-colors">
                          <td className="px-5 py-3.5 font-semibold text-foreground">{f.nome}</td>
                          <td className="px-3 py-3.5 text-muted-foreground whitespace-nowrap">
                            {ROTULO_TIPO_VINCULO[f.tipo_vinculo === "clt" ? "clt" : "frela"]}
                          </td>
                          <td className="px-3 py-3.5 text-muted-foreground">{f.funcao || "—"}</td>
                          <td className="px-3 py-3.5 font-mono text-[11px] text-muted-foreground whitespace-nowrap tabular-nums">
                            {formatarCpf(f.cpf)}
                          </td>
                          <td className="px-3 py-3.5 font-mono text-[11px] text-muted-foreground truncate max-w-[180px]">
                            {f.chave_pix}
                          </td>
                          <td className="px-3 py-3.5 whitespace-nowrap">
                            <span
                              className={cn(
                                "text-xs font-medium",
                                f.ativo
                                  ? "text-emerald-700 dark:text-emerald-400"
                                  : "text-muted-foreground",
                              )}
                            >
                              {f.ativo ? "Ativo" : "Inativo"}
                            </span>
                          </td>
                          <td className="px-5 py-3.5 text-right whitespace-nowrap">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setEditando(f)}
                              aria-label={`Editar ${f.nome}`}
                              className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
                            >
                              <Pencil className="size-3.5" aria-hidden="true" />
                              <span>Editar</span>
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        </div>
      )}

      <Dialog open={Boolean(editando)} onOpenChange={(o) => !o && setEditando(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-display">Editar colaborador</DialogTitle>
          </DialogHeader>
          {editando ? (
            <FormFreelancer freelancer={editando} onFechar={() => setEditando(null)} />
          ) : null}
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
