// @lifecycle canonical - A step inside a chain is a prompt other chains can run, so a delete must count it.
/**
 * A two-level chain: `parent` runs its own step `parent/inner`, and `borrower`, a different prompt,
 * runs `parent/inner` too. Execution resolves a step by its exact id in the served catalog, so the
 * borrowed reference works until the parent's folder is deleted, and breaks then. The first case
 * shows that; the rest show `findPromptDependents` counts it.
 *
 * Classification: Unit (pure functions over a hand-built catalog).
 */

import { describe, expect, test } from '@jest/globals';

import { projectChainPromptSteps } from '../../../../../src/engine/execution/parsers/chain-step-projection.js';
import {
  describePromptDependents,
  findPromptDependents,
} from '../../../../../src/mcp/tools/resource-manager/prompt/services/prompt-dependents.js';

import type { ConvertedPrompt } from '../../../../../src/engine/execution/types.js';

const prompt = (id: string, steps: readonly string[] = []): ConvertedPrompt =>
  ({
    id,
    name: `Name of ${id}`,
    ...(steps.length > 0
      ? { chainSteps: steps.map((promptId) => ({ promptId, stepName: promptId })) }
      : {}),
  }) as unknown as ConvertedPrompt;

const borrower = prompt('borrower', ['parent/inner']);
const CATALOG = [
  prompt('parent', ['parent/inner']),
  prompt('parent/inner'),
  borrower,
  prompt('caller', ['parent']),
  prompt('unrelated', ['elsewhere']),
];

describe('prompts that run a step inside a deleted chain', () => {
  test("another chain runs a chain's nested step by its full id, and cannot once the step is gone", () => {
    const lookup = (catalog: ConvertedPrompt[]) => (id: string) =>
      catalog.find((candidate) => candidate.id === id);

    const projected = projectChainPromptSteps(borrower, {}, lookup(CATALOG));
    expect(projected?.steps.map((step) => step.convertedPrompt?.id)).toEqual(['parent/inner']);

    const afterDelete = CATALOG.filter(({ id }) => !id.startsWith('parent'));
    expect(() => projectChainPromptSteps(borrower, {}, lookup(afterDelete))).toThrow(
      'Converted prompt data not found for chain step: parent/inner'
    );
  });

  test('counts them, names the step they run, and leaves out the chain that goes with its own step', () => {
    const dependents = findPromptDependents(CATALOG, ['parent', 'parent/inner']);

    expect(dependents.map(({ prompt: { id }, runs }) => [id, runs])).toEqual([
      ['borrower', ['parent/inner']],
      ['caller', ['parent']],
    ]);
    expect(describePromptDependents(dependents, 'parent', 'would')).toBe(
      '⚠️ 2 prompt(s) reference it and would break:\n' +
        '- Name of borrower (borrower), which runs parent/inner\n' +
        '- Name of caller (caller)'
    );
  });

  test('counts the parent chain when only its step is removed', () => {
    const dependents = findPromptDependents(CATALOG, ['parent/inner']);

    expect(dependents.map(({ prompt: { id } }) => id)).toEqual(['parent', 'borrower']);
    expect(describePromptDependents(dependents, 'parent/inner', 'would')).not.toContain('which');
  });
});
