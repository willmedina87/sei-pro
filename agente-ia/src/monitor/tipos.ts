/**
 * Tipos do monitor local com estado do Agente de IA.
 *
 * Módulo puramente de tipos (zero imports em runtime) compartilhado entre o
 * armazenamento local (`store.ts`), o motor de diff (`diff.ts`), a Ponte
 * Gemini Edu (`motor/ponte-manual.ts`) e a interface (`painel/monitor-ui.ts`).
 *
 * Regra de privacidade: processos com nível `"sigiloso"` nunca viram
 * `SnapshotProcesso` nem `AlertaMonitor` — o tipo exclui `"sigiloso"` em tempo
 * de compilação, e `store.ts`/`diff.ts` reforçam o bloqueio em runtime.
 */

export type NivelProcesso = "publico" | "restrito" | "sigiloso";

/** Níveis permitidos em snapshots e alertas (exclui `"sigiloso"`). */
export type NivelMonitoravel = Exclude<NivelProcesso, "sigiloso">;

export type TipoAlertaMonitor =
  | "processo_novo"
  | "novo_andamento"
  | "novo_documento"
  | "mudanca_atribuicao"
  | "mudanca_unidade"
  | "prazo_critico"
  | "prazo_vencido"
  | "processo_parado";

export type SeveridadeAlerta = "alta" | "media" | "info";

export interface UltimoAndamento {
  data: string;
  unidade: string;
  descricao: string;
}

export interface SnapshotProcesso {
  protocolo: string;
  grupo: "recebidos" | "gerados";
  nivel: Exclude<NivelProcesso, "sigiloso">;
  tipo: string;
  especificacao: string;
  unidade: string;
  atribuido: string;
  novo: boolean;
  documentoNovo: boolean;
  sinais: string[];
  interessados?: string[];
  prazoISO?: string;
  totalDocumentos?: number;
  ultimoAndamento?: UltimoAndamento;
  /** Timestamp (ms) da primeira captura do processo neste escopo. */
  vistoEm: number;
  /** Timestamp (ms) da última mudança relevante detectada neste processo. */
  ultimaMudancaEm: number;
  /** Timestamp (ms) da última varredura que capturou este processo. */
  capturadoEm: number;
}

/**
 * Item bruto vindo de `caixa.listar` (ou fonte equivalente em testes) antes da
 * triagem que bloqueia processos sigilosos.
 */
export interface ItemCaixaBruto {
  protocolo: string;
  grupo?: "recebidos" | "gerados";
  sigiloso?: boolean;
  nivel?: NivelProcesso;
  tipo?: string;
  especificacao?: string;
  unidade?: string;
  atribuido?: string;
  novo?: boolean;
  documentoNovo?: boolean;
  sinais?: string[];
  interessados?: string[];
  prazoISO?: string;
  totalDocumentos?: number;
  ultimoAndamento?: UltimoAndamento;
}

export interface AlertaMonitor {
  id: string;
  protocolo: string;
  nivel: Exclude<NivelProcesso, "sigiloso">;
  tipo: TipoAlertaMonitor;
  severidade: SeveridadeAlerta;
  titulo: string;
  antes: string;
  depois: string;
  detectadoEm: number;
  lido: boolean;
  diasPrazo?: number;
  diasParado?: number;
}

export interface ResumoVarredura {
  escopo: string;
  executadaEm: number;
  totalInspecionados: number;
  sigilososBloqueados: number;
  restritosDetectados: number;
  novosAlertas: number;
}

export interface OpcoesDiff {
  agora?: number;
  hojeISO?: string;
  limiarPrazoDias?: number;
  limiarParadoDias?: number;
}

export interface ResultadoDiff {
  snapshots: SnapshotProcesso[];
  alertas: AlertaMonitor[];
  resumo: ResumoVarredura;
}
