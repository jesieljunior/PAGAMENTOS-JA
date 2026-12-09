import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Building2,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Contact,
  CreditCard,
  ExternalLink,
  FileBarChart,
  FileText,
  FlaskConical,
  LifeBuoy,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  PiggyBank,
  Radio,
  Settings,
  Shield,
  UserCheck,
  Users,
  Wallet,
} from "lucide-react";
import { useState, type ComponentType, type ReactNode } from "react";

import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useSessao } from "@/hooks/use-sessao";
import { supabase } from "@/integrations/supabase/client";
import { ROTULO_PAPEL, type Capacidade } from "@/lib/dominio";
import { cn } from "@/lib/utils";

type CategoriaNav = "operacao" | "cadastros" | "financeiro" | "config" | "plataforma";

const ROTULO_CATEGORIA: Record<CategoriaNav, string> = {
  operacao: "Operação",
  cadastros: "Pessoas & Cadastros",
  financeiro: "Financeiro & Fiscal",
  config: "Sistema",
  plataforma: "Plataforma Já",
};

interface ItemNav {
  to: string;
  label: string;
  icone: ComponentType<{ className?: string }>;
  capacidade?: Capacidade;
  mobile?: boolean;
  categoria: CategoriaNav;
}

const NAV: ItemNav[] = [
  { to: "/painel", label: "Painel", icone: Building2, mobile: true, categoria: "operacao" },
  {
    to: "/eventos",
    label: "Eventos",
    icone: CalendarDays,
    capacidade: "eventos.gerenciar",
    mobile: true,
    categoria: "operacao",
  },
  {
    to: "/operacao",
    label: "Operação / Ponto",
    icone: Radio,
    capacidade: "operacao.supervisionar",
    mobile: true,
    categoria: "operacao",
  },
  {
    to: "/fechamento",
    label: "Fechamento",
    icone: ClipboardCheck,
    capacidade: "fechamento.aprovar",
    mobile: true,
    categoria: "operacao",
  },
  {
    to: "/clientes",
    label: "Clientes",
    icone: Contact,
    capacidade: "cadastros.gerenciar",
    categoria: "cadastros",
  },
  {
    to: "/freelancers",
    label: "Freelancers",
    icone: Users,
    capacidade: "cadastros.gerenciar",
    categoria: "cadastros",
  },
  {
    to: "/equipe",
    label: "Equipe e acessos",
    icone: UserCheck,
    capacidade: "configuracoes.gerenciar",
    categoria: "cadastros",
  },
  {
    to: "/saldo",
    label: "Saldo em conta",
    icone: PiggyBank,
    capacidade: "financeiro.gerenciar",
    categoria: "financeiro",
  },
  {
    to: "/financeiro",
    label: "Financeiro & Pix",
    icone: Wallet,
    capacidade: "financeiro.gerenciar",
    categoria: "financeiro",
  },
  {
    to: "/documentos-fiscais",
    label: "Documentos fiscais",
    icone: FileText,
    capacidade: "financeiro.gerenciar",
    categoria: "financeiro",
  },
  {
    to: "/plano",
    label: "Plano e faturas",
    icone: CreditCard,
    capacidade: "configuracoes.gerenciar",
    categoria: "financeiro",
  },
  {
    to: "/relatorios",
    label: "Relatórios & CSV",
    icone: FileBarChart,
    capacidade: "relatorios.ver",
    categoria: "financeiro",
  },
  {
    to: "/configuracoes",
    label: "Configurações",
    icone: Settings,
    capacidade: "configuracoes.gerenciar",
    categoria: "config",
  },
];

const NAV_PLATAFORMA: (ItemNav & { somenteMaster?: boolean })[] = [
  {
    to: "/suporte",
    label: "Suporte Já",
    icone: LifeBuoy,
    mobile: true,
    categoria: "plataforma",
  },
  {
    to: "/admin",
    label: "Admin Já",
    icone: Shield,
    somenteMaster: true,
    mobile: true,
    categoria: "plataforma",
  },
  {
    to: "/acessos-teste",
    label: "Acessos de teste",
    icone: FlaskConical,
    somenteMaster: true,
    categoria: "plataforma",
  },
];

function extrairIniciais(nome?: string | null): string {
  if (!nome || !nome.trim()) return "JÁ";
  const partes = nome.trim().split(/\s+/);
  if (partes.length === 1) return (partes[0]?.slice(0, 2) ?? "JÁ").toUpperCase();
  const primeiro = partes[0]?.[0] ?? "";
  const ultimo = partes[partes.length - 1]?.[0] ?? "";
  return (primeiro + ultimo).toUpperCase();
}

export function AppShell({
  titulo,
  descricao,
  acoes,
  children,
}: {
  titulo: string;
  descricao?: string;
  acoes?: ReactNode;
  children: ReactNode;
}) {
  const { sessao, pode, ehAdminMaster, ehEquipePlataforma, contexto } = useSessao();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [menuAberto, setMenuAberto] = useState(false);

  const [recolhido, setRecolhido] = useState(() => {
    if (typeof window !== "undefined") {
      return localStorage.getItem("ja_sidebar_recolhida") === "true";
    }
    return false;
  });

  function alternarRecolhido() {
    setRecolhido((prev) => {
      const novo = !prev;
      if (typeof window !== "undefined") {
        localStorage.setItem("ja_sidebar_recolhida", String(novo));
      }
      return novo;
    });
  }

  const temContextoPlataforma = contexto.hasPlatformContext || ehEquipePlataforma;

  const itens = [
    ...NAV.filter((i) => contexto.hasOrganizationContext && (!i.capacidade || pode(i.capacidade))),
    ...NAV_PLATAFORMA.filter((i) => (i.somenteMaster ? ehAdminMaster : temContextoPlataforma)),
  ];

  const itemAtivo = itens.find(
    (i) => pathname === i.to || (i.to !== "/painel" && pathname.startsWith(i.to)),
  );
  const categoriaAtual = itemAtivo?.categoria;

  const categoriasOrdem: CategoriaNav[] = [
    "operacao",
    "cadastros",
    "financeiro",
    "config",
    "plataforma",
  ];
  const itensPorCategoria = categoriasOrdem
    .map((cat) => ({
      categoria: cat,
      titulo: ROTULO_CATEGORIA[cat],
      itens: itens.filter((i) => i.categoria === cat),
    }))
    .filter((grupo) => grupo.itens.length > 0);

  const itensMobileFixos = itens.filter((i) => i.mobile).slice(0, 4);
  const nomeOrganizacao = temContextoPlataforma
    ? "Plataforma Já"
    : (sessao?.empresa?.nome ?? "Gestão de Equipes e Pagamentos");
  const papeisResumo = sessao?.papeis.map((p) => ROTULO_PAPEL[p]).join(" · ") || "Colaborador";

  async function sair() {
    await queryClient.cancelQueries();
    queryClient.clear();
    await supabase.auth.signOut();
    navigate({ to: "/auth", replace: true });
  }

  return (
    <TooltipProvider delayDuration={150}>
      <div
        className={cn(
          "min-h-screen bg-background text-foreground font-sans lg:grid",
          recolhido ? "lg:grid-cols-[4.5rem_1fr]" : "lg:grid-cols-[16.25rem_1fr]",
        )}
      >
        {/* Barra Lateral Desktop — Superfície Clara Institucional */}
        <aside
          className={cn(
            "hidden bg-sidebar text-sidebar-foreground lg:sticky lg:top-0 lg:flex lg:h-screen lg:flex-col border-r border-sidebar-border select-none",
            recolhido ? "w-[4.5rem]" : "w-[16.25rem]",
          )}
        >
          {/* Cabeçalho da Marca */}
          <div className="border-b border-sidebar-border px-4 flex flex-col justify-center h-16 shrink-0">
            {recolhido ? (
              <Link
                to={temContextoPlataforma ? (ehAdminMaster ? "/admin" : "/suporte") : "/painel"}
                className="mx-auto font-display text-xl font-extrabold tracking-tight text-foreground"
                title="Já"
              >
                Já
              </Link>
            ) : (
              <div className="flex items-baseline justify-between gap-2 min-w-0">
                <Link
                  to={temContextoPlataforma ? (ehAdminMaster ? "/admin" : "/suporte") : "/painel"}
                  className="font-display text-2xl font-extrabold tracking-tight text-foreground whitespace-nowrap shrink-0"
                >
                  Já
                </Link>
                <span className="truncate text-xs font-medium text-muted-foreground">
                  {nomeOrganizacao}
                </span>
              </div>
            )}
          </div>

          {/* Navegação por Módulos */}
          <nav
            aria-label="Navegação principal"
            className="flex-1 overflow-y-auto px-3 py-4 space-y-5"
          >
            {itensPorCategoria.map((grupo) => (
              <div key={grupo.categoria} className="space-y-1">
                {!recolhido ? (
                  <p className="px-2.5 pb-1 text-[11px] font-medium text-muted-foreground/80">
                    {grupo.titulo}
                  </p>
                ) : (
                  <div className="my-2 border-t border-sidebar-border mx-2" />
                )}

                <div className="space-y-0.5">
                  {grupo.itens.map((item) => {
                    const ativo =
                      pathname === item.to ||
                      (item.to !== "/painel" && pathname.startsWith(item.to));
                    const Icone = item.icone;

                    if (recolhido) {
                      return (
                        <Tooltip key={item.to}>
                          <TooltipTrigger asChild>
                            <Link
                              to={item.to}
                              aria-current={ativo ? "page" : undefined}
                              className={cn(
                                "flex size-10 items-center justify-center rounded-lg mx-auto transition-colors duration-150",
                                ativo
                                  ? "bg-sidebar-accent text-sidebar-accent-foreground"
                                  : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                              )}
                            >
                              <Icone className="size-[18px] shrink-0" aria-hidden="true" />
                              <span className="sr-only">{item.label}</span>
                            </Link>
                          </TooltipTrigger>
                          <TooltipContent side="right" className="font-medium">
                            {item.label}
                          </TooltipContent>
                        </Tooltip>
                      );
                    }

                    return (
                      <Link
                        key={item.to}
                        to={item.to}
                        aria-current={ativo ? "page" : undefined}
                        className={cn(
                          "flex items-center gap-2.5 rounded-lg px-2.5 h-9 text-[13px] transition-colors duration-150 whitespace-nowrap",
                          ativo
                            ? "bg-sidebar-accent text-sidebar-accent-foreground font-semibold"
                            : "text-muted-foreground font-medium hover:bg-muted/65 hover:text-foreground",
                        )}
                      >
                        <Icone
                          className={cn(
                            "size-4 shrink-0 transition-colors",
                            ativo ? "text-primary" : "text-muted-foreground/80",
                          )}
                          aria-hidden="true"
                        />
                        <span className="truncate">{item.label}</span>
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          {/* Rodapé da Sidebar */}
          <div className="border-t border-sidebar-border p-3 space-y-2 shrink-0">
            {!recolhido ? (
              <div className="flex items-center justify-between gap-2 px-1 py-0.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Avatar className="size-8 shrink-0 border border-border">
                    <AvatarFallback className="text-[11px] font-bold bg-foreground text-background">
                      {extrairIniciais(sessao?.usuario.nome)}
                    </AvatarFallback>
                  </Avatar>
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold text-foreground leading-tight">
                      {sessao?.usuario.nome}
                    </p>
                    <p className="truncate text-[11px] text-muted-foreground mt-0.5">
                      {papeisResumo}
                    </p>
                  </div>
                </div>

                <Button
                  size="icon"
                  variant="ghost"
                  className="size-8 text-muted-foreground hover:text-destructive hover:bg-destructive/10 shrink-0 cursor-pointer"
                  onClick={sair}
                  title="Encerrar sessão"
                  aria-label="Encerrar sessão"
                >
                  <LogOut className="size-4" />
                </Button>
              </div>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-10 mx-auto text-muted-foreground hover:text-destructive hover:bg-destructive/10 cursor-pointer"
                    onClick={sair}
                    aria-label="Encerrar sessão"
                  >
                    <LogOut className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">Encerrar sessão</TooltipContent>
              </Tooltip>
            )}

            <div className="flex items-center justify-between gap-2 pt-1 border-t border-sidebar-border/70">
              <Button
                size="sm"
                variant="ghost"
                className={cn(
                  "text-xs text-muted-foreground hover:bg-muted/70 hover:text-foreground cursor-pointer",
                  recolhido ? "w-full h-8 px-0 justify-center" : "h-8 justify-start px-2 gap-1.5",
                )}
                onClick={alternarRecolhido}
                title={recolhido ? "Expandir menu lateral" : "Recolher menu lateral"}
              >
                {recolhido ? (
                  <ChevronRight className="size-4" />
                ) : (
                  <>
                    <ChevronLeft className="size-3.5" />
                    <span>Recolher</span>
                  </>
                )}
              </Button>

              {!recolhido ? (
                <a
                  href="https://www.swali.com.br/"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 px-2 text-[11px] font-medium text-muted-foreground hover:text-primary transition-colors whitespace-nowrap"
                  title="Solução desenvolvida pela Swali"
                >
                  <span>Swali</span>
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              ) : null}
            </div>
          </div>
        </aside>

        {/* Área de Conteúdo Principal */}
        <div className="flex min-h-screen flex-col pb-24 lg:pb-0 min-w-0">
          <header className="sticky top-0 z-30 border-b border-border/80 bg-background/95 backdrop-blur-md safe-area-top">
            <div className="flex min-h-16 items-center justify-between gap-4 px-4 py-2.5 sm:px-6 lg:px-8">
              <div className="flex items-center gap-3 min-w-0">
                {/* Alternar sidebar no desktop */}
                <Button
                  variant="ghost"
                  size="icon"
                  className="hidden lg:inline-flex size-8 text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
                  onClick={alternarRecolhido}
                  title={recolhido ? "Expandir menu lateral" : "Recolher menu lateral"}
                  aria-label={recolhido ? "Expandir menu lateral" : "Recolher menu lateral"}
                >
                  {recolhido ? (
                    <PanelLeftOpen className="size-4" />
                  ) : (
                    <PanelLeftClose className="size-4" />
                  )}
                </Button>

                {/* Marca minimalista no mobile */}
                <Link
                  to={temContextoPlataforma ? (ehAdminMaster ? "/admin" : "/suporte") : "/painel"}
                  className="lg:hidden font-display text-xl font-extrabold tracking-tight text-foreground whitespace-nowrap shrink-0"
                >
                  Já
                </Link>

                <div className="min-w-0">
                  <div className="hidden sm:flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="truncate max-w-[180px]">{nomeOrganizacao}</span>
                    {categoriaAtual ? (
                      <>
                        <span aria-hidden="true">/</span>
                        <span className="whitespace-nowrap">
                          {ROTULO_CATEGORIA[categoriaAtual]}
                        </span>
                      </>
                    ) : null}
                  </div>
                  <div className="flex items-baseline gap-2.5 min-w-0">
                    <h1 className="truncate font-display text-base sm:text-lg font-bold tracking-tight text-foreground leading-tight">
                      {titulo}
                    </h1>
                    {descricao ? (
                      <p className="hidden xl:block truncate text-xs text-muted-foreground">
                        {descricao}
                      </p>
                    ) : null}
                  </div>
                </div>
              </div>

              {/* Ações e Conta */}
              <div className="flex items-center gap-2.5 shrink-0">
                {acoes}

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="flex items-center gap-2 px-1.5 h-9 rounded-lg hover:bg-muted/80 transition-colors cursor-pointer"
                    >
                      <Avatar className="size-7 border border-border">
                        <AvatarFallback className="text-[11px] font-bold bg-primary text-primary-foreground">
                          {extrairIniciais(sessao?.usuario.nome)}
                        </AvatarFallback>
                      </Avatar>
                      <span className="hidden md:inline-block max-w-[130px] truncate text-xs font-semibold text-foreground text-left">
                        {sessao?.usuario.nome}
                      </span>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    className="w-60 p-1.5 rounded-xl border border-border shadow-md"
                  >
                    <DropdownMenuLabel className="font-normal p-2.5">
                      <div className="flex flex-col space-y-1">
                        <p className="text-xs font-semibold leading-none text-foreground">
                          {sessao?.usuario.nome}
                        </p>
                        <p className="text-[11px] leading-none text-muted-foreground truncate">
                          {sessao?.usuario.email}
                        </p>
                        <p className="pt-1 text-[11px] text-muted-foreground">{papeisResumo}</p>
                      </div>
                    </DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    {contexto.hasOrganizationContext && pode("configuracoes.gerenciar") ? (
                      <DropdownMenuItem asChild>
                        <Link to="/configuracoes" className="cursor-pointer text-xs">
                          <Settings className="size-3.5 mr-2" /> Configurações da agência
                        </Link>
                      </DropdownMenuItem>
                    ) : null}
                    {contexto.hasOrganizationContext && pode("configuracoes.gerenciar") ? (
                      <DropdownMenuItem asChild>
                        <Link to="/plano" className="cursor-pointer text-xs">
                          <CreditCard className="size-3.5 mr-2" /> Plano e faturas
                        </Link>
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={sair}
                      className="cursor-pointer text-xs text-destructive focus:text-destructive focus:bg-destructive/10"
                    >
                      <LogOut className="size-3.5 mr-2" /> Encerrar sessão
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          </header>

          <main
            id="conteudo-principal"
            className="flex-1 w-full max-w-[1440px] mx-auto px-4 py-5 sm:px-6 sm:py-7 lg:px-8"
          >
            {children}
          </main>

          {/* Rodapé Desktop — Silencioso e Institucional */}
          <footer className="border-t border-border/70 py-4 px-6 lg:px-8 text-xs text-muted-foreground hidden lg:block">
            <div className="max-w-[1440px] mx-auto flex items-center justify-between gap-4">
              <div className="flex items-center gap-3 text-[11px]">
                <Link to="/privacidade" className="hover:text-foreground hover:underline">
                  Privacidade (LGPD)
                </Link>
                <span aria-hidden="true">·</span>
                <Link to="/termos" className="hover:text-foreground hover:underline">
                  Termos
                </Link>
                <span aria-hidden="true">·</span>
                <Link to="/reembolso" className="hover:text-foreground hover:underline">
                  Reembolso
                </Link>
                <span aria-hidden="true">·</span>
                <Link to="/solicitar-exclusao" className="hover:text-foreground hover:underline">
                  Portal do Titular
                </Link>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof window !== "undefined") {
                      window.dispatchEvent(new CustomEvent("ja:abrir_preferencias_cookies"));
                    }
                  }}
                  className="hover:text-foreground hover:underline cursor-pointer"
                >
                  Cookies
                </button>
              </div>
              <p className="text-[11px]">
                Já — Operado pela{" "}
                <a
                  href="https://www.swali.com.br/"
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-foreground hover:text-primary hover:underline transition-colors"
                >
                  Swali Tecnologia LTDA
                </a>{" "}
                · CNPJ 54.321.987/0001-20
              </p>
            </div>
          </footer>
        </div>

        {/* Barra de Navegação Inferior Mobile — Limpa e Tátil */}
        <nav
          aria-label="Navegação rápida mobile"
          className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-border bg-card/95 backdrop-blur-md lg:hidden safe-area-pb select-none"
        >
          {itensMobileFixos.map((item) => {
            const ativo =
              pathname === item.to || (item.to !== "/painel" && pathname.startsWith(item.to));
            const Icone = item.icone;
            return (
              <Link
                key={item.to}
                to={item.to}
                aria-current={ativo ? "page" : undefined}
                className={cn(
                  "flex min-h-[54px] flex-col items-center justify-center gap-1 py-1.5 text-[10px] transition-colors touch-manipulation",
                  ativo
                    ? "text-primary font-semibold"
                    : "text-muted-foreground font-medium hover:text-foreground",
                )}
              >
                <Icone className={cn("size-[19px]", ativo && "stroke-[2.25]")} aria-hidden="true" />
                <span className="truncate px-1 max-w-[64px] leading-none">{item.label}</span>
              </Link>
            );
          })}

          <Sheet open={menuAberto} onOpenChange={setMenuAberto}>
            <SheetTrigger asChild>
              <button
                type="button"
                className={cn(
                  "flex min-h-[54px] flex-col items-center justify-center gap-1 py-1.5 text-[10px] transition-colors touch-manipulation cursor-pointer",
                  menuAberto
                    ? "text-primary font-semibold"
                    : "text-muted-foreground font-medium hover:text-foreground",
                )}
              >
                <Menu className="size-[19px]" aria-hidden="true" />
                <span className="truncate px-1 leading-none">Mais</span>
              </button>
            </SheetTrigger>
            <SheetContent side="bottom" className="max-h-[85vh] rounded-t-2xl p-0 flex flex-col">
              <SheetHeader className="border-b border-border px-5 py-4 text-left">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <SheetTitle className="font-display text-lg font-extrabold tracking-tight text-foreground">
                      Já
                    </SheetTitle>
                    <p className="text-xs text-muted-foreground truncate mt-0.5">
                      {nomeOrganizacao}
                    </p>
                  </div>
                  <a
                    href="https://www.swali.com.br/"
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs font-medium text-primary hover:underline shrink-0"
                  >
                    Swali Tecnologia
                  </a>
                </div>
              </SheetHeader>

              <div className="flex-1 overflow-y-auto p-5 space-y-5">
                {itensPorCategoria.map((grupo) => (
                  <div key={grupo.categoria} className="space-y-2">
                    <p className="text-xs font-medium text-muted-foreground">{grupo.titulo}</p>
                    <div className="grid grid-cols-2 gap-2">
                      {grupo.itens.map((item) => {
                        const ativo =
                          pathname === item.to ||
                          (item.to !== "/painel" && pathname.startsWith(item.to));
                        const Icone = item.icone;
                        return (
                          <Link
                            key={item.to}
                            to={item.to}
                            onClick={() => setMenuAberto(false)}
                            className={cn(
                              "flex min-h-[44px] items-center gap-2.5 rounded-xl border px-3 py-2.5 text-xs transition-colors",
                              ativo
                                ? "border-primary/40 bg-sidebar-accent font-semibold text-primary"
                                : "border-border bg-card text-foreground hover:bg-muted/60",
                            )}
                          >
                            <Icone className="size-4 shrink-0" aria-hidden="true" />
                            <span className="truncate">{item.label}</span>
                          </Link>
                        );
                      })}
                    </div>
                  </div>
                ))}

                <div className="pt-4 border-t border-border flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <p className="font-semibold text-foreground truncate">{sessao?.usuario.nome}</p>
                    <p className="text-[11px] text-muted-foreground truncate">{papeisResumo}</p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-9 shrink-0 cursor-pointer"
                    onClick={() => {
                      setMenuAberto(false);
                      void sair();
                    }}
                  >
                    <LogOut className="size-3.5 mr-1.5" /> Sair
                  </Button>
                </div>
              </div>
            </SheetContent>
          </Sheet>
        </nav>
      </div>
    </TooltipProvider>
  );
}
