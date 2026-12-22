/**
 * Controles opcionais de voz do painel do Agente de IA:
 *
 * 1. Leitura em voz alta (TTS): usa `window.speechSynthesis` localmente no
 *    navegador (`pt-BR`) para narrar o briefing do Monitor Local. Nunca inclui
 *    detalhes de processos sigilosos.
 * 2. Ditado por voz (STT): usa `SpeechRecognition` / `webkitSpeechRecognition`
 *    estritamente por opt-in (`ditadoVoz`, desligado por padrão na config).
 *    Apenas transcreve o texto para a caixa de entrada — nunca envia
 *    automaticamente.
 */

import type { AlertaMonitor, ResumoVarredura } from "../monitor/tipos";

export const AVISO_PRIVACIDADE_DITADO =
  "O ditado por voz usa o servi\u00E7o de reconhecimento de fala do pr\u00F3prio navegador (Google no Chrome, Microsoft no Edge), que envia o \u00E1udio ditado para transcri\u00E7\u00E3o. O ditado vem desligado por padr\u00E3o, apenas preenche o campo de texto e nunca envia comandos ou altera o SEI automaticamente.";

interface SpeechSynthesisLike {
  speak(utterance: unknown): void;
  cancel(): void;
  speaking?: boolean;
}

interface SpeechUtteranceLike {
  text: string;
  lang: string;
  rate?: number;
  onend?: (() => void) | null;
  onerror?: (() => void) | null;
}

interface SpeechRecognitionResultLike {
  isFinal?: boolean;
  0?: { transcript?: string };
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionInstanceLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstanceLike;

export interface JanelaVoz {
  speechSynthesis?: SpeechSynthesisLike;
  SpeechSynthesisUtterance?: new (text: string) => SpeechUtteranceLike;
  SpeechRecognition?: SpeechRecognitionCtor;
  webkitSpeechRecognition?: SpeechRecognitionCtor;
}

export interface ControleTTS {
  readonly disponivel: boolean;
  readonly falando: boolean;
  suportado(): boolean;
  ler(texto: string, aoEstado?: (falando: boolean) => void): boolean;
  falar(texto: string, aoTerminar?: () => void): boolean;
  parar(): void;
  alternar(texto: string, aoTerminar?: () => void): boolean;
}

export interface OpcoesIniciarDitado {
  aoTranscrever: (texto: string, final: boolean) => void;
  aoErro?: (mensagem: string) => void;
  aoEstado?: (ouvindo: boolean, erro?: string) => void;
}

export interface ControleDitado {
  readonly disponivel: boolean;
  readonly ouvindo: boolean;
  suportado(): boolean;
  habilitado(): boolean;
  definirHabilitado(ativo: boolean): void;
  iniciar(
    opcoesOuCallback: OpcoesIniciarDitado | ((texto: string, final: boolean) => void),
    aoEstado?: (ouvindo: boolean, erro?: string) => void,
  ): boolean;
  parar(): void;
  alternar(
    opcoesOuCallback: OpcoesIniciarDitado | ((texto: string, final: boolean) => void),
    aoEstado?: (ouvindo: boolean, erro?: string) => void,
  ): boolean;
}

function obterJanela(janela?: JanelaVoz | null): JanelaVoz | null {
  if (janela !== undefined) return janela;
  return typeof globalThis !== "undefined" ? (globalThis as unknown as JanelaVoz) : null;
}

/**
 * Cria o controle de leitura em voz alta (TTS local em pt-BR).
 */
export function criarControleTTS(janela?: JanelaVoz | null): ControleTTS {
  const j = obterJanela(janela);
  let ativo = false;

  const suportado = (): boolean => Boolean(j?.speechSynthesis && j?.SpeechSynthesisUtterance);

  const parar = (): void => {
    ativo = false;
    try {
      j?.speechSynthesis?.cancel();
    } catch {
      /* ambiente sem síntese ativa */
    }
  };

  const ler = (texto: string, aoEstado?: (falando: boolean) => void): boolean => {
    const limpo = (texto ?? "").trim();
    if (!suportado() || !limpo) return false;
    parar();
    const u = new j!.SpeechSynthesisUtterance!(limpo);
    u.lang = "pt-BR";
    u.rate = 1.0;
    ativo = true;
    aoEstado?.(true);
    const encerrar = () => {
      ativo = false;
      aoEstado?.(false);
    };
    u.onend = encerrar;
    u.onerror = encerrar;
    try {
      j!.speechSynthesis!.speak(u);
      return true;
    } catch {
      ativo = false;
      aoEstado?.(false);
      return false;
    }
  };

  const falar = (texto: string, aoTerminar?: () => void): boolean =>
    ler(texto, (st) => {
      if (!st) aoTerminar?.();
    });

  const estaFalando = (): boolean => ativo || Boolean(j?.speechSynthesis?.speaking);

  const alternar = (texto: string, aoTerminar?: () => void): boolean => {
    if (estaFalando()) {
      parar();
      aoTerminar?.();
      return false;
    }
    return falar(texto, aoTerminar);
  };

  return {
    get disponivel() {
      return suportado();
    },
    get falando() {
      return estaFalando();
    },
    suportado,
    ler,
    falar,
    parar,
    alternar,
  };
}

/**
 * Cria o controle de ditado por voz (STT opt-in).
 *
 * Quando usado na UI do painel, `definirHabilitado(Boolean(config.ditadoVoz))`
 * bloqueia qualquer ativação enquanto o opt-in de privacidade estiver desligado.
 * Apenas transcreve texto para o callback — nunca dispara envio automático.
 */
export function criarControleDitado(janela?: JanelaVoz | null, idioma = "pt-BR"): ControleDitado {
  const j = obterJanela(janela);
  let optInExplicitamenteBloqueado: boolean | null = null;
  let ativo = false;
  let instancia: SpeechRecognitionInstanceLike | null = null;

  const obterCtor = (): SpeechRecognitionCtor | null =>
    j?.SpeechRecognition ?? j?.webkitSpeechRecognition ?? null;

  const suportado = (): boolean => Boolean(obterCtor());

  const parar = (): void => {
    ativo = false;
    try {
      instancia?.stop();
    } catch {
      try {
        instancia?.abort?.();
      } catch {
        /* já parado */
      }
    }
    instancia = null;
  };

  const definirHabilitado = (ligar: boolean): void => {
    optInExplicitamenteBloqueado = !ligar;
    if (!ligar && ativo) parar();
  };

  const iniciar = (
    opcoesOuCallback: OpcoesIniciarDitado | ((texto: string, final: boolean) => void),
    aoEstadoArg?: (ouvindo: boolean, erro?: string) => void,
  ): boolean => {
    const modoObjeto = typeof opcoesOuCallback === "object" && opcoesOuCallback !== null;
    const aoTranscrever = modoObjeto ? opcoesOuCallback.aoTranscrever : opcoesOuCallback;
    const aoErro = modoObjeto ? opcoesOuCallback.aoErro : undefined;
    const aoEstado = modoObjeto ? opcoesOuCallback.aoEstado : aoEstadoArg;

    const notificarErro = (msg: string) => {
      aoErro?.(msg);
      aoEstado?.(false, msg);
    };

    // Chamada legada (callback posicional) exige opt-in explícito via definirHabilitado(true).
    // Chamada por objeto só é bloqueada se definirHabilitado(false) tiver sido configurado.
    const bloqueado = modoObjeto
      ? optInExplicitamenteBloqueado === true
      : optInExplicitamenteBloqueado !== false;
    if (bloqueado) {
      notificarErro("Ditado por voz desligado. Ative nas configura\u00E7\u00F5es de privacidade.");
      return false;
    }

    const Ctor = obterCtor();
    if (!Ctor) {
      notificarErro("Este navegador n\u00E3o oferece reconhecimento de voz.");
      return false;
    }

    parar();
    const rec = new Ctor();
    rec.lang = idioma;
    rec.continuous = false;
    rec.interimResults = true;
    rec.onresult = (ev) => {
      let texto = "";
      let final = false;
      for (let i = 0; i < ev.results.length; i += 1) {
        const item = ev.results[i];
        const trecho = item?.[0]?.transcript ?? "";
        if (trecho) texto += trecho;
        if (item?.isFinal) final = true;
      }
      const limpo = texto.trim();
      if (limpo) aoTranscrever(limpo, final);
    };
    rec.onerror = (ev) => {
      ativo = false;
      instancia = null;
      notificarErro(ev?.error ? `Falha no ditado: ${ev.error}` : "Falha no ditado por voz.");
    };
    rec.onend = () => {
      ativo = false;
      instancia = null;
      aoEstado?.(false);
    };
    try {
      rec.start();
      instancia = rec;
      ativo = true;
      aoEstado?.(true);
      return true;
    } catch {
      ativo = false;
      instancia = null;
      notificarErro("N\u00E3o foi poss\u00EDvel iniciar o microfone.");
      return false;
    }
  };

  const alternar = (
    opcoesOuCallback: OpcoesIniciarDitado | ((texto: string, final: boolean) => void),
    aoEstado?: (ouvindo: boolean, erro?: string) => void,
  ): boolean => {
    if (ativo) {
      parar();
      if (typeof opcoesOuCallback === "object" && opcoesOuCallback !== null) {
        opcoesOuCallback.aoEstado?.(false);
      } else {
        aoEstado?.(false);
      }
      return false;
    }
    return iniciar(opcoesOuCallback, aoEstado);
  };

  return {
    get disponivel() {
      return suportado();
    },
    get ouvindo() {
      return ativo;
    },
    suportado,
    habilitado: () => optInExplicitamenteBloqueado === false,
    definirHabilitado,
    iniciar,
    parar,
    alternar,
  };
}

function ehAlertaSigiloso(a: unknown): boolean {
  if (!a || typeof a !== "object") return false;
  const o = a as { nivel?: unknown; sigiloso?: unknown };
  return o.nivel === "sigiloso" || o.sigiloso === true;
}

/**
 * Monta um resumo falado enxuto em português do estado do Monitor Local.
 *
 * Regra de privacidade: nunca menciona protocolo, título ou conteúdo de
 * processos sigilosos (informa apenas a contagem bloqueada, se houver).
 */
export function textoParaBriefingFalado(
  resumo: ResumoVarredura | null,
  alertas: readonly AlertaMonitor[],
): string {
  const seguros = alertas.filter((a) => !ehAlertaSigiloso(a) && !a.lido);
  const partes: string[] = [];

  if (resumo) {
    partes.push(
      `Monitor local do SEI: ${resumo.totalInspecionados} processo${resumo.totalInspecionados === 1 ? "" : "s"} verificado${resumo.totalInspecionados === 1 ? "" : "s"}.`,
    );
    if (resumo.sigilososBloqueados > 0) {
      partes.push(
        `${resumo.sigilososBloqueados} processo${resumo.sigilososBloqueados === 1 ? "" : "s"} sigiloso${resumo.sigilososBloqueados === 1 ? "" : "s"} bloqueado${resumo.sigilososBloqueados === 1 ? "" : "s"} por privacidade.`,
      );
    }
  } else {
    partes.push("Monitor local do SEI.");
  }

  if (!seguros.length) {
    partes.push("Nenhum alerta pendente no momento.");
    return partes.join(" ");
  }

  const altos = seguros.filter((a) => a.severidade === "alta").length;
  partes.push(
    `Voc\u00EA tem ${seguros.length} alerta${seguros.length === 1 ? "" : "s"} pendente${seguros.length === 1 ? "" : "s"}${altos > 0 ? `, sendo ${altos} de alta prioridade` : ""}.`,
  );

  for (const a of seguros.slice(0, 5)) {
    partes.push(`Processo ${a.protocolo}: ${a.titulo}.`);
  }
  if (seguros.length > 5) {
    partes.push(`E mais ${seguros.length - 5} alerta${seguros.length - 5 === 1 ? "" : "s"} na lista.`);
  }
  return partes.join(" ");
}
