/** Display names and selectable model metadata shared by chat and settings. */
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'

function priority({ id, picker }: ModelProviderGroup): number {
  if (picker) return -1
  if (id === 'deepseek-account') return 0
  if (id === 'deepseek-official') return 1
  return 2
}

/**
 * Group models for a picker without dropping provider-advertised effort choices.
 * @param groups - Host catalog with each model's advertised reasoning levels.
 * @param accountName - Localized account label in the current UI language.
 * @returns Configured pickers first, then Account and API-key groups, preserving other providers' order.
 */
export function pickerGroups(groups: readonly ModelProviderGroup[], accountName: string): ModelProviderGroup[] {
  return groups.toSorted((a, b) => priority(a) - priority(b))
    .map(group => group.id === 'deepseek-account' ? { ...group, name: accountName } : group)
}

/** A conversation section has a distinct display key and retains the original provider identity. */
interface PickerSection extends ModelProviderGroup {
  readonly sectionKey: string
  readonly label: string
  readonly shortcut: boolean
}

/**
 * Pin each eligible shortcut once ahead of the complete catalogs.
 * @param groups - Host catalog with optional provider-defined shortcuts.
 * @param accountName - Localized account label.
 * @returns Display sections sharing the original models and their reasoning choices.
 */
export function pickerSections(groups: readonly ModelProviderGroup[], accountName: string): PickerSection[] {
  const shortcuts: PickerSection[] = []
  const catalogs: PickerSection[] = []
  for (const group of pickerGroups(groups, accountName)) {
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
            ...group, models, sectionKey: JSON.stringify([group.id, index]), label: entry.label, shortcut: true,
          })
        }
      }
    }
    catalogs.push({ ...group, sectionKey: group.id, label: picker?.catalogLabel ?? group.name, shortcut: false })
  }
  return [...shortcuts, ...catalogs]
}
