import {
  loadYamlFileSync,
  resolveConfiguredMaxVersions,
  rollbackVersion,
  validateResourceFile,
} from '@cli-shared/index.js';
import { declaredResourceId } from '@cli-shared/resource-operations.js';
// Directly, not through the `cli-shared` barrel: the barrel is what every other command imports,
// and adding one more never-server-consumed re-export to it is knip debt with no reader.
import { projectResourceSnapshot } from '@cli-shared/resource-snapshot.js';
import {
  exemptPreExistingUnloadableGates,
  ResourceVerificationService,
  type ResourceVerificationResult,
} from '@modules/resources/services/resource-verification-service.js';
import { describeRestorePlan } from '@modules/versioning/restore-plan.js';
import { resourceFileSet } from '@shared/utils/resource-file-set.js';
import { serializeYamlPreservingSource } from '@shared/utils/yaml/yaml-document-writer.js';
import { resolveWorkspace, resolveResourceDir, findResource } from '../lib/workspace.js';
import { output } from '../lib/output.js';
import {
  mutationWarnings,
  printMutationWarnings,
  printValidationFailure,
} from '../lib/resource-validation.js';
import {
  TYPE_MAP,
  TYPE_CONFIG,
  singularName,
  isVersionedType,
  notVersionedMessage,
} from '../lib/types.js';

interface RollbackOptions {
  workspace?: string;
  json: boolean;
  type?: string;
  id?: string;
  version?: string;
  /** Resolve what the rollback would do and print it, writing no file and recording no version. */
  preview?: boolean;
  /**
   * Skip the restore's validation, as `--no-validate` does for `rename`, `move` and `link-gate`
   * (R128): the one way past a restore blocked by an error the differential does not exempt.
   */
  noValidate?: boolean;
}

export async function rollback(options: RollbackOptions): Promise<number> {
  const type = options.type ? TYPE_MAP[options.type] : undefined;

  if (!type) {
    console.error(
      `Usage: cpm rollback <prompt|gate|framework> <id> <version>\n` +
        (options.type ? `Unknown type: ${options.type}` : 'Resource type is required.'),
    );
    return 1;
  }

  if (!options.id || !options.version) {
    console.error(
      'Usage: cpm rollback <prompt|gate|framework> <id> <version>\nResource ID and target version are required.',
    );
    return 1;
  }

  const targetVersion = parseInt(options.version, 10);

  if (isNaN(targetVersion) || targetVersion < 1) {
    console.error('Version must be a positive integer.');
    return 1;
  }

  const workspace = resolveWorkspace(options.workspace);
  const match = findResource(workspace, type, options.id);

  if (!match) {
    console.error(`${singularName(type)} '${options.id}' not found.`);
    return 1;
  }

  // Load current state as snapshot
  const config = TYPE_CONFIG[type];
  const yamlPath = match.file;
  const currentData = loadYamlFileSync<Record<string, unknown>>(yamlPath);

  if (!currentData) {
    console.error(`Failed to read current ${singularName(type)} YAML.`);
    return 1;
  }

  // Map plural type to singular for versioning API. Guarded rather than cast: `styles` is a valid
  // ResourceType with no version rows, and casting it into a union that does not contain it turned
  // an unsupported operation into a confusing "version not found".
  if (!isVersionedType(type)) {
    console.error(notVersionedMessage(type));
    return 1;
  }
  const resourceType = singularName(type) as 'prompt' | 'gate' | 'framework';

  // The state this rollback is about to REPLACE, projected exactly as `resource_manager` would
  // project it.
  //
  // Not the raw YAML map, which is what this command passed until 2026-09-21. The bridge decision
  // is `hashCanonical` equality against the newest recorded row, so a differently-shaped prior
  // state can never equal a server-written one — measured on a gate, `cpm` wrote
  // `{id,name,description,type,severity,guidanceFile}` where the server wrote
  // `{id,name,type,description,guidance}` with the markdown body inline, and EVERY `cpm rollback`
  // of a server-written gate therefore recorded a bridge row describing a change nobody made.
  const priorState = await projectResourceSnapshot(resourceType, match.id, yamlPath, currentData);

  // Write the restored snapshot back, MERGED over what is on disk rather than replacing it.
  //
  // A snapshot is a projection of the authored surface, not the whole file. The server's writers
  // know that and carry the rest forward (`resolvePreservedGateYamlFields`, the framework deep
  // merge); this command used to write `serializeYaml(result.snapshot)` straight over the entry
  // file, so a server-recorded gate snapshot — five keys — deleted `pass_criteria`, `retry_config`,
  // `activation` and `guidanceFile` from a `gate.yaml` that declares eight, and injected a
  // `guidance` key holding the whole markdown body. Server and CLI produced different files from
  // the same version.
  //
  // Keys the snapshot omits therefore keep their current values, and the caller is told which ones
  // so a partial restore is not reported as a full one.
  //
  // A snapshot key may also be SPELLED differently from the entry file's own key, because the
  // server restores by handing the snapshot to a writer that translates on the way out and this
  // command has no writer in between. Renamed rather than excluded: the value is genuinely
  // restorable, and merging it under the payload spelling wrote a second key beside the real one
  // — a duplicate the loader ignores, on an operation the operator reads as "this file is now
  // version N".
  //
  // **This runs BETWEEN the two version rows, not after both of them.** `rollbackVersion` takes it
  // as a callback so the prior-state row is written while the disk still holds the prior bytes and
  // the produced row is written once these bytes are on disk — before, the restored file was
  // described by no row at all and `cpm history` listed a state it could not restore.
  //
  // **A restore is a write (R125)**, so it is validated like every other CLI write, with the
  // differential against the CURRENT file that `runValidatedMutation` applies: an unloadable inline
  // definition the file already carries warns, one the restore brings back is refused. The check
  // runs inside the write callback, after the files land and before the produced row is recorded,
  // so a refusal throws into the version transaction, which puts every target back byte-identical
  // and records nothing. `runValidatedMutation` itself cannot wrap it: its `mutate` is synchronous
  // and the write here is awaited between the two version rows.
  const validate = options.noValidate !== true;
  const priorVerdict = validate
    ? validateResourceFile(type, declaredResourceId(match), yamlPath)
    : undefined;
  let restoreVerdict: ResourceVerificationResult | undefined;
  const verifyRestore = (): void => {
    if (priorVerdict === undefined) return;
    restoreVerdict = exemptPreExistingUnloadableGates(
      priorVerdict,
      validateResourceFile(type, declaredResourceId(match), yamlPath),
    );
    if (!restoreVerdict.valid) {
      throw new Error('Rollback produced an invalid resource; restored the previous files.');
    }
  };

  // A framework version the server would not load is refused from its recorded bytes, so a preview
  // says so too and nothing is written. The check above still covers what only the write can show.
  let refusedBeforeWriting = false;
  const refuses = (readRestored: (name: string) => string | undefined): boolean => {
    if (priorVerdict === undefined || type !== 'frameworks') return false;
    const errors = new ResourceVerificationService().findFrameworkRefusals(match.id, readRestored);
    restoreVerdict = exemptPreExistingUnloadableGates(priorVerdict, {
      ...priorVerdict,
      valid: errors.length === 0,
      errors,
      warnings: [],
    });
    refusedBeforeWriting = !restoreVerdict.valid;
    return refusedBeforeWriting;
  };

  const notRestored: string[] = [];
  const applyRestore = async (
    snapshot: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const { readFileSync, writeFileSync } = await import('node:fs');
    const excluded = new Set(config.snapshotKeysNotInEntryFile ?? []);
    const renames = config.snapshotKeyToEntryKey ?? {};
    const restorable = Object.fromEntries(
      Object.entries(snapshot)
        .filter(([key]) => !excluded.has(key))
        .map(([key, value]) => [renames[key] ?? key, value]),
    );

    notRestored.length = 0;
    for (const key of Object.keys(currentData)) {
      if (!(key in restorable)) {
        notRestored.push(key);
      }
    }

    // Source-preserving, like every other resource write: a rollback that restored the right
    // values while stripping the file's comments would be a different kind of data loss.
    const merged = { ...currentData, ...restorable };
    writeFileSync(
      yamlPath,
      serializeYamlPreservingSource(merged, readFileSync(yamlPath, 'utf8')).content,
      'utf8',
    );
    verifyRestore();

    // Re-projected from what is now on disk, not handed back as the target row's snapshot. The
    // merge above leaves every key the snapshot does not carry at its current value, and it never
    // touches a companion file — a gate's `guidance.md` still holds whatever it held — so the
    // target snapshot is not what this write produced.
    return (await projectResourceSnapshot(resourceType, match.id, yamlPath, merged)).snapshot;
  };

  // The workspace's own `versioning.maxVersions`, not the built-in 50: a rollback writes rows and
  // trims the history it wrote them into, and until now `cpm` trimmed to a hardcoded bound while
  // the server trimmed to the configured one — the same resource kept a different number of
  // versions depending on which process last touched it.
  //
  // `targets` is the entry file alone, not its directory: a single-file prompt's directory is the
  // CATEGORY, and snapshotting that would restore every sibling prompt on a failed record.
  const roots = { primary: resolveResourceDir(workspace, type) };
  const result = await rollbackVersion(
    match.file,
    { resourceType, resourceId: match.id },
    targetVersion,
    priorState.snapshot,
    {
      enumerate: () =>
        resourceFileSet({
          resourceType,
          entryPath: match.file,
          roots,
        }),
      targets: [{ path: yamlPath, kind: 'file' }],
      apply: applyRestore,
      maxVersions: resolveConfiguredMaxVersions(workspace),
      // The byte path, when version N recorded one. Same shape the server's injected locator
      // returns, so both surfaces hand `resolveByteRestore` the same thing and get the same plan.
      location: { located: true, entryPath: match.file, roots },
      // Every type — prompt included since 2026-09-21 — projects through the server's own
      // contract here, so the snapshot this rollback records and the one `resource_manager` would
      // record for the same state are the same value.
      reproject: async () => {
        // Re-read from disk, because the byte restore replaced the file wholesale. `notRestored`
        // is cleared rather than left over: it is the merging path's report of snapshot keys the
        // entry file kept, and a byte restore has no such keys — every recorded file was replaced.
        verifyRestore();
        const onDisk = loadYamlFileSync<Record<string, unknown>>(yamlPath) ?? currentData;
        notRestored.length = 0;
        return (await projectResourceSnapshot(resourceType, match.id, yamlPath, onDisk)).snapshot;
      },
      refuses,
      ...(options.preview === true ? { preview: true } : {}),
    },
  );

  if (!result.success && restoreVerdict !== undefined && !restoreVerdict.valid) {
    printValidationFailure(restoreVerdict, {
      json: options.json,
      action: `rollback ${singularName(type)} '${options.id}' to v${targetVersion}`,
      rolledBack: !refusedBeforeWriting,
    });
    if (refusedBeforeWriting && !options.json) console.error('  Nothing was written.');
    return 1;
  }
  if (!result.success) {
    console.error(result.error ?? 'Rollback failed.');
    return 1;
  }

  // The plan, when version N recorded its files. The SAME value a preview prints and an apply
  // executed — one call produced it, so the two cannot describe different actions.
  const plan = result.plan;
  const warnings = mutationWarnings(restoreVerdict);

  if (options.json) {
    output(
      {
        id: options.id,
        saved_version: result.saved_version,
        // Whether a row was written. `saved_version` alone cannot say: rolling back to the state
        // already current records nothing and reports the version that was already newest.
        recorded: result.recorded ?? false,
        restored_version: result.restored_version,
        preview: options.preview === true,
        // Additive, and empty on the byte path by construction: `not_restored` reports snapshot
        // keys the merging writer left at their current value, and a byte restore replaces whole
        // files. It stays, truthfully, for a version that recorded no file tree.
        not_restored: notRestored,
        warnings,
        ...(plan !== undefined
          ? {
              files_written: plan.write.map((file) => file.path),
              files_unchanged: plan.unchanged,
              files_left_in_place: plan.leftInPlace,
            }
          : {}),
      },
      { json: true },
    );
    return 0;
  }

  if (options.preview === true) {
    console.log(
      `Preview — rollback of ${singularName(type)} '${options.id}' to v${targetVersion}.\n` +
        `Nothing was written: no file changed and no version was recorded.`,
    );
    console.log(
      plan !== undefined
        ? describeRestorePlan(plan)
        : `Version ${targetVersion} recorded no file tree. A rollback would merge its recorded ` +
            `fields over ${yamlPath} and leave every other key at its current value.`,
    );
    return 0;
  }

  console.log(
    result.recorded === true
      ? `Rolled back ${singularName(type)} '${options.id}': saved v${result.saved_version}, restored v${result.restored_version}`
      : `${singularName(type)} '${options.id}' already matches v${result.restored_version} — nothing recorded.`,
  );
  if (plan !== undefined) {
    console.log(describeRestorePlan(plan));
  }
  printMutationWarnings(warnings);
  if (notRestored.length > 0) {
    console.log(
      `Version ${targetVersion} recorded no ${notRestored.join(', ')} — left at the current value.`,
    );
  }
  return 0;
}
