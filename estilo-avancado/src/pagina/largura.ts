/**
 * Largura do documento na visualização: papel estreito (padrão, simula a página) ou 100% do contêiner.
 * A visualização do SEI é uma tela (`arvore_visualizar`, onde mora o link "Abrir documento em nova aba") que
 * embute o documento (`documento_visualizar`) num iframe da mesma origem. A escolha fica no localStorage do SEI
 * e chega ao iframe pelo evento `storage`, sem as duas telas se conhecerem.
 */

export const CHAVE_LARGURA = "spro_papel_largo";
export const ATRIBUTO_LARGO = "data-spro-papel-largo";
export const CLASSE_BOTAO = "spro-largura";
const ROTULO_ESTREITO = "Largura total";
const ROTULO_LARGO = "Largura de página";
const DICA_ESTREITO = "Usar toda a largura da visualização";
const DICA_LARGO = "Voltar à largura de página";
const ALVO = "a.openNewTab";

type Armazem = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function lerLargo(armazem: Pick<Storage, "getItem">): boolean {
  try {
    return armazem.getItem(CHAVE_LARGURA) === "1";
  } catch {
    return false;
  }
}

function gravarLargo(armazem: Armazem, largo: boolean): void {
  try {
    if (largo) armazem.setItem(CHAVE_LARGURA, "1");
    else armazem.removeItem(CHAVE_LARGURA);
  } catch {
    /* sem storage: vale só nesta tela */
  }
}

export function aplicarLargura(doc: Document, largo: boolean): void {
  if (largo) doc.documentElement.setAttribute(ATRIBUTO_LARGO, "");
  else doc.documentElement.removeAttribute(ATRIBUTO_LARGO);
}

export const ATRIBUTO_TABELA_LARGA = "data-spro-tabela-larga";
const MARCA_ESTILO_TABELAS = "data-spro-papel-tabelas";
const REGRAS_TABELAS = `
@media screen {
  :root[data-spro-tema-ativo][data-spro-papel] table[${ATRIBUTO_TABELA_LARGA}] {
    width: 100% !important;
    max-width: 100% !important;
    margin-left: 0 !important;
    margin-right: 0 !important;
    table-layout: auto !important;
  }
  :root[data-spro-tema-ativo][data-spro-papel] table[${ATRIBUTO_TABELA_LARGA}] td,
  :root[data-spro-tema-ativo][data-spro-papel] table[${ATRIBUTO_TABELA_LARGA}] th,
  :root[data-spro-tema-ativo][data-spro-papel] table[${ATRIBUTO_TABELA_LARGA}] col {
    width: auto !important;
    max-width: 100% !important;
    overflow-wrap: break-word;
  }
}
`;

function larguraDisponivelDoPapel(doc: Document): number {
  const body = doc.body;
  if (!body) return 0;
  const cs = doc.defaultView?.getComputedStyle?.(body);
  const padE = Number.parseFloat(cs?.paddingLeft || "0") || 0;
  const padD = Number.parseFloat(cs?.paddingRight || "0") || 0;
  return Math.max(0, (body.clientWidth || 0) - padE - padD);
}

/**
 * Marca com `data-spro-tabela-larga` apenas tabelas que ultrapassam a largura útil da folha (ex.: modelos colados
 * do Word/CKEditor com `style="width: 1276px"` na tabela e nas células). As regras só valem em `@media screen`.
 */
export function ajustarTabelasLargas(doc: Document, largurasOriginais = new WeakMap<Element, number>()): number {
  const disponivel = larguraDisponivelDoPapel(doc);
  if (disponivel <= 0 || !doc.body) return 0;
  let marcadas = 0;
  for (const tabela of doc.body.querySelectorAll("table")) {
    let original = largurasOriginais.get(tabela);
    if (original === undefined) {
      const rectW = tabela.getBoundingClientRect?.().width ?? 0;
      const scrollW = (tabela as HTMLElement).scrollWidth ?? 0;
      const medido = Math.max(rectW, scrollW);
      if (medido > disponivel + 2) {
        original = medido;
        largurasOriginais.set(tabela, original);
      }
    }
    if (original !== undefined && original > disponivel + 2) {
      tabela.setAttribute(ATRIBUTO_TABELA_LARGA, "");
      marcadas++;
    } else {
      tabela.removeAttribute(ATRIBUTO_TABELA_LARGA);
    }
  }
  return marcadas;
}

/** No documento: aplica a largura escolhida e acompanha a mudança feita pelo botão na tela de fora. */
export function iniciarLarguraDoPapel(doc: Document, armazem: Armazem): () => void {
  aplicarLargura(doc, lerLargo(armazem));
  const visao = doc.defaultView;
  const largurasOriginais = new WeakMap<Element, number>();
  let estiloTabelas: HTMLStyleElement | null = null;
  const garantirEstiloTabelas = () => {
    if (estiloTabelas?.isConnected) return;
    estiloTabelas = doc.querySelector<HTMLStyleElement>(`style[${MARCA_ESTILO_TABELAS}]`);
    if (!estiloTabelas) {
      estiloTabelas = doc.createElement("style");
      estiloTabelas.setAttribute(MARCA_ESTILO_TABELAS, "");
      estiloTabelas.textContent = REGRAS_TABELAS;
      (doc.head ?? doc.documentElement)?.append(estiloTabelas);
    }
  };
  const ajustar = () => {
    garantirEstiloTabelas();
    ajustarTabelasLargas(doc, largurasOriginais);
  };
  const aoMudar = (ev: Event) => {
    const chave = (ev as StorageEvent).key;
    if (chave === null || chave === CHAVE_LARGURA) {
      aplicarLargura(doc, lerLargo(armazem));
      ajustar();
    }
  };
  visao?.addEventListener("storage", aoMudar);
  visao?.addEventListener("resize", ajustar);
  visao?.addEventListener("load", ajustar);
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", ajustar, { once: true });
  else ajustar();

  const Obs = visao?.MutationObserver ?? (typeof MutationObserver === "function" ? MutationObserver : null);
  const obs = Obs ? new Obs(ajustar) : null;
  obs?.observe(doc.documentElement, { attributes: true, attributeFilter: [ATRIBUTO_LARGO] });

  return () => {
    obs?.disconnect();
    doc.removeEventListener("DOMContentLoaded", ajustar);
    visao?.removeEventListener("storage", aoMudar);
    visao?.removeEventListener("resize", ajustar);
    visao?.removeEventListener("load", ajustar);
    doc.documentElement.removeAttribute(ATRIBUTO_LARGO);
    for (const t of doc.querySelectorAll(`table[${ATRIBUTO_TABELA_LARGA}]`)) t.removeAttribute(ATRIBUTO_TABELA_LARGA);
    for (const s of doc.querySelectorAll(`style[${MARCA_ESTILO_TABELAS}]`)) s.remove();
  };
}

export const CLASSE_ACAO = "spro-doc-acao";
export const CLASSE_GRUPO = "spro-doc-acoes";
export const ATRIBUTO_ROTULO = "data-spro-rotulo";
/** No grupo: marca a rolagem do documento; o CSS some com os rótulos e deixa só os ícones. */
export const ATRIBUTO_COMPACTO = "data-spro-compacto";
/** No grupo: o iframe da visualização não mostra um documento (formulário, capa do processo...); o CSS esconde o grupo. */
export const ATRIBUTO_SEM_DOCUMENTO = "data-spro-sem-documento";
const LIMITE_ROLAGEM = 16;

/**
 * O iframe da visualização está mostrando um documento (interno ou externo)? O SEI Pro cria "Abrir em nova aba" e os de
 * baixar quando o nó selecionado da árvore é um documento, e ele continua selecionado quando o usuário abre um formulário
 * (Incluir em Bloco, Enviar Processo...) naquele iframe: aí os botões não têm o que abrir nem baixar. Sem iframe, ou com
 * um que não dá para ler (outra origem), vale "sim": só some quando se sabe que a tela não é de documento.
 */
export function iframeMostraDocumento(doc: Document): boolean {
  const iframe = doc.querySelector<HTMLIFrameElement>("iframe#ifrVisualizacao, iframe[name=ifrVisualizacao]");
  if (!iframe) return true;
  try {
    const dentro = iframe.contentWindow?.location;
    if (!dentro) return true;
    return /[?&]acao=documento_visualizar\b/.test(dentro.search);
  } catch {
    return true;
  }
}

/** Rótulo curto de um botão só de ícone, a partir do tooltip do SEI Pro ("Baixar documento (DOCX)" -> "Baixar DOCX"). */
export function rotuloDoBotao(tooltip: string): string {
  const m = /Baixar documento \(([^)]+)\)/i.exec(tooltip);
  if (m) return `Baixar ${m[1]}`;
  if (/Google Docs/i.test(tooltip)) return "Google Docs";
  return "";
}

/**
 * Na tela da visualização: o grupo de botões no canto do documento. O SEI Pro põe "Abrir documento em nova aba" e
 * os de baixar (HTML, DOCX) em posição absoluta, cada um com a sua margem; aqui eles entram num grupo só, em linha,
 * com o botão de largura na frente e o mesmo estilo. Os que só têm ícone ganham rótulo. O botão de largura alterna
 * o papel estreito e a largura total e avisa também o iframe do documento (que ouve o `storage` só quando a mudança
 * vem de OUTRO documento).
 */
export function iniciarBotaoLargura(doc: Document, armazem: Armazem): () => void {
  let botao: HTMLButtonElement | null = null;
  let grupo: HTMLElement | null = null;
  let largo = lerLargo(armazem);

  const rotular = () => {
    if (!botao) return;
    botao.textContent = largo ? ROTULO_LARGO : ROTULO_ESTREITO;
    botao.setAttribute("aria-pressed", String(largo));
    botao.title = largo ? DICA_LARGO : DICA_ESTREITO;
  };

  const criarBotao = (): HTMLButtonElement => {
    const b = doc.createElement("button");
    b.type = "button";
    b.className = `${CLASSE_BOTAO} ${CLASSE_ACAO}`;
    b.addEventListener("click", () => {
      largo = !largo;
      gravarLargo(armazem, largo);
      for (const f of doc.querySelectorAll("iframe")) {
        try {
          if (f.contentDocument) aplicarLargura(f.contentDocument, largo);
        } catch {
          /* iframe de outra origem */
        }
      }
      rotular();
    });
    return b;
  };

  /** Rolagem do documento (no iframe) ou da própria tela: rolou, os botões ficam só com o ícone. */
  const ligados = new WeakSet<object>();
  const compactar = (rolou: boolean) => {
    if (!grupo) return;
    if (rolou) grupo.setAttribute(ATRIBUTO_COMPACTO, "");
    else grupo.removeAttribute(ATRIBUTO_COMPACTO);
  };
  const topoDe = (alvo: EventTarget | null): number => {
    const el = alvo as { scrollingElement?: Element | null; scrollTop?: number; documentElement?: Element } | null;
    return el?.scrollingElement?.scrollTop ?? el?.documentElement?.scrollTop ?? el?.scrollTop ?? 0;
  };
  const vigiarRolagem = () => {
    if (!ligados.has(doc)) {
      ligados.add(doc);
      doc.addEventListener("scroll", (ev) => compactar(topoDe(ev.target) > LIMITE_ROLAGEM), true);
    }
    for (const f of doc.querySelectorAll("iframe")) {
      let dentro: Document | null = null;
      try {
        dentro = f.contentDocument;
      } catch {
        /* outra origem */
      }
      if (!dentro || ligados.has(dentro)) continue;
      ligados.add(dentro);
      compactar(topoDe(dentro) > LIMITE_ROLAGEM);
      dentro.addEventListener("scroll", () => compactar(topoDe(dentro) > LIMITE_ROLAGEM), true);
    }
  };

  const sincronizarVisibilidade = () => {
    if (!grupo) return;
    if (iframeMostraDocumento(doc)) grupo.removeAttribute(ATRIBUTO_SEM_DOCUMENTO);
    else grupo.setAttribute(ATRIBUTO_SEM_DOCUMENTO, "");
  };

  const garantir = () => {
    const ancoras = [...doc.querySelectorAll<HTMLElement>(ALVO)];
    const primeira = ancoras[0];
    if (!primeira?.parentElement) return;
    if (!grupo || !grupo.isConnected) {
      grupo = doc.createElement("div");
      grupo.className = CLASSE_GRUPO;
      primeira.before(grupo);
    }
    if (!botao || !botao.isConnected) {
      botao = criarBotao();
      grupo.prepend(botao);
      rotular();
    }
    for (const a of ancoras) {
      if (a.parentElement !== grupo) grupo.append(a);
      a.classList.add(CLASSE_ACAO);
      if (!a.hasAttribute(ATRIBUTO_ROTULO)) {
        const rotulo = rotuloDoBotao(a.getAttribute("onmouseover") ?? "");
        if (rotulo) a.setAttribute(ATRIBUTO_ROTULO, rotulo);
      }
    }
    sincronizarVisibilidade();
  };

  garantir();
  vigiarRolagem();
  // O iframe troca de documento (e de Document): religa a vigia quando ele termina de carregar.
  const aoCarregar = () => {
    compactar(false);
    vigiarRolagem();
    sincronizarVisibilidade();
  };
  doc.addEventListener("load", aoCarregar, true);
  const Obs = doc.defaultView?.MutationObserver ?? (typeof MutationObserver === "function" ? MutationObserver : null);
  const obs = Obs && doc.body ? new Obs(garantir) : null;
  obs?.observe(doc.body, { childList: true, subtree: true });

  return () => {
    obs?.disconnect();
    doc.removeEventListener("load", aoCarregar, true);
    for (const a of doc.querySelectorAll<HTMLElement>(`.${CLASSE_ACAO}`)) {
      a.classList.remove(CLASSE_ACAO);
      a.removeAttribute(ATRIBUTO_ROTULO);
    }
    if (grupo) {
      // Devolve as âncoras do SEI Pro ao lugar de onde vieram (antes do grupo) e tira o que é nosso.
      for (const a of [...grupo.querySelectorAll(ALVO)]) grupo.before(a);
      grupo.remove();
    }
    botao = null;
    grupo = null;
  };
}
