// @lifecycle test - A refusal names what the run took from the call, whichever stage wrote it.
import { describe, expect, test } from '@jest/globals';

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  nameWhatWasKept,
  NOTHING_RECORDED,
} from '../../../../src/engine/execution/capture/refused-call.js';

const ENGINE = path.join(process.cwd(), 'src', 'engine');

/** A refusal's claim in any wording, in a string and not in a comment. */
function otherwiseWorded(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
  const claims =
    code.match(/nothing (?:else )?(?:was|is|has been) (?:recorded|changed|applied|saved|kept)/gi) ??
    [];
  return claims.filter((claim) => claim !== NOTHING_RECORDED);
}

describe('what a refused call says it recorded', () => {
  const refusal = '❌ Refused. Nothing was recorded.';

  test.each([
    [[], refusal],
    [['the unknowns you sent'], '❌ Refused. Nothing was recorded except the unknowns you sent.'],
    [['a', 'b'], '❌ Refused. Nothing was recorded except a and b.'],
    [['a', 'b', 'c'], '❌ Refused. Nothing was recorded except a, b and c.'],
  ])('kept %j', (kept, expected) => {
    expect(nameWhatWasKept(refusal, kept)).toBe(expected);
  });

  test('every refusal in the engine makes the claim in the words the pipeline completes', () => {
    const files = readdirSync(ENGINE, { recursive: true, encoding: 'utf8' }).filter((file) =>
      file.endsWith('.ts')
    );
    const found = files.flatMap((file) =>
      otherwiseWorded(readFileSync(path.join(ENGINE, file), 'utf8')).map((c) => `${file}: ${c}`)
    );
    expect(files.length).toBeGreaterThan(100);
    expect(found).toEqual([]);
    // Control: the scan sees another wording, and not one in a comment.
    expect(otherwiseWorded("const m = 'Refused: nothing was changed.';")).toHaveLength(1);
    expect(otherwiseWorded('// nothing was changed')).toEqual([]);
  });
});
