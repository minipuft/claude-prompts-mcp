// @lifecycle test - The wording of everything a run passes over, and the scan for text beside it.
/**
 * The scan fails when a file in `src/` words a skip itself, or records a bypass without the shared
 * wording: that is how one act came to read four ways. Planted sources prove both patterns fire.
 */
import { describe, expect, test } from '@jest/globals';

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  noStepSkippedSentence,
  skipCauseOf,
  skipEvidence,
  skippedOnStepSentence,
  skippedStepSentence,
  skippedWithStepSentence,
  type SkipCause,
} from '../../../../src/shared/utils/skip-sentences.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../src');
const OWNER = 'shared/utils/skip-sentences.ts';

const step = { stepNumber: 3, nodeId: 'pc' };
const irrelevant: SkipCause = { by: 'irrelevant', unknownId: 'u1' };
const replaced: SkipCause = { by: 'replaced', added: ['x', 'y'] };

describe('skip sentences', () => {
  test('a skipped step says why, and what went with it', () => {
    expect(skippedStepSentence(step, irrelevant)).toBe(
      'Skipped step 3 `pc` (unknown `u1` is irrelevant).'
    );
    expect(skippedStepSentence(step, irrelevant, { shellCheck: 'npm test', gates: ['a'] })).toBe(
      'Skipped step 3 `pc` (unknown `u1` is irrelevant), and with it its shell check `npm test` and its gate `a`.'
    );
    expect(skippedStepSentence(step, replaced, { gates: ['a', 'b'] })).toBe(
      'Skipped step 3 `pc` (replaced by `x`, `y`), and with it its gates `a`, `b`.'
    );
  });

  test('a check let go on a step that ran reads apart from one whose step never ran', () => {
    const check = { shellCheck: 'npm test' };
    expect(skippedOnStepSentence(check, { by: 'gate_action' }, 1)).toBe(
      'Skipped the shell check `npm test` for step 1 (gate_action "skip"). It did not pass.'
    );
    expect(skippedOnStepSentence('gate review', { by: 'gate_action' })).toBe(
      'Skipped the gate review (gate_action "skip"). It did not pass.'
    );
    expect(skippedWithStepSentence(check, irrelevant)).toBe(
      'Skipped the shell check `npm test` with its step (unknown `u1` is irrelevant). It did not run.'
    );
    expect(skippedWithStepSentence({ gate: 'tone' }, replaced)).toBe(
      'Skipped the gate `tone` with its step (replaced by `x`, `y`). It did not run.'
    );
  });

  test('an unknown that skips nothing says why', () => {
    const target = { nodeId: 'pb', stepNumber: 2 };
    const lead = 'No step skipped (unknown `u1` is irrelevant): ';
    expect(noStepSkippedSentence('u1', 'target-unnamed')).toBe(`${lead}it names no step.`);
    expect(noStepSkippedSentence('u1', 'target-absent', { nodeId: 'pb' })).toBe(
      `${lead}the step it names, \`pb\`, is not in the run.`
    );
    expect(noStepSkippedSentence('u1', 'target-passed', target)).toBe(
      `${lead}the run has already reached step 2 \`pb\`.`
    );
    expect(noStepSkippedSentence('u1', 'target-skipped', target)).toBe(
      `${lead}step 2 \`pb\` was already skipped.`
    );
  });

  test('a record gives back the cause it was written with, and a row without one gives none', () => {
    expect(skipCauseOf(skipEvidence(irrelevant, 'u1', 'moot'))).toEqual(irrelevant);
    expect(skipCauseOf(skipEvidence(replaced, 'u2'))).toEqual(replaced);
    expect(skipCauseOf({ summary: 'done' })).toBeUndefined();
    expect(skipCauseOf(undefined)).toBeUndefined();
  });
});

/** Source with its comments blanked, so a doc comment may quote a sentence. */
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** A string or template that opens on a skip or drop: `Skipped the …`, `Check dropped: …`. */
const wordsASkip = (source: string): boolean =>
  /['"`](?:Operator skipped|Skipped (?:the|step|its)\b|No step skipped|(?:Check|Step) (?:dropped|skipped)\b)/.test(
    code(source)
  );

const bypassesUnworded = (source: string): boolean =>
  /verdict: 'BYPASS'/.test(code(source)) && !source.includes('skip-sentences.js');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('every skip in src/ is worded by skip-sentences', () => {
  const files = sourceFiles(SRC).map((file) => ({
    file: path.relative(SRC, file).split(path.sep).join('/'),
    source: readFileSync(file, 'utf8'),
  }));

  test('no other file words one, and the owner does', () => {
    expect(files.filter(({ source }) => wordsASkip(source)).map(({ file }) => file)).toEqual([
      OWNER,
    ]);
  });

  test('every file that records a bypass uses it', () => {
    expect(files.filter(({ source }) => bypassesUnworded(source))).toEqual([]);
    expect(files.filter(({ source }) => /verdict: 'BYPASS'/.test(code(source)))).not.toEqual([]);
  });

  test('planted controls: each pattern is reported, and a quoted comment is not', () => {
    expect(wordsASkip('lines.push(`Skipped the lint check for step ${n}.`);')).toBe(true);
    expect(wordsASkip("return 'Check dropped: x';")).toBe(true);
    expect(wordsASkip("// 'Skipped the review'\nconst a = 1;")).toBe(false);
    expect(bypassesUnworded("return { verdict: 'BYPASS', rationale: 'x' };")).toBe(true);
  });
});
