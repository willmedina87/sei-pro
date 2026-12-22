/**
 * Interface das abas "Monitor Local" e "Ponte Gemini Edu" e da barra
 * persistente de fronteira de dados no painel do Agente de IA.
 *
 * Construída exclusivamente com `h()` / `icone()` / `markdown()` (DOM puro,
 * sem injeção de HTML bruto, sem emojis, compatível com Chrome 116 e Firefox 115).
 */

import type { AlertaMonitor, ResumoVarredura, SnapshotProcesso } from "../monitor/tipos";
import type { PacotePonteManual, SessaoPonteManual } from "../motor/ponte-manual";
import { h, icone, markdown } from "./dom";

export type AbaPainel = "chat" | "monitor" | "ponte";

export interface EstadoFronteiraDados {
  modoPonteManual?: boolean;
  resumo?: ResumoVarredura | null;
  sigilososBloqueados?: number;
  restritosOmitidos?: number;
  mascaradosTotal?: number;
  bytesEnviados?: number;
}

export interface ControladorBarraFronteira {
  el: HTMLElement;
  elemento: HTMLElement;
  atualizar(estado: EstadoFronteiraDados): void;
}

/**
 * Barra persistente de fronteira de dados (Data Boundary Bar): deixa visível o
 * tempo todo se há envio de rede, armazenamento local IndexedDB, modo Ponte
 * Gemini Edu, quantos sigilosos foram bloqueados e quantos dados pessoais
 * foram mascarados em RAM.
 */
export function criarBarraFronteira(inicial: EstadoFronteiraDados = {}): ControladorBarraFronteira {
  const el = h("div", { class: "fronteira-dados", role: "status", "aria-live": "polite" });

  const atualizar = (estado: EstadoFronteiraDados = {}): void => {
    const modoPonte = Boolean(estado.modoPonteManual);
    const bytes = estado.bytesEnviados ?? 0;
    const sigilosos = estado.sigilososBloqueados ?? estado.resumo?.sigilososBloqueados ?? 0;
    const restritosOmitidos = estado.restritosOmitidos ?? 0;
    const mascaradosTotal = estado.mascaradosTotal ?? 0;

    const modoChip = modoPonte
      ? h("span", { class: "fronteira-chip local" }, icone("cadeado", 12), `Ponte Gemini Edu \u00B7 IndexedDB local \u00B7 ${bytes} bytes enviados`)
      : h("span", { class: "fronteira-chip" }, icone("escudo", 12), "IndexedDB local \u00B7 Anonimiza\u00E7\u00E3o na fonte");

    const itens: HTMLElement[] = [
      modoChip,
      h(
        "span",
        { class: "fronteira-chip sigilo", title: "Processos sigilosos nunca entram no monitor, no armazenamento local nem na Ponte." },
        `${sigilosos} sigiloso(s) bloqueado(s)`,
      ),
    ];
    if (restritosOmitidos > 0) {
      itens.push(h("span", { class: "fronteira-chip restrito" }, `${restritosOmitidos} restrito(s) omitido(s)`));
    }
    if (mascaradosTotal > 0) {
      itens.push(h("span", { class: "fronteira-chip ram" }, `${mascaradosTotal} dado(s) mascarado(s) em RAM`));
    }
    el.replaceChildren(...itens);
  };

  atualizar(inicial);
  return { el, elemento: el, atualizar };
}

export interface DadosMonitorUI {
  resumo?: ResumoVarredura | null;
  snapshots?: readonly SnapshotProcesso[];
  alertas?: readonly AlertaMonitor[];
  executando?: boolean;
  falando?: boolean;
  erro?: string | null;
}

export interface OpcoesAbaMonitor {
  aoVerificar: () => Promise<DadosMonitorUI | void> | DadosMonitorUI | void;
  aoMarcarLido: (alertaId: string, lido: boolean) => Promise<void> | void;
  aoAbrirProcesso?: (protocolo: string) => void;
  aoEnviarParaPonte?: () => void;
  aoAbrirPonte?: () => void;
  aoOuvirBriefing?: () => void;
  aoOuvir?: () => void;
  ttsSuportado?: boolean;
}

export interface ControladorAbaMonitor {
  el: HTMLElement;
  elemento: HTMLElement;
  atualizar(dados: DadosMonitorUI): void;
}

function rotuloSeveridade(sev: AlertaMonitor["severidade"]): string {
  if (sev === "alta") return "Alta";
  if (sev === "media") return "M\u00E9dia";
  return "Info";
}

function formatarHora(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

/**
 * Aba "Monitor Local": compara snapshots da caixa do SEI localmente (0 bytes
 * enviados), exibe KPIs, cartões `Antes -> Depois` e leva à Ponte Gemini Edu.
 */
export function criarAbaMonitor(opcoes: OpcoesAbaMonitor): ControladorAbaMonitor {
  const abrirPonte = opcoes.aoEnviarParaPonte ?? opcoes.aoAbrirPonte;
  const ouvirBriefing = opcoes.aoOuvirBriefing ?? opcoes.aoOuvir;

  let ultimoEstado: DadosMonitorUI = { resumo: null, snapshots: [], alertas: [] };

  const btnVerificar = h(
    "button",
    {
      class: "primario monitor-btn-verificar",
      onclick: async () => {
        try {
          const retorno = await opcoes.aoVerificar();
          if (retorno && typeof retorno === "object") {
            atualizar(retorno);
          }
        } catch (e) {
          atualizar({
            ...ultimoEstado,
            executando: false,
            erro: e instanceof Error ? e.message : "Falha ao verificar a caixa do SEI.",
          });
        }
      },
    },
    icone("atualizar", 14),
    "Verificar agora",
  );
  const btnOuvir = (opcoes.ttsSuportado ?? Boolean(ouvirBriefing)) && ouvirBriefing
    ? h(
        "button",
        { class: "monitor-btn-ouvir", title: "Ouvir resumo em voz alta (local)", onclick: () => ouvirBriefing() },
        icone("altoFalante", 14),
        "Ouvir briefing",
      )
    : null;
  const btnPonte = h(
    "button",
    { class: "primario monitor-btn-ponte", onclick: () => abrirPonte?.() },
    icone("ponte", 14),
    "Montar pacote na Ponte Gemini Edu",
  );

  const elErro = h("div", { class: "nota atencao monitor-erro", hidden: true });
  const elMeta = h("div", { class: "monitor-meta" });
  const elKpis = h("div", { class: "monitor-kpis" });
  const elLista = h("div", { class: "monitor-lista" });

  const bannerLocal = h(
    "div",
    { class: "monitor-banner-local" },
    icone("cadeado", 14),
    h("span", {}, "0 bytes enviados \u2014 varredura e diff executados 100% no seu navegador. Sigilosos bloqueados automaticamente."),
  );

  const raiz = h(
    "section",
    { class: "aba-conteudo aba-monitor", "aria-label": "Monitor Local" },
    h("div", { class: "monitor-cabecalho" }, h("div", { class: "monitor-acoes" }, btnVerificar, btnOuvir), elMeta),
    bannerLocal,
    elErro,
    elKpis,
    elLista,
    h("div", { class: "monitor-rodape" }, btnPonte),
  );

  const kpi = (rotulo: string, valor: number, destaque?: string) =>
    h(
      "div",
      { class: `monitor-kpi${destaque ? ` ${destaque}` : ""}` },
      h("strong", {}, String(valor)),
      h("small", {}, rotulo),
    );

  const atualizar = (dados: DadosMonitorUI): void => {
    ultimoEstado = dados;
    const snapshots = dados.snapshots ?? [];
    const alertas = dados.alertas ?? [];
    const resumo = dados.resumo ?? null;

    btnVerificar.disabled = Boolean(dados.executando);
    btnVerificar.replaceChildren(
      icone("atualizar", 14),
      dados.executando ? "Verificando..." : "Verificar agora",
    );
    if (btnOuvir) {
      btnOuvir.replaceChildren(
        icone("altoFalante", 14),
        dados.falando ? "Parar leitura" : "Ouvir briefing",
      );
    }

    if (dados.erro) {
      elErro.hidden = false;
      elErro.replaceChildren(icone("alerta", 15), h("span", {}, dados.erro));
    } else {
      elErro.hidden = true;
      elErro.replaceChildren();
    }

    elMeta.textContent = resumo
      ? `\u00DAltima varredura \u00E0s ${formatarHora(resumo.executadaEm)} \u00B7 ${resumo.totalInspecionados} inspecionado(s)`
      : "Nenhuma varredura feita nesta sess\u00E3o ainda.";

    const alertasAbertos = alertas.filter((a) => !a.lido);
    const prazosCriticos = alertasAbertos.filter(
      (a) => a.tipo === "prazo_critico" || a.tipo === "prazo_vencido",
    ).length;
    const sigilososBloqueados = resumo?.sigilososBloqueados ?? 0;

    elKpis.replaceChildren(
      kpi("Monitorados", snapshots.length),
      kpi("Alertas novos", alertasAbertos.length, alertasAbertos.length > 0 ? "alerta" : ""),
      kpi("Prazos cr\u00EDticos", prazosCriticos, prazosCriticos > 0 ? "critico" : ""),
      kpi("Sigilosos bloq.", sigilososBloqueados, "sigilo"),
    );

    if (!alertas.length) {
      elLista.replaceChildren(
        h(
          "div",
          { class: "monitor-vazio" },
          icone("radar", 24),
          h("p", {}, resumo ? "Nenhuma mudan\u00E7a pendente desde o \u00FAltimo snapshot." : "Clique em \u201CVerificar agora\u201D para capturar o estado atual da sua caixa no SEI."),
        ),
      );
      return;
    }

    const ordenados = [...alertas].sort((a, b) => {
      if (a.lido !== b.lido) return a.lido ? 1 : -1;
      const peso = { alta: 0, media: 1, info: 2 };
      if (peso[a.severidade] !== peso[b.severidade]) return peso[a.severidade] - peso[b.severidade];
      return b.detectadoEm - a.detectadoEm;
    });

    elLista.replaceChildren(
      ...ordenados.map((a) => {
        const protocoloEl = opcoes.aoAbrirProcesso
          ? h(
              "button",
              { class: "plana monitor-protocolo", title: `Abrir ${a.protocolo} no SEI`, onclick: () => opcoes.aoAbrirProcesso?.(a.protocolo) },
              a.protocolo,
            )
          : h("code", { class: "monitor-protocolo" }, a.protocolo);

        const btnLido = h(
          "button",
          {
            class: "plana monitor-marcar-lido",
            onclick: () => void opcoes.aoMarcarLido(a.id, !a.lido),
          },
          icone("check", 13),
          a.lido ? "Reabrir" : "Marcar vista",
        );

        return h(
          "article",
          { class: `monitor-cartao sev-${a.severidade}${a.lido ? " lido" : ""}` },
          h(
            "div",
            { class: "monitor-cartao-topo" },
            h("span", { class: `monitor-badge sev-${a.severidade}` }, rotuloSeveridade(a.severidade)),
            protocoloEl,
            a.nivel === "restrito" ? h("span", { class: "monitor-tag-restrito" }, "restrito") : null,
          ),
          h("div", { class: "monitor-cartao-titulo" }, a.titulo),
          h(
            "div",
            { class: "monitor-diff" },
            h("span", { class: "diff-antes" }, a.antes || "\u2014"),
            h("span", { class: "diff-seta", "aria-hidden": "true" }, "\u2192"),
            h("span", { class: "diff-depois" }, a.depois || "\u2014"),
          ),
          h("div", { class: "monitor-cartao-acoes" }, btnLido),
        );
      }),
    );
  };

  return { el: raiz, elemento: raiz, atualizar };
}

export interface DadosPonteUI {
  snapshots: readonly SnapshotProcesso[];
  alertas: readonly AlertaMonitor[];
  resumo?: ResumoVarredura | null;
  sigilososBloqueados?: number;
  nomes?: boolean;
  cnpj?: boolean;
}

export interface OpcoesAbaPonte {
  sessao: SessaoPonteManual;
  obterDados?: () => DadosPonteUI;
  aoAbrirProcesso?: (protocolo: string) => void;
  aoMudarEstado?: (pacote: PacotePonteManual | null) => void;
  copiarTexto?: (texto: string) => Promise<boolean>;
}

export interface ControladorAbaPonte {
  el: HTMLElement;
  elemento: HTMLElement;
  atualizar(dados?: DadosPonteUI): PacotePonteManual;
  atualizarPacote(dados?: DadosPonteUI): PacotePonteManual;
  obterPacoteAtual(): PacotePonteManual | null;
}

async function copiarPadrao(texto: string): Promise<boolean> {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(texto);
      return true;
    }
  } catch {
    /* fallback indisponível ou negado */
  }
  return false;
}

/**
 * Aba "Ponte Gemini Edu": monta pacote anonimizado com revisão visual prévia,
 * cópia em 1 clique, colagem da resposta da IA institucional, reidratação
 * estritamente em RAM, chips de protocolo e limpeza imediata do mapa.
 */
export function criarAbaPonte(opcoes: OpcoesAbaPonte): ControladorAbaPonte {
  let pacoteAtual: PacotePonteManual | null = null;
  let dadosManuais: DadosPonteUI | null = null;
  const copiar = opcoes.copiarTexto ?? copiarPadrao;

  const chkRestritos = h("input", { type: "checkbox", class: "switch" });
  const inputObjetivo = h("input", {
    type: "text",
    class: "ponte-objetivo",
    placeholder: "Objetivo opcional (ex.: priorizar prazos desta semana e sugerir despachos)",
    "aria-label": "Objetivo para a IA institucional",
  });
  const elResumoPacote = h("div", { class: "ponte-resumo" });
  const elPrevia = h("pre", { class: "ponte-previa", tabindex: "0", "aria-label": "Pr\u00E9via do pacote anonimizado" });
  const elStatusCopia = h("span", { class: "ponte-status", role: "status", "aria-live": "polite" });

  const btnGerar = h(
    "button",
    { class: "ponte-btn-gerar", onclick: () => void atualizarPacote() },
    icone("atualizar", 14),
    "Atualizar pacote",
  );
  const btnCopiar = h(
    "button",
    {
      class: "primario ponte-btn-copiar",
      onclick: async () => {
        const p = pacoteAtual ?? atualizarPacote();
        let ok = false;
        try {
          ok = await copiar(p.textoSeguro);
        } catch {
          ok = false;
        }
        elStatusCopia.textContent = ok
          ? "Pacote anonimizado copiado. Cole no Gemini Edu."
          : "N\u00E3o foi poss\u00EDvel copiar automaticamente; selecione o texto acima.";
      },
    },
    icone("copiar", 14),
    "Copiar pacote seguro",
  );

  const txtResposta = h("textarea", {
    class: "ponte-resposta-entrada",
    rows: "5",
    placeholder: "Cole aqui a resposta gerada pelo Gemini Edu (com os marcadores [PESSOA_1], [CPF_1]...)...",
    "aria-label": "Resposta colada do Gemini Edu",
  });
  const elStatusReid = h("div", { class: "ponte-status-reid", role: "status", "aria-live": "polite" });
  const elChipsProtocolos = h("div", { class: "ponte-protocolos", hidden: true });
  const elSaidaReid = h("div", { class: "ponte-saida-reidratada", hidden: true });

  const btnReidratar = h(
    "button",
    {
      class: "primario ponte-btn-reidratar",
      onclick: () => {
        const bruto = txtResposta.value.trim();
        if (!bruto) {
          elStatusReid.textContent = "Cole primeiro a resposta da IA acima.";
          return;
        }
        const res = opcoes.sessao.reidratarResposta(bruto);
        elStatusReid.textContent =
          res.substituicoes > 0
            ? `${res.substituicoes} pseud\u00F4nimo(s) restaurado(s) apenas na tela (RAM).`
            : "Resposta exibida (nenhum pseud\u00F4nimo ativo encontrado para restaurar).";

        elSaidaReid.hidden = false;
        elSaidaReid.replaceChildren(markdown(res.textoReidratado));

        if (res.protocolosCitados.length) {
          elChipsProtocolos.hidden = false;
          elChipsProtocolos.replaceChildren(
            h("span", { class: "ponte-protocolos-rotulo" }, "Protocolos citados:"),
            ...res.protocolosCitados.map((proto) =>
              h(
                "button",
                {
                  class: "ponte-chip-protocolo",
                  title: `Abrir ${proto}`,
                  onclick: () => opcoes.aoAbrirProcesso?.(proto),
                },
                proto,
              ),
            ),
          );
        } else {
          elChipsProtocolos.hidden = true;
          elChipsProtocolos.replaceChildren();
        }
      },
    },
    icone("escudo", 14),
    "Reidratar na tela (RAM)",
  );

  const btnLimparMapa = h(
    "button",
    {
      class: "perigo ponte-btn-limpar",
      onclick: () => {
        opcoes.sessao.limparMapa();
        pacoteAtual = null;
        txtResposta.value = "";
        elSaidaReid.hidden = true;
        elSaidaReid.replaceChildren();
        elChipsProtocolos.hidden = true;
        elChipsProtocolos.replaceChildren();
        elStatusReid.textContent = "Mapa de pseud\u00F4nimos apagado da mem\u00F3ria RAM.";
        opcoes.aoMudarEstado?.(null);
      },
    },
    icone("lixeira", 14),
    "Limpar mapa da RAM",
  );

  const atualizarPacote = (dadosArg?: DadosPonteUI): PacotePonteManual => {
    if (dadosArg) dadosManuais = dadosArg;
    const dados = dadosManuais ?? opcoes.obterDados?.() ?? { snapshots: [], alertas: [] };
    const sigilososBloqueados = dados.sigilososBloqueados ?? dados.resumo?.sigilososBloqueados ?? 0;
    const pacote = opcoes.sessao.montarPacote(dados.snapshots, dados.alertas, {
      incluirRestritos: chkRestritos.checked,
      anonimizar: true,
      opcoesAnonimizacao: { nomes: dados.nomes !== false, cnpj: Boolean(dados.cnpj) },
      objetivo: inputObjetivo.value,
      sigilososBloqueados,
    });
    pacoteAtual = pacote;
    elPrevia.textContent = pacote.textoSeguro;
    const totalMascarados = Object.values(pacote.mascarados).reduce((acc, n) => acc + (n ?? 0), 0);
    const pills: HTMLElement[] = [
      h("span", { class: "ponte-pill" }, `${pacote.incluidos} inclu\u00EDdo(s)`),
      h("span", { class: "ponte-pill" }, `${pacote.restritosOmitidos} restrito(s) omitido(s)`),
      h("span", { class: "ponte-pill sigilo" }, `${pacote.sigilososBloqueados} sigiloso(s) bloqueado(s)`),
      h("span", { class: "ponte-pill ram" }, `${totalMascarados} mascarado(s)`),
    ];
    if (pacote.achadosIntegridade > 0) {
      pills.push(h("span", { class: "ponte-pill atencao" }, `${pacote.achadosIntegridade} alerta(s) de integridade`));
    }
    elResumoPacote.replaceChildren(...pills);
    opcoes.aoMudarEstado?.(pacote);
    return pacote;
  };

  chkRestritos.addEventListener("change", () => void atualizarPacote());

  const raiz = h(
    "section",
    { class: "aba-conteudo aba-ponte", "aria-label": "Ponte Gemini Edu" },
    h(
      "div",
      { class: "nota" },
      icone("cadeado", 15),
      h(
        "span",
        {},
        "Sem chave de API e sem envio autom\u00E1tico: revise o pacote anonimizado abaixo, copie para o Gemini Edu e cole a resposta de volta para restaurar os nomes somente na mem\u00F3ria RAM.",
      ),
    ),
    h(
      "div",
      { class: "ponte-bloco" },
      h("h3", {}, "1. Preparar pacote anonimizado"),
      h(
        "label",
        { class: "linha-switch" },
        chkRestritos,
        h(
          "span",
          {},
          "Incluir processos restritos",
          h("small", {}, "Desligado por padr\u00E3o. Processos sigilosos permanecem sempre bloqueados."),
        ),
      ),
      inputObjetivo,
      h("div", { class: "ponte-acoes" }, btnGerar, btnCopiar),
      elStatusCopia,
      elResumoPacote,
      elPrevia,
    ),
    h(
      "div",
      { class: "ponte-bloco" },
      h("h3", {}, "2. Colar resposta e reidratar em RAM"),
      txtResposta,
      h("div", { class: "ponte-acoes" }, btnReidratar, btnLimparMapa),
      elStatusReid,
      elChipsProtocolos,
      elSaidaReid,
    ),
  );

  // Renderiza a prévia inicial imediatamente se já houver dados disponíveis.
  if (opcoes.obterDados) {
    atualizarPacote();
  }

  return {
    el: raiz,
    elemento: raiz,
    atualizar: atualizarPacote,
    atualizarPacote,
    obterPacoteAtual: () => pacoteAtual,
  };
}

/** Alias explícito para a aba Ponte Gemini Edu. */
export const criarAbaPonteGemini = criarAbaPonte;
