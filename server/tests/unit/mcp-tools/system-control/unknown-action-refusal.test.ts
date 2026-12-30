/**
 * The system_control router refuses an action id outside its closed set and names the set.
 *
 * Over MCP the schema's `z.enum` refuses first (the conformance row `sc-unknown-action-rejects`
 * pins that message), so the router's own refusal is what a caller a type cannot stop sees:
 * `handleAction` called directly with an untyped value.
 *
 * Classification: Unit (one router, stub logger).
 */

import { describe, expect, jest, test } from '@jest/globals';

import { createConsolidatedSystemControl } from '../../../../src/mcp/tools/system-control/index.js';
import { SYSTEM_CONTROL_ACTION_IDS } from '../../../../src/shared/types/system-control.js';

import type { Logger } from '../../../../src/infra/logging/index.js';

const createLogger = (): Logger => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
});

describe('System Control router: an action outside the closed set', () => {
  test('an unknown action is refused with the current action list', async () => {
    const systemControl = createConsolidatedSystemControl(createLogger(), () => Promise.resolve());

    // `as any`: `handleAction`'s `action` is typed `SystemControlActionId` since row B.61, so an
    // unknown id no longer compiles as a real caller's value would. This test still needs to
    // reach the RUNTIME refusal `handleAction` keeps for a caller a type cannot stop — see the
    // comment on that check in system-control-router.ts.
    const refusal = systemControl.handleAction({ action: 'not_an_action' } as any, {});

    await expect(refusal).rejects.toThrow(
      `Unknown action: not_an_action. Valid actions: ${SYSTEM_CONTROL_ACTION_IDS.join(', ')}`
    );
    // POSITIVE CONTROL: the list in the message holds an action that really dispatches
    // (`guide-action.test.ts` drives it), so the line above cannot pass against an empty list.
    await expect(refusal).rejects.toThrow(/Valid actions: .*\bguide\b/);
  });
});
