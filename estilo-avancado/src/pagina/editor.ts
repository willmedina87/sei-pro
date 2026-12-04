/**
 * Marca as extremidades visuais (.spro-tb-inicio / .spro-tb-fim) de cada grupo
 * de botoes da barra do CKEditor 5 sem reparentar nenhum no nativo do editor.
 * Assim, mesmo quando um grupo quebra de linha em telas menores, cada trecho
 * mantem bordas arredondadas fechadas e separadores no inicio de linha nao
 * deixam recuo fantasma.
 */

const CLASSE_INICIO = "spro-tb-inicio";
const CLASSE_FIM = "spro-tb-fim";
const CLASSE_SEP_OCULTO = "spro-tb-sep-oculto";
const ATTR_AGRUPADA = "data-spro-tb-agrupada";
const SELETOR_ITENS = ".ck.ck-toolbar > .ck-toolbar__items";

const ehSeparador = (el: Element): boolean => el.classList.contains("ck-toolbar__separator");
const ehAuxiliarOculto = (el: Element): boolean =>
  el.classList.contains("divAlignText") || el.classList.contains("divQuickTable");

export function atualizarGruposBarraEditor(container: HTMLElement): void {
  const filhos = Array.from(container.children) as HTMLElement[];
  for (const el of filhos) {
    el.classList.remove(CLASSE_INICIO, CLASSE_FIM, CLASSE_SEP_OCULTO);
  }

  // Filtra apenas itens reais e separadores visiveis (sem botoes display:none)
  const relevantes: HTMLElement[] = [];
  for (const el of filhos) {
    if (ehAuxiliarOculto(el)) continue;
    if (ehSeparador(el)) {
      relevantes.push(el);
      continue;
    }
    if (el.hidden || el.style.display === "none") continue;
    if (el.offsetWidth === 0 && el.offsetHeight === 0) continue;
    relevantes.push(el);
  }

  // Oculta separadores redundantes (inicio, fim ou consecutivos)
  let anteriorEhSep = true;
  for (let i = 0; i < relevantes.length; i++) {
    const el = relevantes[i];
    if (ehSeparador(el)) {
      if (anteriorEhSep) el.classList.add(CLASSE_SEP_OCULTO);
      anteriorEhSep = true;
    } else {
      anteriorEhSep = false;
    }
  }
  for (let i = relevantes.length - 1; i >= 0; i--) {
    const el = relevantes[i];
    if (ehSeparador(el)) el.classList.add(CLASSE_SEP_OCULTO);
    else break;
  }

  // Detecta quebras de linha e aplica inicio/fim por segmento visual
  let ultimoItem: HTMLElement | null = null;
  let ultimoTop = -1;
  let sepPendente: HTMLElement | null = null;

  for (const el of relevantes) {
    if (ehSeparador(el)) {
      if (el.classList.contains(CLASSE_SEP_OCULTO)) continue;
      if (ultimoItem) {
        ultimoItem.classList.add(CLASSE_FIM);
        ultimoItem = null;
      }
      sepPendente = el;
      continue;
    }

    const top = el.offsetTop;
    if (sepPendente && ultimoTop !== -1 && top !== ultimoTop) {
      // Separador caiu antes de uma nova linha: esconde para a linha comecar alinhada
      sepPendente.classList.add(CLASSE_SEP_OCULTO);
    }
    sepPendente = null;

    if (!ultimoItem) {
      el.classList.add(CLASSE_INICIO);
    } else if (top !== ultimoTop) {
      // Quebra de linha dentro do mesmo grupo: fecha o anterior e abre este
      ultimoItem.classList.add(CLASSE_FIM);
      el.classList.add(CLASSE_INICIO);
    }

    ultimoItem = el;
    ultimoTop = top;
  }

  if (ultimoItem) ultimoItem.classList.add(CLASSE_FIM);
  container.setAttribute(ATTR_AGRUPADA, "1");
}

function limparGruposBarraEditor(doc: Document): void {
  for (const container of Array.from(doc.querySelectorAll<HTMLElement>(SELETOR_ITENS))) {
    container.removeAttribute(ATTR_AGRUPADA);
    for (const el of Array.from(container.children)) {
      el.classList.remove(CLASSE_INICIO, CLASSE_FIM, CLASSE_SEP_OCULTO);
    }
  }
}

export function iniciarAgrupamentoBarraEditor(doc: Document): () => void {
  let parado = false;
  let rafId = 0;
  const observados = new Set<HTMLElement>();
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => agendar()) : null;

  const varrer = () => {
    rafId = 0;
    if (parado) return;
    const containers = Array.from(doc.querySelectorAll<HTMLElement>(SELETOR_ITENS));
    for (const c of containers) {
      if (ro && !observados.has(c)) {
        observados.add(c);
        ro.observe(c);
      }
      atualizarGruposBarraEditor(c);
    }
  };

  const agendar = () => {
    if (parado || rafId) return;
    rafId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(varrer) : (setTimeout(varrer, 16) as unknown as number);
  };

  const aoEventoPronto = () => agendar();
  doc.addEventListener("spro-editor-toolbar-ready", aoEventoPronto);
  doc.defaultView?.addEventListener("resize", agendar);

  // Checagens pontuais na inicializacao (o CK5 e o addButton montam assincronamente)
  const timers = [0, 350, 1000, 2200].map((ms) => setTimeout(agendar, ms));

  return () => {
    parado = true;
    for (const t of timers) clearTimeout(t);
    if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    ro?.disconnect();
    observados.clear();
    doc.removeEventListener("spro-editor-toolbar-ready", aoEventoPronto);
    doc.defaultView?.removeEventListener("resize", agendar);
    limparGruposBarraEditor(doc);
  };
}
