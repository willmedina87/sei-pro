/**
 * Testes unitários do Monitor Local com Estado (`src/monitor/{diff,store}.ts`)
 * e do repasse seguro de `documentoNovo` em `OPERACOES["caixa.listar"]`.
 *
 * Cobre:
 * - Grupo A: `extrairPrazoDosSinais` (precedência, concluído, falsos positivos, datas civis)
 * - Grupo B: `triarItensCaixa` e bloqueio duro de processos sigilosos
 * - Grupo C: todos os 8 `TipoAlertaMonitor` (baseline vs incremental)
 * - Grupo D: preservação de estado lido, determinismo e zero chamadas de rede
 * - Grupo E: `criarStoreMemoria`, `criarStoreIndexedDB` (com fake IDBFactory),
 *   fallback silencioso e `criarStorePadrao`
 * - Grupo F: `OPERACOES["caixa.listar"]` repassa `documentoNovo` apenas em não sigilosos
 */

import { DOMParser } from "linkedom";
import { calcularDiffMonitor, extrairPrazoDosSinais, triarItensCaixa } from "../src/monitor/diff";
import { BANCO_MONITOR, criarStoreIndexedDB, criarStoreMemoria, criarStorePadrao } from "../src/monitor/store";
import type { AlertaMonitor, ItemCaixaBruto, ResumoVarredura, SnapshotProcesso } from "../src/monitor/tipos";
import { OPERACOES } from "../src/ponte/operacoes";
import type { Pagina } from "@nucleo/sessao/http";
import type { Sei } from "@nucleo/sei";
import { checar, secao } from "./util";

const MS_DIA = 86_400_000;
const BASE_TS = Date.UTC(2026, 9, 10, 15, 0, 0); // 2026-10-10 15:00 UTC (12:00 BRT)
const BASE_HOJE = "2026-10-10";
const ESCOPO_A = "sei.org.gov.br::u1::PROAD";
const ESCOPO_B = "sei.org.gov.br::u1::PROPLAN";

function criarSnapshot(parcial: Partial<SnapshotProcesso> & { protocolo: string }): SnapshotProcesso {
  return {
    grupo: "recebidos",
    nivel: "publico",
    tipo: "Licitação",
    especificacao: "Pregão Eletrônico 01/2026",
    unidade: "PROAD/DGLC",
    atribuido: "",
    novo: false,
    documentoNovo: false,
    sinais: [],
    vistoEm: BASE_TS - 20 * MS_DIA,
    ultimaMudancaEm: BASE_TS - 2 * MS_DIA,
    capturadoEm: BASE_TS - MS_DIA,
    ...parcial,
  };
}

function criarAlerta(parcial: Partial<AlertaMonitor> & { id: string; protocolo: string }): AlertaMonitor {
  return {
    nivel: "publico",
    tipo: "prazo_critico",
    severidade: "media",
    titulo: "Prazo crítico",
    antes: "Prazo em 12/10/2026",
    depois: "Vence em 2 dias",
    detectadoEm: BASE_TS - MS_DIA,
    lido: false,
    diasPrazo: 2,
    ...parcial,
  };
}

interface FakeIDBStats {
  bancos: string[];
  lojasCriadas: string[];
  indicesCriados: string[];
  aberturas: number;
  fechamentos: number;
  fabrica: IDBFactory;
}

/**
 * Fake minimalista e determinístico de `IDBFactory` para testar o caminho real
 * de `criarStoreIndexedDB` em Node sem mutar globais nem instalar dependências.
 */
function criarFakeIDB(): FakeIDBStats {
  interface LojaInterna {
    keyPath: string;
    registros: Map<string, unknown>;
    indices: Map<string, string>;
  }

  const bancos = new Map<string, { versao: number; lojas: Map<string, LojaInterna> }>();
  const stats: FakeIDBStats = {
    bancos: [],
    lojasCriadas: [],
    indicesCriados: [],
    aberturas: 0,
    fechamentos: 0,
    fabrica: null as unknown as IDBFactory,
  };

  function criarPedido<T>(executar: () => T, aoTerminar?: () => void): IDBRequest<T> {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = executar();
        if (typeof req.onsuccess === "function") {
          (req.onsuccess as (ev: Event) => void)({ target: req } as unknown as Event);
        }
      } catch (e) {
        req.error = e;
        if (typeof req.onerror === "function") {
          (req.onerror as (ev: Event) => void)({ target: req } as unknown as Event);
        }
      } finally {
        aoTerminar?.();
      }
    });
    return req as unknown as IDBRequest<T>;
  }

  stats.fabrica = {
    open(nome: string, versao = 1): IDBOpenDBRequest {
      stats.aberturas += 1;
      if (!stats.bancos.includes(nome)) stats.bancos.push(nome);
      let banco = bancos.get(nome);
      const precisaUpgrade = !banco || banco.versao < versao;
      if (!banco) {
        banco = { versao, lojas: new Map() };
        bancos.set(nome, banco);
      } else if (precisaUpgrade) {
        banco.versao = versao;
      }

      const bancoAtual = banco;
      const db: Record<string, unknown> = {
        name: nome,
        version: bancoAtual.versao,
        objectStoreNames: {
          contains: (n: string) => bancoAtual.lojas.has(n),
        },
        createObjectStore(nomeLoja: string, opcoes?: { keyPath?: string }) {
          const loja: LojaInterna = {
            keyPath: opcoes?.keyPath ?? "id",
            registros: new Map(),
            indices: new Map(),
          };
          bancoAtual.lojas.set(nomeLoja, loja);
          stats.lojasCriadas.push(`${nome}:${nomeLoja}`);
          return {
            createIndex(nomeIndice: string, keyPath: string) {
              loja.indices.set(nomeIndice, keyPath);
              stats.indicesCriados.push(`${nome}:${nomeLoja}.${nomeIndice}`);
              return {};
            },
          };
        },
        transaction(_lojas: string | string[], _modo?: IDBTransactionMode) {
          let pendentes = 0;
          let encerrada = false;
          let agendada = false;

          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            abort() {
              if (encerrada) return;
              encerrada = true;
              queueMicrotask(() => {
                if (typeof tx.onabort === "function") {
                  (tx.onabort as (ev: Event) => void)({ target: tx } as unknown as Event);
                }
              });
            },
            objectStore(nomeLoja: string) {
              const loja = bancoAtual.lojas.get(nomeLoja);
              if (!loja) throw new Error(`ObjectStore inexistente: ${nomeLoja}`);

              const registrar = <T>(fn: () => T): IDBRequest<T> => {
                pendentes += 1;
                return criarPedido(fn, () => {
                  pendentes -= 1;
                  agendarConclusao();
                });
              };

              return {
                get(chave: string) {
                  return registrar(() => {
                    const v = loja.registros.get(String(chave));
                    return v === undefined ? undefined : structuredClone(v);
                  });
                },
                put(valor: Record<string, unknown>) {
                  return registrar(() => {
                    const copia = structuredClone(valor);
                    const k = String(copia[loja.keyPath]);
                    loja.registros.set(k, copia);
                    return k;
                  });
                },
                delete(chave: string) {
                  return registrar(() => {
                    loja.registros.delete(String(chave));
                    return undefined;
                  });
                },
                getAll() {
                  return registrar(() => [...loja.registros.values()].map((v) => structuredClone(v)));
                },
                index(nomeIndice: string) {
                  const campo = loja.indices.get(nomeIndice);
                  if (!campo) throw new Error(`Index inexistente: ${nomeIndice}`);
                  return {
                    getAll(consulta: unknown) {
                      return registrar(() => {
                        const saida: unknown[] = [];
                        for (const reg of loja.registros.values()) {
                          if ((reg as Record<string, unknown>)[campo] === consulta) {
                            saida.push(structuredClone(reg));
                          }
                        }
                        return saida;
                      });
                    },
                    getAllKeys(consulta: unknown) {
                      return registrar(() => {
                        const chaves: string[] = [];
                        for (const [k, reg] of loja.registros.entries()) {
                          if ((reg as Record<string, unknown>)[campo] === consulta) {
                            chaves.push(k);
                          }
                        }
                        return chaves;
                      });
                    },
                  };
                },
              };
            },
          };

          const agendarConclusao = (): void => {
            if (agendada || encerrada) return;
            agendada = true;
            setTimeout(() => {
              agendada = false;
              if (pendentes === 0 && !encerrada) {
                encerrada = true;
                if (typeof tx.oncomplete === "function") {
                  (tx.oncomplete as (ev: Event) => void)({ target: tx } as unknown as Event);
                }
              }
            }, 0);
          };

          agendarConclusao();
          return tx as unknown as IDBTransaction;
        },
        close() {
          stats.fechamentos += 1;
        },
      };

      const openReq: Record<string, unknown> = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };

      queueMicrotask(() => {
        if (precisaUpgrade && typeof openReq.onupgradeneeded === "function") {
          (openReq.onupgradeneeded as (ev: Event) => void)({ target: openReq } as unknown as Event);
        }
        if (typeof openReq.onsuccess === "function") {
          (openReq.onsuccess as (ev: Event) => void)({ target: openReq } as unknown as Event);
        }
      });

      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return stats;
}

export async function verificarMonitorDiff(): Promise<void> {
  // =========================================================================
  // Grupo A: extrairPrazoDosSinais (casos 1 a 7)
  // =========================================================================
  secao("monitor: extrairPrazoDosSinais — prazos nativos, retornos, marcadores e validacao");

  // Caso 1: Controle de Prazo ativo
  checar(
    "Controle de Prazo com dias restantes extrai ISO",
    extrairPrazoDosSinais(["Controle de Prazo / usuario02 16/10/2026 (6 dias)"]) === "2026-10-16",
  );
  checar(
    "Controle de Prazo (ate hoje) extrai ISO",
    extrairPrazoDosSinais(["Controle de Prazo / usuario02 10/10/2026 (até hoje)"]) === "2026-10-10",
  );
  checar(
    "Controle de Prazo atrasado extrai ISO",
    extrairPrazoDosSinais(["Controle de Prazo / usuario01 20/05/2023 (atrasado 1239 dias)"]) === "2023-05-20",
  );

  // Caso 2: Controle de Prazo concluído deve ser ignorado
  checar(
    "Controle de Prazo concluido eh ignorado",
    extrairPrazoDosSinais(["Controle de Prazo / usuario02 30/10/2026 (concluído em 10/10/2026)"]) === undefined,
  );

  // Caso 3: Retorno Programado / Para Devolver / Aguardando Retorno (incluindo multilinhas)
  checar(
    "Retorno Programado sintetico extrai ISO",
    extrairPrazoDosSinais(["Retorno Programado / PROAD 18/10/2026"]) === "2026-10-18",
  );
  checar(
    "Para Devolver real SEI extrai ISO",
    extrairPrazoDosSinais(["Para Devolver / SAP-NP 29/05/2026 (atrasado 2 dias)\n"]) === "2026-05-29",
  );
  checar(
    "Aguardando Retorno multilinhas escolhe a menor data",
    extrairPrazoDosSinais(["Aguardando Retorno / U1 14/05/2026\nU2 10/05/2026"]) === "2026-05-10",
  );

  // Caso 4: Marcador com Ate / Até e hora opcional
  checar(
    "Marcador com Ate e horario extrai ISO",
    extrairPrazoDosSinais(["Marcador / Prazo / Ate 25/09/2026 23:59"]) === "2026-09-25",
  );
  checar(
    "Marcador com Ate acentuado e quebra de linha extrai ISO",
    extrairPrazoDosSinais(["Marcador / Até 05/10/2026 09:30\nResponder ofício"]) === "2026-10-05",
  );
  checar(
    "Sinal avulso com Ate extrai ISO",
    extrairPrazoDosSinais(["Até 08/10/2026"]) === "2026-10-08",
  );

  // Caso 5: Falsos positivos rejeitados
  checar(
    "Anotacao nunca vira prazo mesmo contendo palavra ate e data",
    extrairPrazoDosSinais(["Anotação / Responder até 20/10/2026 / usuario01 em 10/05/2023 11:55"]) === undefined,
  );
  checar(
    "Marcador Atendimento nao confunde substring ate com palavra inteira",
    extrairPrazoDosSinais(["Marcador / Atendimento 12/10/2026"]) === undefined,
  );
  checar(
    "Marcador somente com data de inicio (sem ate) nao vira prazo",
    extrairPrazoDosSinais(["Marcador / 01/10/2026"]) === undefined,
  );
  checar(
    "Marcador sem data retorna undefined",
    extrairPrazoDosSinais(["Marcador / Para Pessoa assinar"]) === undefined,
  );

  // Caso 6: Validação estrita de datas civis
  checar("rejeita 31/02/2026", extrairPrazoDosSinais(["Marcador / Ate 31/02/2026"]) === undefined);
  checar("rejeita 00/13/2026", extrairPrazoDosSinais(["Controle de Prazo / u 00/13/2026 (1 dia)"]) === undefined);
  checar("rejeita 31/04/2026", extrairPrazoDosSinais(["Marcador / Ate 31/04/2026"]) === undefined);
  checar("aceita bissexto 29/02/2024", extrairPrazoDosSinais(["Marcador / Ate 29/02/2024"]) === "2024-02-29");
  checar("rejeita nao-bissexto 29/02/2025", extrairPrazoDosSinais(["Marcador / Ate 29/02/2025"]) === undefined);

  // Caso 7: Precedência entre camadas e desempate
  checar(
    "Controle de Prazo vence Marcador mais antigo",
    extrairPrazoDosSinais([
      "Marcador / Ate 20/10/2026",
      "Controle de Prazo / u 25/10/2026 (15 dias)",
    ]) === "2026-10-25",
  );
  checar(
    "Controle de Prazo ativo vence Retorno Programado",
    extrairPrazoDosSinais([
      "Para Devolver / SAP 12/10/2026",
      "Controle de Prazo / u 22/10/2026 (12 dias)",
    ]) === "2026-10-22",
  );
  checar(
    "Controle de Prazo concluido cede vez para Retorno Programado ou Marcador",
    extrairPrazoDosSinais([
      "Controle de Prazo / u 11/10/2026 (concluído em 10/10/2026)",
      "Para Devolver / SAP 18/10/2026",
      "Marcador / Ate 15/10/2026",
    ]) === "2026-10-18",
  );
  checar(
    "Multiplos marcadores escolhem a data mais proxima",
    extrairPrazoDosSinais([
      "Marcador / Ate 28/10/2026",
      "Marcador / Até 14/10/2026",
    ]) === "2026-10-14",
  );

  // =========================================================================
  // Grupo B: triarItensCaixa e isolamento duro de sigilosos (casos 8 a 12)
  // =========================================================================
  secao("monitor: triarItensCaixa e bloqueio duro de sigilosos");

  const snapPrev = criarSnapshot({
    protocolo: "23000.000100/2026-01",
    vistoEm: BASE_TS - 30 * MS_DIA,
    ultimaMudancaEm: BASE_TS - 5 * MS_DIA,
  });
  const anterioresMap = new Map([[snapPrev.protocolo, snapPrev]]);

  // Casos 8, 9, 10, 11
  const triagem = triarItensCaixa(
    [
      { protocolo: "23000.000001/2026-11", sigiloso: true, tipo: "Sindicância", especificacao: "Confidencial" },
      { protocolo: "23000.000002/2026-22", nivel: "sigiloso", especificacao: "Outro segredo" },
      // Duplicado onde a primeira cópia parece pública e a segunda é sigilosa
      { protocolo: "23000.000003/2026-33", nivel: "publico", tipo: "Teste" },
      { protocolo: "23000.000003/2026-33", sigiloso: true },
      // Restrito e público válidos
      { protocolo: "23000.000100/2026-01", nivel: "restrito", tipo: "Contrato", especificacao: "Aditivo" },
      { protocolo: "23000.000200/2026-02", tipo: "Compras" },
    ],
    "PROAD/DGLC",
    anterioresMap,
    BASE_TS,
  );

  checar("bloqueia todos os itens sigilosos (flag + nivel + duplicado)", triagem.sigilososBloqueados === 3, triagem.sigilososBloqueados);
  checar(
    "nenhum protocolo sigiloso aparece em candidatos",
    triagem.candidatos.length === 2 &&
      triagem.candidatos.every((c) => !c.protocolo.includes("000001") && !c.protocolo.includes("000002") && !c.protocolo.includes("000003")),
    triagem.candidatos.map((c) => c.protocolo),
  );
  const candRestrito = triagem.candidatos.find((c) => c.protocolo === "23000.000100/2026-01")!;
  const candNovo = triagem.candidatos.find((c) => c.protocolo === "23000.000200/2026-02")!;
  checar("normaliza nivel restrito e publico corretamente", candRestrito.nivel === "restrito" && candNovo.nivel === "publico");
  checar(
    "preserva vistoEm e ultimaMudancaEm de anteriores e inicializa novos com agora",
    candRestrito.vistoEm === snapPrev.vistoEm &&
      candRestrito.ultimaMudancaEm === snapPrev.ultimaMudancaEm &&
      candRestrito.capturadoEm === BASE_TS &&
      candNovo.vistoEm === BASE_TS &&
      candNovo.ultimaMudancaEm === BASE_TS,
  );

  // Caso 12: Reclassificação para sigiloso
  const diffReclassificado = calcularDiffMonitor(
    ESCOPO_A,
    [snapPrev],
    [{ protocolo: snapPrev.protocolo, sigiloso: true }],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  checar(
    "processo reclassificado para sigiloso sai dos snapshots e gera 0 alertas",
    diffReclassificado.snapshots.length === 0 &&
      diffReclassificado.alertas.length === 0 &&
      diffReclassificado.resumo.sigilososBloqueados === 1,
    diffReclassificado,
  );

  // =========================================================================
  // Grupo C: Todos os 8 TipoAlertaMonitor e Baseline vs Incremental (casos 13 a 21)
  // =========================================================================
  secao("monitor: calcularDiffMonitor — baseline, eventos incrementais, prazos e parados");

  // Caso 13: Varredura baseline
  const baseline = calcularDiffMonitor(
    ESCOPO_A,
    [],
    [
      { protocolo: "23000.100001/2026-01", tipo: "Compras", especificacao: "Normal" },
      {
        protocolo: "23000.100002/2026-02",
        nivel: "restrito",
        tipo: "Convênio",
        sinais: ["Controle de Prazo / u 12/10/2026 (2 dias)"],
      },
      {
        protocolo: "23000.100003/2026-03",
        tipo: "Ouvidoria",
        sinais: ["Controle de Prazo / u 08/10/2026 (atrasado 2 dias)"],
      },
      { protocolo: "23000.100004/2026-04", sigiloso: true },
    ],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  checar(
    "baseline nao gera spam de processo_novo nem mudancas",
    baseline.alertas.every((a) => a.tipo === "prazo_vencido" || a.tipo === "prazo_critico"),
    baseline.alertas.map((a) => a.tipo),
  );
  checar(
    "baseline detecta prazo_vencido e prazo_critico e ordena severidade alta antes de media",
    baseline.alertas.length === 2 &&
      baseline.alertas[0]!.tipo === "prazo_vencido" &&
      baseline.alertas[0]!.severidade === "alta" &&
      baseline.alertas[1]!.tipo === "prazo_critico" &&
      baseline.alertas[1]!.severidade === "media",
    baseline.alertas,
  );
  checar(
    "resumo do baseline contabiliza inspecionados, sigilosos, restritos e novosAlertas",
    baseline.resumo.totalInspecionados === 4 &&
      baseline.resumo.sigilososBloqueados === 1 &&
      baseline.resumo.restritosDetectados === 1 &&
      baseline.resumo.novosAlertas === 2,
    baseline.resumo,
  );

  // Caso 14: processo_novo (incremental)
  const snapExistente = criarSnapshot({ protocolo: "23000.200001/2026-01" });
  const diffNovo = calcularDiffMonitor(
    ESCOPO_A,
    [snapExistente],
    [
      { protocolo: "23000.200001/2026-01", tipo: "Licitação", especificacao: "Pregão Eletrônico 01/2026", unidade: "PROAD/DGLC" },
      { protocolo: "23000.200002/2026-02", tipo: "Ofício", especificacao: "Requisição urgente" },
    ],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  const alertaProcNovo = diffNovo.alertas.find((a) => a.tipo === "processo_novo");
  checar(
    "incremental emite processo_novo info com antes/depois",
    !!alertaProcNovo &&
      alertaProcNovo.protocolo === "23000.200002/2026-02" &&
      alertaProcNovo.severidade === "info" &&
      alertaProcNovo.depois.includes("Ofício") &&
      alertaProcNovo.depois.includes("Requisição urgente"),
    alertaProcNovo,
  );

  // Caso 15: novo_andamento (ultimoAndamento, novo false->true, sinais relevantes + negativo countdown)
  const snapAndBase = criarSnapshot({
    protocolo: "23000.300001/2026-01",
    ultimoAndamento: { data: "08/10/2026", unidade: "PROAD", descricao: "Processo recebido" },
    sinais: ["Controle de Prazo / u 20/10/2026 (10 dias)"],
    ultimaMudancaEm: BASE_TS - 12 * MS_DIA,
  });
  const diffAndamento = calcularDiffMonitor(
    ESCOPO_A,
    [snapAndBase],
    [
      {
        protocolo: "23000.300001/2026-01",
        tipo: "Licitação",
        especificacao: "Pregão Eletrônico 01/2026",
        unidade: "PROAD/DGLC",
        ultimoAndamento: { data: "10/10/2026", unidade: "PROAD", descricao: "Despacho assinado" },
        sinais: ["Controle de Prazo / u 20/10/2026 (10 dias)"],
      },
    ],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  checar(
    "novo_andamento via ultimoAndamento dispara e reseta ultimaMudancaEm",
    diffAndamento.alertas.some((a) => a.tipo === "novo_andamento" && a.depois.includes("Despacho assinado")) &&
      diffAndamento.snapshots[0]!.ultimaMudancaEm === BASE_TS,
    diffAndamento,
  );

  const diffFlagNovo = calcularDiffMonitor(
    ESCOPO_A,
    [criarSnapshot({ protocolo: "23000.300002/2026-02", novo: false })],
    [{ protocolo: "23000.300002/2026-02", tipo: "Licitação", especificacao: "Pregão Eletrônico 01/2026", unidade: "PROAD/DGLC", novo: true }],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  checar(
    "novo_andamento via flag novo false->true",
    diffFlagNovo.alertas.some((a) => a.tipo === "novo_andamento" && a.antes.includes("Visualizado")),
    diffFlagNovo.alertas,
  );

  const diffSinalNovo = calcularDiffMonitor(
    ESCOPO_A,
    [criarSnapshot({ protocolo: "23000.300003/2026-03", sinais: ["Marcador / Triagem"] })],
    [{ protocolo: "23000.300003/2026-03", tipo: "Licitação", especificacao: "Pregão Eletrônico 01/2026", unidade: "PROAD/DGLC", sinais: ["Marcador / Triagem", "Anotação / Urgente / u1 em 10/10/2026 10:00"] }],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  checar(
    "novo_andamento via mudanca de sinais relevantes",
    diffSinalNovo.alertas.some((a) => a.tipo === "novo_andamento" && a.depois.includes("Anotação")),
    diffSinalNovo.alertas,
  );

  const snapCountdown = criarSnapshot({
    protocolo: "23000.300004/2026-04",
    sinais: ["Controle de Prazo / u 25/10/2026 (16 dias)", "Para Devolver / SAP 08/10/2026 (atrasado 1 dia)"],
    ultimaMudancaEm: BASE_TS - 4 * MS_DIA,
  });
  const diffCountdown = calcularDiffMonitor(
    ESCOPO_A,
    [snapCountdown],
    [
      {
        protocolo: "23000.300004/2026-04",
        tipo: "Licitação",
        especificacao: "Pregão Eletrônico 01/2026",
        unidade: "PROAD/DGLC",
        sinais: ["Controle de Prazo / u 25/10/2026 (15 dias)", "Para Devolver / SAP 08/10/2026 (atrasado 2 dias)"],
      },
    ],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  checar(
    "contagem diaria de prazo nao dispara novo_andamento nem reseta ultimaMudancaEm",
    !diffCountdown.alertas.some((a) => a.tipo === "novo_andamento") &&
      diffCountdown.snapshots[0]!.ultimaMudancaEm === snapCountdown.ultimaMudancaEm,
    diffCountdown,
  );

  // Caso 16: novo_documento (documentoNovo false->true, totalDocumentos+, e negativo true->true)
  const diffDocSinal = calcularDiffMonitor(
    ESCOPO_A,
    [criarSnapshot({ protocolo: "23000.400001/2026-01", documentoNovo: false })],
    [{ protocolo: "23000.400001/2026-01", tipo: "Licitação", especificacao: "Pregão Eletrônico 01/2026", unidade: "PROAD/DGLC", documentoNovo: true }],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  checar(
    "novo_documento via documentoNovo false->true",
    diffDocSinal.alertas.some((a) => a.tipo === "novo_documento" && a.id.endsWith(":sinal")),
    diffDocSinal.alertas,
  );

  const diffDocTotal = calcularDiffMonitor(
    ESCOPO_A,
    [criarSnapshot({ protocolo: "23000.400002/2026-02", totalDocumentos: 14 })],
    [{ protocolo: "23000.400002/2026-02", tipo: "Licitação", especificacao: "Pregão Eletrônico 01/2026", unidade: "PROAD/DGLC", totalDocumentos: 15, documentoNovo: true }],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  const alertaDocTotal = diffDocTotal.alertas.filter((a) => a.tipo === "novo_documento");
  checar(
    "novo_documento via totalDocumentos 14->15 gera 1 alerta com delta +1",
    alertaDocTotal.length === 1 &&
      alertaDocTotal[0]!.antes === "14 documento(s)" &&
      alertaDocTotal[0]!.depois === "15 documento(s) (+1)",
    alertaDocTotal,
  );

  const diffDocRepetido = calcularDiffMonitor(
    ESCOPO_A,
    [criarSnapshot({ protocolo: "23000.400003/2026-03", documentoNovo: true, totalDocumentos: 15 })],
    [{ protocolo: "23000.400003/2026-03", tipo: "Licitação", especificacao: "Pregão Eletrônico 01/2026", unidade: "PROAD/DGLC", documentoNovo: true, totalDocumentos: 15 }],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  checar(
    "documentoNovo true->true sem aumento de totalDocumentos nao redispara novo_documento",
    !diffDocRepetido.alertas.some((a) => a.tipo === "novo_documento"),
    diffDocRepetido.alertas,
  );

  // Caso 17: mudanca_atribuicao ("" -> "maria", "maria" -> "joao", "joao" -> "")
  const diffAtrib1 = calcularDiffMonitor(
    ESCOPO_A,
    [
      criarSnapshot({ protocolo: "23000.500001/2026-01", atribuido: "" }),
      criarSnapshot({ protocolo: "23000.500002/2026-02", atribuido: "maria" }),
      criarSnapshot({ protocolo: "23000.500003/2026-03", atribuido: "joao" }),
    ],
    [
      { protocolo: "23000.500001/2026-01", unidade: "PROAD/DGLC", atribuido: "maria" },
      { protocolo: "23000.500002/2026-02", unidade: "PROAD/DGLC", atribuido: "joao" },
      { protocolo: "23000.500003/2026-03", unidade: "PROAD/DGLC", atribuido: "" },
    ],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  const atribs = diffAtrib1.alertas.filter((a) => a.tipo === "mudanca_atribuicao");
  checar(
    "mudanca_atribuicao cobre sem->maria, maria->joao e joao->sem",
    atribs.length === 3 &&
      atribs.some((a) => a.antes === "Sem atribuição" && a.depois === "maria") &&
      atribs.some((a) => a.antes === "maria" && a.depois === "joao") &&
      atribs.some((a) => a.antes === "joao" && a.depois === "Sem atribuição"),
    atribs,
  );

  // Caso 18: mudanca_unidade
  const diffUnidade = calcularDiffMonitor(
    ESCOPO_A,
    [criarSnapshot({ protocolo: "23000.600001/2026-01", unidade: "PROAD/DGLC" })],
    [{ protocolo: "23000.600001/2026-01", unidade: "PROPLAN/CCONV" }],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  const alertaUnid = diffUnidade.alertas.find((a) => a.tipo === "mudanca_unidade");
  checar(
    "mudanca_unidade detecta PROAD/DGLC -> PROPLAN/CCONV",
    !!alertaUnid && alertaUnid.antes === "PROAD/DGLC" && alertaUnid.depois === "PROPLAN/CCONV",
    alertaUnid,
  );

  // Caso 19: prazo_vencido (-1 singular e -5 plural)
  const diffVencidos = calcularDiffMonitor(
    ESCOPO_A,
    [],
    [
      { protocolo: "23000.700001/2026-01", prazoISO: "2026-10-09" },
      { protocolo: "23000.700002/2026-02", prazoISO: "2026-10-05" },
    ],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  const venc1 = diffVencidos.alertas.find((a) => a.protocolo === "23000.700001/2026-01");
  const venc5 = diffVencidos.alertas.find((a) => a.protocolo === "23000.700002/2026-02");
  checar(
    "prazo_vencido usa singular/plural, severidade alta e diasPrazo negativo",
    venc1?.diasPrazo === -1 &&
      venc1.depois === "Vencido há 1 dia" &&
      venc1.severidade === "alta" &&
      venc5?.diasPrazo === -5 &&
      venc5.depois === "Vencido há 5 dias" &&
      venc5.severidade === "alta",
    diffVencidos.alertas,
  );

  // Caso 20: prazo_critico (0, 1, 2, 3, 4 e limiar customizado 5)
  const itensPrazos: ItemCaixaBruto[] = [
    { protocolo: "23000.800000/2026-00", prazoISO: "2026-10-10" }, // 0d -> alta
    { protocolo: "23000.800001/2026-01", prazoISO: "2026-10-11" }, // 1d -> alta
    { protocolo: "23000.800002/2026-02", prazoISO: "2026-10-12" }, // 2d -> media
    { protocolo: "23000.800003/2026-03", prazoISO: "2026-10-13" }, // 3d -> media
    { protocolo: "23000.800004/2026-04", prazoISO: "2026-10-14" }, // 4d -> fora do padrão 3
  ];
  const diffCrit = calcularDiffMonitor(ESCOPO_A, [], itensPrazos, "PROAD/DGLC", [], { agora: BASE_TS, hojeISO: BASE_HOJE });
  const c0 = diffCrit.alertas.find((a) => a.protocolo.endsWith("00"));
  const c1 = diffCrit.alertas.find((a) => a.protocolo.endsWith("01"));
  const c2 = diffCrit.alertas.find((a) => a.protocolo.endsWith("02"));
  const c3 = diffCrit.alertas.find((a) => a.protocolo.endsWith("03"));
  const c4 = diffCrit.alertas.find((a) => a.protocolo.endsWith("04"));
  checar(
    "prazo_critico respeita severidades (0d/1d alta, 2d/3d media) e limite padrao 3d",
    c0?.titulo === "Prazo vence hoje" &&
      c0.depois === "Vence hoje" &&
      c0.severidade === "alta" &&
      c1?.severidade === "alta" &&
      c2?.severidade === "media" &&
      c3?.severidade === "media" &&
      c4 === undefined,
    diffCrit.alertas,
  );

  const diffCritCustom = calcularDiffMonitor(ESCOPO_A, [], itensPrazos, "PROAD/DGLC", [], {
    agora: BASE_TS,
    hojeISO: BASE_HOJE,
    limiarPrazoDias: 5,
  });
  checar(
    "limiarPrazoDias customizado (5) inclui prazo em 4 dias",
    diffCritCustom.alertas.some((a) => a.protocolo.endsWith("04") && a.tipo === "prazo_critico"),
  );

  // Caso 21: processo_parado (9d nao, 10d sim, movimento reseta contador, limiar custom, clock skew negativo)
  const diffParados = calcularDiffMonitor(
    ESCOPO_A,
    [
      criarSnapshot({ protocolo: "23000.900009/2026-09", ultimaMudancaEm: BASE_TS - 9 * MS_DIA }),
      criarSnapshot({ protocolo: "23000.900010/2026-10", ultimaMudancaEm: BASE_TS - 10 * MS_DIA }),
      criarSnapshot({ protocolo: "23000.900015/2026-15", ultimaMudancaEm: BASE_TS - 15 * MS_DIA, atribuido: "ana" }),
      criarSnapshot({ protocolo: "23000.900099/2026-99", ultimaMudancaEm: BASE_TS + 2 * MS_DIA }), // clock skew
    ],
    [
      { protocolo: "23000.900009/2026-09", unidade: "PROAD/DGLC" },
      { protocolo: "23000.900010/2026-10", unidade: "PROAD/DGLC" },
      // Parado ha 15d mas mudou atribuicao -> reseta contador
      { protocolo: "23000.900015/2026-15", unidade: "PROAD/DGLC", atribuido: "carlos" },
      { protocolo: "23000.900099/2026-99", unidade: "PROAD/DGLC" },
    ],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE },
  );
  const parado10 = diffParados.alertas.find((a) => a.protocolo.endsWith("10") && a.tipo === "processo_parado");
  checar(
    "processo_parado dispara em 10d, nao em 9d, nem em clock skew, e reseta quando ha mudanca",
    !diffParados.alertas.some((a) => a.protocolo.endsWith("09") && a.tipo === "processo_parado") &&
      parado10?.diasParado === 10 &&
      parado10.severidade === "media" &&
      !diffParados.alertas.some((a) => a.protocolo.endsWith("15") && a.tipo === "processo_parado") &&
      diffParados.snapshots.find((s) => s.protocolo.endsWith("15"))?.ultimaMudancaEm === BASE_TS &&
      !diffParados.alertas.some((a) => a.protocolo.endsWith("99") && a.tipo === "processo_parado"),
    diffParados.alertas,
  );

  const diffParadoCustom = calcularDiffMonitor(
    ESCOPO_A,
    [criarSnapshot({ protocolo: "23000.900005/2026-05", ultimaMudancaEm: BASE_TS - 5 * MS_DIA })],
    [{ protocolo: "23000.900005/2026-05", unidade: "PROAD/DGLC" }],
    "PROAD/DGLC",
    [],
    { agora: BASE_TS, hojeISO: BASE_HOJE, limiarParadoDias: 5 },
  );
  checar(
    "limiarParadoDias customizado (5) dispara alerta de processo_parado",
    diffParadoCustom.alertas.some((a) => a.tipo === "processo_parado" && a.diasParado === 5),
  );

  // =========================================================================
  // Grupo D: Preservação de estado lido, determinismo e zero rede (casos 22 a 23)
  // =========================================================================
  secao("monitor: preservacao de lido, determinismo puro e zero chamadas de rede");

  // Caso 22: preservação de lido e detectadoEm + transição critico -> vencido
  const alertaLidoAnterior = criarAlerta({
    id: "prazo_critico:23000.888888/2026-88:2026-10-10",
    protocolo: "23000.888888/2026-88",
    tipo: "prazo_critico",
    detectadoEm: BASE_TS - 3 * MS_DIA,
    lido: true,
    diasPrazo: 0,
  });
  const diffLidoPreservado = calcularDiffMonitor(
    ESCOPO_A,
    [],
    [{ protocolo: "23000.888888/2026-88", prazoISO: "2026-10-10" }],
    "PROAD/DGLC",
    [alertaLidoAnterior],
    { agora: BASE_TS, hojeISO: "2026-10-10" },
  );
  checar(
    "preserva lido=true e detectadoEm quando ID do alerta se mantem, com novosAlertas=0",
    diffLidoPreservado.alertas.length === 1 &&
      diffLidoPreservado.alertas[0]!.lido === true &&
      diffLidoPreservado.alertas[0]!.detectadoEm === alertaLidoAnterior.detectadoEm &&
      diffLidoPreservado.resumo.novosAlertas === 0,
    diffLidoPreservado,
  );

  const diffVirouVencido = calcularDiffMonitor(
    ESCOPO_A,
    [],
    [{ protocolo: "23000.888888/2026-88", prazoISO: "2026-10-10" }],
    "PROAD/DGLC",
    [alertaLidoAnterior],
    { agora: BASE_TS + MS_DIA, hojeISO: "2026-10-11" },
  );
  checar(
    "transicao prazo_critico -> prazo_vencido gera novo ID nao lido e novosAlertas=1",
    diffVirouVencido.alertas.length === 1 &&
      diffVirouVencido.alertas[0]!.tipo === "prazo_vencido" &&
      diffVirouVencido.alertas[0]!.lido === false &&
      diffVirouVencido.resumo.novosAlertas === 1,
    diffVirouVencido,
  );

  // Caso 23: determinismo e zero chamadas de rede
  const fetchOriginal = globalThis.fetch;
  let fetchChamado = 0;
  globalThis.fetch = (() => {
    fetchChamado += 1;
    throw new Error("Monitor local nunca deve chamar fetch");
  }) as unknown as typeof fetch;
  try {
    const entradaAnt = [criarSnapshot({ protocolo: "23000.777777/2026-77", atribuido: "ana" })];
    const entradaBruta: ItemCaixaBruto[] = [
      { protocolo: "23000.777777/2026-77", atribuido: "bruno", sinais: ["Controle de Prazo / u 11/10/2026 (1 dia)"] },
      { protocolo: "23000.777778/2026-78", sigiloso: true },
    ];
    const r1 = calcularDiffMonitor(ESCOPO_A, entradaAnt, entradaBruta, "PROAD/DGLC", [], { agora: BASE_TS, hojeISO: BASE_HOJE });
    const r2 = calcularDiffMonitor(ESCOPO_A, entradaAnt, entradaBruta, "PROAD/DGLC", [], { agora: BASE_TS, hojeISO: BASE_HOJE });
    checar("duas execucoes com mesmas entradas sao 100% identicas", JSON.stringify(r1) === JSON.stringify(r2));
    checar("zero chamadas de rede (fetch) durante o motor local", fetchChamado === 0, fetchChamado);
  } finally {
    globalThis.fetch = fetchOriginal;
  }

  // =========================================================================
  // Grupo E: Store em memória, IndexedDB fake e fallbacks (casos 24 a 26)
  // =========================================================================
  secao("monitor: store em memoria — CRUD, isolamento de escopo, clone e guarda LGPD");

  // Caso 24: criarStoreMemoria
  const mem = criarStoreMemoria();
  checar("lerResumo ausente retorna null", (await mem.lerResumo(ESCOPO_A)) === null);

  const snapA1 = criarSnapshot({ protocolo: "23000.001/2026-01", sinais: ["Marcador / A"] });
  const snapA2 = criarSnapshot({ protocolo: "23000.002/2026-02", nivel: "restrito" });
  const snapB1 = criarSnapshot({ protocolo: "23000.003/2026-03" });
  const snapSigilosoNivel = { ...criarSnapshot({ protocolo: "23000.999/2026-99" }), nivel: "sigiloso" } as unknown as SnapshotProcesso;
  const snapSigilosoFlag = { ...criarSnapshot({ protocolo: "23000.998/2026-98" }), sigiloso: true } as unknown as SnapshotProcesso;

  await mem.salvarSnapshots(ESCOPO_A, [snapA1, snapA2, snapSigilosoNivel, snapSigilosoFlag]);
  await mem.salvarSnapshots(ESCOPO_B, [snapB1]);

  // Mutação após salvar não pode vazar
  snapA1.sinais.push("MUTACAO_EXTERNA");

  const lidosA = await mem.lerSnapshots(ESCOPO_A);
  checar(
    "store em memoria descarta sigilosos em runtime (nivel e flag) e preserva publico/restrito",
    lidosA.length === 2 &&
      lidosA.every((s) => s.protocolo !== "23000.999/2026-99" && s.protocolo !== "23000.998/2026-98"),
    lidosA.map((s) => s.protocolo),
  );
  checar(
    "deep clone protege contra mutacao apos escrita",
    lidosA.find((s) => s.protocolo === "23000.001/2026-01")?.sinais.length === 1,
  );
  // Mutação após leitura não pode vazar
  lidosA[0]!.sinais.push("MUTACAO_LEITURA");
  const lidosA2 = await mem.lerSnapshots(ESCOPO_A);
  checar(
    "deep clone protege contra mutacao apos leitura",
    lidosA2.find((s) => s.protocolo === "23000.001/2026-01")?.sinais.length === 1,
  );

  // Substituição completa no escopo A preserva escopo B
  await mem.salvarSnapshots(ESCOPO_A, [snapA2]);
  checar(
    "salvarSnapshots substitui conjunto do escopo A e preserva escopo B",
    (await mem.lerSnapshots(ESCOPO_A)).length === 1 && (await mem.lerSnapshots(ESCOPO_B)).length === 1,
  );

  // Alertas, guarda LGPD em alertas e marcarAlertaLido
  const alertaA1 = criarAlerta({ id: "a1", protocolo: "23000.001/2026-01", lido: false });
  const alertaSig = { ...criarAlerta({ id: "a-sig", protocolo: "23000.999/2026-99" }), nivel: "sigiloso" } as unknown as AlertaMonitor;
  const alertaB1 = criarAlerta({ id: "b1", protocolo: "23000.003/2026-03", lido: false });
  await mem.salvarAlertas(ESCOPO_A, [alertaA1, alertaSig]);
  await mem.salvarAlertas(ESCOPO_B, [alertaB1]);
  checar(
    "salvarAlertas descarta alerta sigiloso em runtime",
    (await mem.lerAlertas(ESCOPO_A)).map((a) => a.id).join(",") === "a1",
  );

  await mem.marcarAlertaLido(ESCOPO_A, "a1");
  await mem.marcarAlertaLido(ESCOPO_A, "inexistente"); // no-op seguro
  checar(
    "marcarAlertaLido marca apenas alerta do escopo alvo",
    (await mem.lerAlertas(ESCOPO_A))[0]!.lido === true && (await mem.lerAlertas(ESCOPO_B))[0]!.lido === false,
  );
  await mem.marcarAlertaLido(ESCOPO_A, "a1", false);
  checar("marcarAlertaLido aceita lido=false para desmarcar", (await mem.lerAlertas(ESCOPO_A))[0]!.lido === false);

  const resumoA: ResumoVarredura = {
    escopo: ESCOPO_A,
    executadaEm: BASE_TS,
    totalInspecionados: 4,
    sigilososBloqueados: 2,
    restritosDetectados: 1,
    novosAlertas: 1,
  };
  const resumoB: ResumoVarredura = {
    escopo: ESCOPO_B,
    executadaEm: BASE_TS,
    totalInspecionados: 1,
    sigilososBloqueados: 0,
    restritosDetectados: 0,
    novosAlertas: 0,
  };
  await mem.salvarResumo(resumoA);
  await mem.salvarResumo(resumoB);
  checar("salvarResumo usa resumo.escopo e lerResumo recupera corretamente", (await mem.lerResumo(ESCOPO_A))?.sigilososBloqueados === 2);

  await mem.limparEscopo(ESCOPO_A);
  checar(
    "limparEscopo limpa snapshots, alertas e resumo apenas do escopo A",
    (await mem.lerSnapshots(ESCOPO_A)).length === 0 &&
      (await mem.lerAlertas(ESCOPO_A)).length === 0 &&
      (await mem.lerResumo(ESCOPO_A)) === null &&
      (await mem.lerSnapshots(ESCOPO_B)).length === 1 &&
      (await mem.lerAlertas(ESCOPO_B)).length === 1 &&
      (await mem.lerResumo(ESCOPO_B))?.escopo === ESCOPO_B,
  );

  // Caso 25: criarStoreIndexedDB com fake IDBFactory
  secao("monitor: store IndexedDB (fake IDBFactory) e fallbacks");
  const fake = criarFakeIDB();
  const idbStore = criarStoreIndexedDB(BANCO_MONITOR, fake.fabrica);

  await idbStore.salvarSnapshots(ESCOPO_A, [
    criarSnapshot({ protocolo: "23000.111/2026-11" }),
    criarSnapshot({ protocolo: "23000.112/2026-12", nivel: "restrito" }),
    snapSigilosoNivel,
    snapSigilosoFlag,
  ]);
  await idbStore.salvarSnapshots(ESCOPO_B, [criarSnapshot({ protocolo: "23000.222/2026-22" })]);

  checar(
    "IndexedDB cria banco agenteIA_monitor com 3 lojas e indices escopo",
    fake.bancos.includes(BANCO_MONITOR) &&
      fake.lojasCriadas.includes(`${BANCO_MONITOR}:snapshots`) &&
      fake.lojasCriadas.includes(`${BANCO_MONITOR}:alertas`) &&
      fake.lojasCriadas.includes(`${BANCO_MONITOR}:meta`) &&
      fake.indicesCriados.includes(`${BANCO_MONITOR}:snapshots.escopo`) &&
      fake.indicesCriados.includes(`${BANCO_MONITOR}:alertas.escopo`),
    fake,
  );

  const idbSnapsA = await idbStore.lerSnapshots(ESCOPO_A);
  checar(
    "IndexedDB descarta sigilosos e retorna apenas snapshots validos do escopo A",
    idbSnapsA.length === 2 && idbSnapsA.every((s) => s.protocolo.startsWith("23000.11")),
    idbSnapsA.map((s) => s.protocolo),
  );

  // Substituição completa no IndexedDB
  await idbStore.salvarSnapshots(ESCOPO_A, [criarSnapshot({ protocolo: "23000.112/2026-12", nivel: "restrito" })]);
  checar(
    "IndexedDB substitui escopo A sem afetar escopo B",
    (await idbStore.lerSnapshots(ESCOPO_A)).length === 1 && (await idbStore.lerSnapshots(ESCOPO_B)).length === 1,
  );

  await idbStore.salvarAlertas(ESCOPO_A, [alertaA1, alertaSig]);
  await idbStore.salvarAlertas(ESCOPO_B, [alertaB1]);
  await idbStore.marcarAlertaLido(ESCOPO_A, "a1");
  await idbStore.salvarResumo(resumoA);
  await idbStore.salvarResumo(resumoB);

  const idbAlertasA = await idbStore.lerAlertas(ESCOPO_A);
  checar(
    "IndexedDB persiste alertas (sem sigiloso), marca lido e salva resumo",
    idbAlertasA.length === 1 &&
      idbAlertasA[0]!.lido === true &&
      (await idbStore.lerResumo(ESCOPO_A))?.escopo === ESCOPO_A,
  );

  await idbStore.limparEscopo(ESCOPO_A);
  checar(
    "IndexedDB limparEscopo remove apenas escopo A e fecha todas as conexoes",
    (await idbStore.lerSnapshots(ESCOPO_A)).length === 0 &&
      (await idbStore.lerAlertas(ESCOPO_A)).length === 0 &&
      (await idbStore.lerResumo(ESCOPO_A)) === null &&
      (await idbStore.lerSnapshots(ESCOPO_B)).length === 1 &&
      (await idbStore.lerResumo(ESCOPO_B))?.escopo === ESCOPO_B &&
      fake.aberturas > 0 &&
      fake.aberturas === fake.fechamentos,
    { aberturas: fake.aberturas, fechamentos: fake.fechamentos },
  );

  // Caso 26: Fallbacks silenciosos (null, sync SecurityError, async onerror QuotaExceededError, criarStorePadrao)
  const storeNull = criarStoreIndexedDB("teste_null", null);
  await storeNull.salvarResumo(resumoA);
  checar("criarStoreIndexedDB(..., null) cai para memoria sem erro", (await storeNull.lerResumo(ESCOPO_A))?.escopo === ESCOPO_A);

  const fabricaSyncErro = {
    open() {
      throw new Error("SecurityError: IndexedDB desabilitado");
    },
  } as unknown as IDBFactory;
  const storeSyncErro = criarStoreIndexedDB("teste_sync", fabricaSyncErro);
  await storeSyncErro.salvarSnapshots(ESCOPO_A, [criarSnapshot({ protocolo: "23000.333/2026-33" })]);
  checar(
    "erro sincrono no open() degrada para memoria de forma aderente",
    (await storeSyncErro.lerSnapshots(ESCOPO_A)).length === 1,
  );

  const fabricaAsyncErro = {
    open() {
      const req: Record<string, unknown> = {
        error: new Error("QuotaExceededError"),
        onerror: null,
        onsuccess: null,
        onupgradeneeded: null,
      };
      queueMicrotask(() => {
        if (typeof req.onerror === "function") {
          (req.onerror as (ev: Event) => void)({ target: req } as unknown as Event);
        }
      });
      return req;
    },
  } as unknown as IDBFactory;
  const storeAsyncErro = criarStoreIndexedDB("teste_async", fabricaAsyncErro);
  await storeAsyncErro.salvarResumo(resumoA);
  checar(
    "erro assincrono (onerror) no open() degrada para memoria sem rejeitar",
    (await storeAsyncErro.lerResumo(ESCOPO_A))?.escopo === ESCOPO_A,
  );

  const storePadrao = criarStorePadrao();
  await storePadrao.salvarResumo(resumoA);
  checar("criarStorePadrao() funciona no Node sem indexedDB global", (await storePadrao.lerResumo(ESCOPO_A))?.escopo === ESCOPO_A);

  // =========================================================================
  // Grupo F: OPERACOES["caixa.listar"] — documentoNovo sem vazar sigiloso (caso 27)
  // =========================================================================
  secao("monitor: caixa.listar encaminha documentoNovo apenas em nao sigilosos");

  const htmlCaixa = `<!doctype html><html><body>
    <table id="tblProcessosRecebidos">
      <caption>Processos Recebidos (3 registros)</caption>
      <tbody>
        <tr id="P101">
          <td><input type="checkbox" value="101" title="23000.000101/2026-01" aria-label="Processo Tipo Compras / Especificação Material de Escritório" /></td>
          <td>
            <a aria-label="Um documento foi incluído ou assinado neste processo"><img src="svg/exclamacao.svg" /></a>
            <a aria-label="Controle de Prazo / maria 15/10/2026 (5 dias)"></a>
          </td>
          <td><a class="processoVisualizado" href="controlador.php?acao=procedimento_trabalhar&id_procedimento=101">23000.000101/2026-01</a></td>
          <td><a href="controlador.php?acao=procedimento_atribuicao_listar">(maria)</a></td>
        </tr>
        <tr id="P102">
          <td><input type="checkbox" value="102" title="23000.000102/2026-02" aria-label="Processo Tipo Convênio / Especificação Termo 02" /></td>
          <td></td>
          <td><a class="processoVisualizado" href="controlador.php?acao=procedimento_trabalhar&id_procedimento=102">23000.000102/2026-02</a></td>
          <td></td>
        </tr>
        <tr id="P103">
          <td><input type="checkbox" value="103" title="23000.000103/2026-03" aria-label="Sigiloso / Tipo Sindicância / Especificação Dado Confidencial" /></td>
          <td>
            <a aria-label="Anotação / Segredo interno / chefe em 10/10/2026 09:00"><img src="svg/exclamacao.svg" /></a>
          </td>
          <td><a class="processoVisualizadoSigiloso" href="controlador.php?acao=procedimento_trabalhar&id_procedimento=103">23000.000103/2026-03</a></td>
          <td><a href="controlador.php?acao=procedimento_atribuicao_listar">(chefe)</a></td>
        </tr>
      </tbody>
    </table>
    <table id="tblProcessosGerados"><caption>Processos Gerados (0 registros)</caption><tbody></tbody></table>
  </body></html>`;

  const domParser = new DOMParser();
  const paginaCaixa: Pagina = {
    url: "https://sei.exemplo.gov.br/sei/controlador.php?acao=procedimento_controlar",
    status: 200,
    html: htmlCaixa,
    doc: domParser.parseFromString(htmlCaixa, "text/html") as unknown as Document,
  };
  const seiMock = {
    linkMenu: () => paginaCaixa.url,
    http: { obter: async () => paginaCaixa },
  } as unknown as Sei;

  const resultadoCaixa = (await OPERACOES["caixa.listar"](
    seiMock,
    { limite: 100 },
    new AbortController().signal,
  )) as { total: number; processos: Array<Record<string, unknown>> };

  const linha1 = resultadoCaixa.processos.find((p) => p.protocolo === "23000.000101/2026-01");
  const linha2 = resultadoCaixa.processos.find((p) => p.protocolo === "23000.000102/2026-02");
  const linha3 = resultadoCaixa.processos.find((p) => p.protocolo === "23000.000103/2026-03");

  checar(
    "linha publica com exclamacao encaminha documentoNovo: true",
    linha1?.documentoNovo === true && linha1.especificacao === "Material de Escritório",
    linha1,
  );
  checar(
    "linha publica sem exclamacao encaminha documentoNovo: false",
    linha2?.documentoNovo === false,
    linha2,
  );
  checar(
    "linha sigilosa mesmo com exclamacao devolve estritamente { protocolo, grupo, sigiloso: true }",
    !!linha3 &&
      linha3.sigiloso === true &&
      Object.keys(linha3).sort().join(",") === "grupo,protocolo,sigiloso" &&
      !("documentoNovo" in linha3) &&
      !("especificacao" in linha3) &&
      !("sinais" in linha3) &&
      !("tipo" in linha3) &&
      !("atribuido" in linha3) &&
      !("novo" in linha3),
    linha3,
  );
}
