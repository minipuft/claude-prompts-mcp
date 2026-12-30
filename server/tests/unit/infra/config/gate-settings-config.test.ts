/**
 * Gate settings read from `config.json`: the reminder-guidance pair (`gates.harnessCovers`,
 * `gates.reminderTokenBudget`) and the inline-gate execution opt-in
 * (`gates.executeInlineGateDefinitions`).
 *
 * Each key is pinned at the three places a config key has to agree: the value
 * `ConfigLoader.getGatesConfig()` resolves (default and explicit), the packaged
 * `config.schema.json` (accepted, where a key it does not declare is reported by name), and the
 * settable-key surface `cpm config set` validates against. `tsc` cannot see any of this, because
 * the shape is only bound at load time.
 *
 * Every fixture is a 5.0 file: {@link loadConfigFrom} writes `version: 5` beside it, because a file
 * without one is refused (`unversioned-config-refusal.test.ts` owns that refusal).
 */

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { ConfigLoader } from '../../../../src/infra/config/index.js';

// Same resolution pattern as config-schema-warning.test.ts — the schema ships beside the server
// root, one directory shallower than this test file.
const __filename = fileURLToPath(import.meta.url);
const SERVER_ROOT = path.resolve(path.dirname(__filename), '..', '..', '..', '..');
const SCHEMA_PATH = path.join(SERVER_ROOT, 'config.schema.json');

async function loadConfigFrom(raw: Record<string, unknown>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cfg-gate-settings-'));
  const configPath = path.join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({ version: 5, ...raw }), 'utf8');
  const manager = new ConfigLoader(configPath);
  const config = await manager.loadConfig();
  return { config, manager, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

// Row 0.3 (gate-checks-and-reminders): `gates.harnessCovers` and `gates.reminderTokenBudget`
// resolve through `getGatesConfig()`'s `??` fold, same as `enableFrameworkGates`
// (`retired-config-spellings.test.ts` pins that one) — these pin the default AND the custom-value
// path, plus a mutation-verified RED on the fold itself.
describe('reminder guidance config (gates.harnessCovers, gates.reminderTokenBudget)', () => {
  it('defaults to [] and 800 when both keys are absent', async () => {
    const { manager, cleanup } = await loadConfigFrom({ gates: { enabled: true } });

    expect(manager.getGatesConfig().harnessCovers).toEqual([]);
    expect(manager.getGatesConfig().reminderTokenBudget).toBe(800);

    await cleanup();
  });

  it('resolves harnessCovers and reminderTokenBudget when both are set', async () => {
    const { manager, cleanup } = await loadConfigFrom({
      gates: { enabled: true, harnessCovers: ['security'], reminderTokenBudget: 300 },
    });

    expect(manager.getGatesConfig().harnessCovers).toEqual(['security']);
    expect(manager.getGatesConfig().reminderTokenBudget).toBe(300);

    await cleanup();
  });

  // POSITIVE CONTROL for the #288 mismatch path: a typo'd key is reported by name, not silently
  // dropped — same AJV `additionalProperties` path config-schema-warning.test.ts pins for
  // `gates.enabld`.
  it('reports a typo of harnessCovers as a schema mismatch naming the bad key', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cfg-harness-typo-'));
    const configPath = path.join(dir, 'config.json');
    await writeFile(
      configPath,
      JSON.stringify({ version: 5, gates: { enabled: true, harnessCover: ['security'] } }),
      'utf8'
    );
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const manager = new ConfigLoader(configPath, undefined, { schemaPath: SCHEMA_PATH });
    await manager.loadConfig();

    const validation = manager.getSchemaValidation();
    expect(validation).toMatchObject({ status: 'invalid', valid: false });
    expect(validation?.errors.some((line) => line.includes('harnessCover'))).toBe(true);

    warnSpy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  // Sibling to the 'persistFrameworkConfig key paths' block in `retired-config-spellings.test.ts`:
  // both new keys must be reachable from `cpm config set`. Previously asserted on both cli-shared and a
  // `mcp/tools/config-utils` re-export; ruling R54 (row 4.5) retired that re-export, so this is
  // the one settable-key surface (`config-action-handler.ts` already read `validateConfigInput`
  // from cli-shared directly, never through this module).
  it('accepts both keys on the settable-key surface', async () => {
    const { CONFIG_VALID_KEYS, validateConfigInput } =
      await import('../../../../src/cli-shared/config-input-validator.js');

    expect(CONFIG_VALID_KEYS).toContain('gates.harnessCovers');
    expect(validateConfigInput('gates.harnessCovers', 'security,testing')).toMatchObject({
      valid: true,
      convertedValue: ['security', 'testing'],
    });

    expect(CONFIG_VALID_KEYS).toContain('gates.reminderTokenBudget');
    expect(validateConfigInput('gates.reminderTokenBudget', '300')).toMatchObject({
      valid: true,
      convertedValue: 300,
    });
  });
});

// Row 2.2 (gate-checks-and-reminders): `gates.executeInlineGateDefinitions` is the opt-in the
// release notes already tell operators to set. It resolved through no fold at all until this row —
// the knob existed only on the engine-side type, so a config.json that set it was refused by the
// schema and read by nobody. These pin the fold, the default, and both settable-key surfaces.
describe('inline gate execution opt-in (gates.executeInlineGateDefinitions)', () => {
  it('resolves an explicit opt-in', async () => {
    const { manager, cleanup } = await loadConfigFrom({
      gates: { enabled: true, executeInlineGateDefinitions: true },
    });

    expect(manager.getGatesConfig().executeInlineGateDefinitions).toBe(true);

    await cleanup();
  });

  it('defaults to false when the key is absent', async () => {
    const { manager, cleanup } = await loadConfigFrom({ gates: {} });

    // False, not undefined: stage 11 reads `=== true`, so an unset key must resolve to the
    // release's stated default rather than to the absence of one.
    expect(manager.getGatesConfig().executeInlineGateDefinitions).toBe(false);

    await cleanup();
  });

  it('passes schema validation, where an unknown gates key does not', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cfg-inline-gates-'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const validate = async (gates: Record<string, unknown>) => {
      const configPath = path.join(dir, `${Object.keys(gates).join('-')}.json`);
      await writeFile(configPath, JSON.stringify({ version: 5, gates }), 'utf8');
      const manager = new ConfigLoader(configPath, undefined, { schemaPath: SCHEMA_PATH });
      await manager.loadConfig();
      return manager.getSchemaValidation();
    };

    expect(await validate({ enabled: true, executeInlineGateDefinitions: true })).toMatchObject({
      status: 'valid',
      valid: true,
    });

    // POSITIVE CONTROL: the check above is only evidence if the same probe rejects a key the
    // schema does not declare — otherwise it would pass against a schema that accepts anything.
    const nonsense = await validate({ enabled: true, nonsenseKey: true });
    expect(nonsense).toMatchObject({ status: 'invalid', valid: false });
    expect(nonsense?.errors.some((line) => line.includes('nonsenseKey'))).toBe(true);

    warnSpy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  // Previously asserted on both cli-shared and a `mcp/tools/config-utils` re-export; ruling R54
  // (row 4.5) retired that re-export, so this is the one settable-key surface.
  it('is settable on the settable-key surface, unlike an unknown key', async () => {
    const { CONFIG_VALID_KEYS, validateConfigInput } =
      await import('../../../../src/cli-shared/config-input-validator.js');

    expect(CONFIG_VALID_KEYS).toContain('gates.executeInlineGateDefinitions');
    expect(validateConfigInput('gates.executeInlineGateDefinitions', 'true')).toMatchObject({
      valid: true,
      convertedValue: true,
    });

    // POSITIVE CONTROL for the same two calls.
    expect(CONFIG_VALID_KEYS).not.toContain('gates.nonsenseKey');
    expect(validateConfigInput('gates.nonsenseKey', 'true')).toMatchObject({
      valid: false,
    });
  });
});
