// @lifecycle canonical - Service-layer gate file writes with verification and rollback guarantees.
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import { copyResourceTree } from '../../shared/copy-resource.js';
import { selectSavedPath } from '../../shared/saved-line.js';
import { overlayDecidedYamlKeys } from '../../shared/yaml-key-overlay.js';

import type { ConfigManager, Logger } from '#shared/types/index.js';
import type { FileContentChange } from '../../resource-manager/prompt/analysis/object-diff-generator.js';
import type { GateCreationData, GateManagerInput } from '../core/types.js';

import {
  GATE_YAML_PROJECTED_KEYS,
  PRESERVED_GATE_YAML_KEYS,
} from '#engine/gates/core/gate-yaml-keys.js';
import {
  ResourceMutationTransaction,
  ResourceVerificationService,
  type ResourceVerificationFailurePayload,
  type ResourceWriteCommitOptions,
} from '#modules/resources/services/index.js';
import { isPathInside, resolveContainedPath } from '#shared/utils/path-containment.js';
import {
  readYamlSource,
  serializeYamlPreservingSource,
} from '#shared/utils/yaml/yaml-document-writer.js';
import { parseYaml } from '#shared/utils/yaml/yaml-parser.js';

/**
 * Every `gate.yaml` key a write of `gate.yaml` decides (P4.67) — the projected keys `buildGateYaml`
 * always (or conditionally) computes, plus the preserved keys `resolvePreservedGateYamlFields`
 * resolves from the call or the file. Together that is every `GateDefinitionSchema`-declared key
 * except `guidance`, which lives in the guidance file and is never a `gate.yaml` key at all.
 *
 * `GateDefinitionSchema` is `.passthrough()`, so a hand-authored `gate.yaml` may declare a key
 * this schema does not. `buildGateYaml`'s output holds no value for such a key, and BEFORE
 * `overlayDecidedYamlKeys` was introduced here, that meant a document rebuilt from that output
 * alone dropped it on every write. This set is exactly what a `gate.yaml` write is allowed to
 * move — everything else, declared-but-absent-from-this-write included, passes through from the
 * file already on disk.
 */
const GATE_YAML_DECIDED_KEYS: ReadonlySet<string> = new Set([
  ...GATE_YAML_PROJECTED_KEYS,
  ...PRESERVED_GATE_YAML_KEYS,
]);

/**
 * `GateCreationData` keys whose value lives in `gate.yaml` — the gate-side counterpart of
 * `PROMPT_YAML_RESIDENT_KEYS` (`resource-manager/prompt/operations/file-operations.ts`). A key
 * here does NOT mean `buildGateYaml` unconditionally emits it (its own conditionals and
 * `resolvePreservedGateYamlFields`'s precedence still apply); it means: if a write supplies this
 * key, `gate.yaml` is one of the files that write is allowed to touch.
 *
 * Derived from `GATE_YAML_PROJECTED_KEYS` and `PRESERVED_GATE_YAML_KEYS` rather than listed by
 * hand, for the same reason `PRESERVED_GATE_YAML_KEYS` derives from the schema walk in
 * `gate-yaml-keys.ts`: a
 * future gate.yaml field lands here automatically. `id` and `guidanceFile` are excluded — `id`
 * addresses the gate rather than describing an editable field, and `guidanceFile` is a constant
 * the writer derives, never something a caller supplies.
 */
const GATE_YAML_RESIDENT_KEYS: readonly string[] = [
  ...GATE_YAML_PROJECTED_KEYS.filter((key) => key !== 'id' && key !== 'guidanceFile'),
  ...PRESERVED_GATE_YAML_KEYS,
];

/**
 * Every `GateCreationData` key any write path can touch. `writeGateFiles`/`projectGateWrite`
 * default to this when no `suppliedKeys` argument is given — `handleCreate` and rollback each own
 * the WHOLE state being written, not an edit to a subset of it, so neither has a narrower scope to
 * compute (mirrors `ALL_PROMPT_DATA_KEYS`'s role for prompts).
 */
export const ALL_GATE_DATA_KEYS: ReadonlySet<string> = new Set([
  ...GATE_YAML_RESIDENT_KEYS,
  'guidance',
]);

/**
 * The `GateCreationData` keys THIS call supplied, under the names the writer narrows by.
 *
 * One mapping from tool input to gate-data key, rather than a literal repeated at each call site:
 * the literal it replaces had silently dropped `gate_type`, so a `gate_type`-only update planned
 * no `gate.yaml` write and still answered "updated successfully" over an unchanged file (driven
 * 2026-09-21). `settable-gate-fields.test.ts` bounds the mapping's key set against
 * {@link ALL_GATE_DATA_KEYS} in both directions, with no exception list since `evaluation` became
 * a parameter (P4.121), so a future schema field cannot join
 * `GateCreationData` without joining this.
 *
 * `!== undefined`, never truthiness: `blockResponseOnFail: false` is a caller CLEARING the key,
 * and `enabled_only`-style falsy values are values.
 */
export function callerSuppliedGateKeys(args: GateManagerInput): ReadonlySet<string> {
  const byGateDataKey: Readonly<Record<string, unknown>> = {
    name: args.name,
    type: args.type,
    description: args.description,
    guidance: args.guidance,
    pass_criteria: args.pass_criteria,
    activation: args.activation,
    retry_config: args.retry_config,
    severity: args.severity,
    enforcementMode: args.enforcementMode,
    gate_type: args.gate_type,
    subject: args.subject,
    calibration_suite_id: args.calibration_suite_id,
    blockResponseOnFail: args.blockResponseOnFail,
    evaluation: args.evaluation,
  };

  return new Set(
    Object.entries(byGateDataKey)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key)
  );
}

/**
 * Decide what each preserved key should carry into the rewritten YAML: an explicitly supplied
 * value if the caller had one, otherwise whatever the file itself already declared, otherwise
 * nothing. Mirrors `resolvePreservedPromptYamlFields` exactly.
 */
function resolvePreservedGateYamlFields(
  gateData: Record<string, unknown>,
  existingYaml: Record<string, unknown> | undefined
): Record<string, unknown> {
  const preserved: Record<string, unknown> = {};

  for (const key of PRESERVED_GATE_YAML_KEYS) {
    const supplied = gateData[key];
    if (supplied !== undefined) {
      preserved[key] = supplied;
      continue;
    }
    const declared = existingYaml?.[key];
    if (declared !== undefined) {
      preserved[key] = declared;
    }
  }

  return preserved;
}

/**
 * Ends non-empty guidance with a newline when it has none. Create, update and rollback all write
 * through here, so a version saved while the loader trimmed guidance restores a newline-terminated
 * file. Content that already ends with a newline is left as it is, so an update that does not
 * touch guidance keeps the guidance file byte-identical.
 *
 * Exported for `GateLifecycleProcessor`'s create-path version snapshot: the recorded
 * state must match what a disk read-back produces, or the first update bridges a "mismatch" that
 * is really just this same newline this function already applies at write time.
 */
export function ensureTrailingNewline(guidance: string): string {
  if (guidance === '' || guidance.endsWith('\n')) {
    return guidance;
  }
  return `${guidance}\n`;
}

export interface GateFileWriterDependencies {
  logger: Logger;
  configManager: ConfigManager;
  resourceVerificationService?: ResourceVerificationService;
  resourceMutationTransaction?: ResourceMutationTransaction;
}

export interface GateFileWriteResult {
  success: boolean;
  paths?: string[];
  /**
   * Absolute path of the file this write landed, for the `saved:` line: `gate.yaml` whenever it
   * was written, the guidance file for a guidance-only update. Set only when the write landed.
   */
  savedPath?: string;
  /** Absolute paths of the files this write wrote, in write order. Set only when the write landed. */
  writtenFiles?: string[];
  error?: string;
  verificationFailure?: ResourceVerificationFailurePayload;
}

/**
 * Everything one gate write puts on disk, resolved before anything is written.
 *
 * `writeGateFiles` applies it and `projectGateWrite` reports it. A diff built any other way — the
 * gate's fields rendered as one `gate.yaml`, say — hides the `guidance.md` the write also lands and
 * shows `gate.yaml` lines the file never holds (tutorial-rework B.20).
 */
/**
 * A write's commit step, the root it lands in when that is not the default write folder, and the
 * root the gate is served from.
 *
 * `root` is the location a create or update resolved (`gate-write-location.ts`), or, for a
 * rollback rebuilt from a snapshot, where the gate is served from (`rebuildRoot` in
 * `modules/versioning/byte-restore.ts`). A write that leaves it unset lands under
 * `getGatesDirectory()`.
 *
 * `servedRoot` is the loader's `sourceRoot` stamp of the gate an update edits. When `root` does not
 * hold the gate, the served gate's whole folder is copied there first and the update is applied to
 * the copy, as prompts and frameworks are copied: `gate.yaml`, the guidance file, `examples/` and
 * anything else the folder holds. A gate rebuilt from its fields alone left its example files
 * behind, and the loader then refused the copy.
 */
interface GateWriteOptions extends ResourceWriteCommitOptions {
  root?: string;
  servedRoot?: string;
}

interface GateWritePlan {
  gatesDir: string;
  gateDir: string;
  /** The served gate's folder, copied whole to `gateDir` before any file is written; null when none is. */
  copySource: string | null;
  /** `gate.yaml` then the guidance file, as the exact bytes the write leaves. */
  files: Array<{ relativePath: string; content: string }>;
}

/**
 * The folder a write into `gateDir` copies first: the served gate's, when `gateDir` holds no
 * `gate.yaml` of its own and the served folder is another one. The loader reads
 * `{sourceRoot}/{lower-cased id}/gate.yaml` (`loadFromYamlDir`).
 */
function resolveGateCopySource(
  id: string,
  gateDir: string,
  servedRoot: string | undefined
): string | null {
  if (servedRoot === undefined || existsSync(path.join(gateDir, 'gate.yaml'))) return null;
  const servedDir = resolveContainedPath(servedRoot, id.toLowerCase());
  const elsewhere = path.resolve(servedDir) !== path.resolve(gateDir);
  return elsewhere && existsSync(path.join(servedDir, 'gate.yaml')) ? servedDir : null;
}

/**
 * A write refused because the gate's `gate.yaml` names a guidance file outside the gate's folder.
 * Thrown while the write is planned, so nothing is written; the message is the reply's own text.
 */
export class GuidanceFileOutsideGateError extends Error {
  constructor(id: string, gateYaml: string, guidanceFile: string) {
    super(
      `Gate '${id}' was not changed: ${gateYaml} names '${guidanceFile}' as its guidance file, ` +
        `which is outside the gate's own folder, and a write stays inside that folder. Nothing ` +
        `was written. Move the file into the gate's folder, set \`guidanceFile\` to its name ` +
        `there, then send the call again.`
    );
    this.name = 'GuidanceFileOutsideGateError';
  }
}

/**
 * The guidance file a write keeps: the one the gate's own `gate.yaml` names, else `guidance.md`.
 *
 * @throws {GuidanceFileOutsideGateError} when the named file lies outside the gate's folder, which
 * no write may touch.
 */
function guidanceFileOf(
  id: string,
  gateYaml: string,
  existingYaml: Record<string, unknown> | undefined
): string {
  const declared = existingYaml?.['guidanceFile'];
  if (typeof declared !== 'string' || declared === '') return 'guidance.md';
  const gateDir = path.dirname(gateYaml);
  if (!isPathInside(gateDir, path.join(gateDir, declared))) {
    throw new GuidanceFileOutsideGateError(id, gateYaml, declared);
  }
  return declared;
}

export class GateFileWriter {
  private readonly logger: Logger;
  private readonly configManager: ConfigManager;
  private readonly verificationService: ResourceVerificationService;
  private readonly mutationTransaction: ResourceMutationTransaction;

  constructor(dependencies: GateFileWriterDependencies) {
    this.logger = dependencies.logger;
    this.configManager = dependencies.configManager;
    this.verificationService =
      dependencies.resourceVerificationService ?? new ResourceVerificationService();
    this.mutationTransaction =
      dependencies.resourceMutationTransaction ?? new ResourceMutationTransaction();
  }

  async writeGateFiles(
    data: GateCreationData,
    suppliedKeys: ReadonlySet<string> = ALL_GATE_DATA_KEYS,
    options: GateWriteOptions = {}
  ): Promise<GateFileWriteResult> {
    // Every byte this write lands is decided here, before the transaction opens; the mutation
    // below applies the plan and decides nothing of its own, which is what keeps
    // `projectGateWrite` reporting the same files and contents.
    const plan = await this.planGateWrite(data, suppliedKeys, options);
    const { gateDir, copySource } = plan;
    const yamlPath = path.join(gateDir, 'gate.yaml');

    // The whole transaction target is `gateDir`, so a write that fails after the copy restores
    // the folder as it was before the call, removing it when it did not exist.
    const transactionResult = await this.mutationTransaction.run({
      targets: [{ path: gateDir, kind: 'directory' }],
      mutate: async () => {
        const paths: string[] = [gateDir];
        const writtenFiles: string[] = [];
        if (copySource !== null) {
          writtenFiles.push(...(await copyResourceTree(copySource, gateDir)));
        }
        await mkdir(gateDir, { recursive: true });

        for (const file of plan.files) {
          const filePath = path.join(gateDir, file.relativePath);
          await writeFile(filePath, file.content, 'utf8');
          if (!writtenFiles.includes(filePath)) writtenFiles.push(filePath);
        }
        paths.push(...writtenFiles);

        return { paths, writtenFiles };
      },
      validate: () => this.verificationService.validateFile('gates', data.id, yamlPath),
      ...(options.commit !== undefined ? { commit: options.commit } : {}),
    });

    if (!transactionResult.success) {
      const verificationFailure =
        transactionResult.verificationFailure ??
        (transactionResult.validation !== undefined && !transactionResult.validation.valid
          ? this.verificationService.toFailurePayload(
              transactionResult.validation,
              transactionResult.rolledBack
            )
          : undefined);

      if (transactionResult.verificationFailure !== undefined) {
        this.logger.warn(
          `[GateFileWriter] Verification failed for gate '${data.id}' (rolledBack=${String(
            transactionResult.verificationFailure.rolledBack
          )})`
        );
      }

      return {
        success: false,
        verificationFailure,
        error: transactionResult.error,
      };
    }

    // Names a file this call wrote, not the gate's primary file: a guidance-only update leaves
    // `gate.yaml` untouched, and a `saved:` line naming it would point the caller at a file whose
    // bytes did not change. A plan with no file (an update supplying no field) writes nothing and
    // reports no saved path, which `withSavedLine` refuses.
    const writtenFiles = transactionResult.result?.writtenFiles ?? [];
    return {
      success: true,
      paths: transactionResult.result?.paths ?? [],
      savedPath: selectSavedPath(writtenFiles, yamlPath),
      writtenFiles,
    };
  }

  /**
   * What `writeGateFiles(data, suppliedKeys)` would change on disk, file by file, without writing
   * anything.
   *
   * Resolves the plan that method applies, so the files and contents are exactly that call's.
   * Paths are relative to the gates root. A gate with no directory under that root yet — a create,
   * or a gate served from the bundled tree — has no prior content, because the write creates its
   * files there rather than editing the bundled ones.
   */
  async projectGateWrite(
    data: GateCreationData,
    suppliedKeys: ReadonlySet<string> = ALL_GATE_DATA_KEYS,
    options: Pick<GateWriteOptions, 'root' | 'servedRoot'> = {}
  ): Promise<FileContentChange[]> {
    const plan = await this.planGateWrite(data, suppliedKeys, options);
    const prefix = path.relative(plan.gatesDir, plan.gateDir);

    const changes: FileContentChange[] = [];
    for (const file of plan.files) {
      // A copy puts the served folder at `gateDir` first, so the content a file replaces is the copy's.
      const priorPath = path.join(plan.copySource ?? plan.gateDir, file.relativePath);
      const relativePath = path.join(prefix, file.relativePath).split(path.sep).join('/');
      changes.push({
        path: relativePath,
        previousPath: relativePath,
        before: existsSync(priorPath) ? await readFile(priorPath, 'utf8') : null,
        after: file.content,
      });
    }
    return changes;
  }

  /**
   * Resolve the files one gate write lands, reading the disk but writing nothing.
   *
   * The single place those contents are decided, so `writeGateFiles` and `projectGateWrite` share
   * one answer. `ensureTrailingNewline` shapes the guidance file here rather than at the write, so the
   * planned bytes are the written bytes.
   *
   * Write-scope narrowing (mirrors `planPromptFiles` in
   * `resource-manager/prompt/operations/file-operations.ts`): `gate.yaml` is planned only when a
   * field that lives in it was supplied, and the guidance file only when `guidance` was. Without this,
   * `buildGateYaml` — which always emits a full document — was the whole write plan, so a
   * guidance-only update re-serialized `gate.yaml` on every call: same field values, but stripped
   * of comments and re-ordered to the writer's own key order, on a file the caller never asked to
   * touch.
   */
  private async planGateWrite(
    data: GateCreationData,
    suppliedKeys: ReadonlySet<string> = ALL_GATE_DATA_KEYS,
    { root, servedRoot }: Pick<GateWriteOptions, 'root' | 'servedRoot'> = {}
  ): Promise<GateWritePlan> {
    // `root` is the call's resolved location or a rebuilt rollback's (`GateWriteOptions`).
    const gatesDir = root ?? this.configManager.getGatesDirectory();
    // `data.id` is caller-supplied and unvalidated for path segments. Measured 2026-08-30:
    // `id: '../../ESCAPED_GATE'` wrote gate.yaml and guidance.md outside the resources root, and
    // the tool reported the write. Contained before the directory is created.
    const gateDir = resolveContainedPath(gatesDir, data.id);
    // A copied folder is the prior state, so the update is planned against the copy's files
    // exactly as an in-place edit is planned against the target's own.
    const copySource = resolveGateCopySource(data.id, gateDir, servedRoot);
    const yamlPath = path.join(copySource ?? gateDir, 'gate.yaml');

    // A gate with no LOCAL gate.yaml yet and no copied one — a genuine create, or the first local
    // edit of a served gate whose folder is not known to copy — needs both files
    // regardless of what `suppliedKeys` narrows to. Without this force, a guidance-only update of
    // a bundled-only gate would write `guidance.md` alone into a directory with no local
    // `gate.yaml`, and the loader — which resolves `guidanceFile` relative to whichever
    // `gate.yaml` it actually loaded — would keep reading the bundled pair and never see it: an
    // orphaned write, not a scoped one. Same shape as prompts' `isFreshDirectory` force (P1.2,
    // `file-operations.ts`).
    const isFreshDirectory = !existsSync(yamlPath);
    const writesYaml =
      isFreshDirectory || GATE_YAML_RESIDENT_KEYS.some((key) => suppliedKeys.has(key));
    const writesGuidance = isFreshDirectory || suppliedKeys.has('guidance');

    // Read for field preservation and for the guidance file's name, which a guidance-only update
    // needs too. Byte-identity holds because `gate.yaml` is planned only when `writesYaml`.
    const existingYaml = await this.readExistingGateYaml(yamlPath);
    const guidanceFile = guidanceFileOf(data.id, yamlPath, existingYaml);

    const files: GateWritePlan['files'] = [];
    if (writesYaml) {
      const gateYamlData = overlayDecidedYamlKeys(
        existingYaml,
        this.buildGateYaml(data, guidanceFile, existingYaml),
        GATE_YAML_DECIDED_KEYS
      );
      files.push({
        relativePath: 'gate.yaml',
        content: serializeYamlPreservingSource(gateYamlData, await readYamlSource(yamlPath))
          .content,
      });
    }
    if (writesGuidance) {
      files.push({ relativePath: guidanceFile, content: ensureTrailingNewline(data.guidance) });
    }

    return { gatesDir, gateDir, copySource, files };
  }

  private buildGateYaml(
    data: GateCreationData,
    guidanceFile: string,
    existingYaml?: Record<string, unknown>
  ): Record<string, unknown> {
    const yamlData: Record<string, unknown> = {
      id: data.id,
      name: data.name,
      type: data.type,
      description: data.description,
      guidanceFile,
    };

    if (data.pass_criteria && data.pass_criteria.length > 0) {
      yamlData['pass_criteria'] = data.pass_criteria;
    }

    if (data.activation) {
      yamlData['activation'] = data.activation;
    }

    if (data.retry_config) {
      yamlData['retry_config'] = data.retry_config;
    }

    // Authored revision content: absent in a full-state write means remove, not carry forward.
    if (data.calibration_suite_id !== undefined) {
      yamlData['calibration_suite_id'] = data.calibration_suite_id;
    }

    // The whole authored routing block replaces the prior one; absence clears it on restore.
    if (data.evaluation !== undefined) {
      yamlData['evaluation'] = data.evaluation;
    }

    // Carry forward the fields this writer builds no value for. Without this, every update
    // silently strips them back to loader defaults (severity, enforcementMode, gate_type, ...).
    Object.assign(
      yamlData,
      resolvePreservedGateYamlFields(data as unknown as Record<string, unknown>, existingYaml)
    );

    return yamlData;
  }

  /**
   * Read the gate.yaml already on disk, for field preservation only.
   *
   * A missing or unparseable file is not an error here: a create has no prior file, and a file
   * too broken to parse is about to be replaced wholesale by the write this feeds. Either way
   * there is nothing to preserve, and the write itself is still validated afterward by
   * `ResourceVerificationService` inside the mutation transaction.
   */
  private async readExistingGateYaml(
    gateYamlPath: string
  ): Promise<Record<string, unknown> | undefined> {
    if (!existsSync(gateYamlPath)) {
      return undefined;
    }

    try {
      const raw = await readFile(gateYamlPath, 'utf8');
      const parsed = parseYaml<Record<string, unknown> | null>(raw, { filename: gateYamlPath });
      // An empty or `null` document parses successfully to a non-object — nothing to preserve.
      if (!parsed.success || parsed.data == null || typeof parsed.data !== 'object') {
        this.logger.warn(
          `[GateFileWriter] Could not read existing gate.yaml for field preservation: ${gateYamlPath}`
        );
        return undefined;
      }
      return parsed.data;
    } catch (error) {
      this.logger.warn(
        `[GateFileWriter] Could not read existing gate.yaml for field preservation: ${gateYamlPath} (${String(error)})`
      );
      return undefined;
    }
  }
}
