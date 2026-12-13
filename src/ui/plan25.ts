/** Phase 25d: human-readable text of plan steps (preview list). Pure, no DOM. */
import type { GameState } from '../core/types';
import { t } from '../i18n';
import type { PlanStep } from '../ai/plan-llm';
import { conditionText, taskSummary, type NameOf } from './ui25';

const typesOf = (state: Pick<GameState, 'entities'>, ids: readonly number[]): string => {
  const cnt = new Map<string, number>();
  for (const id of ids) { const e = state.entities[id]; if (e) cnt.set(e.defId, (cnt.get(e.defId) ?? 0) + 1); }
  return [...cnt].map(([k, n]) => `${k} ×${n}`).join(', ');
};
const unitsText = (state: Pick<GameState, 'entities'>, ids: readonly number[]) => t('fm25d.s.units', { n: ids.length, types: typesOf(state, ids) });

/** One line for the preview list; `nameOf` knows both existing formation ids and the plan's virtual (negative) ids. */
export function describeStep(s: PlanStep, state: Pick<GameState, 'entities'>, nameOf: NameOf): string {
  switch (s.op) {
    case 'create': return t('fm25d.s.create', { name: s.name, units: unitsText(state, s.unitIds) }) + (s.task ? t('fm25d.s.createTask', { task: taskSummary(s.task, nameOf) }) : '');
    case 'edit': return t('fm25d.s.edit', { name: nameOf(s.formationId), extra: (s.name ? t('fm25d.s.editName', { to: s.name }) : '') + (s.unitIds ? t('fm25d.s.editUnits', { units: unitsText(state, s.unitIds) }) : '') });
    case 'disband': return t('fm25d.s.disband', { name: nameOf(s.formationId) });
    case 'task': return t('fm25d.s.task', { name: nameOf(s.formationId), task: s.task ? taskSummary(s.task, nameOf) : t('fm25d.s.noTask') });
    case 'trigger': return t('fm25d.s.trigger', { n: s.name ? ` "${s.name}"` : '', when: conditionText(s.when, nameOf), then: s.then.map((e) => `${nameOf(e.formationId)}: ${taskSummary(e.task, nameOf)}`).join('; ') });
    case 'removeTrigger': return t('fm25d.s.removeTrigger', { id: s.triggerId });
  }
}
