// @lifecycle test - Which `^word` is refused, and which stays ordinary text.
import { describe, expect, test } from '@jest/globals';

import { rejectUnavailableFramework } from '../../../../src/engine/execution/parsers/framework-operator-refusal.js';

const isRegistered = (id: string): boolean => id === 'REACT';
const explain = (id: string): { refused: boolean; message: string } => ({
  refused: id === 'broken',
  message: `why ${id}`,
});
const check = (command: string): void => rejectUnavailableFramework(command, isRegistered, explain);

describe('rejectUnavailableFramework', () => {
  test.each([
    '^nosuch >>a',
    '>>^nosuch >>a',
    '^nosuch >>a --> >>b',
    '>>a --> ^nosuch >>b',
    '>>a --> ^nosuch b',
    '>>a --> >>^nosuch >>b',
    '>>a ==> ^nosuch >>b',
    '>>a + ^nosuch >>b',
  ])('an unknown name that opens a command or a step is refused: %s', (command) => {
    expect(() => check(command)).toThrow('Refused `^nosuch`, so nothing ran. why nosuch');
  });

  test.each(['^broken >>a', '>>a ^broken', '>>a topic ^broken --> >>b'])(
    'a name whose file was refused is refused wherever it is an operator: %s',
    (command) => {
      expect(() => check(command)).toThrow('why broken');
    }
  );

  test.each([
    '^react >>a',
    '>>a x ^2',
    '>>a ==> ^react >>b',
    '>>calc 3 + ^2 x',
    '>>a text:"--> ^nosuch >>b"',
    '>>a text:"^broken"',
    '>>a see ^broken.md',
    '>>a 2^broken',
  ])('ordinary text and a loaded framework pass: %s', (command) => {
    expect(() => check(command)).not.toThrow();
  });

  test('nothing is refused where no framework is known', () => {
    expect(() => rejectUnavailableFramework('^nosuch >>a', undefined, explain)).not.toThrow();
  });
});
