/** Shared provider display order for the composer and command model pickers. */
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'

/** A visual section keeps the canonical provider ID for every operation. */
interface PickerSection extends ModelProviderGroup {
  sectionKey: string
  label: string
  shortcut: boolean
}

/**
 * Pin available shortcuts ahead of complete catalogs. Keep missing, held and
 * Chat-only models out of shortcuts without altering the authoritative catalog.
 * @param groups - Provider groups in catalog order.
 * @returns Ordered sections sharing their original model objects.
 */
export function orderModelProviders(groups: readonly ModelProviderGroup[]): PickerSection[] {
  const shortcuts: PickerSection[] = []
  const catalogs: PickerSection[] = []
  const rank = (group: ModelProviderGroup): number =>
    group.picker ? -1 : group.id === 'deepseek-account' ? 0 : group.id === 'deepseek-official' ? 1 : 2
  for (const group of groups.toSorted((left, right) => rank(left) - rank(right))) {
    const { picker } = group
    if (picker) {
      const eligible = new Map(group.models
        .filter(model => model.pendingReason === undefined && !model.manualChatOnly)
        .map(model => [model.id, model]))
      for (const [index, entry] of picker.groups.entries()) {
        const models = entry.models.flatMap((id) => {
          const model = eligible.get(id)
          if (!model) return []
          eligible.delete(id)
          return [model]
        })
        if (models.length > 0) {
          shortcuts.push({
            ...group,
            sectionKey: JSON.stringify([group.id, index]),
            label: entry.label,
            shortcut: true,
            models,
          })
        }
      }
    }
    catalogs.push({ ...group, sectionKey: group.id, label: picker?.catalogLabel ?? group.name, shortcut: false })
  }
  return [...shortcuts, ...catalogs]
}
