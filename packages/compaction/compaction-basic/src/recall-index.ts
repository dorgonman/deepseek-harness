/**
 * Private, replayable admission index. Keep identities and positions only.
 * Model output and user-supplied references never select the eligible events.
 *
 * @module @deepseek-ai/dsh-compaction-basic/recall-index
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Name shared by the summary footer and the local lookup tool. */
export const RECALL_NAME = 'recall_tool_result'
/** Start of the host-generated index used to verify a checkpoint. */
export const INDEX_PREFIX = '\n[Tool results: use recall_tool_result(ref, query) for a short original excerpt'
/** Maximum references included in one visible index page. */
export const PAGE_SIZE = 8
// Keep the machine-checkable reference list independent of the human/model hint.
const AVAILABILITY = '\nThese results are saved in this conversation and remain available offline. '
  + 'When tools are allowed and a later question needs a missing detail, call recall_tool_result '
  + 'with the reference above and the exact label from the question as query before reporting it unavailable. '
  + 'This reads history only. It never opens the file, runs a shell or repeats the operation.'
const MAX_COMMITTED = 128
const MAX_RECENT = 256
const pos = z.int().nonnegative()
const entry = z.strictObject({
  raw: pos, node: pos, id: z.string(), ref: z.string(), name: z.string(), turn: pos, step: pos,
})
const stateSchema = z.strictObject({
  owner: z.string(), cut: pos,
  calls: z.array(z.strictObject({ turn: pos, step: pos, id: z.string(), name: z.string() })).max(MAX_RECENT),
  recent: z.array(entry).max(MAX_RECENT),
  committed: z.array(entry).max(MAX_COMMITTED),
  pending: z.strictObject({
    id: z.string(), summary: pos, replacement: pos.nullable(), rows: z.array(entry).max(MAX_COMMITTED),
  }).nullable(),
})
type Entry = z.infer<typeof entry>
/** Session-local references and the pending checkpoint, without tool output. */
export type RecallState = z.infer<typeof stateSchema>

/** Newest first. A previous checkpoint is one surface node with potentially many original sources. */
function select(state: RecallState, nodes: readonly number[]): Entry[] {
  const selected = new Set(nodes)
  return [...state.recent, ...state.committed].filter(row => selected.has(row.node))
    .sort((a, b) => b.raw - a.raw).slice(0, MAX_COMMITTED)
}

/**
 * Format only host-owned identifiers and validated tool names.
 * @param rows - visible references ordered from newest to oldest.
 * @param offset - first reference to show, starting at zero.
 * @returns One page of reference IDs, validated tool names and step positions.
 */
export function page(rows: readonly Entry[], offset: number): string {
  return rows.slice(offset, offset + PAGE_SIZE).map(row => row.ref + ' ' + row.name + ' T' + String(row.turn) + '.' + String(row.step)).join('\n')
}

function footer(rows: readonly Entry[]): string | undefined {
  if (!rows.length) return undefined
  const more = rows.length > PAGE_SIZE ? '; ref="index" lists more' : ''
  return INDEX_PREFIX + more + ']\n' + page(rows, 0)
}

/**
 * Build the index after summarization so the host determines which sources are available.
 * @param state - session-local references before compaction.
 * @param nodes - surface nodes covered by the summary.
 * @returns The index and guidance, or undefined for a summary without eligible results.
 */
export function checkpointIndex(state: RecallState, nodes: readonly number[]): string | undefined {
  const index = footer(select(state, nodes))
  return index === undefined ? undefined : index + AVAILABILITY
}

/** Existing checkpoints without the explanatory sentence keep exactly the same source bindings. */
function matchesIndex(text: string, rows: readonly Entry[]): boolean {
  const index = footer(rows)
  return index !== undefined && (text === index || text === index + AVAILABILITY)
}

function recordResult(state: RecallState, event: SessionEvent<'tool/result'>): RecallState {
  const { message, turn, step } = event.data
  if (message.isError !== false || message.content.length !== 1 || message.content[0]?.type !== 'text') return state
  const op = event.surfaceOp
  if (op !== 'append') {
    // Only carry the original through the pruner's identity-preserving one-for-one replacement.
    if (op.startSeq !== op.endSeq || event.sourceEventSeqs?.length !== 1 || event.sourceEventSeqs[0] !== op.startSeq) return state
    const recent = state.recent.map(row => row.node === op.startSeq && row.id === message.id
      ? { ...row, node: event.seq } : row)
    return { ...state, recent }
  }
  const call = state.calls.find(row => row.id === message.toolCallId && row.turn === turn && row.step === step)
  if (!call || call.name === RECALL_NAME) return state
  const name = /^[\w.-]{1,48}$/u.test(call.name) ? call.name : 'tool'
  const suffix = createHash('sha256').update(state.owner).update('\0').update(message.id).digest('hex').slice(0, 8)
  const row = { raw: event.seq, node: event.seq, id: message.id, ref: 'r' + event.seq + '-' + suffix, name, turn, step }
  return { ...state, calls: state.calls.filter(item => item !== call), recent: [row, ...state.recent].slice(0, MAX_RECENT) }
}

function fold(state: RecallState, event: SessionEvent): RecallState {
  if (event.seq < state.cut) return state
  switch (event.type) {
    case 'step/start':
    case 'step/end':
      return state.calls.length ? { ...state, calls: [] } : state
    case 'tool/call': {
      const { turn, step, callId, name } = event.data
      return { ...state, calls: [{ turn, step, id: callId, name }, ...state.calls].slice(0, MAX_RECENT) }
    }
    case 'tool/result':
      return recordResult(state, event)
    case 'compaction/start':
      return state.pending ? { ...state, pending: null } : state
    case 'compaction/summary': {
      const { compactionId, summary, shadowedSeqs } = event.data
      const rows = select(state, shadowedSeqs)
      const block = summary.at(-1)
      if (block?.type !== 'text' || !matchesIndex(block.text, rows)) return { ...state, pending: null }
      return { ...state, pending: { id: compactionId, summary: event.seq, replacement: null, rows } }
    }
    case 'user/message': {
      const { pending } = state
      if (!pending) return state
      const { source, content } = event.data
      const block = content.at(-2)
      const links = event.sourceEventSeqs
      const cited = new Set<number>(links?.slice(2))
      if (!isCompactCheckpointSource(source) || source.compactionId !== pending.id || event.surfaceOp === 'append'
        || event.seq !== pending.summary + 1 || links?.[1] !== pending.summary
        || block?.type !== 'text' || !matchesIndex(block.text, pending.rows)
        || pending.rows.some(row => !cited.has(row.node))) return { ...state, pending: null }
      return { ...state, pending: { ...pending, replacement: event.seq } }
    }
    case 'compaction/end': {
      const { pending } = state
      if (!pending) return state
      const node = pending.replacement
      if (node === null || event.data.error !== undefined || pending.id !== event.data.compactionId) {
        return { ...state, pending: null }
      }
      const moved = new Set(pending.rows.map(row => row.raw))
      const retained = state.committed.filter(row => !moved.has(row.raw))
      const committed = [...pending.rows.map(row => ({ ...row, node })), ...retained].slice(0, MAX_COMMITTED)
      return { ...state, pending: null, committed, recent: state.recent.filter(row => !moved.has(row.raw)) }
    }
    default:
      return state
  }
}

/** No wire view. Fork-inherited events are never candidates, including inherited checkpoints. */
export const recallProjection = {
  key: 'compactionToolRecall',
  stateVersion: 1,
  stateSchema,
  init: (header, cut): RecallState => ({ owner: header.id, cut, calls: [], recent: [], committed: [], pending: null }),
  apply: fold,
} satisfies ProjectionDefinition<'compactionToolRecall', RecallState>
