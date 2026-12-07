/**
 * `agent` namespace dictionaries.
 *
 * The agent names the Host serves are deployment data, not copy: the picker
 * shows them verbatim, so this dictionary holds only the picker's own words.
 */

// Type-only: the locale namespace table the `t` seat is derived from.
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'trigger.fallback': '请选择智能体',
  'trigger.loading': '正在加载智能体…',
  'trigger.aria': '选择智能体，当前 {agent}',
  'menu.aria': '智能体',
  'menu.empty': '暂无可用智能体。',
  'kind.native': '内置',
  'kind.external': '外部',
  'status.loading': '正在刷新智能体列表…',
  'error.action': '智能体操作失败：{message}',
  'error.locked': '本会话已开始对话，无法更换智能体。',
  'error.unknown': '未知的智能体：{agent}',
  'retry': '重试',
} satisfies Record<string, string>

/** The agent namespace key union. */
export type AgentKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** The agent picker's copy. */
    agent: AgentKey
  }
}

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'trigger.fallback': 'Select agent',
  'trigger.loading': 'Loading agents…',
  'trigger.aria': 'Select agent, current {agent}',
  'menu.aria': 'Agents',
  'menu.empty': 'No agents available.',
  'kind.native': 'Built-in',
  'kind.external': 'External',
  'status.loading': 'Refreshing agent list…',
  'error.action': 'Agent operation failed: {message}',
  'error.locked': 'This session already started a turn, so its agent cannot change.',
  'error.unknown': 'Unknown agent: {agent}',
  'retry': 'Retry',
} satisfies Record<AgentKey, string>

/** Japanese copy, checked against the English keys. */
export const ja = {
  'trigger.fallback': 'エージェントを選択',
  'trigger.loading': 'エージェントを読み込み中…',
  'trigger.aria': 'エージェントを選択、現在 {agent}',
  'menu.aria': 'エージェント',
  'menu.empty': '利用可能なエージェントがありません。',
  'kind.native': '組み込み',
  'kind.external': '外部',
  'status.loading': 'エージェント一覧を更新中…',
  'error.action': 'エージェント操作に失敗しました: {message}',
  'error.locked': 'このセッションは既にターンを開始しているため、エージェントを変更できません。',
  'error.unknown': '不明なエージェント: {agent}',
  'retry': '再読み込み',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'trigger.fallback': 'Seleccionar agente',
  'trigger.loading': 'Cargando agentes…',
  'trigger.aria': 'Seleccionar agente, actual {agent}',
  'menu.aria': 'Agentes',
  'menu.empty': 'No hay agentes disponibles.',
  'kind.native': 'Integrado',
  'kind.external': 'Externo',
  'status.loading': 'Actualizando la lista de agentes…',
  'error.action': 'Error en la operación del agente: {message}',
  'error.locked': 'Esta sesión ya ha iniciado un turno, por lo que su agente no puede cambiar.',
  'error.unknown': 'Agente desconocido: {agent}',
  'retry': 'Reintentar',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'trigger.fallback': 'Sélectionner l\'agent',
  'trigger.loading': 'Chargement des agents…',
  'trigger.aria': 'Sélectionner l\'agent, {agent} actuel',
  'menu.aria': 'Agents',
  'menu.empty': 'Aucun agent disponible.',
  'kind.native': 'Intégré',
  'kind.external': 'Externe',
  'status.loading': 'Liste des agents actualisée…',
  'error.action': "Échec de l'opération de l'agent : {message}",
  'error.locked': 'Cette session a déjà commencé un tour, son agent ne peut donc plus changer.',
  'error.unknown': 'Agent inconnu : {agent}',
  'retry': 'Réessayer',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'trigger.fallback': 'Agent auswählen',
  'trigger.loading': 'Agenten werden geladen…',
  'trigger.aria': 'Agent auswählen, aktuell {agent}',
  'menu.aria': 'Agenten',
  'menu.empty': 'Keine Agenten verfügbar.',
  'kind.native': 'Integriert',
  'kind.external': 'Extern',
  'status.loading': 'Agentenliste wird aktualisiert…',
  'error.action': 'Agentenvorgang fehlgeschlagen: {message}',
  'error.locked': 'Diese Sitzung hat bereits einen Zug begonnen, ihr Agent kann daher nicht gewechselt werden.',
  'error.unknown': 'Unbekannter Agent: {agent}',
  'retry': 'Erneut versuchen',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'trigger.fallback': 'Выберите агента',
  'trigger.loading': 'Загрузка агентов…',
  'trigger.aria': 'Выберите агента, текущий {agent}',
  'menu.aria': 'Агенты',
  'menu.empty': 'Нет доступных агентов.',
  'kind.native': 'Встроенный',
  'kind.external': 'Внешний',
  'status.loading': 'Обновление списка агентов…',
  'error.action': 'Не удалось выполнить операцию с агентом: {message}',
  'error.locked': 'Этот сеанс уже начал ход, поэтому его агент нельзя изменить.',
  'error.unknown': 'Неизвестный агент: {agent}',
  'retry': 'Повторить',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'trigger.fallback': 'Selecione o agente',
  'trigger.loading': 'Carregando agentes…',
  'trigger.aria': 'Selecione o agente, atual {agent}',
  'menu.aria': 'Agentes',
  'menu.empty': 'Nenhum agente disponível.',
  'kind.native': 'Integrado',
  'kind.external': 'Externo',
  'status.loading': 'Atualizando a lista de agentes…',
  'error.action': 'Falha na operação do agente: {message}',
  'error.locked': 'Esta sessão já iniciou um turno, portanto seu agente não pode ser alterado.',
  'error.unknown': 'Agente desconhecido: {agent}',
  'retry': 'Tentar novamente',
} satisfies Record<keyof typeof en, string>
