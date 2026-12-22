/**
 * Armazenamento local do monitor de processos (IndexedDB `agenteIA_monitor`
 * com fallback transparente em memória).
 *
 * Regras rígidas de privacidade (LGPD):
 * - Processos com `nivel === "sigiloso"` ou `sigiloso === true` são descartados
 *   em runtime tanto na escrita quanto na leitura (defesa em profundidade).
 * - Mapas de pseudônimos e conteúdo sensível de documentos NUNCA são gravados
 *   neste banco — ficam estritamente em RAM durante a sessão da Ponte Manual.
 * - Quando o IndexedDB está indisponível, bloqueado ou recusa escrita (janela
 *   anônima, perfil restrito, cota esgotada), o store degrada de forma aderente
 *   para memória local sem quebrar o painel.
 */

import type { AlertaMonitor, ResumoVarredura, SnapshotProcesso } from "./tipos";

export const BANCO_MONITOR = "agenteIA_monitor";

const VERSAO_BANCO = 1;
const LOJA_SNAPSHOTS = "snapshots";
const LOJA_ALERTAS = "alertas";
const LOJA_META = "meta";
const INDICE_ESCOPO = "escopo";

interface RegistroEnvolto<T> {
  chave: string;
  escopo: string;
  dados: T;
}

export interface ArmazemMonitor {
  lerSnapshots(escopo: string): Promise<SnapshotProcesso[]>;
  salvarSnapshots(escopo: string, itens: readonly SnapshotProcesso[]): Promise<void>;
  lerAlertas(escopo: string): Promise<AlertaMonitor[]>;
  salvarAlertas(escopo: string, itens: readonly AlertaMonitor[]): Promise<void>;
  marcarAlertaLido(escopo: string, id: string, lido?: boolean): Promise<void>;
  lerResumo(escopo: string): Promise<ResumoVarredura | null>;
  salvarResumo(resumo: ResumoVarredura): Promise<void>;
  limparEscopo(escopo: string): Promise<void>;
}

function clonar<T>(valor: T): T {
  return structuredClone(valor);
}

function chaveRegistro(escopo: string, id: string): string {
  return JSON.stringify([escopo, id]);
}

function ehSigiloso(item: unknown): boolean {
  if (!item || typeof item !== "object") return true;
  const reg = item as { nivel?: unknown; sigiloso?: unknown };
  if (reg.sigiloso === true) return true;
  if (typeof reg.nivel === "string" && reg.nivel.trim().toLowerCase() === "sigiloso") return true;
  return false;
}

function filtrarSnapshots(itens: readonly SnapshotProcesso[]): SnapshotProcesso[] {
  const seguros: SnapshotProcesso[] = [];
  for (const item of itens) {
    if (ehSigiloso(item) || typeof item.protocolo !== "string" || !item.protocolo.trim()) continue;
    seguros.push(clonar(item));
  }
  return seguros;
}

function filtrarAlertas(itens: readonly AlertaMonitor[]): AlertaMonitor[] {
  const seguros: AlertaMonitor[] = [];
  for (const item of itens) {
    if (ehSigiloso(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    seguros.push(clonar(item));
  }
  return seguros;
}

function comoPromessa<T>(pedido: IDBRequest<T>): Promise<T> {
  return new Promise((ok, erro) => {
    pedido.onsuccess = () => ok(pedido.result);
    pedido.onerror = () => erro(pedido.error ?? new Error("Falha no IndexedDB do monitor."));
  });
}

function abrirBanco(fabrica: IDBFactory, nomeBanco: string): Promise<IDBDatabase> {
  return new Promise((ok, erro) => {
    let pedido: IDBOpenDBRequest;
    try {
      pedido = fabrica.open(nomeBanco, VERSAO_BANCO);
    } catch (e) {
      erro(e);
      return;
    }

    pedido.onupgradeneeded = () => {
      const bd = pedido.result;
      if (!bd.objectStoreNames.contains(LOJA_SNAPSHOTS)) {
        const lojaSnapshots = bd.createObjectStore(LOJA_SNAPSHOTS, { keyPath: "chave" });
        lojaSnapshots.createIndex(INDICE_ESCOPO, INDICE_ESCOPO, { unique: false });
      }
      if (!bd.objectStoreNames.contains(LOJA_ALERTAS)) {
        const lojaAlertas = bd.createObjectStore(LOJA_ALERTAS, { keyPath: "chave" });
        lojaAlertas.createIndex(INDICE_ESCOPO, INDICE_ESCOPO, { unique: false });
      }
      if (!bd.objectStoreNames.contains(LOJA_META)) {
        bd.createObjectStore(LOJA_META, { keyPath: INDICE_ESCOPO });
      }
    };

    pedido.onsuccess = () => ok(pedido.result);
    pedido.onerror = () => erro(pedido.error ?? new Error("IndexedDB indisponível."));
    pedido.onblocked = () => erro(new Error("IndexedDB bloqueado por outra aba."));
  });
}

async function executarTransacao<T>(
  fabrica: IDBFactory,
  nomeBanco: string,
  lojas: string[],
  modo: IDBTransactionMode,
  corpo: (t: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  const bd = await abrirBanco(fabrica, nomeBanco);
  try {
    const t = bd.transaction(lojas, modo);
    const concluida = new Promise<void>((ok, erro) => {
      t.oncomplete = () => ok();
      t.onerror = () => erro(t.error ?? new Error("Transação recusada no monitor."));
      t.onabort = () => erro(t.error ?? new Error("Transação abortada no monitor."));
    });

    let resultado: T;
    try {
      resultado = await corpo(t);
    } catch (e) {
      concluida.catch(() => {});
      try {
        t.abort();
      } catch {
        // Transação já encerrada ou abortada.
      }
      throw e;
    }

    await concluida;
    return resultado;
  } finally {
    bd.close();
  }
}

/**
 * Store em memória isolado por escopo, usado em testes e como fallback quando
 * o IndexedDB não está disponível.
 */
export function criarStoreMemoria(): ArmazemMonitor {
  const snapshotsPorEscopo = new Map<string, Map<string, SnapshotProcesso>>();
  const alertasPorEscopo = new Map<string, Map<string, AlertaMonitor>>();
  const resumosPorEscopo = new Map<string, ResumoVarredura>();

  return {
    async lerSnapshots(escopo: string): Promise<SnapshotProcesso[]> {
      const mapa = snapshotsPorEscopo.get(escopo);
      if (!mapa) return [];
      const saida: SnapshotProcesso[] = [];
      for (const item of mapa.values()) {
        if (ehSigiloso(item)) continue;
        saida.push(clonar(item));
      }
      return saida;
    },

    async salvarSnapshots(escopo: string, itens: readonly SnapshotProcesso[]): Promise<void> {
      const seguros = filtrarSnapshots(itens);
      if (!seguros.length) {
        snapshotsPorEscopo.delete(escopo);
        return;
      }
      const mapa = new Map<string, SnapshotProcesso>();
      for (const item of seguros) {
        mapa.set(item.protocolo, item);
      }
      snapshotsPorEscopo.set(escopo, mapa);
    },

    async lerAlertas(escopo: string): Promise<AlertaMonitor[]> {
      const mapa = alertasPorEscopo.get(escopo);
      if (!mapa) return [];
      const saida: AlertaMonitor[] = [];
      for (const item of mapa.values()) {
        if (ehSigiloso(item)) continue;
        saida.push(clonar(item));
      }
      return saida;
    },

    async salvarAlertas(escopo: string, itens: readonly AlertaMonitor[]): Promise<void> {
      const seguros = filtrarAlertas(itens);
      if (!seguros.length) {
        alertasPorEscopo.delete(escopo);
        return;
      }
      const mapa = new Map<string, AlertaMonitor>();
      for (const item of seguros) {
        mapa.set(item.id, item);
      }
      alertasPorEscopo.set(escopo, mapa);
    },

    async marcarAlertaLido(escopo: string, id: string, lido = true): Promise<void> {
      const mapa = alertasPorEscopo.get(escopo);
      const alerta = mapa?.get(id);
      if (!alerta) return;
      alerta.lido = lido;
    },

    async lerResumo(escopo: string): Promise<ResumoVarredura | null> {
      const resumo = resumosPorEscopo.get(escopo);
      return resumo ? clonar(resumo) : null;
    },

    async salvarResumo(resumo: ResumoVarredura): Promise<void> {
      if (!resumo || typeof resumo.escopo !== "string" || !resumo.escopo) return;
      resumosPorEscopo.set(resumo.escopo, clonar(resumo));
    },

    async limparEscopo(escopo: string): Promise<void> {
      snapshotsPorEscopo.delete(escopo);
      alertasPorEscopo.delete(escopo);
      resumosPorEscopo.delete(escopo);
    },
  };
}

/**
 * Store persistente em IndexedDB (`agenteIA_monitor`) com degradação aderente
 * para memória em caso de indisponibilidade, bloqueio ou erro de cota/segurança.
 */
export function criarStoreIndexedDB(
  nomeBanco = BANCO_MONITOR,
  fabrica?: IDBFactory | null,
): ArmazemMonitor {
  const idb = fabrica === undefined
    ? (typeof globalThis.indexedDB !== "undefined" ? globalThis.indexedDB : null)
    : fabrica;
  const reserva = criarStoreMemoria();
  let usarReserva = !idb;

  async function comFallback<T>(
    opIdb: (f: IDBFactory) => Promise<T>,
    opMemoria: () => Promise<T>,
  ): Promise<T> {
    if (usarReserva || !idb) return opMemoria();
    try {
      return await opIdb(idb);
    } catch {
      usarReserva = true;
      return opMemoria();
    }
  }

  return {
    lerSnapshots(escopo: string): Promise<SnapshotProcesso[]> {
      return comFallback(
        (f) =>
          executarTransacao(f, nomeBanco, [LOJA_SNAPSHOTS], "readonly", async (t) => {
            const registros = (await comoPromessa(
              t.objectStore(LOJA_SNAPSHOTS).index(INDICE_ESCOPO).getAll(escopo),
            )) as RegistroEnvolto<SnapshotProcesso>[];
            const saida: SnapshotProcesso[] = [];
            for (const reg of registros) {
              if (!reg || ehSigiloso(reg.dados)) continue;
              saida.push(clonar(reg.dados));
            }
            return saida;
          }),
        () => reserva.lerSnapshots(escopo),
      );
    },

    salvarSnapshots(escopo: string, itens: readonly SnapshotProcesso[]): Promise<void> {
      const seguros = filtrarSnapshots(itens);
      return comFallback(
        (f) =>
          executarTransacao(f, nomeBanco, [LOJA_SNAPSHOTS], "readwrite", async (t) => {
            const loja = t.objectStore(LOJA_SNAPSHOTS);
            const chavesAntigas = await comoPromessa(loja.index(INDICE_ESCOPO).getAllKeys(escopo));
            for (const chave of chavesAntigas) {
              loja.delete(chave);
            }
            for (const item of seguros) {
              const registro: RegistroEnvolto<SnapshotProcesso> = {
                chave: chaveRegistro(escopo, item.protocolo),
                escopo,
                dados: clonar(item),
              };
              loja.put(registro);
            }
          }),
        () => reserva.salvarSnapshots(escopo, seguros),
      );
    },

    lerAlertas(escopo: string): Promise<AlertaMonitor[]> {
      return comFallback(
        (f) =>
          executarTransacao(f, nomeBanco, [LOJA_ALERTAS], "readonly", async (t) => {
            const registros = (await comoPromessa(
              t.objectStore(LOJA_ALERTAS).index(INDICE_ESCOPO).getAll(escopo),
            )) as RegistroEnvolto<AlertaMonitor>[];
            const saida: AlertaMonitor[] = [];
            for (const reg of registros) {
              if (!reg || ehSigiloso(reg.dados)) continue;
              saida.push(clonar(reg.dados));
            }
            return saida;
          }),
        () => reserva.lerAlertas(escopo),
      );
    },

    salvarAlertas(escopo: string, itens: readonly AlertaMonitor[]): Promise<void> {
      const seguros = filtrarAlertas(itens);
      return comFallback(
        (f) =>
          executarTransacao(f, nomeBanco, [LOJA_ALERTAS], "readwrite", async (t) => {
            const loja = t.objectStore(LOJA_ALERTAS);
            const chavesAntigas = await comoPromessa(loja.index(INDICE_ESCOPO).getAllKeys(escopo));
            for (const chave of chavesAntigas) {
              loja.delete(chave);
            }
            for (const item of seguros) {
              const registro: RegistroEnvolto<AlertaMonitor> = {
                chave: chaveRegistro(escopo, item.id),
                escopo,
                dados: clonar(item),
              };
              loja.put(registro);
            }
          }),
        () => reserva.salvarAlertas(escopo, seguros),
      );
    },

    marcarAlertaLido(escopo: string, id: string, lido = true): Promise<void> {
      return comFallback(
        (f) =>
          executarTransacao(f, nomeBanco, [LOJA_ALERTAS], "readwrite", async (t) => {
            const loja = t.objectStore(LOJA_ALERTAS);
            const chave = chaveRegistro(escopo, id);
            const registro = (await comoPromessa(loja.get(chave))) as RegistroEnvolto<AlertaMonitor> | undefined;
            if (!registro) return;
            if (ehSigiloso(registro.dados)) {
              loja.delete(chave);
              return;
            }
            const atualizado: RegistroEnvolto<AlertaMonitor> = {
              ...registro,
              dados: { ...clonar(registro.dados), lido },
            };
            loja.put(atualizado);
          }),
        () => reserva.marcarAlertaLido(escopo, id, lido),
      );
    },

    lerResumo(escopo: string): Promise<ResumoVarredura | null> {
      return comFallback(
        (f) =>
          executarTransacao(f, nomeBanco, [LOJA_META], "readonly", async (t) => {
            const resumo = (await comoPromessa(t.objectStore(LOJA_META).get(escopo))) as ResumoVarredura | undefined;
            return resumo ? clonar(resumo) : null;
          }),
        () => reserva.lerResumo(escopo),
      );
    },

    salvarResumo(resumo: ResumoVarredura): Promise<void> {
      if (!resumo || typeof resumo.escopo !== "string" || !resumo.escopo) {
        return Promise.resolve();
      }
      const copia = clonar(resumo);
      return comFallback(
        (f) =>
          executarTransacao(f, nomeBanco, [LOJA_META], "readwrite", (t) => {
            t.objectStore(LOJA_META).put(clonar(copia));
          }),
        () => reserva.salvarResumo(copia),
      );
    },

    limparEscopo(escopo: string): Promise<void> {
      return comFallback(
        (f) =>
          executarTransacao(f, nomeBanco, [LOJA_SNAPSHOTS, LOJA_ALERTAS, LOJA_META], "readwrite", async (t) => {
            const lojaSnapshots = t.objectStore(LOJA_SNAPSHOTS);
            const lojaAlertas = t.objectStore(LOJA_ALERTAS);
            const [chavesSnap, chavesAlertas] = await Promise.all([
              comoPromessa(lojaSnapshots.index(INDICE_ESCOPO).getAllKeys(escopo)),
              comoPromessa(lojaAlertas.index(INDICE_ESCOPO).getAllKeys(escopo)),
            ]);
            for (const chave of chavesSnap) {
              lojaSnapshots.delete(chave);
            }
            for (const chave of chavesAlertas) {
              lojaAlertas.delete(chave);
            }
            t.objectStore(LOJA_META).delete(escopo);
          }),
        () => reserva.limparEscopo(escopo),
      );
    },
  };
}

/** Cria o store padrão do ambiente (IndexedDB no navegador, memória fora dele). */
export function criarStorePadrao(): ArmazemMonitor {
  if (typeof globalThis.indexedDB === "undefined" || globalThis.indexedDB === null) {
    return criarStoreMemoria();
  }
  return criarStoreIndexedDB(BANCO_MONITOR);
}
