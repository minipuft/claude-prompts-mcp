/**
 * Every object schema reachable from a registered tool schema refuses an unknown key.
 *
 * P4.93 closed the TOP-LEVEL class: a key no contract declares is refused by name. One level down
 * the same silent strip survived — zod's default for `z.object` is to drop an unknown key — so a
 * misspelling inside `gate_verdict`, `observations[]`, an inline gate, or `system_control.config`
 * was accepted, read by nobody, and the call answered success.
 *
 * `gate_verdict` is the sharpest instance and the reason this is not cosmetic. It is the SAFETY
 * REVIEW submission. With the strip default, `{passed: true}` misspelled as `{pased: true}` lost
 * the key AND left `passed` absent — and an absent boolean is not "unknown", it is the failure
 * reading. A gate review could report the opposite of what the client submitted, silently.
 *
 * The check below is the point of the file. It ENUMERATES rather than spot-checks: it walks every
 * schema reachable from the three registered tool schemas and fails on any object that neither
 * refuses unknown keys nor appears in {@link DELIBERATELY_OPEN} with a reason. A new nested object
 * added anywhere in that graph is therefore a failure until someone classifies it, which is the
 * difference between fixing the sites we found and closing the class.
 */

import { describe, expect, it } from '@jest/globals';
import { z } from 'zod/v4';

import { buildPromptEngineSchema } from '../../../src/mcp/tools/schemas/prompt-engine.schema.js';
import { resourceManagerInputSchema } from '../../../src/mcp/tools/schemas/resource-manager.schema.js';
import { buildSystemControlSchema } from '../../../src/mcp/tools/schemas/system-control.schema.js';
import { formatKeyPath } from '../../../src/shared/utils/nested-key-refusal.js';

/**
 * Objects that stay OPEN on purpose, each with the reason.
 *
 * The test key is the dotted path at which the object is reached. An entry whose object is no
 * longer reachable, or is no longer open, fails too: a satisfied exemption reads as coverage.
 */
const DELIBERATELY_OPEN: Readonly<Record<string, string>> = {
  // The three registered roots. `.passthrough()` is load-bearing: an undeclared TOP-LEVEL key has
  // to arrive for `describeUndeclaredParameterRefusal` to name it and suggest a correction
  // (P4.93). They are the one place in the graph where an unknown key is answered better by our
  // refusal than by zod's.
  prompt_engine: 'registered root — P4.93 names the key itself',
  system_control: 'registered root — P4.93 names the key itself',
  resource_manager: 'registered root — P4.93 names the key itself',

  // A chain step is an OPAQUE object by decision, not by omission: `ChainStepSchema` is
  // `.strict()` at its own definition (`prompt-schema.ts`) and this surface deliberately relaxes
  // it — see the `arguments` comment in `resource-manager.schema.ts`, which contrasts the two
  // ("an argument is a typed contract" / "a step is an opaque object"). Flipping these would
  // narrow prompt authoring, which is a different decision from closing a silent strip.
  'resource_manager.chain_steps[]': 'ChainStepSchema.passthrough() — a step is an opaque object',
  'resource_manager.chain_step_data': 'ChainStepSchema.passthrough() — same decision, one step',
};

/** One reachable object: where it is, and whether an unknown key survives it. */
interface ReachableObject {
  path: string;
  open: boolean;
  /** Carries an `error` option — the adapter that names the path and the nearest key. */
  adapted: boolean;
  /** The first declared key, which the planted misspelling below is derived from. */
  firstKey: string | undefined;
  /** Keys pinned to a literal — a discriminator a planted value must carry to reach the object. */
  literals: Record<string, unknown>;
}

/** One reachable union: where it is, and how a failure inside a member reaches the client. */
interface ReachableUnion {
  path: string;
  adapted: boolean;
  /** A discriminated union reports the matched member's own issues, by path, unaided. */
  discriminated: boolean;
}

/** Literal/enum facts select authored branches; wrappers do not change those choices. */
function routingFacts(shape: Record<string, unknown>): Record<string, unknown> {
  const facts: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(shape)) {
    let def = (schema as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
    while (def?.['innerType'] !== undefined) {
      def = (def['innerType'] as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
    }
    if (def?.['type'] === 'literal') facts[key] = (def['values'] as unknown[])[0];
    if (def?.['type'] === 'enum')
      facts[key] = Object.values(def['entries'] as Record<string, unknown>)[0];
  }
  return facts;
}

/**
 * Walk every schema reachable from `root`, reporting each object and its unknown-key posture.
 *
 * Posture is read from zod's own internals rather than guessed: a `catchall` of `never` is
 * `.strict()`, `unknown` is `.passthrough()`/loose, and an absent catchall is the STRIP default —
 * the silent one this row exists to remove. Verified against all three spellings before use.
 */
function walk(
  root: unknown,
  path: string,
  seen: Set<unknown>,
  out: ReachableObject[],
  unions: ReachableUnion[] = []
): void {
  if (root == null || typeof root !== 'object') return;
  if (seen.has(root)) return;
  seen.add(root);

  const def = (root as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
  if (def == null) return;
  const type = def['type'] as string | undefined;

  switch (type) {
    case 'object': {
      const catchall = (def['catchall'] as { _zod?: { def?: { type?: string } } } | undefined)?._zod
        ?.def?.type;
      const shape = def['shape'] as Record<string, unknown>;
      out.push({
        path,
        open: catchall !== 'never',
        adapted: def['error'] !== undefined,
        firstKey: Object.keys(shape)[0],
        literals: routingFacts(shape),
      });
      for (const [key, child] of Object.entries(shape)) {
        walk(child, `${path}.${key}`, seen, out, unions);
      }
      return;
    }
    case 'array':
      walk(def['element'], `${path}[]`, seen, out, unions);
      return;
    case 'union':
      unions.push({
        path,
        adapted: def['error'] !== undefined,
        discriminated: def['discriminator'] !== undefined,
      });
      (def['options'] as unknown[]).forEach((option, index) =>
        walk(option, `${path}|${index}`, seen, out, unions)
      );
      return;
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'readonly':
    case 'nonoptional':
    case 'catch':
      walk(def['innerType'], path, seen, out, unions);
      return;
    case 'pipe':
      walk(def['in'], path, seen, out, unions);
      walk(def['out'], path, seen, out, unions);
      return;
    case 'lazy':
      // A recursive schema: resolving it would not terminate, and none exists in this graph today.
      return;
    case 'record':
    case 'map':
      // A free-form key space by construction — there is no declared key to be unknown of.
      walk(def['valueType'], `${path}{}`, seen, out, unions);
      return;
    default:
      return;
  }
}

/** The three registered tool schemas, by the name each path starts with. */
const TOOL_ROOTS: Readonly<Record<string, z.ZodType>> = {
  // The WIDEST prompt_engine shape: the narrowed one omits the gate parameters, so walking it
  // instead would silently drop `gate_verdict` — the very schema this row cares most about.
  prompt_engine: buildPromptEngineSchema(),
  system_control: buildSystemControlSchema(),
  resource_manager: resourceManagerInputSchema,
};

function reachable(): { objects: ReachableObject[]; unions: ReachableUnion[] } {
  const objects: ReachableObject[] = [];
  const unions: ReachableUnion[] = [];
  const seen = new Set<unknown>();
  for (const [name, root] of Object.entries(TOOL_ROOTS)) walk(root, name, seen, objects, unions);
  return { objects, unions };
}

function reachableObjects(): ReachableObject[] {
  return reachable().objects;
}

describe('nested object schemas refuse an unknown key', () => {
  const objects = reachableObjects();

  it('reaches a non-trivial graph (anti-vacuity)', () => {
    // A walker that returned nothing — a renamed zod internal, say — would make every assertion
    // below pass while examining zero schemas.
    expect(objects.length).toBeGreaterThan(15);
    expect(objects.map((entry) => entry.path)).toEqual(
      expect.arrayContaining([
        'prompt_engine.gate_verdict',
        'prompt_engine.gate_verdict.per_gate[]',
        'system_control.config',
      ])
    );
  });

  it('every reachable object is strict, or listed as deliberately open with a reason', () => {
    const unclassified = objects
      .filter((entry) => entry.open && DELIBERATELY_OPEN[entry.path] === undefined)
      .map((entry) => entry.path)
      .sort();

    expect(unclassified).toEqual([]);
  });

  it('every deliberately-open entry is still reachable and still open', () => {
    // The converse. An entry whose object was since made strict, or removed, suppresses a finding
    // that no longer occurs — which reads as coverage while covering nothing.
    const openPaths = new Set(objects.filter((entry) => entry.open).map((entry) => entry.path));
    const satisfied = Object.keys(DELIBERATELY_OPEN)
      .filter((path) => !openPaths.has(path))
      .sort();

    expect(satisfied).toEqual([]);
  });
});

describe('gate_verdict: a misspelled key cannot read as a missing verdict', () => {
  const schema = buildPromptEngineSchema();

  const submission = (perGateEntry: Record<string, unknown>): Record<string, unknown> => ({
    command: '>>demo',
    gate_verdict: { overall: 'PASS', rationale: 'ok', per_gate: [perGateEntry] },
  });

  /** The issues inside `gate_verdict`, with paths relative to it. */
  function objectBranchIssues(result: z.ZodSafeParseResult<unknown>): z.core.$ZodIssue[] {
    return (result.error?.issues ?? [])
      .filter((issue) => issue.path[0] === 'gate_verdict')
      .map((issue) => ({ ...issue, path: issue.path.slice(1) }));
  }

  it('REJECTS the submission rather than accepting it with the verdict absent', () => {
    // The assertion this whole row exists for. Under zod's strip default `pased` vanished and
    // `passed` was simply ABSENT — and an absent boolean is not "unknown", it is the FAIL
    // reading. A misspelling could therefore invert a gate review silently. It cannot now.
    expect(schema.safeParse(submission({ index: 1, pased: true, rationale: 'r' })).success).toBe(
      false
    );
  });

  it('names the path and the key in the issue graph', () => {
    const issues = objectBranchIssues(
      schema.safeParse(submission({ index: 1, pased: true, rationale: 'r' }))
    );
    const unrecognized = issues.find((issue) => issue.code === 'unrecognized_keys');

    expect(unrecognized?.path).toEqual(['per_gate', 0]);
    expect((unrecognized as { keys?: string[] } | undefined)?.keys).toEqual(['pased']);
  });

  it('ALSO reports the required key the typo left absent — the safety half', () => {
    const issues = objectBranchIssues(
      schema.safeParse(submission({ index: 1, pased: true, rationale: 'r' }))
    );

    expect(
      issues.filter(
        (issue) => issue.code === 'invalid_type' && issue.path.join('.') === 'per_gate.0.passed'
      )
    ).toHaveLength(1);
  });

  it('the path reaches the top-level issues the client message is rendered from', () => {
    // `gate_verdict` is one object, not a union, so zod reports each nested issue at the top
    // level with its full path, and the SDK's rendering of top-level issues carries it.
    const result = schema.safeParse(submission({ index: 1, pased: true, rationale: 'r' }));
    const topLevel = (result.error?.issues ?? []).map((issue) => issue.path.join('.'));

    expect(topLevel).toEqual(
      expect.arrayContaining(['gate_verdict.per_gate.0.passed', 'gate_verdict.per_gate.0'])
    );
    expect(topLevel).not.toContain('gate_verdict');
  });

  it('CONTROL: the correctly spelled submission still parses', () => {
    const result = schema.safeParse({
      command: '>>demo',
      gate_verdict: {
        overall: 'PASS',
        rationale: 'ok',
        per_gate: [{ index: 1, passed: true, rationale: 'looks right' }],
        reminders: { satisfied: ['a-gate'], not_applicable: [{ id: 'b-gate', reason: 'n/a' }] },
      },
    });

    expect(result.success).toBe(true);
  });

  it('a string verdict is refused, naming the object to send instead', () => {
    const result = schema.safeParse({
      command: '>>demo',
      gate_verdict: 'GATE_REVIEW: PASS - looks right',
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain(
      'gate_verdict takes the structured object, not a string.'
    );
  });
});

/** A schema-shaped sanity check on the posture detection itself, independent of this repo. */
describe('posture detection', () => {
  it('tells strip, strict and loose apart', () => {
    const probe = (schema: z.ZodType): boolean => {
      const out: ReachableObject[] = [];
      walk(schema, 'x', new Set(), out);
      return out[0]?.open ?? true;
    };

    expect(probe(z.object({ a: z.string() }))).toBe(true); // strip — the silent default
    expect(probe(z.object({ a: z.string() }).passthrough())).toBe(true);
    expect(probe(z.object({ a: z.string() }).strict())).toBe(false);
  });
});

/**
 * The same walk, asked what a CLIENT reads when it gets a nested key wrong (P4.120, P4.135).
 *
 * Strict is not enough. A strict object refuses a misspelled key with zod's bare
 * `Unrecognized key: "tpye"` — no path to paste back, no suggestion — and a union hides a
 * member's failure behind `gates.0: Invalid input`, because the SDK renders top-level issues only.
 * #356 and #361 repaired two sites; these assertions enumerate the rest by walking the published
 * schemas, so a new object or union is a failure until it carries the adapter.
 */

/** A value that reaches `path` (as the walker spells it) and holds `leaf` there. */
function reach(path: string, leaf: unknown): { segments: (string | number)[]; value: unknown } {
  const matches = [...path.matchAll(/\.([^.[|{]+)|\[\]|\|\d+|\{\}/g)];
  const objects = reachableObjects();
  let value = leaf;
  const segments: (string | number)[] = [];
  for (const match of [...matches].reverse()) {
    const token = match[0];
    if (token === '[]') value = [value];
    else if (token === '{}') value = { k: value };
    else if (token.startsWith('.')) {
      const parent = objects.find((entry) => entry.path === path.slice(0, match.index));
      value = { ...parent?.literals, [token.slice(1)]: value };
    }
  }
  for (const [token] of matches) {
    if (token === '[]') segments.push(0);
    else if (token === '{}') segments.push('k');
    else if (token.startsWith('.')) segments.push(token.slice(1));
  }
  return { segments, value };
}

/** Required keys the three roots need before a nested value is examined at all. */
const ROOT_BASE: Readonly<Record<string, Record<string, unknown>>> = {
  prompt_engine: { command: '>>demo' },
  system_control: { action: 'config' },
  resource_manager: { resource_type: 'prompt', action: 'update', id: 'demo' },
};

/** Every message a client would read for `input` against the named tool root. */
function clientMessages(tool: string, input: unknown): string[] {
  const result = (TOOL_ROOTS[tool] as z.ZodType).safeParse({
    ...ROOT_BASE[tool],
    ...(input as Record<string, unknown>),
  });
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('a retired section rule at the tool boundary', () => {
  const guardMessages = (guards: Record<string, unknown>): string => {
    const step = {
      id: 'context',
      name: 'Context',
      description: 'd',
      frameworkBasis: 'b',
      order: 1,
      required: true,
      section_header: '## Context',
      guards,
    };
    const input = { resource_type: 'framework', processing_steps: [step] };
    return clientMessages('resource_manager', input).join('\n');
  };

  it('answers min_length with its repair, never with a nearby key', () => {
    const refusal = guardMessages({ required: true, min_length: 50 });
    expect(refusal).toContain("'processing_steps[0].guards.min_length'");
    expect(refusal).toContain('no minimum: delete the line');
    expect(refusal).not.toContain('max_length');
  });

  it('still names a misspelled key sent beside it', () => {
    const refusal = guardMessages({ min_length: 50, max_lenght: 90 });
    expect(refusal).toContain('no minimum: delete the line');
    expect(refusal).toContain("did you mean 'max_length'?");
  });

  it('positive control: the same step without it is accepted', () => {
    expect(guardMessages({ required: true, max_length: 90 })).toBe('');
  });
});

describe('semantic observation value union client diagnostics', () => {
  function submission(value: unknown): Record<string, unknown> {
    return {
      gate_verdict: {
        overall: 'PASS',
        rationale: 'structured report',
        per_gate: [
          {
            index: 1,
            passed: true,
            rationale: 'reported',
            evaluation: {
              binding: {
                gate_id: 'g',
                node_id: 'n',
                attempt_id: 'a',
                definition_digest: 'd',
                target_digest: 't',
              },
              observations: [
                { criterion_id: 'c', state: 'met', value, evidence: [], rationale: 'observation' },
              ],
            },
          },
        ],
      },
    };
  }

  it.each([
    ['object', { unsupported: true }],
    ['array', ['unsupported']],
    ['null', null],
  ])('names the complete value path and supported kinds for %s', (kind, value) => {
    const messages = clientMessages('prompt_engine', submission(value));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('gate_verdict.per_gate[0].evaluation.observations[0].value');
    expect(messages[0]).toContain('boolean or string or number');
    expect(messages[0]).toContain(`not ${kind}`);
    expect(messages[0]).not.toContain('Invalid input');
  });

  it.each([true, false, 'category', '', 1.5, 0])('preserves supported primitive %p', (value) => {
    expect(clientMessages('prompt_engine', submission(value))).toEqual([]);
  });
});

describe('complete criterion submissions retain nested diagnostics', () => {
  it.each([
    [
      'semantic target',
      {
        type: 'semantic_evaluation',
        id: 'contract',
        question: 'Does the output preserve the contract?',
        target: { kind: 'step_output', KIND: 1 },
        evidence_requirements: { min_items: 1 },
        result: { kind: 'boolean' },
        acceptance: { kind: 'equals', value: true },
      },
      "'pass_criteria[0].target.KIND' is not a declared key — did you mean 'kind'?",
    ],
    [
      'legacy tool guidance',
      {
        type: 'framework_compliance',
        framework: 'CAGEERF',
        quality_indicators: { k: { KEYWORDS: 1 } },
      },
      "'pass_criteria[0].quality_indicators.k.KEYWORDS' is not a declared key — did you mean 'keywords'?",
    ],
  ])('%s reports the actual nested key', (_name, criterion, expected) => {
    expect(
      clientMessages('resource_manager', {
        resource_type: 'gate',
        action: 'create',
        id: 'probe',
        pass_criteria: [criterion],
      })
    ).toEqual([expected]);
  });
});

describe('every nested refusal names its path and the nearest key', () => {
  const { objects, unions } = reachable();
  const strictObjects = objects.filter((entry) => !entry.open);

  it('reaches every strict object the rows named (anti-vacuity)', () => {
    expect(strictObjects.map((entry) => entry.path)).toEqual(
      expect.arrayContaining([
        'resource_manager.pass_criteria[]|0',
        'resource_manager.pass_criteria[]|1',
        'resource_manager.pass_criteria[]|1.target|0',
        'resource_manager.pass_criteria[]|1.target|1',
        'resource_manager.pass_criteria[]|1.evidence_requirements',
        'resource_manager.pass_criteria[]|1.result|0',
        'resource_manager.pass_criteria[]|1.result|1',
        'resource_manager.pass_criteria[]|1.result|2',
        'resource_manager.pass_criteria[]|1.result|2.anchors[]',
        'resource_manager.pass_criteria[]|1.acceptance|0',
        'resource_manager.pass_criteria[]|1.acceptance|1',
        'resource_manager.pass_criteria[]|1.acceptance|2',
        'resource_manager.pass_criteria[]|1.acceptance|3',
        'resource_manager.arguments[]',
        'resource_manager.evaluation',
        // `budget` and `edges` are ONE schema each, shared with prompt_engine's workflow and
        // remainder; the walk reports a schema at the first path that reaches it.
        'prompt_engine.workflow.budget',
        'prompt_engine.remainder.edges[]',
      ])
    );
    expect(unions.map((entry) => entry.path)).toEqual(
      expect.arrayContaining(['prompt_engine.observations[]', 'prompt_engine.workflow.gates[]'])
    );
  });

  it('every strict object carries the adapter', () => {
    const bare = strictObjects.filter((entry) => !entry.adapted).map((entry) => entry.path);
    expect(bare).toEqual([]);
  });

  it('every union carries an override, unless a discriminator already routes it', () => {
    const bare = unions
      .filter((entry) => !entry.adapted && !entry.discriminated)
      .map((entry) => entry.path);
    expect(bare).toEqual([]);
  });

  it.each(strictObjects.map((entry) => [entry.path, entry] as const))(
    '%s: a planted misspelling is refused by full path with the nearest key',
    (path, entry) => {
      const key = entry.firstKey as string;
      const planted = key.toUpperCase() === key ? `${key}_` : key.toUpperCase();
      const [tool] = path.split(/[.[|{]/);
      const { segments, value } = reach(path, { ...entry.literals, [planted]: 1 });
      const expected =
        `'${formatKeyPath([...segments, planted])}' is not a declared key` + ` — did you mean '`;

      const messages = clientMessages(tool as string, value);

      expect(messages.find((message) => message.includes(expected)) ?? messages).toEqual(
        expect.stringContaining(`${expected}${key}'?`)
      );
    }
  );

  it('a union member with a misspelled key names the member path, not `Invalid input`', () => {
    const messages = clientMessages('prompt_engine', {
      gates: [{ name: 'check', descripton: 'must cite sources' }],
    });

    expect(messages).toEqual([
      expect.stringContaining(
        "'gates[0].descripton' is not a declared key — did you mean 'description'?"
      ),
    ]);
  });

  it('a union value of no member kind names the kinds it takes', () => {
    const messages = clientMessages('prompt_engine', { gates: [42] });

    expect(messages).toEqual(["'gates[0]' takes string or object, not number."]);
  });

  it('CONTROL: a discriminated union routes a member failure by path unaided', () => {
    // The exemption above is earned, not assumed: a matched discriminator reports the member's
    // own issue at its own path, so the SDK already renders where the defect is.
    const messages = clientMessages('prompt_engine', {
      observations: [{ type: 'unknown_resolved', id: 'u1', resolution: 'r', stray: true }],
    });

    expect(messages.some((message) => message.includes('stray'))).toBe(true);
    expect(messages.some((message) => message === 'Invalid input')).toBe(false);
  });

  it('POSITIVE CONTROL: a union without the override is caught by the walk', () => {
    const planted = z.object({
      pick: z.union([z.string(), z.strictObject({ a: z.string() }, { error: () => 'x' })]),
    });
    const twin = z.object({
      pick: z.union([z.string(), z.strictObject({ a: z.string() }, { error: () => 'x' })], {
        error: () => 'adapted',
      }),
    });
    const bareUnions = (schema: z.ZodType): string[] => {
      const found: ReachableUnion[] = [];
      walk(schema, 'x', new Set(), [], found);
      return found.filter((entry) => !entry.adapted).map((entry) => entry.path);
    };

    expect(bareUnions(planted)).toEqual(['x.pick']);
    expect(bareUnions(twin)).toEqual([]);
  });

  it('POSITIVE CONTROL: a strict object without the adapter is caught by the walk', () => {
    const bareObjects = (schema: z.ZodType): string[] => {
      const found: ReachableObject[] = [];
      walk(schema, 'x', new Set(), found);
      return found.filter((entry) => !entry.open && !entry.adapted).map((entry) => entry.path);
    };

    expect(bareObjects(z.object({ b: z.strictObject({ a: z.string() }) }))).toEqual(['x.b']);
    expect(
      bareObjects(z.object({ b: z.strictObject({ a: z.string() }, { error: () => 'x' }) }))
    ).toEqual([]);
  });
});
