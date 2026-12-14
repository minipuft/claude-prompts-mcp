// @lifecycle canonical - Gate CRUD operations: create, update, delete, reload; validate runs examples.
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { copyGateToLocation } from './gate-copy-at-location.js';
import { deleteGateAtLocation } from './gate-delete-at-location.js';
import { callerSuppliedGateKeys, ensureTrailingNewline } from './gate-file-writer.js';
import { gateSnapshotContract } from './gate-snapshot-contract.js';
import {
  gateDeleteSource,
  gateToEdit,
  repairRowDescription,
  resolveGateWriteLocation,
} from './gate-write-location.js';
import { leadWith, leadWithForecast, versionRowDescription } from '../../shared/call-location.js';
import { unnamedDeletionForecast } from '../../shared/delete-at-location.js';
import { isPreviewRequest } from '../../shared/preview-action.js';
import { formatRepairServingLine } from '../../shared/quarantine-report.js';
import { withSavedLine, withWriteOutcome } from '../../shared/saved-line.js';

import type { GateExampleReport } from '#engine/gates/services/gate-example-runner.js';
import type { ToolResponse } from '#shared/types/index.js';
import type { QuarantinedResource } from '#shared/utils/resource-quarantine.js';
import type { ResolvedLocation } from '../../shared/call-location.js';
import type { GateResourceContext } from '../core/context.js';
import type { GateManagerInput, GateCreationData } from '../core/types.js';

import { runGateExamples } from '#engine/gates/services/gate-example-runner.js';
import { purgeHistoryOnDelete } from '#modules/versioning/delete-purge.js';
import { describeVersionRecord, projectWriteModel } from '#modules/versioning/index.js';
import { logMcpToolChange } from '#shared/core/resource-change-log.js';
import { resolveContainedPath } from '#shared/utils/path-containment.js';
import { currentRequestStateScope } from '#shared/utils/request-state-scope.js';
import { preferredRepairTarget } from '#shared/utils/resource-quarantine.js';
import { repairLead } from '#shared/utils/resource-write-location.js';

export class GateLifecycleProcessor {
  constructor(private readonly ctx: GateResourceContext) {}

  async handleCreate(args: GateManagerInput): Promise<ToolResponse> {
    const {
      id,
      name,
      type,
      description,
      guidance,
      pass_criteria,
      activation,
      retry_config,
      severity,
      enforcementMode,
      gate_type,
      subject,
      calibration_suite_id,
      blockResponseOnFail,
      evaluation,
    } = args;

    if (!id) return this.error('Gate ID is required for create action');
    if (!name) return this.error('Gate name is required for create action');
    if (!description) return this.error('Gate description is required for create action');
    if (!guidance) return this.error('Gate guidance is required for create action');

    const written = resolveGateWriteLocation(this.ctx, id, args.location, 'create');
    if (!written.ok) return written.refusal;
    const { location } = written;

    if (this.ctx.gateManager.has(id)) {
      return this.error(`Gate '${id}' already exists. Use update action to modify.`);
    }

    // `has(id)` is FALSE for a gate file the loader REFUSED, so without this branch `create` is
    // the one verb that still overwrites a quarantined file and reports plain success — never
    // mentioning that anything was there. That was tolerable while a quarantined gate was
    // unreachable by every verb; once `handleUpdate` learned to repair one, an operator who
    // reached for `create` instead got no signal at all, which is worse than uniform ignorance.
    //
    // Consulted ONLY here, on the branch where the registry has no entry, mirroring the
    // discipline `handleUpdate` states: a REGISTERED gate is never redirected by a quarantined
    // namesake in another root. The refusal names the refused file and the verb that repairs it,
    // because "already exists" alone would send the operator looking for a gate `inspect` cannot
    // show them.
    const quarantined = this.resolveRepairTarget(id, location.root);
    if (quarantined !== undefined) {
      return this.error(
        `Gate '${id}' already exists on disk, but the file at ${quarantined.path} failed to ` +
          `load (${quarantined.error}), so the registry has no entry for it.\n\n` +
          `\`create\` would overwrite that file without acknowledging it was there. Use ` +
          `\`action: "update"\` with the whole gate body instead — that path repairs the refused ` +
          `file and reports whether it loads afterwards.`
      );
    }

    const gateData: GateCreationData = {
      id,
      name,
      type: type || 'validation',
      description,
      guidance,
      pass_criteria,
      activation,
      retry_config,
      severity,
      enforcementMode,
      gate_type,
      subject,
      calibration_suite_id,
      blockResponseOnFail,
      evaluation,
    };

    // The created state is recorded as version 1 — the same `saveVersion` MAX(existing)+1
    // numbering every edit uses, which a fresh id resolves to 1 on its own. No bridge: a create
    // has no prior live state to carry across, unlike an edit of an unrecorded gate. Runs as the
    // writer's `commit` step (P4.2 / SF-3 contract, matching `handleUpdate` below) so a
    // persistence failure aborts the create with nothing written.
    //
    // `guidance` is normalized through the SAME `ensureTrailingNewline` the writer applies to
    // `guidance.md` — measured: recording the raw, un-normalized value here recorded a snapshot
    // that a disk read-back never matches, so the first update bridged every single create.
    const skipVersion = args.skip_version === true;
    const commitOptions =
      this.ctx.versionHistoryService.isAutoVersionEnabled() && !skipVersion
        ? {
            commit: async (): Promise<void> => {
              await this.ctx.versionHistoryService.saveVersion(
                'gate',
                id,
                projectWriteModel(
                  id,
                  { ...gateData, guidance: ensureTrailingNewline(gateData.guidance) },
                  gateSnapshotContract.projectedFields
                ),
                { description: versionRowDescription('create', location), diff_summary: '' }
              );
            },
          }
        : {};

    // `create` owns the WHOLE state being written — there is no prior file to narrow a scope
    // against — so `suppliedKeys` is left at the writer's own default (every gate-data key)
    // rather than computing one, the same convention `updatePromptImplementation`'s create
    // caller uses in `prompt-lifecycle-processor.ts`.
    const result = await this.ctx.gateFileService.writeGateFiles(gateData, undefined, {
      ...commitOptions,
      root: location.root,
    });
    if (!result.success) {
      return this.error(`Failed to create gate: ${result.error}`);
    }

    // Register the gate this method just wrote, the same way `handleUpdate` does after its write.
    //
    // `onRefresh` below does NOT do this. It resolves to the application's full server refresh,
    // which reloads PROMPT data and never touches the gate registry — so before this line, a gate
    // created here was written correctly and durably to disk and remained unknown to `inspect`,
    // `update`, `history`, `reload` and `delete` until the next server restart, while this method
    // returned success and claimed the registry had reloaded. An operator had no signal at all:
    // the two things they would naturally suspect, a wrong id and a failed write, were both wrong
    // and the file on disk proved the write had worked.
    const registered = await this.ctx.gateManager.reload(id);

    await this.ctx.onRefresh?.();
    this.trackChange('added', id, result.savedPath);

    const filesWritten = `📁 Files created:\n${result.paths?.map((p) => `  - ${p}`).join('\n')}`;

    // Not an error: the files ARE written, so reporting failure would be its own lie. But the
    // caller has to learn that the gate is not usable yet, and from what to do next rather than
    // from the next action failing.
    if (!registered) {
      const unregistered = withSavedLine(
        this.success(
          `⚠️ Gate '${id}' was written to disk but is NOT active in this server process\n\n` +
            `${filesWritten}\n\n` +
            `The files on disk are what you asked for. The in-memory gate registry ` +
            `did not pick them up, so this gate will not resolve until it does.\n` +
            `Recover with \`action: "reload"\`, or restart the server.`
        ),
        result.savedPath,
        result.writtenFiles
      );
      return leadWithForecast(unregistered, location, id, 'create');
    }

    const created = withSavedLine(
      this.success(
        `✅ Gate '${id}' created successfully\n\n` +
          `${filesWritten}\n\n` +
          `🔄 Registered in the gate registry — ready to use now`
      ),
      result.savedPath,
      result.writtenFiles
    );
    return leadWithForecast(created, location, id, 'create');
  }

  async handleUpdate(args: GateManagerInput): Promise<ToolResponse> {
    const {
      id,
      name,
      type,
      description,
      guidance,
      pass_criteria,
      activation,
      retry_config,
      severity,
      enforcementMode,
      gate_type,
      subject,
      calibration_suite_id,
      blockResponseOnFail,
      evaluation,
    } = args;

    if (!id) return this.error('Gate ID is required for update action');

    // A gate nothing serves is repaired or unknown, never copied: resolved as the framework
    // repair is, so a refused file elsewhere never reads as "served from" there.
    const served = this.ctx.gateManager.has(id);
    const action = served ? 'update' : 'create';
    const written = resolveGateWriteLocation(this.ctx, id, args.location, action);
    if (!written.ok) return written.refusal;
    const { location } = written;

    if (!served) {
      // The registry has no entry — which is also true of a gate file the loader REFUSED, and that
      // file is the one `resource_manager` is the only sanctioned way to fix. Sending an operator
      // to `create` there is a dead end: `handleCreate` refuses nothing (the registry does not
      // have it) and then writes over the broken file with no acknowledgement that it was broken,
      // so the one response that could have said what is wrong says nothing. Consulted ONLY on
      // this branch, so a registered gate is never redirected by a quarantined namesake.
      const repairTarget = this.resolveRepairTarget(id, location.root);
      if (repairTarget !== undefined) {
        return await this.repairQuarantinedGate(args, repairTarget, location);
      }
      return this.error(`Gate '${id}' not found. Use create action to add new gate.`);
    }

    const servedGate = this.ctx.gateManager.get(id);
    if (!servedGate) {
      return this.error(`Failed to retrieve gate '${id}'`);
    }
    // The call edits the TARGET location's own copy when it holds one, not the served one.
    const base = gateToEdit(servedGate, location, id, this.ctx.gateManager);
    if (base.kind === 'repair') return this.repairQuarantinedGate(args, base.target, location);
    if (base.kind === 'refused') return base.refusal;
    const existingGate = base.gate;
    // Raw on-disk definition (not the normalizing getActivationRules()/getPassCriteria()
    // accessors, which default absent fields to {}/[] — that would fabricate an
    // `activation: {}` or `pass_criteria: []` key on every update that never set one).
    const existingDefinition = existingGate.getDefinition();

    const beforeState = gateSnapshotContract.project(id, existingGate);

    const gateData: GateCreationData = {
      id,
      name: name || existingGate.name,
      type: type || existingGate.type || 'validation',
      description: description || existingGate.description,
      guidance: guidance || existingGate.getGuidance(),
      // Fall back to the existing on-disk value when the caller omits the field —
      // otherwise GateFileWriter.buildGateYaml rebuilds gate.yaml from scratch and
      // silently deletes it. Same class of bug prompts already fixed via
      // PRESERVED_PROMPT_YAML_KEYS (audit: resource-manager-settability-matrix-2026-08-13 #1).
      pass_criteria: pass_criteria ?? existingDefinition.pass_criteria,
      activation: activation ?? existingDefinition.activation,
      retry_config: retry_config ?? existingDefinition.retry_config,
      // Deliberately NOT defaulted to the existing definition, unlike the three above. These
      // two are preserved keys, not projected ones: `resolvePreservedGateYamlFields` already
      // falls back to the on-disk value when the caller omits them. Reading them from
      // `existingDefinition` here would work by coincidence and would defeat the preservation
      // path the moment the two disagree — the loader applies a `severity` default, so the
      // definition reports `medium` for a file that declares nothing. `gate_type` (P4.10) is
      // the third such key and rides the same path.
      severity,
      enforcementMode,
      gate_type,
      subject,
      // Retain authored metadata on omission, including after it joins snapshot projection.
      calibration_suite_id: calibration_suite_id ?? existingDefinition.calibration_suite_id,
      blockResponseOnFail,
      evaluation: evaluation ?? existingDefinition.evaluation,
    };

    // The union of fields THIS call actually supplied, as opposed to `gateData` above — which
    // already carries every field merged with its existing value, so it cannot itself say which
    // were caller-supplied and which were only carried forward. `GateFileWriter` uses this to
    // narrow which files a write touches: a key absent here leaves the corresponding file
    // untouched (byte-identical) rather than re-serialized from `gateData`'s already-merged
    // values. Mirrors `suppliedKeys` in `prompt-lifecycle-processor.ts` (Fix B write-scope
    // narrowing).
    //
    // Built by `callerSuppliedGateKeys`, which is bounded against `ALL_GATE_DATA_KEYS` by
    // `settable-gate-fields.test.ts`, because the hand-written literal that used to stand here had
    // already drifted: it omitted `gate_type`, so an update supplying only that key computed
    // `writesYaml === false` and answered `✅ Gate 'x' updated successfully / 📁 Files updated`
    // over a byte-identical `gate.yaml` (driven 2026-09-21, before P4.100). A settable key that
    // reaches `GateCreationData` and not this set is a silent no-op with a success reply.
    const suppliedKeys = callerSuppliedGateKeys(args);

    // The state this edit will PRODUCE. `gateData` already resolves every projected field —
    // supplied value, else the existing one — so it needs no merge base.
    const afterState = projectWriteModel(
      id,
      gateData as unknown as Record<string, unknown>,
      gateSnapshotContract.projectedFields
    );

    // One projection of the write serves the version's diff summary and the update's own diff. It
    // is resolved from the plan the writer applies, with the payload and scope the writer is
    // handed below, so both name exactly the files the write lands in and the lines that change.
    const diffResult = this.ctx.textDiffService.generateFileChangeDiff(
      await this.ctx.gateFileService.projectGateWrite(gateData, suppliedKeys, {
        root: location.root,
        servedRoot: existingDefinition.sourceRoot,
      })
    );

    // Auto-versioning — go-forward: version N holds the state edit N produced, so the newest
    // version always equals what `inspect` shows. `recordEditResult` bridges the prior live state
    // first when it is not already the newest row, which is what carries pre-P7 gate rows across
    // the era boundary with no data migration.
    //
    // Runs as the writer transaction's `commit` step, not ahead of it (P4.2 / SF-3) — see the
    // matching comment in `framework-lifecycle-processor.ts` for why ordering the record against
    // the write could only pick which failure mode the caller got.
    let versionOutcome: { version?: number; recorded: boolean } | undefined;
    const skipVersion = args.skip_version === true;
    const commitOptions =
      this.ctx.versionHistoryService.isAutoVersionEnabled() && !skipVersion
        ? {
            // Inlined rather than extracted to a helper on purpose — see the note in
            // `framework-lifecycle-processor.ts`: `validate:mutation-atomicity` reads the record's
            // position lexically, and a gate that cannot see the property is not guarding it.
            commit: async (): Promise<void> => {
              const versionResult = await this.ctx.versionHistoryService.recordEditResult(
                'gate',
                id,
                beforeState,
                afterState,
                {
                  description: versionRowDescription('update', location),
                  diff_summary: `+${diffResult.stats.additions}/-${diffResult.stats.deletions}`,
                }
              );
              versionOutcome = versionResult;
              this.ctx.logger.debug(
                `${versionResult.recorded ? 'Saved' : 'Matched'} version ${versionResult.version} for gate ${id}`
              );
            },
          }
        : {};

    // A target that does not hold the gate receives the served gate's whole folder first.
    const result = await this.ctx.gateFileService.writeGateFiles(gateData, suppliedKeys, {
      ...commitOptions,
      root: location.root,
      servedRoot: existingDefinition.sourceRoot,
    });
    if (!result.success) {
      return this.error(`Failed to update gate: ${result.error}`);
    }

    // Result read, not discarded. `reload` returns false when no definition loads, and an
    // unconditional `🔄 Gate reloaded` on that branch is the same false claim `handleCreate`
    // branches on twelve lines up.
    const reloaded = await this.ctx.gateManager.reload(id);
    this.trackChange('modified', id, result.savedPath);

    let response =
      `✅ Gate '${id}' updated successfully\n\n` +
      `📁 Files updated:\n${result.paths?.map((p) => `  - ${p}`).join('\n')}\n\n`;

    if (versionOutcome !== undefined) {
      response += `${describeVersionRecord(versionOutcome)}\n\n`;
    }

    if (diffResult.hasChanges) {
      response += `${diffResult.formatted}\n\n`;
    }

    response += reloaded
      ? `🔄 Gate reloaded`
      : `⚠️ Files written, but the gate could not be reloaded into this process — it still holds ` +
        `its previous content. See the server log.`;

    const outcome = withWriteOutcome(this.success(response), result);
    return leadWithForecast(outcome, location, id, 'update');
  }

  /**
   * Rewrite a gate file the loader refused, from the caller's body alone.
   *
   * NOT a merge. There is no loaded definition to fall back on — that is what quarantined means —
   * so every field `handleUpdate` would carry forward from `existingGate` has to arrive in this
   * call, and the three the schema requires are demanded up front rather than written as blanks
   * that fail validation a second time. The broken file's own content is not returned to the
   * caller: it is the content that failed validation, and a gate's `guidance` and `description`
   * are instruction delivered to the client LLM (CLAUDE.md §Instruction surface).
   *
   * A version row IS recorded, and it records the produced state only. `recordEditResult` is
   * deliberately not used: it compares the prior live snapshot against the newest recorded row and
   * writes a BRIDGE version of that prior state when they differ, and a quarantined gate's prior
   * state is the content that failed validation — bridging it would either publish the broken
   * bytes as a restorable version or throw inside the mutation. `saveVersion` with the produced
   * snapshot alone is the honest record: `version_history` is durable and nothing regenerates it,
   * so the edit most worth having a row for was the one that had none.
   */
  private async repairQuarantinedGate(
    args: GateManagerInput,
    target: QuarantinedResource,
    location: ResolvedLocation
  ): Promise<ToolResponse> {
    // Coalesced to `''` up front so the three fields are plain strings from here on: the refusal
    // below is the only thing that distinguishes absent from supplied, and once it has not fired
    // there is nothing left for a non-null assertion to assert.
    const name = args.name ?? '';
    const description = args.description ?? '';
    const guidance = args.guidance ?? '';
    const missing = Object.entries({ name, description, guidance })
      .filter(([, value]) => value === '')
      .map(([field]) => field);

    if (missing.length > 0) {
      return this.error(
        `🚧 Gate '${target.id}' is quarantined — the file at ${target.path} failed to load ` +
          `(${target.error}).\n\n` +
          `A repair supplies the WHOLE gate: there is no loaded state to merge onto, and the ` +
          `content that failed validation is deliberately not returned here. Missing: ` +
          `${missing.join(', ')}.`
      );
    }

    const gateData: GateCreationData = {
      id: String(args.id),
      name,
      type: args.type ?? 'validation',
      description,
      guidance,
      pass_criteria: args.pass_criteria,
      activation: args.activation,
      retry_config: args.retry_config,
      severity: args.severity,
      enforcementMode: args.enforcementMode,
      gate_type: args.gate_type,
      calibration_suite_id: args.calibration_suite_id,
      blockResponseOnFail: args.blockResponseOnFail,
      evaluation: args.evaluation,
    };

    // The state this repair will PRODUCE — the only state there is. `gateData` already resolves
    // every projected field from the caller's body, and there is no merge base by construction.
    const afterState = projectWriteModel(
      String(args.id),
      gateData as unknown as Record<string, unknown>,
      gateSnapshotContract.projectedFields
    );

    let versionOutcome: { version?: number; recorded: boolean } | undefined;
    const skipVersion = args.skip_version === true;
    const commitOptions =
      this.ctx.versionHistoryService.isAutoVersionEnabled() && !skipVersion
        ? {
            // Inlined at the call site for the same reason as `handleUpdate`'s:
            // `validate:mutation-atomicity` reads the record's position lexically, and a record
            // one indirection away is indistinguishable from the pre-fix shape.
            commit: async (): Promise<void> => {
              const versionResult = await this.ctx.versionHistoryService.saveVersion(
                'gate',
                String(args.id),
                afterState,
                {
                  description: repairRowDescription(location),
                  // Empty, and it means something: there is no prior loadable state to diff
                  // against, so a `+n/-n` here would be measured against a fiction.
                  diff_summary: '',
                }
              );
              versionOutcome = versionResult;
              this.ctx.logger.debug(
                `${versionResult.recorded ? 'Saved' : 'Matched'} repair version ${versionResult.version} for gate ${args.id}`
              );
            },
          }
        : {};

    // `suppliedKeys` left to its default: a repair owns the WHOLE state being written, exactly as
    // create and rollback do, so there is no narrower scope to compute. Passed explicitly because
    // main added this parameter ahead of `options` after this call was written, and the commit
    // options were silently arriving as the supplied-key set.
    const result = await this.ctx.gateFileService.writeGateFiles(gateData, undefined, {
      ...commitOptions,
      root: location.root,
    });
    if (!result.success) {
      return this.error(`Failed to repair gate: ${result.error}`);
    }

    // Reloads through the loader, which clears its cache for this id and re-reads the file — so
    // the quarantine is rebuilt from disk before `formatRepairOutcome` reads it back. Without this
    // the outcome line would report the state the write was ASKED to produce rather than the one
    // the loader observed, which is the whole assertion the row turns on.
    await this.ctx.gateManager.reload(String(args.id));
    this.trackChange('modified', String(args.id), result.savedPath);

    // The root this call's write landed in — the same one `resolveRepairTarget` prefers, and the
    // one `formatRepairOutcome` compares the served stamp against. Named once rather than reached
    // for twice, so the path reported and the root ranked cannot describe different directories.
    const writtenRoot = location.root;
    const writtenPath = path.join(writtenRoot, String(args.id).toLowerCase(), 'gate.yaml');

    // Says what was recorded and why it carries no diff. The previous wording — "No version was
    // recorded" — became a lie the moment the record above was added, and a version line is the
    // one place an operator checks before trusting `rollback`.
    const versionLine =
      versionOutcome === undefined
        ? `📜 No version was recorded — auto-versioning is off for this server, or ` +
          `\`skip_version\` was set on this call.\n`
        : versionOutcome.recorded
          ? `📜 **Version ${versionOutcome.version}** recorded — the repaired state, with no diff: a ` +
            `quarantined gate has no prior loadable state to compare against (use ` +
            `\`action:"history"\` to view).\n`
          : `📜 The repaired state already matches version ${versionOutcome.version}, so no new ` +
            `version was recorded (use \`action:"history"\` to view).\n`;

    const repaired = withSavedLine(
      this.success(
        `🩺 Repair written for quarantined gate '${target.id}'\n\n` +
          `📁 Files written:\n${result.paths?.map((p) => `  - ${p}`).join('\n')}\n\n` +
          versionLine +
          this.formatRepairOutcome(target, writtenPath, writtenRoot)
      ),
      result.savedPath,
      result.writtenFiles
    );
    const lead = repairLead(location, target.root);
    return leadWithForecast(repaired, lead.location, String(args.id), lead.action);
  }

  /**
   * The quarantine record an unqualified `update` on this id means, if any.
   *
   * WRITABLE root first: `preferredRepairTarget` prefers `writeRoot` because that is the root this
   * call's write lands in, so an operator repairing `foo` means the copy they can actually edit
   * rather than the bundled one they cannot. That root is also the highest in
   * `shared/utils/resource-root-lookup.ts` §resourceRootPrecedence, but the preference is stated by
   * where a write lands, so it would survive a change to that order.
   */
  private resolveRepairTarget(id: string, writeRoot: string): QuarantinedResource | undefined {
    const records = this.ctx.gateManager.getQuarantine().byId(id.toLowerCase());
    if (records.length === 0) return undefined;
    return preferredRepairTarget(records, writeRoot);
  }

  /**
   * Say, in the repair's own response, what happened to the refused file AND which root serves now.
   *
   * TWO INDEPENDENT FACTS, and they were fused into one claim. What happened to the refused file
   * has three outcomes, not two: the write always lands in the WRITABLE root, and the refused file
   * is not always there — a broken bundled gate is repaired by writing the primary, which leaves
   * the bundled file exactly as broken as it was. Reporting that as "still quarantined" would read
   * as a failed repair; reporting it as repaired would claim a file was fixed that was never
   * written.
   *
   * WHICH ROOT SERVES is the second fact, and it does not follow from the first. This branch used
   * to assert that the written file "takes precedence, so `<id>` now serves your copy", a claim
   * about the lookup order made without reading it. `formatRepairServingLine` reads the loader's
   * own `sourceRoot` stamp back instead of re-deriving the order here.
   */
  private formatRepairOutcome(
    target: QuarantinedResource,
    writtenPath: string,
    writtenRoot: string
  ): string {
    const stillRefused = this.ctx.gateManager
      .getQuarantine()
      .byId(target.id)
      .some((record) => record.path === target.path);
    // The root the reload above actually served this id from — the loader's stamp, not a second
    // derivation of precedence. `list(false)` so a disabled gate still answers the question.
    const servedFrom = this.ctx.gateManager
      .list(false)
      .find((gate) => gate.gateId.toLowerCase() === target.id)
      ?.getDefinition().sourceRoot;
    const serving = formatRepairServingLine(target.id, writtenRoot, servedFrom);

    if (!stillRefused) {
      return (
        `\n🩹 **Repaired**: \`${target.path}\` now loads and its quarantine record is cleared.\n` +
        serving
      );
    }

    if (path.resolve(target.path) !== path.resolve(writtenPath)) {
      return (
        `\n🚧 **The refused file was in another root and was not touched.** This repair wrote ` +
        `\`${writtenPath}\`; \`${target.path}\` stays quarantined.\n` +
        serving
      );
    }

    return (
      `\n🚧 **Still quarantined**: \`${target.path}\` did not load after the write — the gate ` +
      `remains absent from the registry. See the server log for the loader's reason.\n`
    );
  }

  /** `copy`: a copy of the gate in the location the call names (`gate-copy-at-location.ts`). */
  async handleCopy(args: GateManagerInput): Promise<ToolResponse> {
    const { id } = args;
    if (id === undefined || id === '') return this.error('Gate ID is required for copy action');
    return copyGateToLocation(
      this.ctx,
      {
        id,
        location: args.location,
        fromLocation: args.from_location,
        preview: isPreviewRequest(args),
      },
      args.skip_version === true
    );
  }

  async handleDelete(args: GateManagerInput): Promise<ToolResponse> {
    const { id } = args;

    if (!id) return this.error('Gate ID is required for delete action');
    if (args.location !== undefined) {
      return deleteGateAtLocation(this.ctx, { ...args, id, location: args.location });
    }

    // Deliberately NOT gated on registry membership. Delete removes a directory, so the directory
    // is the authority — and the check below is exactly that. A registry check here refused to
    // delete a gate that exists on disk but was never registered, which is precisely what a create
    // used to produce: the tool could not clean up what it had just made, and the directory had to
    // be removed by hand. The unregister call further down already tolerates a gate the registry
    // does not know, and logs when that happens.
    const gatesDir = this.ctx.configManager.getGatesDirectory();
    // Contained before `existsSync`, and well before the `fs.rm(..., { recursive: true })` below.
    // This join takes the same unvalidated caller id the writer does, and its consequence is
    // strictly worse: a traversing id would have aimed a recursive delete outside the root.
    let gateDir: string;
    try {
      gateDir = resolveContainedPath(gatesDir, id);
    } catch (error) {
      // `resolveContainedPath` throws only `Error` (its own refusal, or `path.join`'s TypeError).
      return this.error((error as Error).message);
    }

    if (!existsSync(gateDir)) {
      // P1.3 — the same false refusal prompts carried. A gate resident only in the bundled tree
      // is loaded, selectable and enforced, and this path checks the writable root alone, so the
      // message named a directory that was never supposed to exist and implied the gate did not.
      const bundledRoot = this.ctx.configManager.getBundledResourceDirectory('gates');
      if (bundledRoot !== undefined && path.resolve(bundledRoot) !== path.resolve(gatesDir)) {
        const bundledGateDir = path.join(bundledRoot, id);
        if (existsSync(bundledGateDir)) {
          return this.error(
            `'${id}' ships with the server and is served from the bundled resources tree ` +
              `(${bundledGateDir}), which is read-only — deleting it is not possible. ` +
              `Your resources root is ${gatesDir}. Update it instead: your copy is written to ` +
              `your own root and takes precedence over the bundled one.`
          );
        }
      }
      return this.error(`Gate not found: '${id}'. Nothing was removed.`);
    }

    // A preview reports what would be removed and returns before anything is. Deletion is the one
    // destructive action rollback cannot undo — there is no version row for a gate that no longer
    // exists — so a preview is worth more here than anywhere else.
    if (isPreviewRequest(args)) {
      const preview = this.success(
        `🔍 **Preview** — deletion of gate '${id}'\n\n` +
          `Nothing was removed.\n\n` +
          `📁 Would remove the directory: ${gateDir}\n` +
          `📜 Would also purge its \`version_history\` rows — a preview purges nothing\n` +
          `⚠️ Deletion cannot be undone — rollback cannot restore a deleted gate.\n\n` +
          `💡 Re-send as \`action:"delete"\` with \`confirm: true\` to apply it.`
      );
      const source = gateDeleteSource(this.ctx.configManager, this.ctx.gateManager.getQuarantine());
      return leadWith(preview, unnamedDeletionForecast(source, id, false));
    }

    try {
      await fs.rm(gateDir, { recursive: true });
    } catch (error) {
      return this.error(
        `Failed to delete gate directory: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // AFTER the removal, and only if it succeeded. The other order destroys the rollback history of
    // a resource that is still on disk when the `fs.rm` fails, which is unrecoverable; this order's
    // failure mode is rows left behind, which is exactly the state before this was wired.
    const purge = await purgeHistoryOnDelete(
      this.ctx.versionHistoryService,
      'gate',
      id,
      `directory removed: ${gateDir}`
    );
    if (purge.failure !== undefined) return this.error(purge.failure);

    const unregistered = this.ctx.gateManager.unregister(id);
    if (!unregistered) {
      this.ctx.logger.warn(`Gate '${id}' was not found in registry during deletion`);
    }

    await this.ctx.onRefresh?.();
    this.trackChange('removed', id);

    // Reports which of the two removals actually happened rather than asserting both. A gate that
    // was on disk but never registered is now deletable (see the guard note above), and saying it
    // was "unregistered from registry" in that case would repeat the create-side false claim this
    // change exists to remove.
    return this.success(
      `✅ Gate '${id}' deleted successfully\n\n` +
        `📁 Directory removed: ${gateDir}\n\n` +
        `📜 Version history purged: ${purge.removed} row(s)\n\n` +
        (unregistered
          ? `🔄 Gate unregistered from registry`
          : `ℹ️ It was not in the gate registry, so only the files were removed`)
    );
  }

  async handleReload(args: GateManagerInput): Promise<ToolResponse> {
    const { id, reason } = args;

    if (!id) return this.error('Gate ID is required for reload action');

    // Deliberately NOT gated on registry membership either. `reload` is the recovery verb: the
    // registry's own `reloadGuide` reads the definition from disk and registers it whether or not
    // the id was already known. Guarding it with `has(id)` refused the one operation able to
    // repair an unregistered gate — a check for the very state it exists to fix — which is why a
    // freshly created gate could not be recovered without a restart.
    //
    // Nothing is lost by dropping it: `reloadGuide` returns false when no definition loads from
    // disk, and that becomes the error below.
    const reloadSuccess = await this.ctx.gateManager.reload(id);
    if (!reloadSuccess) {
      // The loader has just re-read the file, so the quarantine describes THIS attempt. Naming the
      // reason beats the old message, which told an operator to check whether a file exists in the
      // one case where it provably does — the loader read it and refused it.
      const refused = this.ctx.gateManager.getQuarantine().byId(id.toLowerCase());
      if (refused.length > 0) {
        return this.error(
          `Failed to reload gate '${id}' — the file was read and refused:\n` +
            refused.map((record) => `  - ${record.path}: ${record.error}`).join('\n')
        );
      }
      return this.error(
        `Failed to reload gate '${id}' — no gate definition could be loaded from disk. ` +
          `Check that ${path.join(this.ctx.configManager.getGatesDirectory(), id, 'gate.yaml')} exists.`
      );
    }

    const reasonText = reason ? ` (reason: ${reason})` : '';
    return this.success(`🔄 Gate '${id}' reloaded successfully${reasonText}`);
  }

  /**
   * Runs the examples a gate's author placed beside its definition, through the executor a review
   * uses, and reports one line per example. Writes nothing and records no version. A gate that
   * declares no examples answers with the header alone.
   */
  async handleValidate(args: GateManagerInput): Promise<ToolResponse> {
    const { id } = args;
    if (id === undefined || id === '') {
      return this.error('Gate ID is required for validate action');
    }

    const gate = this.ctx.gateManager.get(id);
    if (gate === undefined) return this.error(`Gate '${id}' not found`);

    const definition = gate.getDefinition();
    const loads = `✅ **Gate loads**: \`${definition.id}\``;
    const nothingWritten = 'Nothing written; no version recorded.';
    if ((definition.examples ?? []).length === 0) {
      return {
        content: [{ type: 'text', text: `${loads}\n\n${nothingWritten}` }],
        structuredContent: { action: 'validate', valid: true, id: definition.id, mutated: false },
        isError: false,
      };
    }

    const scope = currentRequestStateScope();
    const report = await runGateExamples(definition, {
      executor: this.ctx.shellVerifyExecutor,
      ...(scope !== undefined ? { scope } : {}),
    });
    const valid = report.mismatches === 0;
    const refused = report.results.filter((result) => result.outcome === 'refused').length;
    const headline = valid
      ? loads
      : `❌ **Gate examples not confirmed**: \`${definition.id}\` — ${report.mismatches} of ` +
        `${report.results.length} example(s) did not give their expected outcome` +
        (refused > 0 ? `, ${refused} because the check was refused` : '') +
        '.';
    const text = `${headline}\n\n${nothingWritten}\n\n${formatGateExampleSection(report)}`;
    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        action: 'validate',
        valid,
        id: definition.id,
        examples: report,
        mutated: false,
      },
      isError: !valid,
    };
  }

  private trackChange(
    operation: 'added' | 'modified' | 'removed',
    id: string,
    writtenPath?: string
  ): void {
    try {
      const gatesDir = this.ctx.configManager.getGatesDirectory();
      // A create or update names the file it wrote; a delete, the default folder's.
      const filePath = writtenPath ?? `${gatesDir}/${id}/gate.yaml`;
      void logMcpToolChange(this.ctx.logger, {
        operation,
        resourceType: 'gate',
        resourceId: id,
        filePath,
      });
    } catch (_error) {
      // Gates directory may not be configured
    }
  }

  private success(text: string): ToolResponse {
    return { content: [{ type: 'text', text }], isError: false };
  }

  private error(text: string): ToolResponse {
    return { content: [{ type: 'text', text: `❌ ${text}` }], isError: true };
  }
}

/** The `Examples (<n>)` section of a gate `validate` reply: one line per example. */
function formatGateExampleSection(report: GateExampleReport): string {
  const heading =
    `Examples (${report.results.length})` +
    (report.executed ? '' : ` — executed: no (${report.reason ?? 'no example ran'})`);
  const lines = report.results.map((result) => {
    const subject = `${result.file} — expected ${result.expect}`;
    switch (result.outcome) {
      case 'not_executed':
        return `· ${subject}, not executed: ${oneLine(result.detail)}`;
      case 'refused':
        return `⛔ ${subject}, refused: ${oneLine(result.detail)}`;
      default:
        return result.outcome === result.expect
          ? `✓ ${subject}, got ${result.outcome}`
          : `✗ ${subject}, got ${result.outcome} (mismatch): ${oneLine(result.detail)}`;
    }
  });
  return [heading, ...lines].join('\n');
}

/** A detail on its example's one line: a multi-line refusal or stderr collapsed to spaces. */
function oneLine(text: string): string {
  return text.trim().replace(/\s*\n\s*/g, ' ');
}
