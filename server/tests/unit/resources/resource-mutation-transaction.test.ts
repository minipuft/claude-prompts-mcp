import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  ResourceMutationTransaction,
  ResourceVerificationError,
  type ResourceVerificationResult,
} from '../../../src/modules/resources/services/index.js';

describe('ResourceMutationTransaction', () => {
  let tempDir: string;
  let transaction: ResourceMutationTransaction;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cpm-rmt-'));
    transaction = new ResourceMutationTransaction();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('rolls back newly created directories when post-mutation validation fails', async () => {
    const targetDir = join(tempDir, 'prompt-a');
    const promptYaml = join(targetDir, 'prompt.yaml');

    const invalidResult: ResourceVerificationResult = {
      valid: false,
      resourceType: 'prompts',
      resourceId: 'prompt-a',
      filePath: promptYaml,
      errors: [{ code: 'schema_validation_error', path: 'name', message: 'Required' }],
      warnings: [],
    };

    const result = await transaction.run({
      targets: [{ path: targetDir, kind: 'directory' }],
      mutate: async () => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(promptYaml, 'id: prompt-a\nname:\n', 'utf8');
        return { written: true };
      },
      validate: () => invalidResult,
    });

    expect(result.success).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(existsSync(targetDir)).toBe(false);
  });

  /**
   * G3: the reject path computes a fully specific `ResourceVerificationResult` and used to return
   * a fixed string, so the one sentence a caller needs — which field, and what was expected — was
   * computed and dropped. Generic over every resource type, so this covers prompts, gates,
   * frameworks, styles and tools alike.
   *
   * FALSIFICATION: restore `error: 'Mutation produced invalid resource state; restored previous
   * files.'` with nothing appended and every field assertion below reds while the rollback
   * assertions in the test above stay green.
   */
  it('names the failing field and expectation in the rollback error, not just that state was invalid', async () => {
    const targetDir = join(tempDir, 'framework-a');
    const frameworkYaml = join(targetDir, 'framework.yaml');

    const invalidResult: ResourceVerificationResult = {
      valid: false,
      resourceType: 'frameworks',
      resourceId: 'framework-a',
      filePath: frameworkYaml,
      errors: [
        {
          code: 'schema_validation_error',
          path: 'frameworkGates.0.name',
          message: 'Invalid input: expected string, received undefined',
        },
      ],
      warnings: [],
    };

    const result = await transaction.run({
      targets: [{ path: targetDir, kind: 'directory' }],
      mutate: async () => {
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(frameworkYaml, 'id: framework-a\n', 'utf8');
        return { written: true };
      },
      validate: () => invalidResult,
    });

    expect(result.success).toBe(false);
    // Still says what happened to the files — the detail is added, not substituted.
    expect(result.error).toContain('restored previous files.');
    expect(result.error).toContain('frameworkGates.0.name');
    expect(result.error).toContain('expected string, received undefined');
    expect(result.error).toContain(frameworkYaml);

    // Structured detail too, so a caller can render it rather than re-parse the message. This is
    // the same payload the throw path already produced; the reject path used to produce none.
    expect(result.verificationFailure?.resourceType).toBe('frameworks');
    expect(result.verificationFailure?.rolledBack).toBe(true);
    expect(result.verificationFailure?.errors[0]?.path).toBe('frameworkGates.0.name');
  });

  it('rolls back existing files when mutate throws ResourceVerificationError', async () => {
    const stylePath = join(tempDir, 'style.yaml');
    writeFileSync(stylePath, 'id: analytical\nname: Analytical\ndescription: ok\n', 'utf8');

    const result = await transaction.run({
      targets: [{ path: stylePath, kind: 'file' }],
      mutate: async () => {
        writeFileSync(stylePath, 'id:\n', 'utf8');
        throw new ResourceVerificationError({
          resourceType: 'styles',
          resourceId: 'analytical',
          filePath: stylePath,
          errors: [{ code: 'schema_validation_error', path: 'id', message: 'Required' }],
          warnings: [],
          rolledBack: false,
        });
      },
    });

    expect(result.success).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(result.verificationFailure?.resourceType).toBe('styles');
    expect(readFileSync(stylePath, 'utf8')).toContain('id: analytical');
  });

  /**
   * A restore that fails leaves the snapshot as the only copy of the previous files, so it is kept
   * and the error names it. The restore is made to fail by `mutate` putting a file where the
   * target's parent folder was, which fails for every user, root included.
   */
  describe('when the previous files cannot be put back', () => {
    let before: string;
    let parent: string;
    let target: string;
    let seenInMutate: string[];

    /** The copies of THIS case's target under the system temp folder, told apart by its content. */
    const snapshotCopies = (): string[] =>
      readdirSync(tmpdir())
        .filter((name) => name.startsWith('cpm-resource-txn-'))
        .map((name) => join(tmpdir(), name, '0-directory'))
        .filter((copy) => {
          const file = join(copy, 'gate.yaml');
          return existsSync(file) && readFileSync(file, 'utf8') === before;
        });

    beforeEach(() => {
      before = `id: shared\nname: ${tempDir}\n`;
      parent = join(tempDir, 'gates');
      target = join(parent, 'shared');
      seenInMutate = [];
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'gate.yaml'), before, 'utf8');
    });

    afterEach(() => {
      for (const copy of snapshotCopies()) rmSync(dirname(copy), { recursive: true, force: true });
    });

    const breakParent = (): void => {
      seenInMutate = snapshotCopies();
      rmSync(parent, { recursive: true, force: true });
      writeFileSync(parent, 'a file where the folder was', 'utf8');
    };
    const invalid: ResourceVerificationResult = {
      valid: false,
      resourceType: 'gates',
      resourceId: 'shared',
      filePath: 'gate.yaml',
      errors: [{ code: 'schema_validation_error', path: 'name', message: 'Required' }],
      warnings: [],
    };

    it.each([
      [
        'the mutation threw',
        {
          mutate: (): void => {
            breakParent();
            throw new Error('injected write failure');
          },
        },
        'injected write failure',
      ],
      [
        'the result was invalid',
        { mutate: breakParent, validate: (): ResourceVerificationResult => invalid },
        'Mutation produced invalid resource state.',
      ],
      [
        'the record failed',
        {
          mutate: breakParent,
          commit: (): void => {
            throw new Error('injected record failure');
          },
        },
        'injected record failure',
      ],
    ])('keeps the snapshot and names it, after %s', async (_label, steps, cause) => {
      const failure = await transaction
        .run({ targets: [{ path: target, kind: 'directory' }], ...steps })
        .then(
          () => undefined,
          (error: unknown) => error as Error
        );

      expect(seenInMutate).toHaveLength(1);
      expect(snapshotCopies()).toEqual(seenInMutate);
      expect(failure?.message).toContain(cause);
      expect(failure?.message).toContain('could not be put back');
      expect(failure?.message).toContain(`${seenInMutate[0]} (of ${target})`);
      const restoreFailure = Object.getOwnPropertyDescriptor(failure, 'cause');
      const why = (restoreFailure?.value as Error | undefined)?.message;
      expect(failure?.message).toContain(String(why));
      expect(restoreFailure?.enumerable).toBe(false);
    });

    it('removes the snapshot when the restore succeeds', async () => {
      const result = await transaction.run({
        targets: [{ path: target, kind: 'directory' }],
        mutate: () => {
          seenInMutate = snapshotCopies();
          rmSync(target, { recursive: true });
          throw new Error('injected write failure');
        },
      });

      expect(result.rolledBack).toBe(true);
      expect(readFileSync(join(target, 'gate.yaml'), 'utf8')).toBe(before);
      expect(seenInMutate).toHaveLength(1);
      expect(snapshotCopies()).toEqual([]);
    });
  });
});
