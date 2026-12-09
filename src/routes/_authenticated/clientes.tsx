import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Building2, Mail, MapPin, Pencil, Plus, ReceiptText, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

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
import { Textarea } from "@/components/ui/textarea";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { soDigitos, type Cliente } from "@/lib/dominio";
import { cn } from "@/lib/utils";

type TipoPessoa = "pf" | "pj";

const formatarDocumento = (valor: string, tipo: TipoPessoa) => {
  const digitos = soDigitos(valor).slice(0, tipo === "pf" ? 11 : 14);
  if (tipo === "pf") {
    return digitos
      .replace(/^(\d{3})(\d)/, "$1.$2")
      .replace(/^(\d{3})\.(\d{3})(\d)/, "$1.$2.$3")
      .replace(/\.(\d{3})(\d{1,2})$/, ".$1-$2");
  }
  return digitos
    .replace(/^(\d{2})(\d)/, "$1.$2")
    .replace(/^(\d{2})\.(\d{3})(\d)/, "$1.$2.$3")
    .replace(/\.(\d{3})(\d)/, ".$1/$2")
    .replace(/(\d{4})(\d{1,2})$/, "$1-$2");
};

export const Route = createFileRoute("/_authenticated/clientes")({
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Clientes — Já" },
      {
        name: "description",
        content:
          "Cadastro de clientes da agência: contratantes dos eventos atendidos pelas equipes freelancers.",
      },
      { property: "og:title", content: "Clientes — Já" },
      {
        property: "og:description",
        content: "Gerencie os contratantes dos eventos da sua agência.",
      },
    ],
  }),
  component: Clientes,
});

function FormCliente({ cliente, onFechar }: { cliente?: Cliente; onFechar: () => void }) {
  const { empresaId, pode } = useSessao();
  const queryClient = useQueryClient();
  const [nome, setNome] = useState(cliente?.nome ?? "");
  const [tipoPessoa, setTipoPessoa] = useState<TipoPessoa>(cliente?.tipo_pessoa ?? "pj");
  const [documento, setDocumento] = useState(
    formatarDocumento(cliente?.cpf_cnpj ?? "", cliente?.tipo_pessoa ?? "pj"),
  );
  const [razaoSocial, setRazaoSocial] = useState(cliente?.razao_social ?? "");
  const [nomeFantasia, setNomeFantasia] = useState(cliente?.nome_fantasia ?? "");
  const [email, setEmail] = useState(cliente?.email ?? "");
  const [emailFinanceiro, setEmailFinanceiro] = useState(cliente?.email_financeiro ?? "");
  const [telefone, setTelefone] = useState(cliente?.telefone ?? "");
  const [responsavelNome, setResponsavelNome] = useState(cliente?.responsavel_nome ?? "");
  const [responsavelCargo, setResponsavelCargo] = useState(cliente?.responsavel_cargo ?? "");
  const [canal, setCanal] = useState(cliente?.canal_preferencial ?? "email");
  const [cep, setCep] = useState(cliente?.cep ?? "");
  const [logradouro, setLogradouro] = useState(cliente?.logradouro ?? "");
  const [numero, setNumero] = useState(cliente?.numero ?? "");
  const [complemento, setComplemento] = useState(cliente?.complemento ?? "");
  const [bairro, setBairro] = useState(cliente?.bairro ?? "");
  const [cidade, setCidade] = useState(cliente?.cidade ?? "");
  const [uf, setUf] = useState(cliente?.uf ?? "");
  const [codigoMunicipio, setCodigoMunicipio] = useState(cliente?.codigo_municipio ?? "");
  const [inscricaoMunicipal, setInscricaoMunicipal] = useState(cliente?.inscricao_municipal ?? "");
  const [inscricaoEstadual, setInscricaoEstadual] = useState(cliente?.inscricao_estadual ?? "");
  const [isento, setIsento] = useState(cliente?.inscricao_estadual_isento ?? false);
  const [regimeFiscal, setRegimeFiscal] = useState(cliente?.regime_fiscal ?? "");
  const [codigoServico, setCodigoServico] = useState(cliente?.codigo_servico ?? "");
  const [vencimento, setVencimento] = useState(
    cliente?.vencimento_preferencial ? String(cliente.vencimento_preferencial) : "",
  );
  const [ativo, setAtivo] = useState(cliente?.ativo ?? true);
  const [observacoes, setObservacoes] = useState(cliente?.observacoes ?? "");

  const salvar = useMutation({
    mutationFn: async () => {
      if (!pode("cadastros.gerenciar")) throw new Error("Você não pode gerenciar clientes.");
      if (!empresaId) throw new Error("Organização não encontrada.");
      const documentoLimpo = soDigitos(documento);
      const tamanhoEsperado = tipoPessoa === "pf" ? 11 : 14;
      if (documentoLimpo.length !== tamanhoEsperado) {
        throw new Error(
          tipoPessoa === "pf" ? "CPF deve ter 11 dígitos." : "CNPJ deve ter 14 dígitos.",
        );
      }
      if (uf && uf.trim().length !== 2) throw new Error("UF deve ter duas letras.");
      const dia = vencimento ? Number(vencimento) : null;
      if (dia != null && (!Number.isInteger(dia) || dia < 1 || dia > 31)) {
        throw new Error("O vencimento preferencial deve ficar entre 1 e 31.");
      }
      const vazio = (valor: string) => valor.trim() || null;
      const payload = {
        nome: nome.trim(),
        tipo_pessoa: tipoPessoa,
        cpf_cnpj: documentoLimpo,
        razao_social: vazio(razaoSocial) ?? nome.trim(),
        nome_fantasia: vazio(nomeFantasia) ?? nome.trim(),
        ativo,
        email: vazio(email),
        email_financeiro: vazio(emailFinanceiro),
        telefone: vazio(telefone),
        responsavel_nome: vazio(responsavelNome),
        responsavel_cargo: vazio(responsavelCargo),
        canal_preferencial: canal,
        cep: vazio(soDigitos(cep)),
        logradouro: vazio(logradouro),
        numero: vazio(numero),
        complemento: vazio(complemento),
        bairro: vazio(bairro),
        cidade: vazio(cidade),
        uf: vazio(uf.toUpperCase()),
        codigo_municipio: vazio(soDigitos(codigoMunicipio)),
        inscricao_municipal: vazio(inscricaoMunicipal),
        inscricao_estadual: isento ? null : vazio(inscricaoEstadual),
        inscricao_estadual_isento: isento,
        regime_fiscal: vazio(regimeFiscal),
        codigo_servico: vazio(codigoServico),
        vencimento_preferencial: dia,
        observacoes: vazio(observacoes),
      };
      const { error } = cliente
        ? await supabase.from("clientes").update(payload).eq("id", cliente.id)
        : await supabase.from("clientes").insert({ ...payload, empresa_id: empresaId });
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["clientes"] });
      toast.success(cliente ? "Cliente atualizado." : "Cliente cadastrado.");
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
      className="max-h-[75vh] space-y-5 overflow-y-auto pr-1 pt-1"
    >
      <section className="space-y-3">
        <h3 className="flex items-center gap-2 border-b border-border/80 pb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <Building2 className="size-3.5 text-primary" aria-hidden="true" />
          <span>Identificação</span>
        </h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label className="text-xs font-medium">Tipo</Label>
            <Select
              value={tipoPessoa}
              onValueChange={(v) => {
                const tipo = v as TipoPessoa;
                setTipoPessoa(tipo);
                setDocumento("");
              }}
            >
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="pj">Pessoa jurídica</SelectItem>
                <SelectItem value="pf">Pessoa física</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-documento" className="text-xs font-medium">
              {tipoPessoa === "pf" ? "CPF" : "CNPJ"}
            </Label>
            <Input
              id="cliente-documento"
              required
              inputMode="numeric"
              value={documento}
              onChange={(e) => setDocumento(formatarDocumento(e.target.value, tipoPessoa))}
              className="h-9 text-xs font-mono"
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="cliente-nome" className="text-xs font-medium">
              Nome de exibição
            </Label>
            <Input
              id="cliente-nome"
              required
              value={nome}
              onChange={(e) => setNome(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-razao" className="text-xs font-medium">
              {tipoPessoa === "pj" ? "Razão social" : "Nome legal"}
            </Label>
            <Input
              id="cliente-razao"
              value={razaoSocial}
              onChange={(e) => setRazaoSocial(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-fantasia" className="text-xs font-medium">
              Nome fantasia
            </Label>
            <Input
              id="cliente-fantasia"
              value={nomeFantasia}
              onChange={(e) => setNomeFantasia(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
        </div>
        <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
          <Label htmlFor="cliente-ativo" className="text-xs font-normal text-foreground">
            Cliente ativo
          </Label>
          <Switch id="cliente-ativo" checked={ativo} onCheckedChange={setAtivo} />
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="flex items-center gap-2 border-b border-border/80 pb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <Mail className="size-3.5 text-primary" aria-hidden="true" />
          <span>Contato</span>
        </h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="cliente-email" className="text-xs font-medium">
              E-mail
            </Label>
            <Input
              id="cliente-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-email-fin" className="text-xs font-medium">
              E-mail financeiro
            </Label>
            <Input
              id="cliente-email-fin"
              type="email"
              value={emailFinanceiro}
              onChange={(e) => setEmailFinanceiro(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-tel" className="text-xs font-medium">
              Telefone
            </Label>
            <Input
              id="cliente-tel"
              value={telefone}
              onChange={(e) => setTelefone(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs font-medium">Canal preferencial</Label>
            <Select value={canal} onValueChange={setCanal}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="email">E-mail</SelectItem>
                <SelectItem value="telefone">Telefone</SelectItem>
                <SelectItem value="whatsapp">WhatsApp</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-resp" className="text-xs font-medium">
              Responsável
            </Label>
            <Input
              id="cliente-resp"
              value={responsavelNome}
              onChange={(e) => setResponsavelNome(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-cargo" className="text-xs font-medium">
              Cargo
            </Label>
            <Input
              id="cliente-cargo"
              value={responsavelCargo}
              onChange={(e) => setResponsavelCargo(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="flex items-center gap-2 border-b border-border/80 pb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <MapPin className="size-3.5 text-primary" aria-hidden="true" />
          <span>Endereço</span>
        </h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="cliente-cep" className="text-xs font-medium">
              CEP
            </Label>
            <Input
              id="cliente-cep"
              inputMode="numeric"
              maxLength={9}
              value={cep}
              onChange={(e) => setCep(soDigitos(e.target.value).slice(0, 8))}
              className="h-9 text-xs font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-logradouro" className="text-xs font-medium">
              Logradouro
            </Label>
            <Input
              id="cliente-logradouro"
              value={logradouro}
              onChange={(e) => setLogradouro(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-numero" className="text-xs font-medium">
              Número
            </Label>
            <Input
              id="cliente-numero"
              value={numero}
              onChange={(e) => setNumero(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-complemento" className="text-xs font-medium">
              Complemento
            </Label>
            <Input
              id="cliente-complemento"
              value={complemento}
              onChange={(e) => setComplemento(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-bairro" className="text-xs font-medium">
              Bairro
            </Label>
            <Input
              id="cliente-bairro"
              value={bairro}
              onChange={(e) => setBairro(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-cidade" className="text-xs font-medium">
              Cidade
            </Label>
            <Input
              id="cliente-cidade"
              value={cidade}
              onChange={(e) => setCidade(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-uf" className="text-xs font-medium">
              UF
            </Label>
            <Input
              id="cliente-uf"
              maxLength={2}
              value={uf}
              onChange={(e) => setUf(e.target.value.toUpperCase())}
              className="h-9 text-xs uppercase"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-cod-mun" className="text-xs font-medium">
              Código do município
            </Label>
            <Input
              id="cliente-cod-mun"
              inputMode="numeric"
              value={codigoMunicipio}
              onChange={(e) => setCodigoMunicipio(soDigitos(e.target.value))}
              className="h-9 text-xs font-mono"
            />
          </div>
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="flex items-center gap-2 border-b border-border/80 pb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <ReceiptText className="size-3.5 text-primary" aria-hidden="true" />
          <span>Fiscal e cobrança</span>
        </h3>
        <p className="text-xs text-muted-foreground">
          Dados informativos. A plataforma não calcula tributos nem emite notas automaticamente.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="cliente-im" className="text-xs font-medium">
              Inscrição municipal
            </Label>
            <Input
              id="cliente-im"
              value={inscricaoMunicipal}
              onChange={(e) => setInscricaoMunicipal(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-ie" className="text-xs font-medium">
              Inscrição estadual
            </Label>
            <Input
              id="cliente-ie"
              disabled={isento}
              value={inscricaoEstadual}
              onChange={(e) => setInscricaoEstadual(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
            <Label htmlFor="cliente-isento" className="text-xs font-normal">
              Isento de inscrição estadual
            </Label>
            <Switch id="cliente-isento" checked={isento} onCheckedChange={setIsento} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-regime" className="text-xs font-medium">
              Regime/observação fiscal
            </Label>
            <Input
              id="cliente-regime"
              value={regimeFiscal}
              onChange={(e) => setRegimeFiscal(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-servico" className="text-xs font-medium">
              Código de serviço
            </Label>
            <Input
              id="cliente-servico"
              value={codigoServico}
              onChange={(e) => setCodigoServico(e.target.value)}
              className="h-9 text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cliente-vencimento" className="text-xs font-medium">
              Dia preferencial de vencimento
            </Label>
            <Input
              id="cliente-vencimento"
              type="number"
              min={1}
              max={31}
              value={vencimento}
              onChange={(e) => setVencimento(e.target.value)}
              className="h-9 text-xs font-mono"
            />
          </div>
        </div>
      </section>

      <div className="space-y-1.5">
        <Label htmlFor="cliente-obs" className="text-xs font-medium">
          Observações
        </Label>
        <Textarea
          id="cliente-obs"
          rows={3}
          value={observacoes}
          onChange={(e) => setObservacoes(e.target.value)}
          className="text-xs"
        />
      </div>

      <DialogFooter className="pt-2">
        <Button type="button" variant="outline" onClick={onFechar}>
          Cancelar
        </Button>
        <Button type="submit" disabled={salvar.isPending}>
          {salvar.isPending ? "Salvando..." : "Salvar cliente"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function Clientes() {
  const [busca, setBusca] = useState("");
  const [novo, setNovo] = useState(false);
  const [editando, setEditando] = useState<Cliente | null>(null);
  const { pode } = useSessao();

  const q = useQuery({
    queryKey: ["clientes"],
    queryFn: async () => {
      const { data, error } = await supabase.from("clientes").select("*").order("nome");
      if (error) throw error;
      return data;
    },
  });

  const todos = useMemo(() => q.data ?? [], [q.data]);
  const ativos = useMemo(() => todos.filter((c) => c.ativo).length, [todos]);
  const pjs = useMemo(() => todos.filter((c) => c.tipo_pessoa === "pj").length, [todos]);

  const termo = busca.trim().toLowerCase();
  const lista = useMemo(
    () =>
      todos.filter(
        (c) =>
          !termo ||
          c.nome.toLowerCase().includes(termo) ||
          (c.razao_social ?? "").toLowerCase().includes(termo) ||
          (soDigitos(termo).length > 0 && (c.cpf_cnpj ?? "").includes(soDigitos(termo))) ||
          (c.email ?? "").toLowerCase().includes(termo),
      ),
    [todos, termo],
  );

  return (
    <AppShell
      titulo="Clientes"
      descricao="Contratantes vinculados aos eventos e cobranças da organização"
      acoes={
        pode("cadastros.gerenciar") ? (
          <Dialog open={novo} onOpenChange={setNovo}>
            <DialogTrigger asChild>
              <Button
                size="sm"
                className="h-9 px-3.5 text-xs font-semibold gap-1.5 rounded-lg whitespace-nowrap shrink-0"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>Novo cliente</span>
              </Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-3xl">
              <DialogHeader>
                <DialogTitle className="font-display">Novo cliente</DialogTitle>
              </DialogHeader>
              <FormCliente onFechar={() => setNovo(false)} />
            </DialogContent>
          </Dialog>
        ) : null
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
            aria-label="Resumo de clientes"
            className="grid grid-cols-1 sm:grid-cols-3 rounded-xl border border-border bg-card overflow-hidden divide-y sm:divide-y-0 sm:divide-x divide-border/80"
          >
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Total de clientes</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {todos.length}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Base cadastrada</p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Clientes ativos</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {ativos}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Habilitados para eventos</p>
            </div>
            <div className="p-4 sm:p-5">
              <p className="text-xs font-medium text-muted-foreground">Pessoa jurídica</p>
              <p className="mt-2 font-display text-2xl font-bold tracking-tight text-foreground tabular-nums">
                {pjs}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                {todos.length - pjs} pessoa física
              </p>
            </div>
          </section>

          {/* Tabela / Lista */}
          <section className="rounded-xl border border-border bg-card overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
              <div className="flex items-baseline gap-2">
                <h2 className="font-display text-sm font-semibold text-foreground">
                  Base de contratantes
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {lista.length}
                  {lista.length !== todos.length ? ` de ${todos.length}` : ""}
                </span>
              </div>

              <div className="relative w-full sm:w-64">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  placeholder="Buscar por nome, documento ou e-mail"
                  aria-label="Buscar cliente"
                  value={busca}
                  onChange={(e) => setBusca(e.target.value)}
                  className="h-9 w-full pl-8 text-xs rounded-lg bg-background"
                />
              </div>
            </div>

            {lista.length === 0 ? (
              <div className="p-6 sm:p-8">
                <EmptyState
                  titulo={termo ? "Nenhum cliente encontrado" : "Nenhum cliente cadastrado"}
                  descricao={
                    termo
                      ? "Limpe o filtro de pesquisa para listar todos os clientes."
                      : "Cadastre o contratante para vincular aos eventos e emitir cobranças."
                  }
                />
              </div>
            ) : (
              <>
                {/* Mobile */}
                <ul className="sm:hidden divide-y divide-border/70">
                  {lista.map((c) => (
                    <li key={c.id} className="flex items-center justify-between gap-3 p-4">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-foreground">
                          {c.nome}
                          {!c.ativo ? (
                            <span className="ml-2 text-xs font-normal text-muted-foreground">
                              (inativo)
                            </span>
                          ) : null}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {[
                            c.cpf_cnpj ? formatarDocumento(c.cpf_cnpj, c.tipo_pessoa) : null,
                            c.email_financeiro ?? c.email,
                            c.cidade && c.uf ? `${c.cidade}/${c.uf}` : c.cidade,
                          ]
                            .filter(Boolean)
                            .join(" · ") || "Cadastro incompleto"}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!pode("cadastros.gerenciar")}
                        onClick={() => setEditando(c)}
                        aria-label={`Editar ${c.nome}`}
                        className="h-9 w-9 p-0 shrink-0"
                      >
                        <Pencil className="size-3.5" aria-hidden="true" />
                      </Button>
                    </li>
                  ))}
                </ul>

                {/* Desktop */}
                <div className="hidden sm:block overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-muted/30 text-muted-foreground">
                      <tr>
                        <th className="px-5 py-3 font-medium">Cliente</th>
                        <th className="px-3 py-3 font-medium">Documento</th>
                        <th className="px-3 py-3 font-medium">Contato</th>
                        <th className="px-3 py-3 font-medium">Localidade</th>
                        <th className="px-3 py-3 font-medium">Situação</th>
                        <th className="px-5 py-3 font-medium text-right">Ações</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {lista.map((c) => (
                        <tr key={c.id} className="hover:bg-muted/35 transition-colors">
                          <td className="px-5 py-3.5">
                            <p className="font-semibold text-foreground">{c.nome}</p>
                            {c.razao_social && c.razao_social !== c.nome ? (
                              <p className="text-[11px] text-muted-foreground truncate max-w-[220px]">
                                {c.razao_social}
                              </p>
                            ) : null}
                          </td>
                          <td className="px-3 py-3.5 font-mono text-[11px] text-muted-foreground whitespace-nowrap tabular-nums">
                            {c.cpf_cnpj ? formatarDocumento(c.cpf_cnpj, c.tipo_pessoa) : "—"}
                          </td>
                          <td className="px-3 py-3.5 text-muted-foreground truncate max-w-[200px]">
                            {c.email_financeiro ?? c.email ?? c.telefone ?? "—"}
                          </td>
                          <td className="px-3 py-3.5 text-muted-foreground whitespace-nowrap">
                            {c.cidade && c.uf ? `${c.cidade}/${c.uf}` : (c.cidade ?? "—")}
                          </td>
                          <td className="px-3 py-3.5 whitespace-nowrap">
                            <span
                              className={cn(
                                "text-xs font-medium",
                                c.ativo
                                  ? "text-emerald-700 dark:text-emerald-400"
                                  : "text-muted-foreground",
                              )}
                            >
                              {c.ativo ? "Ativo" : "Inativo"}
                            </span>
                          </td>
                          <td className="px-5 py-3.5 text-right whitespace-nowrap">
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!pode("cadastros.gerenciar")}
                              onClick={() => setEditando(c)}
                              aria-label={`Editar ${c.nome}`}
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
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle className="font-display">Editar cliente</DialogTitle>
          </DialogHeader>
          {editando ? <FormCliente cliente={editando} onFechar={() => setEditando(null)} /> : null}
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
