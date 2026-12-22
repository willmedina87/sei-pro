/**
 * Motor determinístico e 100% local de diff do monitor de processos.
 *
 * Sem chamadas de rede, sem efeitos colaterais e sem mutação das entradas.
 * Bloqueia processos `"sigiloso"` na triagem inicial (contabilizando-os sem
 * nunca incluí-los nos snapshots ou alertas) e extrai prazos diretamente dos
 * `sinais` do Controle de Processos do SEI respeitando precedência e datas
 * civis válidas.
 */

import { deISO, diferencaDias, formatarData, hojeISO } from "@comum/datas/dias";
import type {
  AlertaMonitor,
  ItemCaixaBruto,
  OpcoesDiff,
  ResultadoDiff,
  SeveridadeAlerta,
  SnapshotProcesso,
  UltimoAndamento,
} from "./tipos";

const MS_POR_DIA = 86_400_000;
const LIMIAR_PRAZO_PADRAO = 3;
const LIMIAR_PARADO_PADRAO = 10;

const RE_DATA_BR_GLOBAL = /(?<!\d)(\d{2})\/(\d{2})\/(\d{4})(?!\d)/g;
const RE_ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const RE_CONTROLE_PRAZO = /^\s*Controle\s+de\s+Prazo\b/i;
const RE_RETORNO_PROGRAMADO = /^\s*(?:Retorno\s+Programado|Para\s+Devolver|Aguardando\s+Retorno)\b/i;
const RE_ANOTACAO = /^\s*Anota[c\u00E7][a\u00E3]o\b/i;
const RE_MARCADOR = /^\s*Marcador\b/i;
const RE_CONCLUIDO = /\bconclu[i\u00ED]d[oa]\b/i;
const RE_ATE_DATA = /(?<!\p{L})at[e\u00E9](?!\p{L})\s*(?:o\s+dia\s+|dia\s+)?[:\-]?\s*(?<!\d)(\d{2})\/(\d{2})\/(\d{4})(?!\d)(?:\s+(?:[a\u00E0]s\s+)?([01]?\d|2[0-3]):([0-5]\d))?/giu;
const RE_ATE_DATA_BRUTA = /(?<!\p{L})at[e\u00E9](?!\p{L})\s*(?:o\s+dia\s+|dia\s+)?[:\-]?\s*(?<!\d)\d{2}\/\d{2}\/\d{4}(?!\d)/iu;
const RE_ATE_PALAVRA = /(?<!\p{L})at[e\u00E9](?!\p{L})/iu;
const RE_DOC_NOVO_SINAL = /documento foi inclu/i;
const RE_CONTAGEM_PRAZO = /\s*\((?:atrasado\s+\d+\s+dias?|\d+\s+dias?|at[e\u00E9]\s+hoje)\)/gi;

function validarDataBR(diaStr: string, mesStr: string, anoStr: string): string | null {
  const d = Number(diaStr);
  const m = Number(mesStr);
  const a = Number(anoStr);
  if (!Number.isInteger(d) || !Number.isInteger(m) || !Number.isInteger(a)) return null;
  if (a < 1900 || a > 2999 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const iso = `${anoStr}-${mesStr}-${diaStr}`;
  try {
    return hojeISO(deISO(iso)) === iso ? iso : null;
  } catch {
    return null;
  }
}

function validarDataISO(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const m = RE_ISO.exec(iso.trim());
  if (!m) return undefined;
  return validarDataBR(m[3]!, m[2]!, m[1]!) ?? undefined;
}

function coletarDatasBR(texto: string, destino: string[]): void {
  for (const m of texto.matchAll(RE_DATA_BR_GLOBAL)) {
    const iso = validarDataBR(m[1]!, m[2]!, m[3]!);
    if (iso) destino.push(iso);
  }
}

function menorISO(datas: readonly string[]): string | undefined {
  if (!datas.length) return undefined;
  return [...datas].sort()[0];
}

/**
 * Extrai a data de prazo (`YYYY-MM-DD`) a partir dos `sinais` da caixa do SEI.
 *
 * Precedência (espelhando `prazos/src/modelo/fusao.ts`):
 * 1. `Controle de Prazo` ativo (ignora prazos concluídos).
 * 2. `Retorno Programado` / `Para Devolver` / `Aguardando Retorno` (ignora concluídos).
 * 3. `Marcador` (ou sinal avulso) contendo palavra inteira `ate`/`até` + data válida.
 *
 * `Anotação` é sempre ignorada porque carrega data/hora de criação.
 */
export function extrairPrazoDosSinais(sinais: readonly string[]): string | undefined {
  const nativos: string[] = [];
  const retornos: string[] = [];
  const marcadores: string[] = [];

  for (const bruto of sinais) {
    if (typeof bruto !== "string") continue;
    const s = bruto.replace(/\r\n?/g, "\n").trim();
    if (!s) continue;
    if (RE_ANOTACAO.test(s)) continue;

    if (RE_CONTROLE_PRAZO.test(s)) {
      if (RE_CONCLUIDO.test(s)) continue;
      coletarDatasBR(s, nativos);
      continue;
    }

    if (RE_RETORNO_PROGRAMADO.test(s)) {
      if (RE_CONCLUIDO.test(s)) continue;
      coletarDatasBR(s, retornos);
      continue;
    }

    if (RE_MARCADOR.test(s) || RE_ATE_PALAVRA.test(s)) {
      for (const m of s.matchAll(RE_ATE_DATA)) {
        const iso = validarDataBR(m[1]!, m[2]!, m[3]!);
        if (iso) marcadores.push(iso);
      }
      if (RE_MARCADOR.test(s) && RE_ATE_PALAVRA.test(s) && !RE_ATE_DATA_BRUTA.test(s)) {
        coletarDatasBR(s, marcadores);
      }
    }
  }

  return menorISO(nativos) ?? menorISO(retornos) ?? menorISO(marcadores);
}

function ehItemSigiloso(item: ItemCaixaBruto): boolean {
  if (item.sigiloso === true) return true;
  if (typeof item.nivel === "string" && item.nivel.trim().toLowerCase() === "sigiloso") return true;
  return false;
}

/**
 * Converte itens brutos da caixa em `SnapshotProcesso`, aplicando o bloqueio
 * duro de processos sigilosos e preservando `vistoEm`/`ultimaMudancaEm`.
 */
export function triarItensCaixa(
  itens: readonly ItemCaixaBruto[],
  unidadePadrao: string,
  anteriores: ReadonlyMap<string, SnapshotProcesso>,
  agora: number,
): { candidatos: SnapshotProcesso[]; sigilososBloqueados: number } {
  let sigilososBloqueados = 0;
  const bloqueados = new Set<string>();
  const porProtocolo = new Map<string, SnapshotProcesso>();
  const unidadeFallback = unidadePadrao.trim();

  for (const item of itens) {
    const protocolo = (item.protocolo ?? "").trim();

    if (ehItemSigiloso(item)) {
      sigilososBloqueados += 1;
      if (protocolo) {
        bloqueados.add(protocolo);
        porProtocolo.delete(protocolo);
      }
      continue;
    }

    if (!protocolo || bloqueados.has(protocolo)) continue;

    const prev = anteriores.get(protocolo);
    const sinais = Array.isArray(item.sinais)
      ? item.sinais.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const interessados = Array.isArray(item.interessados)
      ? item.interessados.map((s) => String(s).trim()).filter(Boolean)
      : undefined;
    const prazoISO = validarDataISO(item.prazoISO) ?? extrairPrazoDosSinais(sinais);
    const totalDocumentos =
      typeof item.totalDocumentos === "number" &&
      Number.isFinite(item.totalDocumentos) &&
      item.totalDocumentos >= 0
        ? Math.floor(item.totalDocumentos)
        : undefined;
    const ultimoAndamento: UltimoAndamento | undefined = item.ultimoAndamento
      ? {
          data: item.ultimoAndamento.data.trim(),
          unidade: item.ultimoAndamento.unidade.trim(),
          descricao: item.ultimoAndamento.descricao.trim(),
        }
      : undefined;

    const snapshot: SnapshotProcesso = {
      protocolo,
      grupo: item.grupo === "gerados" ? "gerados" : "recebidos",
      nivel: item.nivel === "restrito" ? "restrito" : "publico",
      tipo: (item.tipo ?? "").trim(),
      especificacao: (item.especificacao ?? "").trim(),
      unidade: (item.unidade ?? "").trim() || unidadeFallback,
      atribuido: (item.atribuido ?? "").trim(),
      novo: item.novo === true,
      documentoNovo: item.documentoNovo === true,
      sinais,
      vistoEm: prev ? prev.vistoEm : agora,
      ultimaMudancaEm: prev ? prev.ultimaMudancaEm : agora,
      capturadoEm: agora,
    };

    if (interessados && interessados.length > 0) snapshot.interessados = interessados;
    if (prazoISO !== undefined) snapshot.prazoISO = prazoISO;
    if (totalDocumentos !== undefined) snapshot.totalDocumentos = totalDocumentos;
    if (ultimoAndamento !== undefined) snapshot.ultimoAndamento = ultimoAndamento;

    porProtocolo.set(protocolo, snapshot);
  }

  return { candidatos: [...porProtocolo.values()], sigilososBloqueados };
}

function hashCurto(texto: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < texto.length; i += 1) {
    h ^= texto.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function normalizarSinaisParaDiff(sinais: readonly string[]): string[] {
  const unicos = new Set<string>();
  for (const s of sinais) {
    if (RE_DOC_NOVO_SINAL.test(s)) continue;
    const limpo = s
      .replace(RE_CONTAGEM_PRAZO, "")
      .replace(/\s+/g, " ")
      .trim();
    if (limpo) unicos.add(limpo);
  }
  return [...unicos].sort();
}

function listasIguais(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function andamentoIgual(a: UltimoAndamento | undefined, b: UltimoAndamento | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.data === b.data && a.unidade === b.unidade && a.descricao === b.descricao;
}

function formatarAndamento(a: UltimoAndamento): string {
  return `${a.data} (${a.unidade}): ${a.descricao}`;
}

function pluralDias(n: number): string {
  return n === 1 ? "1 dia" : `${n} dias`;
}

function pesoSeveridade(s: SeveridadeAlerta): number {
  if (s === "alta") return 0;
  if (s === "media") return 1;
  return 2;
}

/**
 * Calcula snapshots atualizados, alertas determinísticos e resumo da varredura
 * comparando o estado anterior com os itens atuais da caixa.
 */
export function calcularDiffMonitor(
  escopo: string,
  anteriores: readonly SnapshotProcesso[],
  brutos: readonly ItemCaixaBruto[],
  unidadeAtual: string,
  alertasAnteriores: readonly AlertaMonitor[] = [],
  opcoes: OpcoesDiff = {},
): ResultadoDiff {
  const agora = opcoes.agora ?? Date.now();
  const hoje = validarDataISO(opcoes.hojeISO) ?? hojeISO(new Date(agora));
  const limiarPrazoDias = opcoes.limiarPrazoDias ?? LIMIAR_PRAZO_PADRAO;
  const limiarParadoDias = opcoes.limiarParadoDias ?? LIMIAR_PARADO_PADRAO;

  const anterioresMap = new Map<string, SnapshotProcesso>(
    anteriores.map((s) => [s.protocolo, s]),
  );
  const ehBaseline = anteriores.length === 0;
  const alertasPrevMap = new Map<string, AlertaMonitor>(
    alertasAnteriores.map((a) => [a.id, a]),
  );

  const { candidatos, sigilososBloqueados } = triarItensCaixa(
    brutos,
    unidadeAtual,
    anterioresMap,
    agora,
  );

  const snapshots: SnapshotProcesso[] = [];
  const alertas: AlertaMonitor[] = [];

  const emitir = (base: Omit<AlertaMonitor, "detectadoEm" | "lido">): void => {
    const prevAlerta = alertasPrevMap.get(base.id);
    alertas.push({
      ...base,
      detectadoEm: prevAlerta ? prevAlerta.detectadoEm : agora,
      lido: prevAlerta ? prevAlerta.lido === true : false,
    });
  };

  for (const candidato of candidatos) {
    const prev = anterioresMap.get(candidato.protocolo);
    let houveMudanca = false;

    // 1. Processo novo (somente em varreduras incrementais)
    if (!ehBaseline && !prev) {
      houveMudanca = true;
      const rotuloTipo = candidato.tipo || "Processo";
      const sufixoEsp = candidato.especificacao ? ` — ${candidato.especificacao}` : "";
      emitir({
        id: `processo_novo:${candidato.protocolo}`,
        protocolo: candidato.protocolo,
        nivel: candidato.nivel,
        tipo: "processo_novo",
        severidade: "info",
        titulo: "Novo processo na caixa",
        antes: "Ausente no snapshot anterior",
        depois: `${rotuloTipo}${sufixoEsp} (${candidato.unidade})`,
      });
    }

    if (prev) {
      // 2. Novo andamento
      const andamentoMudou =
        candidato.ultimoAndamento !== undefined &&
        !andamentoIgual(prev.ultimoAndamento, candidato.ultimoAndamento);
      const marcadoNaoVisualizado = !prev.novo && candidato.novo;
      const prevSinaisNorm = normalizarSinaisParaDiff(prev.sinais);
      const atualSinaisNorm = normalizarSinaisParaDiff(candidato.sinais);
      const sinaisMudaram = !listasIguais(prevSinaisNorm, atualSinaisNorm);

      if (andamentoMudou || marcadoNaoVisualizado || sinaisMudaram) {
        houveMudanca = true;
        let antes: string;
        let depois: string;

        if (andamentoMudou && candidato.ultimoAndamento) {
          antes = prev.ultimoAndamento
            ? formatarAndamento(prev.ultimoAndamento)
            : "Sem andamento anterior registrado";
          depois = formatarAndamento(candidato.ultimoAndamento);
        } else if (marcadoNaoVisualizado) {
          antes = "Visualizado na caixa";
          depois = "Marcado como não visualizado (nova movimentação)";
        } else {
          antes = prevSinaisNorm.length ? prevSinaisNorm.join("; ") : "Sem sinais anteriores";
          depois = atualSinaisNorm.length ? atualSinaisNorm.join("; ") : "Sinais removidos";
        }

        emitir({
          id: `novo_andamento:${candidato.protocolo}:${hashCurto(depois)}`,
          protocolo: candidato.protocolo,
          nivel: candidato.nivel,
          tipo: "novo_andamento",
          severidade: "media",
          titulo: "Novo andamento detectado",
          antes,
          depois,
        });
      }

      // 3. Novo documento
      const aumentouTotal =
        prev.totalDocumentos !== undefined &&
        candidato.totalDocumentos !== undefined &&
        candidato.totalDocumentos > prev.totalDocumentos;
      const sinalDocNovo = !prev.documentoNovo && candidato.documentoNovo;

      if (aumentouTotal && prev.totalDocumentos !== undefined && candidato.totalDocumentos !== undefined) {
        houveMudanca = true;
        const delta = candidato.totalDocumentos - prev.totalDocumentos;
        emitir({
          id: `novo_documento:${candidato.protocolo}:total:${candidato.totalDocumentos}`,
          protocolo: candidato.protocolo,
          nivel: candidato.nivel,
          tipo: "novo_documento",
          severidade: "media",
          titulo: "Novo documento no processo",
          antes: `${prev.totalDocumentos} documento(s)`,
          depois: `${candidato.totalDocumentos} documento(s) (+${delta})`,
        });
      } else if (sinalDocNovo) {
        houveMudanca = true;
        emitir({
          id: `novo_documento:${candidato.protocolo}:sinal`,
          protocolo: candidato.protocolo,
          nivel: candidato.nivel,
          tipo: "novo_documento",
          severidade: "media",
          titulo: "Novo documento no processo",
          antes: "Sem indicador de documento novo",
          depois: "Documento incluído ou assinado na unidade",
        });
      }

      // 4. Mudança de atribuição
      if (prev.atribuido !== candidato.atribuido) {
        houveMudanca = true;
        emitir({
          id: `mudanca_atribuicao:${candidato.protocolo}:${prev.atribuido}->${candidato.atribuido}`,
          protocolo: candidato.protocolo,
          nivel: candidato.nivel,
          tipo: "mudanca_atribuicao",
          severidade: "media",
          titulo: "Mudança de atribuição",
          antes: prev.atribuido || "Sem atribuição",
          depois: candidato.atribuido || "Sem atribuição",
        });
      }

      // 5. Mudança de unidade
      if (prev.unidade !== candidato.unidade) {
        houveMudanca = true;
        emitir({
          id: `mudanca_unidade:${candidato.protocolo}:${prev.unidade}->${candidato.unidade}`,
          protocolo: candidato.protocolo,
          nivel: candidato.nivel,
          tipo: "mudanca_unidade",
          severidade: "media",
          titulo: "Mudança de unidade",
          antes: prev.unidade || "Sem unidade",
          depois: candidato.unidade || "Sem unidade",
        });
      }
    }

    // 6 e 7. Prazos (avaliados inclusive na varredura baseline; não resetam ultimaMudancaEm)
    if (candidato.prazoISO) {
      const diasPrazo = diferencaDias(hoje, candidato.prazoISO);
      const dataBR = formatarData(candidato.prazoISO);

      if (diasPrazo < 0) {
        emitir({
          id: `prazo_vencido:${candidato.protocolo}:${candidato.prazoISO}`,
          protocolo: candidato.protocolo,
          nivel: candidato.nivel,
          tipo: "prazo_vencido",
          severidade: "alta",
          titulo: "Prazo vencido",
          antes: `Prazo em ${dataBR}`,
          depois: `Vencido há ${pluralDias(Math.abs(diasPrazo))}`,
          diasPrazo,
        });
      } else if (diasPrazo <= limiarPrazoDias) {
        emitir({
          id: `prazo_critico:${candidato.protocolo}:${candidato.prazoISO}`,
          protocolo: candidato.protocolo,
          nivel: candidato.nivel,
          tipo: "prazo_critico",
          severidade: diasPrazo <= 1 ? "alta" : "media",
          titulo: diasPrazo === 0 ? "Prazo vence hoje" : "Prazo crítico",
          antes: `Prazo em ${dataBR}`,
          depois: diasPrazo === 0 ? "Vence hoje" : `Vence em ${pluralDias(diasPrazo)}`,
          diasPrazo,
        });
      }
    }

    // 8. Processo parado (avaliado após eventual reset de ultimaMudancaEm)
    const ultimaMudancaEm = houveMudanca ? agora : candidato.ultimaMudancaEm;
    const diasParado = Math.floor(Math.max(0, agora - ultimaMudancaEm) / MS_POR_DIA);
    if (diasParado >= limiarParadoDias) {
      const dataUltimaISO = hojeISO(new Date(ultimaMudancaEm));
      emitir({
        id: `processo_parado:${candidato.protocolo}:${dataUltimaISO}`,
        protocolo: candidato.protocolo,
        nivel: candidato.nivel,
        tipo: "processo_parado",
        severidade: "media",
        titulo: "Processo parado",
        antes: `Última movimentação em ${formatarData(dataUltimaISO)}`,
        depois: `Sem movimentação há ${pluralDias(diasParado)}`,
        diasParado,
      });
    }

    snapshots.push(houveMudanca ? { ...candidato, ultimaMudancaEm } : candidato);
  }

  alertas.sort((a, b) => {
    const porSev = pesoSeveridade(a.severidade) - pesoSeveridade(b.severidade);
    if (porSev !== 0) return porSev;
    const prazoA = a.diasPrazo ?? Infinity;
    const prazoB = b.diasPrazo ?? Infinity;
    if (prazoA !== prazoB) return prazoA - prazoB;
    const porProto = a.protocolo.localeCompare(b.protocolo);
    if (porProto !== 0) return porProto;
    return a.tipo.localeCompare(b.tipo);
  });

  const novosAlertas = alertas.filter((a) => !alertasPrevMap.has(a.id)).length;
  const restritosDetectados = snapshots.filter((s) => s.nivel === "restrito").length;

  return {
    snapshots,
    alertas,
    resumo: {
      escopo,
      executadaEm: agora,
      totalInspecionados: brutos.length,
      sigilososBloqueados,
      restritosDetectados,
      novosAlertas,
    },
  };
}
