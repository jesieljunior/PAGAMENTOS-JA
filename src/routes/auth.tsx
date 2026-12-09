import { createFileRoute, Link, redirect, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Mail,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { JaMascotScene, type MascotGestureMode } from "@/components/ja-mascot-scene";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { supabase } from "@/integrations/supabase/client";
import { cadastrarOuRedefinirUsuario } from "@/lib/auth.functions";
import {
  carregarDadosAcesso,
  detectarFluxoRecuperacaoUrl,
  extrairErroAuthUrl,
  extrairTokenOuLink,
  RECOVERY_SESSION_FLAG,
  resolverDestinoAcesso,
} from "@/lib/auth-navigation";
import { formatarCnpjOuCpf, moeda } from "@/lib/dominio";
import { concluirCadastroComEmpresaEPlano } from "@/lib/onboarding.functions";
import { DIAS_TRIAL_PADRAO, PLANOS_CATALOGO } from "@/lib/planos-catalogo";
import { cn } from "@/lib/utils";

function estaEmRecuperacaoNoBrowser(): boolean {
  if (typeof window === "undefined") return false;
  return (
    detectarFluxoRecuperacaoUrl(window.location.search, window.location.hash) ||
    window.sessionStorage.getItem(RECOVERY_SESSION_FLAG) === "1"
  );
}

export const Route = createFileRoute("/auth")({
  ssr: false,
  beforeLoad: async () => {
    if (
      estaEmRecuperacaoNoBrowser() ||
      (typeof window !== "undefined" &&
        extrairErroAuthUrl(window.location.search, window.location.hash) !== null)
    ) {
      return;
    }

    try {
      const { data } = await supabase.auth.getUser();
      if (data?.user) {
        const dados = await carregarDadosAcesso(supabase, data.user.id);
        const destino = resolverDestinoAcesso(dados);
        if (destino !== "/auth") {
          throw redirect({ to: destino });
        }
      }
    } catch (e) {
      if (e && typeof e === "object" && "to" in e) throw e;
    }
  },
  head: () => ({
    meta: [
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { title: "Entrar no Já — Gestão de Equipes e Pagamentos" },
      {
        name: "description",
        content:
          "Acesse o Já para gerenciar operações, equipes, escalas, auditoria de presença em campo e liquidação financeira da sua organização.",
      },
      { property: "og:title", content: "Entrar no Já — Gestão de Equipes e Pagamentos" },
      {
        property: "og:description",
        content: "Acesso corporativo ao painel de gestão de equipes, presença e pagamentos.",
      },
    ],
  }),
  component: Auth,
});

type ModoAuth = "login" | "cadastro" | "recuperar" | "confirmar" | "redefinir";

function Auth() {
  const navigate = useNavigate();
  const cadastrarOuRedefinir = useServerFn(cadastrarOuRedefinirUsuario);
  const concluirOnboarding = useServerFn(concluirCadastroComEmpresaEPlano);
  const [modo, setModo] = useState<ModoAuth>(() =>
    estaEmRecuperacaoNoBrowser() ? "redefinir" : "login",
  );
  const [carregando, setCarregando] = useState(false);
  const [email, setEmail] = useState("");
  const [senha, setSenha] = useState("");
  const [mostrarSenha, setMostrarSenha] = useState(false);
  const [novaSenha, setNovaSenha] = useState("");
  const [confirmarNovaSenha, setConfirmarNovaSenha] = useState("");
  const [mostrarNovaSenha, setMostrarNovaSenha] = useState(false);
  const [validandoRecuperacao, setValidandoRecuperacao] = useState(() =>
    estaEmRecuperacaoNoBrowser(),
  );
  const [sessaoRecuperacaoPronta, setSessaoRecuperacaoPronta] = useState(false);
  const [nome, setNome] = useState("");
  const [nomeAgencia, setNomeAgencia] = useState("");
  const [cnpj, setCnpj] = useState("");
  const [planoCodigo, setPlanoCodigo] = useState("free");
  const [codigoAtivacao, setCodigoAtivacao] = useState("");
  const [recuperacaoEnviada, setRecuperacaoEnviada] = useState(false);
  const [concordaTermos, setConcordaTermos] = useState(false);
  const [mascotGesture, setMascotGesture] = useState<MascotGestureMode>("auto");
  const modoRecuperacaoRef = useRef<boolean>(estaEmRecuperacaoNoBrowser());

  const redirecionarParaDestino = useCallback(
    async (user: { id: string }) => {
      try {
        const dados = await carregarDadosAcesso(supabase, user.id);
        if (!dados.ativo) {
          toast.error("Conta desativada ou indisponível.");
          await supabase.auth.signOut();
          return;
        }
        const destino = resolverDestinoAcesso(dados);
        if (window.location.hash || window.location.search) {
          window.history.replaceState(null, "", window.location.pathname);
        }
        try {
          await (navigate as unknown as (opts: { to: string; replace?: boolean }) => Promise<void>)(
            { to: destino, replace: true },
          );
        } catch {
          window.location.href = destino;
        }
      } catch (err) {
        console.error("Falha ao resolver destino de acesso:", err);
        window.location.href = "/painel";
      }
    },
    [navigate],
  );

  const concluirOnboardingSePendente = useCallback(
    async (user: { id: string; user_metadata?: Record<string, unknown> }) => {
      const emailLimpo = email.trim().toLowerCase() || String(user.user_metadata?.["email"] || "");
      if (emailLimpo) {
        try {
          await supabase.from("usuarios").upsert({
            id: user.id,
            email: emailLimpo,
            nome: nome.trim() || String(user.user_metadata?.["nome"] || "Usuário"),
            ativo: true,
          });
        } catch {
          // segue
        }
      }

      const meta = (user.user_metadata || {}) as Record<string, string>;
      const ag = nomeAgencia.trim() || meta["nomeAgencia"];
      const doc = cnpj.replace(/\D+/g, "") || meta["cnpj"];
      const pl = planoCodigo || meta["planoCodigo"] || "free";

      if (ag && doc) {
        try {
          await concluirOnboarding({
            data: {
              nomeEmpresa: ag,
              cnpj: doc,
              planoCodigo: pl,
            },
          });
        } catch (e) {
          console.warn("Onboarding pós-confirmação executará no fluxo guiado:", e);
        }
      }
    },
    [cnpj, concluirOnboarding, email, nome, nomeAgencia, planoCodigo],
  );

  useEffect(() => {
    let ativo = true;

    const limparUrlAuth = () => {
      if (window.location.hash || window.location.search) {
        window.history.replaceState(null, "", window.location.pathname);
      }
    };

    const ativarModoRecuperacao = () => {
      modoRecuperacaoRef.current = true;
      window.sessionStorage.setItem(RECOVERY_SESSION_FLAG, "1");
      setModo("redefinir");
    };

    const encerrarModoRecuperacao = () => {
      modoRecuperacaoRef.current = false;
      window.sessionStorage.removeItem(RECOVERY_SESSION_FLAG);
      setValidandoRecuperacao(false);
      setSessaoRecuperacaoPronta(false);
    };

    const erroUrl = extrairErroAuthUrl(window.location.search, window.location.hash);
    if (erroUrl) {
      encerrarModoRecuperacao();
      limparUrlAuth();
      setModo("recuperar");
      const desc = (erroUrl.description || "").toLowerCase();
      if (erroUrl.code === "otp_expired" || desc.includes("expired") || desc.includes("invalid")) {
        toast.error(
          "O link de recuperação expirou ou já foi utilizado. Solicite um novo link abaixo.",
          { duration: 9000 },
        );
      } else {
        toast.error(erroUrl.description || "Não foi possível validar o link de acesso.", {
          duration: 9000,
        });
      }
    }

    const params = new URLSearchParams(window.location.search);
    const hash = window.location.hash.replace(/^#/, "");
    const hashParams = new URLSearchParams(hash);
    const ehRecuperacao =
      !erroUrl &&
      (detectarFluxoRecuperacaoUrl(window.location.search, window.location.hash) ||
        window.sessionStorage.getItem(RECOVERY_SESSION_FLAG) === "1");

    const code = params.get("code");
    const tokenHash = params.get("token_hash");
    const tokenType = params.get("type");
    const accessToken = hashParams.get("access_token");
    const refreshToken = hashParams.get("refresh_token");

    if (ehRecuperacao) {
      ativarModoRecuperacao();
      setValidandoRecuperacao(true);
    }

    async function processarCallbackUrl() {
      if (erroUrl) return;

      if (tokenHash && tokenType === "recovery") {
        const { data, error } = await supabase.auth.verifyOtp({
          token_hash: tokenHash,
          type: "recovery",
        });
        if (!ativo) return;
        limparUrlAuth();
        if (!error && data?.session) {
          setSessaoRecuperacaoPronta(true);
          setValidandoRecuperacao(false);
          toast.info("Link validado! Defina sua nova senha abaixo.");
          return;
        }
        encerrarModoRecuperacao();
        setModo("recuperar");
        toast.error(
          "Link de redefinição inválido ou expirado. Solicite um novo link de recuperação.",
          { duration: 9000 },
        );
        return;
      }

      if (code) {
        const { data, error } = await supabase.auth.exchangeCodeForSession(code);
        if (!ativo) return;
        limparUrlAuth();
        if (!error && data?.user) {
          if (modoRecuperacaoRef.current) {
            setSessaoRecuperacaoPronta(true);
            setValidandoRecuperacao(false);
            toast.info("Link validado! Defina sua nova senha abaixo.");
            return;
          }
          await concluirOnboardingSePendente(data.user);
          toast.success("Conta ativada e autenticada com sucesso!");
          void redirecionarParaDestino(data.user);
          return;
        }
        if (modoRecuperacaoRef.current) {
          encerrarModoRecuperacao();
          setModo("recuperar");
          toast.error(
            "O link de recuperação expirou ou foi aberto em outro navegador. Solicite um novo link.",
            { duration: 9000 },
          );
          return;
        }
      }

      if (accessToken && refreshToken) {
        const { data, error } = await supabase.auth.setSession({
          access_token: accessToken,
          refresh_token: refreshToken,
        });
        if (!ativo) return;
        limparUrlAuth();
        if (!error && data?.user) {
          if (modoRecuperacaoRef.current) {
            setSessaoRecuperacaoPronta(true);
            setValidandoRecuperacao(false);
            toast.info("Link validado! Defina sua nova senha abaixo.");
            return;
          }
          await concluirOnboardingSePendente(data.user);
          toast.success("Conta ativada e autenticada com sucesso!");
          void redirecionarParaDestino(data.user);
          return;
        }
        if (modoRecuperacaoRef.current) {
          encerrarModoRecuperacao();
          setModo("recuperar");
          toast.error("O link de recuperação expirou. Solicite um novo link abaixo.", {
            duration: 9000,
          });
          return;
        }
      }

      const { data: sess } = await supabase.auth.getSession();
      if (!ativo) return;

      if (modoRecuperacaoRef.current) {
        if (sess.session?.user) {
          limparUrlAuth();
          setSessaoRecuperacaoPronta(true);
          setValidandoRecuperacao(false);
        } else {
          setValidandoRecuperacao(false);
        }
        return;
      }

      if (sess.session?.user) {
        await redirecionarParaDestino(sess.session.user);
      }
    }

    const { data: authListener } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!ativo) return;

      if (event === "PASSWORD_RECOVERY") {
        ativarModoRecuperacao();
        limparUrlAuth();
        setSessaoRecuperacaoPronta(true);
        setValidandoRecuperacao(false);
        return;
      }

      if (session?.user && (event === "SIGNED_IN" || event === "USER_UPDATED")) {
        if (modoRecuperacaoRef.current) {
          setSessaoRecuperacaoPronta(true);
          setValidandoRecuperacao(false);
          return;
        }
        toast.success("Autenticado com sucesso!");
        await redirecionarParaDestino(session.user);
      }
    });

    void processarCallbackUrl();

    return () => {
      ativo = false;
      authListener.subscription.unsubscribe();
    };
  }, [concluirOnboardingSePendente, redirecionarParaDestino]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setCarregando(true);
    const emailLimpo = email.trim().toLowerCase();
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: emailLimpo,
        password: senha,
      });

      if (error) {
        setCarregando(false);
        const msg = (error.message || "").toLowerCase();
        if (msg.includes("invalid login") || msg.includes("invalid_credentials")) {
          toast.error(
            "E-mail ou senha incorretos. Se acabou de se cadastrar, confirme sua conta antes do primeiro acesso.",
            {
              action: {
                label: "Ativar conta",
                onClick: () => setModo("confirmar"),
              },
              duration: 9000,
            },
          );
        } else if (msg.includes("email not confirmed") || msg.includes("não confirmado")) {
          toast.info(
            "E-mail ainda não confirmado. Digite o código de 6 dígitos ou cole o link recebido para ativar.",
          );
          setModo("confirmar");
        } else {
          toast.error(error.message);
        }
        return;
      }

      if (data?.user) {
        setMascotGesture("thumbsUp");
        toast.success("Login realizado com sucesso!");
        await redirecionarParaDestino(data.user);
      }
    } catch (err) {
      setCarregando(false);
      toast.error(err instanceof Error ? err.message : "Erro ao efetuar login.");
    }
  }

  async function handleReenviarConfirmacao() {
    const emailLimpo = email.trim().toLowerCase();
    if (!emailLimpo) {
      toast.error("Informe seu e-mail para reenviar a confirmação.");
      return;
    }
    setCarregando(true);
    try {
      const redirectUrl =
        typeof window !== "undefined" ? `${window.location.origin}/auth` : undefined;
      const { error } = await supabase.auth.resend({
        type: "signup",
        email: emailLimpo,
        ...(redirectUrl ? { options: { emailRedirectTo: redirectUrl } } : {}),
      });
      setCarregando(false);
      if (error) {
        toast.error(error.message || "Erro ao reenviar confirmação.");
      } else {
        toast.success("E-mail de confirmação reenviado! Verifique sua caixa de entrada.");
      }
    } catch {
      setCarregando(false);
      toast.error("Falha ao reenviar e-mail de confirmação.");
    }
  }

  async function handleAtivarConta(e: React.FormEvent) {
    e.preventDefault();
    const emailLimpo = email.trim().toLowerCase();
    if (!emailLimpo) {
      toast.error("Informe seu e-mail cadastrado.");
      return;
    }
    const tokenOuLink = codigoAtivacao.trim();
    if (!tokenOuLink) {
      toast.error("Informe o código de 6 dígitos ou cole o link de ativação.");
      return;
    }

    setCarregando(true);
    try {
      const parsed = extrairTokenOuLink(tokenOuLink);

      if (parsed.tipo === "tokens_hash" && parsed.accessToken && parsed.refreshToken) {
        const { data, error } = await supabase.auth.setSession({
          access_token: parsed.accessToken,
          refresh_token: parsed.refreshToken,
        });
        if (error) throw error;
        if (data.user) {
          await concluirOnboardingSePendente(data.user);
          toast.success("Conta ativada com sucesso!");
          await redirecionarParaDestino(data.user);
          return;
        }
      }

      if (parsed.tipo === "code_param" && parsed.code) {
        const { data, error } = await supabase.auth.exchangeCodeForSession(parsed.code);
        if (error) throw error;
        if (data?.user) {
          await concluirOnboardingSePendente(data.user);
          toast.success("Conta ativada com sucesso!");
          await redirecionarParaDestino(data.user);
          return;
        }
      }

      if (parsed.tipo === "token_hash_param" && parsed.tokenHash) {
        let res = await supabase.auth.verifyOtp({
          token_hash: parsed.tokenHash,
          type: (parsed.tokenType as "signup" | "email") || "signup",
        });
        if (res.error && parsed.tokenType !== "email") {
          res = await supabase.auth.verifyOtp({
            token_hash: parsed.tokenHash,
            type: "email",
          });
        }
        if (res.error) throw res.error;
        if (res.data?.user) {
          await concluirOnboardingSePendente(res.data.user);
          toast.success("Conta confirmada com sucesso! Bem-vindo ao Já.");
          await redirecionarParaDestino(res.data.user);
          return;
        }
      }

      const tokenEfetivo = parsed.token || tokenOuLink;

      let res = await supabase.auth.verifyOtp({
        email: emailLimpo,
        token: tokenEfetivo,
        type: "signup",
      });

      if (res.error) {
        res = await supabase.auth.verifyOtp({
          email: emailLimpo,
          token: tokenEfetivo,
          type: "email",
        });
      }

      if (res.error) {
        res = await supabase.auth.verifyOtp({
          token_hash: tokenEfetivo,
          type: "signup",
        });
      }
      if (res.error) {
        res = await supabase.auth.verifyOtp({
          token_hash: tokenEfetivo,
          type: "email",
        });
      }

      if (res.error) {
        throw new Error(res.error.message);
      }

      setCarregando(false);
      if (res.data?.user) {
        await concluirOnboardingSePendente(res.data.user);
        toast.success("Conta confirmada com sucesso! Bem-vindo ao Já.");
        await redirecionarParaDestino(res.data.user);
      } else {
        toast.success("E-mail confirmado com sucesso! Faça login para continuar.");
        setModo("login");
      }
    } catch (err) {
      setCarregando(false);
      toast.error(
        err instanceof Error ? err.message : "Código ou link de confirmação inválido ou expirado.",
      );
    }
  }

  async function handleCadastro(e: React.FormEvent) {
    e.preventDefault();
    const emailLimpo = email.trim().toLowerCase();
    if (!nome.trim()) {
      toast.error("Por favor, informe seu nome.");
      return;
    }
    if (!nomeAgencia.trim()) {
      toast.error("Por favor, informe o nome da sua agência ou empresa.");
      return;
    }
    const docLimpo = cnpj.replace(/\D+/g, "");
    if (docLimpo.length < 11) {
      toast.error("Por favor, informe um CNPJ (14 dígitos) ou CPF (11 dígitos) válido.");
      return;
    }
    if (senha.length < 6) {
      toast.error("A senha deve ter no mínimo 6 caracteres.");
      return;
    }
    if (!concordaTermos) {
      toast.error(
        "Para prosseguir, você deve declarar que leu e concorda com os Termos de Uso e com a Política de Privacidade (LGPD).",
      );
      return;
    }

    setCarregando(true);
    try {
      let cadastroCriadoPorAdmin = false;

      try {
        const res = await cadastrarOuRedefinir({
          data: {
            email: emailLimpo,
            password: senha,
            nome: nome.trim(),
          },
        });
        if (res.sucesso && !res.isClientFlow) {
          cadastroCriadoPorAdmin = true;
        }
      } catch {
        // segue fluxo cliente
      }

      let signUpSession: { user?: unknown } | null = null;
      let signUpUser: { id: string } | null = null;

      if (!cadastroCriadoPorAdmin) {
        const redirectUrl =
          typeof window !== "undefined" ? `${window.location.origin}/auth` : undefined;

        const { data: signUpData, error: signUpError } = await supabase.auth.signUp({
          email: emailLimpo,
          password: senha,
          options: {
            ...(redirectUrl ? { emailRedirectTo: redirectUrl } : {}),
            data: {
              nome: nome.trim(),
              nomeAgencia: nomeAgencia.trim(),
              cnpj: docLimpo,
              planoCodigo,
            },
          },
        });

        if (signUpError) {
          setCarregando(false);
          const msg = signUpError.message?.toLowerCase() || "";
          if (msg.includes("already registered") || msg.includes("já cadastrado")) {
            toast.error("Este e-mail já possui cadastro. Faça login para continuar.");
            setModo("login");
            return;
          }
          if (msg.includes("weak") || msg.includes("pwned") || msg.includes("easy to guess")) {
            toast.error(
              "A senha informada é muito simples. Por favor, utilize uma senha mais forte.",
            );
            return;
          }
          toast.error(signUpError.message || "Falha ao criar conta.");
          return;
        }

        if (
          signUpData?.user &&
          Array.isArray(signUpData.user.identities) &&
          signUpData.user.identities.length === 0
        ) {
          setCarregando(false);
          toast.error("Este e-mail já está cadastrado. Faça login com sua senha.");
          setModo("login");
          return;
        }

        signUpSession = signUpData?.session ?? null;
        signUpUser = signUpData?.user ?? null;
      }

      if (signUpSession || cadastroCriadoPorAdmin) {
        let userAtivo = signUpUser;
        if (!signUpSession) {
          const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
            email: emailLimpo,
            password: senha,
          });
          if (authError) {
            setCarregando(false);
            toast.info("Conta cadastrada! Faça login com sua senha.");
            setModo("login");
            return;
          }
          userAtivo = authData.user;
        }

        if (userAtivo) {
          try {
            await supabase.from("usuarios").upsert({
              id: userAtivo.id,
              email: emailLimpo,
              nome: nome.trim(),
              ativo: true,
            });
          } catch (errUpsert) {
            console.warn("Falha no upsert preliminar de usuario:", errUpsert);
          }

          try {
            await concluirOnboarding({
              data: {
                nomeEmpresa: nomeAgencia.trim(),
                cnpj: docLimpo,
                planoCodigo,
              },
            });
          } catch (onboardingErr) {
            console.warn("Falha no onboarding imediato:", onboardingErr);
          }

          setCarregando(false);
          setMascotGesture("thumbsUp");
          toast.success(
            planoCodigo === "free"
              ? `Conta e agência criadas! Você tem ${DIAS_TRIAL_PADRAO} dias de teste gratuito liberados.`
              : "Conta e agência criadas com sucesso! Bem-vindo ao Já.",
          );
          await redirecionarParaDestino(userAtivo);
          return;
        }
      }

      setCarregando(false);
      setModo("confirmar");
      toast.info(
        "Conta cadastrada com sucesso! Verifique a mensagem enviada para o seu e-mail para ativar seu acesso (ou digite o código/link abaixo).",
        { duration: 10000 },
      );
    } catch (err) {
      setCarregando(false);
      toast.error(err instanceof Error ? err.message : "Erro inesperado ao cadastrar.");
    }
  }

  async function handleRecuperarSenha(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) {
      toast.error("Por favor, digite seu e-mail.");
      return;
    }

    setCarregando(true);
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: `${window.location.origin}/auth?modo=redefinir`,
      });

      setCarregando(false);
      if (error) {
        toast.error(error.message || "Erro ao solicitar recuperação de senha.");
        return;
      }

      setRecuperacaoEnviada(true);
      setMascotGesture("thumbsUp");
      toast.success("E-mail de recuperação enviado! Verifique sua caixa de entrada.");
    } catch {
      setCarregando(false);
      toast.error("Erro inesperado ao solicitar recuperação.");
    }
  }

  async function handleRedefinirSenha(e: React.FormEvent) {
    e.preventDefault();

    if (novaSenha.length < 6) {
      toast.error("A nova senha deve ter no mínimo 6 caracteres.");
      return;
    }

    if (novaSenha !== confirmarNovaSenha) {
      toast.error("A confirmação da senha não confere.");
      return;
    }

    setCarregando(true);
    try {
      const { data: sessaoAtual } = await supabase.auth.getSession();
      if (!sessaoAtual.session?.user) {
        setCarregando(false);
        modoRecuperacaoRef.current = false;
        window.sessionStorage.removeItem(RECOVERY_SESSION_FLAG);
        setModo("recuperar");
        toast.error("Sua sessão de recuperação expirou. Solicite um novo link abaixo.");
        return;
      }

      const { data, error } = await supabase.auth.updateUser({
        password: novaSenha,
      });

      if (error) {
        setCarregando(false);
        const msg = (error.message || "").toLowerCase();
        if (msg.includes("different from the old password") || msg.includes("same_password")) {
          toast.error("A nova senha precisa ser diferente da senha anterior.");
        } else if (msg.includes("weak") || msg.includes("pwned") || msg.includes("easy to guess")) {
          toast.error("A senha informada é muito simples. Escolha uma senha mais forte.");
        } else {
          toast.error(error.message || "Não foi possível atualizar sua senha.");
        }
        return;
      }

      modoRecuperacaoRef.current = false;
      window.sessionStorage.removeItem(RECOVERY_SESSION_FLAG);
      setNovaSenha("");
      setConfirmarNovaSenha("");
      setSessaoRecuperacaoPronta(false);
      setCarregando(false);
      setMascotGesture("thumbsUp");
      toast.success("Senha atualizada com sucesso! Entrando na plataforma...");

      if (data?.user) {
        await redirecionarParaDestino(data.user);
      } else {
        setModo("login");
      }
    } catch (err) {
      setCarregando(false);
      toast.error(err instanceof Error ? err.message : "Erro inesperado ao atualizar senha.");
    }
  }

  async function handleCancelarRecuperacao(proximoModo: ModoAuth = "login") {
    modoRecuperacaoRef.current = false;
    window.sessionStorage.removeItem(RECOVERY_SESSION_FLAG);
    setNovaSenha("");
    setConfirmarNovaSenha("");
    setSessaoRecuperacaoPronta(false);
    setValidandoRecuperacao(false);
    try {
      await supabase.auth.signOut();
    } catch {
      // segue
    }
    setModo(proximoModo);
  }

  function alternarModo(proximoModo: ModoAuth) {
    if (modo === "redefinir" && proximoModo !== "redefinir") {
      void handleCancelarRecuperacao(proximoModo);
      return;
    }
    setModo(proximoModo);
  }

  const handleToggleMascotGesture = () => {
    setMascotGesture((prev) => (prev === "thumbsUp" ? "wave" : "thumbsUp"));
  };

  return (
    <div className="min-h-dvh bg-[#F7F8FA] text-[#0B1221] font-sans flex flex-col justify-between selection:bg-blue-100 selection:text-blue-950">
      <div>
        {/* Top Bar — Exact 3-Zone Institutional Contract matching Landing Page */}
        <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-[#F7F8FA]/95">
          <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-8 px-5 sm:px-6 lg:px-10">
            {/* Zone 1: Brand wordmark */}
            <Link
              to="/"
              className="font-display text-2xl font-extrabold tracking-tight text-[#0B1221] whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700 rounded-sm"
            >
              Já
            </Link>

            {/* Zone 2: Clean single-line mode links (Desktop) */}
            <nav
              aria-label="Modos de acesso"
              className="hidden md:flex items-center gap-8 text-sm font-medium text-slate-600"
            >
              <button
                type="button"
                onClick={() => alternarModo("login")}
                className={cn(
                  "transition-colors whitespace-nowrap shrink-0 cursor-pointer",
                  modo === "login" ? "font-semibold text-[#0B1221]" : "hover:text-[#0B1221]",
                )}
              >
                Entrar
              </button>
              <button
                type="button"
                onClick={() => alternarModo("cadastro")}
                className={cn(
                  "transition-colors whitespace-nowrap shrink-0 cursor-pointer",
                  modo === "cadastro" ? "font-semibold text-[#0B1221]" : "hover:text-[#0B1221]",
                )}
              >
                Criar conta
              </button>
              <button
                type="button"
                onClick={() => alternarModo("confirmar")}
                className={cn(
                  "transition-colors whitespace-nowrap shrink-0 cursor-pointer",
                  modo === "confirmar" ? "font-semibold text-[#0B1221]" : "hover:text-[#0B1221]",
                )}
              >
                Ativar conta
              </button>
              <a
                href="https://www.swali.com.br/"
                target="_blank"
                rel="noreferrer"
                className="hover:text-[#0B1221] transition-colors whitespace-nowrap shrink-0"
              >
                Swali
              </a>
            </nav>

            {/* Zone 3: Single back action */}
            <div className="shrink-0">
              <Link
                to="/"
                className="inline-flex h-10 items-center justify-center gap-1.5 rounded-lg border border-slate-200/90 bg-white px-4 text-sm font-medium text-[#0B1221] transition-colors duration-150 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700 whitespace-nowrap shrink-0"
              >
                <ArrowLeft className="size-4 text-slate-500" aria-hidden="true" />
                <span>Início</span>
              </Link>
            </div>
          </div>
        </header>

        {/* Hero Split — Exact Same 6+6 Institutional Grid as Landing Page (Form Left, Mascot Right) */}
        <main
          id="conteudo-principal"
          className="mx-auto max-w-7xl px-5 pt-6 pb-14 sm:px-6 lg:px-10 lg:pt-14 lg:pb-20"
        >
          <div className="grid items-start gap-8 lg:grid-cols-12 lg:items-center lg:gap-14">
            {/* LEFT COLUMN: Clean Box-Free Editorial Auth Form (matches Landing Left Column) */}
            <section
              className={cn(
                "order-2 lg:order-1 flex flex-col justify-center lg:col-span-6",
                modo === "cadastro" ? "max-w-xl" : "max-w-[460px]",
                "w-full mx-auto lg:mx-0",
              )}
            >
              {/* Unboxed Institutional Kicker (identical to Landing Page) */}
              <div className="flex items-center gap-2.5 text-xs font-medium tracking-wide text-slate-500">
                <span className="font-semibold text-[#1D4ED8]">Swali Tecnologia</span>
                <span aria-hidden="true">·</span>
                <span>Acesso Corporativo</span>
              </div>

              {/* Mobile-only clean segmented switch between Entrar / Criar conta */}
              {(modo === "login" || modo === "cadastro") && (
                <div
                  role="tablist"
                  aria-label="Alternar entre login e cadastro"
                  className="mt-5 grid grid-cols-2 gap-1 rounded-2xl bg-slate-200/70 p-1 md:hidden"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={modo === "login"}
                    onClick={() => setModo("login")}
                    className={cn(
                      "min-h-[44px] rounded-xl text-sm font-semibold transition-all duration-150 whitespace-nowrap cursor-pointer",
                      modo === "login" ? "bg-white text-[#0B1221] shadow-xs" : "text-slate-600",
                    )}
                  >
                    Entrar
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={modo === "cadastro"}
                    onClick={() => setModo("cadastro")}
                    className={cn(
                      "min-h-[44px] rounded-xl text-sm font-semibold transition-all duration-150 whitespace-nowrap cursor-pointer",
                      modo === "cadastro" ? "bg-white text-[#0B1221] shadow-xs" : "text-slate-600",
                    )}
                  >
                    Criar conta
                  </button>
                </div>
              )}

              {/* 1. LOGIN */}
              {modo === "login" && (
                <div className="mt-5 lg:mt-6">
                  <h1 className="font-display text-[clamp(1.85rem,3.4vw,2.75rem)] font-bold leading-[1.1] tracking-[-0.03em] text-[#0B1221] text-balance">
                    Acesse sua operação em segundos.
                  </h1>
                  <p className="mt-3 text-sm sm:text-base leading-relaxed text-slate-600">
                    Entre com seu e-mail corporativo e senha para acompanhar escalas, presença e
                    pagamentos.
                  </p>

                  <form onSubmit={handleLogin} className="mt-7 space-y-4">
                    <div className="space-y-1.5">
                      <Label
                        htmlFor="email"
                        className="text-xs sm:text-sm font-medium text-slate-700"
                      >
                        E-mail corporativo
                      </Label>
                      <Input
                        id="email"
                        type="email"
                        required
                        autoComplete="email"
                        placeholder="seu.email@empresa.com.br"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        className="h-12 rounded-xl border-slate-200/90 bg-white text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)] focus-visible:border-[#1D4ED8] focus-visible:ring-[#1D4ED8]/20"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label
                          htmlFor="senha"
                          className="text-xs sm:text-sm font-medium text-slate-700"
                        >
                          Senha
                        </Label>
                        <button
                          type="button"
                          onClick={() => {
                            setRecuperacaoEnviada(false);
                            setModo("recuperar");
                          }}
                          className="text-xs font-semibold text-[#1D4ED8] hover:text-[#1E40AF] hover:underline cursor-pointer"
                        >
                          Esqueci minha senha
                        </button>
                      </div>
                      <div className="relative">
                        <Input
                          id="senha"
                          type={mostrarSenha ? "text" : "password"}
                          required
                          autoComplete="current-password"
                          placeholder="Digite sua senha"
                          value={senha}
                          onChange={(e) => setSenha(e.target.value)}
                          className="h-12 rounded-xl border-slate-200/90 bg-white pr-12 text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)] focus-visible:border-[#1D4ED8] focus-visible:ring-[#1D4ED8]/20"
                        />
                        <button
                          type="button"
                          onClick={() => setMostrarSenha((prev) => !prev)}
                          aria-label={mostrarSenha ? "Ocultar senha" : "Mostrar senha"}
                          className="absolute right-1 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 transition-colors cursor-pointer"
                        >
                          {mostrarSenha ? (
                            <EyeOff className="size-4" aria-hidden="true" />
                          ) : (
                            <Eye className="size-4" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>

                    <Button
                      type="submit"
                      size="lg"
                      disabled={carregando}
                      className="mt-2 h-12 w-full rounded-xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-semibold text-sm sm:text-[15px] shadow-xs active:scale-[0.99] transition-all cursor-pointer"
                    >
                      {carregando ? (
                        <span className="inline-flex items-center gap-2">
                          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                          <span>Entrando...</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-2">
                          <span>Entrar na plataforma</span>
                          <ArrowRight className="size-4" aria-hidden="true" />
                        </span>
                      )}
                    </Button>
                  </form>

                  <div className="mt-6 border-t border-slate-200/80 pt-5 space-y-2.5">
                    <p className="text-sm text-slate-600">
                      Ainda não tem conta?{" "}
                      <button
                        type="button"
                        onClick={() => setModo("cadastro")}
                        className="font-semibold text-[#1D4ED8] hover:text-[#1E40AF] hover:underline cursor-pointer"
                      >
                        Criar conta corporativa
                      </button>
                    </p>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                      <button
                        type="button"
                        onClick={() => setModo("confirmar")}
                        className="hover:text-[#0B1221] hover:underline cursor-pointer"
                      >
                        Ativar conta com código
                      </button>
                      <span aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={handleReenviarConfirmacao}
                        disabled={carregando}
                        className="hover:text-[#0B1221] hover:underline cursor-pointer"
                      >
                        Reenviar confirmação
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* 2. CRIAR CONTA */}
              {modo === "cadastro" && (
                <div className="mt-5 lg:mt-6">
                  <h1 className="font-display text-[clamp(1.75rem,3vw,2.45rem)] font-bold leading-[1.12] tracking-[-0.03em] text-[#0B1221] text-balance">
                    Crie a conta da sua organização.
                  </h1>
                  <p className="mt-2.5 text-sm sm:text-base leading-relaxed text-slate-600">
                    Comece agora com{" "}
                    <strong className="font-semibold text-[#0B1221]">
                      {DIAS_TRIAL_PADRAO} dias gratuitos
                    </strong>{" "}
                    para validar toda a operação.
                  </p>

                  <form onSubmit={handleCadastro} className="mt-6 space-y-4">
                    <div className="grid gap-3.5 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label
                          htmlFor="nome"
                          className="text-xs sm:text-sm font-medium text-slate-700"
                        >
                          Nome completo <span className="text-red-500">*</span>
                        </Label>
                        <Input
                          id="nome"
                          type="text"
                          required
                          placeholder="Ex: Carlos Eduardo"
                          value={nome}
                          onChange={(e) => setNome(e.target.value)}
                          className="h-12 rounded-xl border-slate-200/90 bg-white text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)]"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label
                          htmlFor="nomeAgencia"
                          className="text-xs sm:text-sm font-medium text-slate-700"
                        >
                          Empresa ou operação <span className="text-red-500">*</span>
                        </Label>
                        <Input
                          id="nomeAgencia"
                          type="text"
                          required
                          placeholder="Ex: Prime Operações"
                          value={nomeAgencia}
                          onChange={(e) => setNomeAgencia(e.target.value)}
                          className="h-12 rounded-xl border-slate-200/90 bg-white text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)]"
                        />
                      </div>
                    </div>

                    <div className="grid gap-3.5 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label
                          htmlFor="cnpj"
                          className="text-xs sm:text-sm font-medium text-slate-700"
                        >
                          CNPJ ou CPF <span className="text-red-500">*</span>
                        </Label>
                        <Input
                          id="cnpj"
                          type="text"
                          required
                          placeholder="00.000.000/0000-00"
                          value={cnpj}
                          onChange={(e) => setCnpj(formatarCnpjOuCpf(e.target.value))}
                          className="h-12 rounded-xl border-slate-200/90 bg-white text-base sm:text-sm font-mono tabular-nums shadow-[0_1px_2px_rgba(11,18,33,0.03)]"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label
                          htmlFor="email-cad"
                          className="text-xs sm:text-sm font-medium text-slate-700"
                        >
                          E-mail corporativo <span className="text-red-500">*</span>
                        </Label>
                        <Input
                          id="email-cad"
                          type="email"
                          required
                          autoComplete="email"
                          placeholder="seu.email@empresa.com.br"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          className="h-12 rounded-xl border-slate-200/90 bg-white text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)]"
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <Label
                        htmlFor="senha-cad"
                        className="text-xs sm:text-sm font-medium text-slate-700"
                      >
                        Senha (mínimo 6 caracteres) <span className="text-red-500">*</span>
                      </Label>
                      <div className="relative">
                        <Input
                          id="senha-cad"
                          type={mostrarSenha ? "text" : "password"}
                          required
                          minLength={6}
                          autoComplete="new-password"
                          placeholder="Crie uma senha segura"
                          value={senha}
                          onChange={(e) => setSenha(e.target.value)}
                          className="h-12 rounded-xl border-slate-200/90 bg-white pr-12 text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)]"
                        />
                        <button
                          type="button"
                          onClick={() => setMostrarSenha((prev) => !prev)}
                          aria-label={mostrarSenha ? "Ocultar senha" : "Mostrar senha"}
                          className="absolute right-1 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 transition-colors cursor-pointer"
                        >
                          {mostrarSenha ? (
                            <EyeOff className="size-4" aria-hidden="true" />
                          ) : (
                            <Eye className="size-4" aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Escolha do Plano */}
                    <div className="pt-1 space-y-2.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <Label className="text-xs sm:text-sm font-medium text-slate-700">
                          Plano inicial
                        </Label>
                        <span className="font-medium text-emerald-700">
                          {DIAS_TRIAL_PADRAO} dias grátis no teste
                        </span>
                      </div>

                      <div className="grid gap-2.5 sm:grid-cols-2">
                        {PLANOS_CATALOGO.map((p) => {
                          const ehSel = planoCodigo === p.codigo;
                          const ehTrial = p.codigo === "free";
                          return (
                            <button
                              key={p.codigo}
                              type="button"
                              onClick={() => setPlanoCodigo(p.codigo)}
                              className={cn(
                                "rounded-xl border p-3.5 text-left cursor-pointer transition-all outline-none focus-visible:ring-2 focus-visible:ring-[#1D4ED8]",
                                ehSel
                                  ? "border-[#1D4ED8] bg-white ring-1 ring-[#1D4ED8]"
                                  : "border-slate-200/90 bg-white/80 hover:border-slate-300",
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-display font-bold text-xs sm:text-sm text-[#0B1221]">
                                  {p.nome}
                                  {p.badge && (
                                    <span className="ml-1.5 font-sans text-[11px] font-medium text-[#1D4ED8]">
                                      · {p.badge}
                                    </span>
                                  )}
                                </span>
                                {ehSel ? (
                                  <span className="size-4 rounded-full bg-[#1D4ED8] flex items-center justify-center text-white shrink-0">
                                    <Check className="size-2.5 stroke-[3]" aria-hidden="true" />
                                  </span>
                                ) : (
                                  <span className="size-4 rounded-full border border-slate-300 shrink-0" />
                                )}
                              </div>
                              <p className="mt-1 font-display font-bold text-base text-[#0B1221] tabular-nums">
                                {ehTrial ? "R$ 0" : moeda(p.mensalidade)}
                                <span className="text-xs font-normal text-slate-500">
                                  {ehTrial ? ` / ${DIAS_TRIAL_PADRAO} dias` : " / mês"}
                                </span>
                              </p>
                              <p className="text-[11px] text-slate-500 line-clamp-1 mt-0.5 tabular-nums">
                                {p.participacoes_incluidas} participações inclusas · {p.descricao}
                              </p>
                            </button>
                          );
                        })}
                      </div>

                      <p className="text-xs text-slate-500 leading-relaxed">
                        O período gratuito dura {DIAS_TRIAL_PADRAO} dias a partir do cadastro. Após
                        esse prazo, basta escolher o plano ideal para continuar.
                      </p>
                    </div>

                    <div className="pt-0.5">
                      <label className="flex items-start gap-2.5 text-xs text-slate-600 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          required
                          checked={concordaTermos}
                          onChange={(e) => setConcordaTermos(e.target.checked)}
                          className="size-4 mt-0.5 rounded border-slate-300 text-[#1D4ED8] focus:ring-[#1D4ED8] shrink-0 cursor-pointer"
                        />
                        <span className="leading-relaxed">
                          Declaro que li e concordo com os{" "}
                          <Link
                            to="/termos"
                            target="_blank"
                            className="font-semibold text-[#1D4ED8] underline hover:text-[#1E40AF]"
                          >
                            Termos de Uso
                          </Link>{" "}
                          e com a{" "}
                          <Link
                            to="/privacidade"
                            target="_blank"
                            className="font-semibold text-[#1D4ED8] underline hover:text-[#1E40AF]"
                          >
                            Política de Privacidade (LGPD)
                          </Link>
                          .
                        </span>
                      </label>
                    </div>

                    <Button
                      type="submit"
                      size="lg"
                      disabled={carregando}
                      className="h-12 w-full rounded-xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-semibold text-sm sm:text-[15px] shadow-xs active:scale-[0.99] transition-all cursor-pointer"
                    >
                      {carregando ? (
                        <span className="inline-flex items-center gap-2">
                          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                          <span>Criando conta e configurando ambiente...</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-2">
                          <span>
                            {planoCodigo === "free"
                              ? `Criar conta e iniciar ${DIAS_TRIAL_PADRAO} dias grátis`
                              : "Criar conta corporativa"}
                          </span>
                          <ArrowRight className="size-4" aria-hidden="true" />
                        </span>
                      )}
                    </Button>
                  </form>

                  <div className="mt-5 border-t border-slate-200/80 pt-4">
                    <p className="text-sm text-slate-600">
                      Já possui cadastro?{" "}
                      <button
                        type="button"
                        onClick={() => setModo("login")}
                        className="font-semibold text-[#1D4ED8] hover:text-[#1E40AF] hover:underline cursor-pointer"
                      >
                        Fazer login
                      </button>
                    </p>
                  </div>
                </div>
              )}

              {/* 3. RECUPERAR SENHA */}
              {modo === "recuperar" && (
                <div className="mt-5 lg:mt-6">
                  <h1 className="font-display text-[clamp(1.8rem,3.2vw,2.55rem)] font-bold leading-[1.12] tracking-[-0.03em] text-[#0B1221] text-balance">
                    Recupere seu acesso.
                  </h1>
                  <p className="mt-3 text-sm sm:text-base leading-relaxed text-slate-600">
                    Informe seu e-mail cadastrado para receber o link oficial de redefinição de
                    senha.
                  </p>

                  {recuperacaoEnviada ? (
                    <div className="mt-7 rounded-2xl border border-emerald-200 bg-white p-6 space-y-4">
                      <div className="flex items-center gap-3">
                        <div className="flex size-10 items-center justify-center rounded-full bg-emerald-50 text-emerald-700 shrink-0">
                          <CheckCircle2 className="size-5" aria-hidden="true" />
                        </div>
                        <div>
                          <p className="text-sm font-semibold text-[#0B1221]">
                            Link enviado com sucesso
                          </p>
                          <p className="text-xs text-slate-600 mt-0.5">
                            Verifique a caixa de entrada de <strong>{email}</strong>.
                          </p>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                          setRecuperacaoEnviada(false);
                          setModo("login");
                        }}
                        className="h-11 w-full rounded-xl cursor-pointer"
                      >
                        Voltar para o login
                      </Button>
                    </div>
                  ) : (
                    <form onSubmit={handleRecuperarSenha} className="mt-7 space-y-4">
                      <div className="space-y-1.5">
                        <Label
                          htmlFor="email-rec"
                          className="text-xs sm:text-sm font-medium text-slate-700"
                        >
                          E-mail cadastrado
                        </Label>
                        <Input
                          id="email-rec"
                          type="email"
                          required
                          autoComplete="email"
                          placeholder="seu.email@empresa.com.br"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          className="h-12 rounded-xl border-slate-200/90 bg-white text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)]"
                        />
                      </div>

                      <Button
                        type="submit"
                        size="lg"
                        disabled={carregando}
                        className="h-12 w-full rounded-xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-semibold text-sm sm:text-[15px] shadow-xs cursor-pointer"
                      >
                        {carregando ? (
                          <span className="inline-flex items-center gap-2">
                            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                            <span>Enviando...</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-2">
                            <Mail className="size-4" aria-hidden="true" />
                            <span>Enviar link de recuperação</span>
                          </span>
                        )}
                      </Button>

                      <div className="pt-2">
                        <button
                          type="button"
                          onClick={() => setModo("login")}
                          className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-[#0B1221] cursor-pointer"
                        >
                          <ArrowLeft className="size-4" aria-hidden="true" />
                          <span>Voltar para o login</span>
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}

              {/* 4. ATIVAR CONTA */}
              {modo === "confirmar" && (
                <div className="mt-5 lg:mt-6">
                  <h1 className="font-display text-[clamp(1.8rem,3.2vw,2.55rem)] font-bold leading-[1.12] tracking-[-0.03em] text-[#0B1221] text-balance">
                    Ative sua conta.
                  </h1>
                  <p className="mt-3 text-sm sm:text-base leading-relaxed text-slate-600">
                    Confirme seu e-mail com o link recebido ou o código de 6 dígitos para iniciar os{" "}
                    {DIAS_TRIAL_PADRAO} dias gratuitos.
                  </p>

                  <form onSubmit={handleAtivarConta} className="mt-7 space-y-4">
                    <div className="space-y-1.5">
                      <Label
                        htmlFor="email-conf"
                        className="text-xs sm:text-sm font-medium text-slate-700"
                      >
                        E-mail cadastrado <span className="text-red-500">*</span>
                      </Label>
                      <Input
                        id="email-conf"
                        type="email"
                        required
                        autoComplete="email"
                        placeholder="seu.email@empresa.com.br"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        className="h-12 rounded-xl border-slate-200/90 bg-white text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)]"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label
                        htmlFor="codigo-conf"
                        className="text-xs sm:text-sm font-medium text-slate-700"
                      >
                        Código de 6 dígitos ou link <span className="text-red-500">*</span>
                      </Label>
                      <Input
                        id="codigo-conf"
                        type="text"
                        required
                        placeholder="Cole o link do e-mail ou digite os 6 dígitos"
                        value={codigoAtivacao}
                        onChange={(e) => setCodigoAtivacao(e.target.value)}
                        className="h-12 rounded-xl border-slate-200/90 bg-white font-mono text-xs sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)]"
                      />
                    </div>

                    <Button
                      type="submit"
                      size="lg"
                      disabled={carregando}
                      className="h-12 w-full rounded-xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-semibold text-sm sm:text-[15px] shadow-xs cursor-pointer"
                    >
                      {carregando ? (
                        <span className="inline-flex items-center gap-2">
                          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                          <span>Validando ativação...</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-2">
                          <CheckCircle2 className="size-4" aria-hidden="true" />
                          <span>Confirmar e entrar</span>
                        </span>
                      )}
                    </Button>

                    <div className="pt-1 flex items-center justify-between gap-3 text-xs sm:text-sm">
                      <button
                        type="button"
                        onClick={() => setModo("login")}
                        className="inline-flex min-h-[44px] items-center gap-1.5 font-medium text-slate-600 hover:text-[#0B1221] cursor-pointer"
                      >
                        <ArrowLeft className="size-4" aria-hidden="true" />
                        <span>Voltar ao login</span>
                      </button>

                      <button
                        type="button"
                        onClick={handleReenviarConfirmacao}
                        disabled={carregando}
                        className="min-h-[44px] font-semibold text-[#1D4ED8] hover:underline cursor-pointer"
                      >
                        Reenviar confirmação
                      </button>
                    </div>
                  </form>
                </div>
              )}

              {/* 5. REDEFINIR SENHA (LINK DE RECUPERAÇÃO) */}
              {modo === "redefinir" && (
                <div className="mt-5 lg:mt-6">
                  <h1 className="font-display text-[clamp(1.8rem,3.2vw,2.55rem)] font-bold leading-[1.12] tracking-[-0.03em] text-[#0B1221] text-balance">
                    Defina sua nova senha.
                  </h1>
                  <p className="mt-3 text-sm sm:text-base leading-relaxed text-slate-600">
                    Escolha uma senha segura com pelo menos 6 caracteres para acessar novamente sua
                    conta.
                  </p>

                  {validandoRecuperacao ? (
                    <div className="mt-7 flex items-center gap-3 rounded-2xl border border-slate-200/90 bg-white p-5 text-sm text-slate-600">
                      <Loader2 className="size-5 animate-spin text-[#1D4ED8] shrink-0" />
                      <span>Validando link de redefinição de senha...</span>
                    </div>
                  ) : !sessaoRecuperacaoPronta ? (
                    <div className="mt-7 rounded-2xl border border-amber-200 bg-white p-6 space-y-4">
                      <p className="text-sm text-slate-700 leading-relaxed">
                        Não encontramos uma sessão ativa de recuperação. O link pode ter expirado ou
                        já ter sido usado.
                      </p>
                      <div className="flex flex-col sm:flex-row gap-2.5">
                        <Button
                          type="button"
                          onClick={() => {
                            modoRecuperacaoRef.current = false;
                            window.sessionStorage.removeItem(RECOVERY_SESSION_FLAG);
                            setRecuperacaoEnviada(false);
                            setModo("recuperar");
                          }}
                          className="h-11 flex-1 rounded-xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-semibold cursor-pointer"
                        >
                          Solicitar novo link
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => {
                            void handleCancelarRecuperacao();
                          }}
                          className="h-11 rounded-xl cursor-pointer"
                        >
                          Voltar ao login
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <form onSubmit={handleRedefinirSenha} className="mt-7 space-y-4">
                      <div className="space-y-1.5">
                        <Label
                          htmlFor="nova-senha"
                          className="text-xs sm:text-sm font-medium text-slate-700"
                        >
                          Nova senha (mínimo 6 caracteres)
                        </Label>
                        <div className="relative">
                          <Input
                            id="nova-senha"
                            type={mostrarNovaSenha ? "text" : "password"}
                            required
                            minLength={6}
                            autoComplete="new-password"
                            placeholder="Digite sua nova senha"
                            value={novaSenha}
                            onChange={(e) => setNovaSenha(e.target.value)}
                            className="h-12 rounded-xl border-slate-200/90 bg-white pr-12 text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)] focus-visible:border-[#1D4ED8] focus-visible:ring-[#1D4ED8]/20"
                          />
                          <button
                            type="button"
                            onClick={() => setMostrarNovaSenha((prev) => !prev)}
                            aria-label={mostrarNovaSenha ? "Ocultar senha" : "Mostrar senha"}
                            className="absolute right-1 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 transition-colors cursor-pointer"
                          >
                            {mostrarNovaSenha ? (
                              <EyeOff className="size-4" aria-hidden="true" />
                            ) : (
                              <Eye className="size-4" aria-hidden="true" />
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <Label
                          htmlFor="confirmar-nova-senha"
                          className="text-xs sm:text-sm font-medium text-slate-700"
                        >
                          Confirmar nova senha
                        </Label>
                        <Input
                          id="confirmar-nova-senha"
                          type={mostrarNovaSenha ? "text" : "password"}
                          required
                          minLength={6}
                          autoComplete="new-password"
                          placeholder="Repita sua nova senha"
                          value={confirmarNovaSenha}
                          onChange={(e) => setConfirmarNovaSenha(e.target.value)}
                          className="h-12 rounded-xl border-slate-200/90 bg-white text-base sm:text-sm shadow-[0_1px_2px_rgba(11,18,33,0.03)] focus-visible:border-[#1D4ED8] focus-visible:ring-[#1D4ED8]/20"
                        />
                      </div>

                      <Button
                        type="submit"
                        size="lg"
                        disabled={carregando}
                        className="mt-2 h-12 w-full rounded-xl bg-[#1D4ED8] hover:bg-[#1E40AF] text-white font-semibold text-sm sm:text-[15px] shadow-xs active:scale-[0.99] transition-all cursor-pointer"
                      >
                        {carregando ? (
                          <span className="inline-flex items-center gap-2">
                            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                            <span>Salvando nova senha...</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-2">
                            <span>Salvar nova senha e entrar</span>
                            <ArrowRight className="size-4" aria-hidden="true" />
                          </span>
                        )}
                      </Button>

                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            void handleCancelarRecuperacao();
                          }}
                          className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-[#0B1221] cursor-pointer"
                        >
                          <ArrowLeft className="size-4" aria-hidden="true" />
                          <span>Cancelar e voltar ao login</span>
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}
            </section>

            {/* RIGHT COLUMN: Exact Same Mascot Stage as Landing Page (Top on Mobile, Right 6 cols on Desktop) */}
            <aside className="order-1 lg:order-2 flex flex-col justify-between lg:col-span-6 w-full">
              <div
                className={cn(
                  "relative w-full",
                  modo === "cadastro"
                    ? "aspect-[16/9] max-h-[210px] sm:max-h-[250px] lg:aspect-auto lg:h-[480px] lg:max-h-none"
                    : "aspect-[4/3] max-h-[260px] sm:max-h-[320px] lg:aspect-auto lg:h-[500px] lg:max-h-none",
                )}
              >
                <JaMascotScene
                  gestureMode={mascotGesture}
                  onToggleGesture={handleToggleMascotGesture}
                />
              </div>

              {/* Minimal Hairline Gesture Controls — Exact Match with Landing Page */}
              <div className="mt-3 hidden lg:flex items-center justify-between border-t border-slate-200/80 pt-4">
                <div
                  role="tablist"
                  aria-label="Gestos do mascote 3D"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {(
                    [
                      { id: "auto", label: "Automático" },
                      { id: "wave", label: "Tchauzinho" },
                      { id: "thumbsUp", label: "Joia" },
                    ] as const
                  ).map((item) => {
                    const isSelected = mascotGesture === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        onClick={() => setMascotGesture(item.id)}
                        className={`h-9 rounded-md px-3.5 text-xs font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                          isSelected
                            ? "bg-[#0B1221] text-white"
                            : "text-slate-600 hover:bg-slate-200/60 hover:text-[#0B1221]"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>

                <span className="text-xs text-slate-400 whitespace-nowrap">
                  Portaria MTE 671/2021 · LGPD
                </span>
              </div>
            </aside>
          </div>
        </main>
      </div>

      {/* Institutional Legal Footer — Quiet Single-Band */}
      <footer className="border-t border-slate-200/80 bg-white py-6 px-5 sm:px-6 lg:px-10 text-xs text-slate-500">
        <div className="mx-auto max-w-7xl flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[11px]">
            <Link to="/privacidade" className="hover:text-[#0B1221] hover:underline">
              Política de Privacidade (LGPD)
            </Link>
            <span aria-hidden="true">·</span>
            <Link to="/termos" className="hover:text-[#0B1221] hover:underline">
              Termos de Uso
            </Link>
            <span aria-hidden="true">·</span>
            <Link to="/reembolso" className="hover:text-[#0B1221] hover:underline">
              Reembolso (CDC)
            </Link>
            <span aria-hidden="true">·</span>
            <Link to="/solicitar-exclusao" className="hover:text-[#0B1221] hover:underline">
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
              className="text-[#1D4ED8] hover:underline cursor-pointer"
            >
              Cookies
            </button>
          </div>
          <p className="text-[11px] text-slate-400">
            <a
              href="https://www.swali.com.br/"
              target="_blank"
              rel="noreferrer"
              className="font-medium text-slate-600 hover:text-[#1D4ED8] hover:underline"
            >
              Swali Tecnologia LTDA
            </a>{" "}
            · CNPJ 54.321.987/0001-20
          </p>
        </div>
      </footer>
    </div>
  );
}
