import { parseHTML } from "linkedom";
import { atualizarGruposBarraEditor } from "../src/pagina/editor";
import { checar, secao } from "./util";

export function verificarEditor(): void {
  secao("barra do editor: containers por finalidade");
  const { document: doc } = parseHTML(
    `<div class="ck ck-toolbar"><div class="ck-toolbar__items">
      <button id="bFonte" class="ck ck-button">Fonte</button>
      <span id="s1" class="ck ck-toolbar__separator"></span>
      <button id="bSalvar" class="ck ck-button">Salvar</button>
      <span id="s2" class="ck ck-toolbar__separator"></span>
      <span id="s2dup" class="ck ck-toolbar__separator"></span>
      <button id="bN" class="ck ck-button">N</button>
      <div id="aux" class="divAlignText" style="display:none"></div>
      <button id="bI" class="ck ck-button">I</button>
      <button id="bWrap" class="ck ck-button">S</button>
      <span id="sFim" class="ck ck-toolbar__separator"></span>
    </div></div>`,
  ) as unknown as { document: Document };

  const items = doc.querySelector<HTMLElement>(".ck-toolbar__items")!;
  const definirLayout = (id: string, top: number) => {
    const el = doc.getElementById(id)!;
    Object.defineProperty(el, "offsetWidth", { value: 32, configurable: true });
    Object.defineProperty(el, "offsetHeight", { value: 36, configurable: true });
    Object.defineProperty(el, "offsetTop", { value: top, configurable: true });
  };
  definirLayout("bFonte", 0);
  definirLayout("bSalvar", 0);
  definirLayout("bN", 0);
  definirLayout("bI", 0);
  definirLayout("bWrap", 44);

  atualizarGruposBarraEditor(items);

  const cls = (id: string) => doc.getElementById(id)!.classList;
  checar("marca container como agrupado", items.getAttribute("data-spro-tb-agrupada") === "1");
  checar("botao isolado (Fonte) fecha inicio e fim", cls("bFonte").contains("spro-tb-inicio") && cls("bFonte").contains("spro-tb-fim"));
  checar("botao isolado (Salvar) fecha inicio e fim", cls("bSalvar").contains("spro-tb-inicio") && cls("bSalvar").contains("spro-tb-fim"));
  checar("separador duplicado e final sao ocultados", cls("s2dup").contains("spro-tb-sep-oculto") && cls("sFim").contains("spro-tb-sep-oculto"));
  checar("separador util permanece visivel", !cls("s1").contains("spro-tb-sep-oculto") && !cls("s2").contains("spro-tb-sep-oculto"));
  checar("grupo com quebra de linha fecha no ultimo da linha 1 (bI) e reabre na linha 2 (bWrap)",
    cls("bN").contains("spro-tb-inicio") &&
    !cls("bN").contains("spro-tb-fim") &&
    !cls("bI").contains("spro-tb-inicio") &&
    cls("bI").contains("spro-tb-fim") &&
    cls("bWrap").contains("spro-tb-inicio") &&
    cls("bWrap").contains("spro-tb-fim"),
  );
  checar("divAlignText oculta e ignorada", !cls("aux").contains("spro-tb-inicio") && !cls("aux").contains("spro-tb-fim"));
}
