# Frameworks Guide

Frameworks are reasoning frameworks that the server injects into your prompts. They structure how the LLM thinks — adding phase labels, quality criteria, and evaluation patterns to every response.

## Why This Matters

| Problem                 | Solution                                            | Result                          |
| ----------------------- | --------------------------------------------------- | ------------------------------- |
| **Unstructured output** | Phase-based reasoning (Context, Analysis, Goals...) | Consistent, reviewable sections |
| **Skipped thinking**    | Framework gates with validation criteria            | Each phase checked for depth    |
| **One-size-fits-all**   | Built-in and custom frameworks                      | Match the framework to the task |

> [!TIP]
> **Quick start:** Run `system_control(action: "framework", operation: "switch", framework: "cageerf")` to activate a framework. Every prompt after that receives CAGEERF phase guidance automatically.

---

## Built-in Frameworks

| ID          | Name                | Best For                                     | Phases                                                                   |
| ----------- | ------------------- | -------------------------------------------- | ------------------------------------------------------------------------ |
| `cageerf`   | C.A.G.E.E.R.F       | General-purpose structured reasoning         | Context, Analysis, Goals, Execution, Evaluation, Refinement              |
| `react`     | ReACT               | Iterative reasoning + action loops           | Reason, Act, Observe (repeat)                                            |
| `5w1h`      | 5W1H                | Investigative analysis                       | Who, What, When, Where, Why, How                                         |
| `scamper`   | SCAMPER             | Creative ideation and brainstorming          | Substitute, Combine, Adapt, Modify, Put to other use, Eliminate, Reverse |
| `focus`     | FOCUS               | Problem-solving with root cause analysis     | Find, Organize, Clarify, Understand, Solution                            |
| `editorial` | Editorial Direction | Silent demos, storyboards and wordless films | Set the intention, Test the source, Read the cut, Compare a revision     |
| `verify`    | V.E.R.I.F.Y         | Resume audit against a documented bio        | Voice, Evidence, Resonance, Inspect, Field isolation, Yield              |

### Review a showcase with Editorial Direction

`^EDITORIAL` applies to any prompt. With only the package installed:

```text
^EDITORIAL >>design_muse challenge:"Plan a silent 30-second demo of creating and reusing one prompt"
```

The staged calls below use the `>>showcase_story`, `>>showcase_motion` and `>>showcase_review` prompts. They are not in the package; load them from a workspace or project that carries them.

For a staged production, start with the existing demo and its evidence. List the capabilities it shows, including which ones a shorter example leaves out. For each capability, choose a hero beat, a companion demo, or a reason to defer it.

```text
^EDITORIAL >>showcase_story script_first:true brief:"Draft the silent script for the README showcase." context:"Use the current README hero and its recorded session and server trace as the coverage baseline."
```

Stop at the script. Each beat has a stable ID, the words the viewer will read, the action they will see, and the evidence for it. Review coverage and wording together. Once the owner selects a revision, pass that script (or a path the client can read) and its chosen beat IDs to motion. Replace the bracketed fields with the actual selection.

```text
^EDITORIAL >>showcase_motion script_first:true selected_script_revision:"[selected revision]" brief:"Write the movement, edit and transition sheet for the selected beats." context:"[Who selected this revision, script path or text, and chosen beat IDs]."
```

Use a beat's proposed output interval to teach one idea. For example, let the viewer find Claude's edit and see the server refuse it. Introduce “gate” beside that check, then reuse the word when the repaired version passes. Assign time to locate the subject, read the changed line and register the result. A later silent trial asks “What kept the first edit out of review?” Record the viewer's answer and the cue they point to before adjusting the hold.

At the narrowest delivery width, plan a specimen with the caption type and field color beside the native result, then check consecutive export frames for the caption’s entrance, fully readable hold and release.

Review the motion sheet against those IDs before capturing or rendering the first attempt. The editor records the selection and carries it between calls.

Before committing to a treatment, name what the audience should notice on first glance and what they should understand after playback. Try the hardest beat at the narrowest intended width. If the viewer has to chase fragments of a command across a pan, try a shorter real request, record at the intended width, or narrow the claim before composing the full cut.

```text
^EDITORIAL >>showcase_story brief:"Plan a silent demo of creating and reusing one prompt."
^EDITORIAL >>showcase_motion brief:"Stage the save and submission for a 360px embed." context:"Use the storyboard and the original session recording."
^EDITORIAL >>showcase_review brief:"Show a new user how a failed test changes the next step" context:"Review the rendered clip at 720px and 360px."
```

The reviewer works as a film editor and information designer. In a demo, follow an input through the operation to the first frame that proves the outcome. In a wordless film, follow a gesture or an object across the cut and look for the consequence. A change of material can keep the same object recognizable, as the tiles do in [LCSlates’ mosaic study](https://x.com/LCSlates/status/2102503027340988559).

For a product demo, first compare the same task in the ordinary client. Cover editorial titles and enlarged quotations in place at delivery width. On a quick look at the opening and a decisive beat, locate the user's action and its visible result in the native interface. If only the overlay reveals a required step, mark fidelity `FAILS` and restage it. Missing reference or viewing evidence leaves fidelity `UNPROVEN`.

Record the revision, interval, display width and evidence for editing, motion, hierarchy, pacing and information. Give two results in **Grades**. For the artifact, assess the essential cues named in the brief. Any observed failure among them sends the cut back for revision, even if another cue remains untested. Track secondary defects under their own criteria. For the audience, record the viewer's account and viewing conditions separately. Carry an owner's observed difficulty forward; a first-view comprehension claim needs an unbriefed viewer's unaided account after one normal-speed pass, and a timing claim needs the observed interval. Practice with [four matched 360px frames and the rejected cut's overlay test](../examples/editorial/README.md).

The framework works on its own. Where `>>showcase_review` is loaded, the bare review prompt includes the five criteria; `>>showcase_story` and `>>showcase_motion` are separate prompt resources for the staged calls.

---

## Using Frameworks

### Switch the Active Framework

The active framework applies to all subsequent prompts in the session:

```
system_control(action: "framework", operation: "switch", framework: "cageerf")
```

### Pin a Framework Per Project

A switch persists to the calling project's scope, so different repositories can sit on different
frameworks at the same time — CAGEERF for a server codebase, SCAMPER for a design-exploration repository.
A framework that only one project needs belongs in that project's `.claude-prompts/` folder, where it
loads for that project alone (see [Custom Resources](custom-resources.md#a-projects-own-resources)).

Declare the starting point in that project's config file (`config.jsonc` or `config.json`):

```json
{
  "frameworks": {
    "defaultFramework": "SCAMPER"
  }
}
```

This is the **floor**, not a lock. It applies to any scope with no persisted state; a runtime
`system_control` switch overrides it for that project and survives restarts. A project that
declares nothing falls back to `CAGEERF`.

Any framework the server has can be switched to, including one in your workspace or one created
with `resource_manager` while the server runs, and that selection survives a restart as well.

The configured default is also where the selection goes when the active framework disappears:

- deleting the active framework with `resource_manager` selects `defaultFramework` and saves that
  selection;
- at startup, a saved selection whose framework no longer exists is replaced by `defaultFramework`.

A selected framework whose file is on disk but refused is kept, not replaced. `defaultFramework`
stands in for it (or `CAGEERF`, when `defaultFramework` is the refused one), and each new run and
`system_control(action:"status")` say so and name the repair. Once the file loads, your selection is
active again without switching back. A refused copy of a shipped framework leaves the shipped one in
use, and each new run under it says so.

Because the selection has nowhere else to go, the last copy of the framework named by
`defaultFramework` cannot be deleted: `resource_manager` refuses the delete, and its preview, and
removes nothing until the setting names another framework. A copy can be deleted while another
location still holds one to serve. If neither the saved selection nor `defaultFramework` names a
registered framework when the server starts, the server refuses to start, and the error names
`frameworks.defaultFramework`; it does not pick another framework in its place.

The server reads `defaultFramework` each time it needs it, and reloads its config file when it
changes, so an edit to the setting applies to this fallback and to the delete refusal without a
restart.

Isolation depends on each project resolving a distinct scope id. Confirm it in the startup log:

```
[INFO] Project scope id: spicetify-theme (source: CLAUDE_PROJECT_DIR)
```

If two projects report the same id they share one row, and switching in either changes both.
→ [Identity & Scope](identity-scope.md#derived-project-scope) for the resolution order and the fix.

### Per-Request Override

Use the `^` operator to apply a specific framework to a single prompt without changing the session default:

```
prompt_engine(command: "^REACT >>my_prompt")
```

`^` recognizes the frameworks that exist when the command runs. A framework created with
`resource_manager` applies through `^<id>` straight away, without a restart. A `^<id>` in front of a
prompt, whether it opens the command or a later step, is refused when it names no framework, and the
reply lists the ones available. One whose framework's file was refused is refused wherever it stands,
with the reason. After a prompt's name, a word that names no framework is ordinary text, which is
what keeps a caret such as `^2` from being read as an operator, so `>>my_prompt ^REACTT` runs under
the active framework.

The override needs no system toggle: with the framework system disabled
(`system_control(action:"framework", operation:"disable")`), `^REACT` still applies to every step
the run renders, including a step a `remainder` or a blocking unknown adds mid-run.

Without an override the toggle is read once, when a run starts: a run started with the system
disabled renders no framework on any step and no phase guard grades it, while a run already under
way when the system is disabled keeps its framework on every step, planned or added, and in the
phase guard's grading. A run's framework is a run-level decision made at its first call, so every
step of one run answers to the same framework.

Switching the active framework (`system_control(action:"framework", operation:"switch")`) follows
the same rule: a run already under way keeps the framework its first call decided on every step,
planned or added, and in the phase guard's grading, while a run started after the switch takes the
new framework. The decision is recorded with the run, so the active framework is read only when a
run starts.

### Disable for a Single Request

Use modifiers to suppress framework injection:

| Modifier     | Effect                                            |
| ------------ | ------------------------------------------------- |
| `%clean`     | Disable all injection (framework + gates + style) |
| `%lean`      | Disable framework and style, keep gates           |
| `%framework` | Force framework injection on                      |

```
prompt_engine(command: "%clean >>my_prompt")
```

> [!NOTE]
> **Standalone prompts** (non-chain) inject the framework once. For chains, injection frequency is configurable — see [Injection Control](./injection-control.md).

---

## What Gets Injected

When a framework is active, the server adds guidance at multiple levels:

| Layer                         | What                                                   | Where                       |
| ----------------------------- | ------------------------------------------------------ | --------------------------- |
| **System prompt guidance**    | Phase descriptions and reasoning instructions          | Prepended to system prompt  |
| **Framework gates**           | Per-phase quality validation criteria                  | Added to gate review        |
| **Tool description guidance** | Framework guidance appended to each tool's description | Visible in MCP tool listing |
| **Phase guards**              | Structural assertions on output sections               | Post-execution verification |

<details>
<summary><strong>Example: CAGEERF system prompt injection</strong></summary>

When CAGEERF is active, this guidance is injected into every prompt:

```
Apply the C.A.G.E.E.R.F framework systematically:

**Context**: Establish comprehensive situational awareness and environmental factors
**Analysis**: Apply structured, systematic examination of the problem or opportunity
**Goals**: Define specific, measurable, actionable objectives with clear success criteria
**Execution**: Develop practical, implementable approach with detailed action steps
**Evaluation**: Create robust success metrics and assessment methods
**Refinement**: Enable continuous improvement and iteration processes
```

</details>

A framework's `toolDescriptions` entry is guidance, not a replacement. The server serves each tool's own description first — its actions, resource types and syntax — and appends the active framework's text after it under an `ACTIVE FRAMEWORK [TYPE]:` heading. Write only what the framework adds; a copied action list or syntax block goes stale when the tool changes, and `npm run validate:framework-tool-descriptions` rejects one in a bundled framework.

---

## Creating a Custom Framework

Use the built-in `>>create_framework` prompt to design a framework and prepare its create call:

```
prompt_engine(command: ">>create_framework", inputs: {
  "name": "My Framework",
  "concept": "A framework for systematic API design"
})
```

The prompt guides phase design and exposes current framework creation fields: gates, section
requirements, argument/template suggestions, processing and execution steps, tool guidance,
quality indicators, and optional judge settings. Its builder forwards supplied nested definitions
without a separate completeness score; `valid:true` means the draft is ready to submit, not that
the framework passed server validation. The server derives framework type and version.

Review the returned non-executing `draft.params`, then submit it through
`resource_manager(resource_type:"framework", action:"create", ...)` when creation is authorized.
Creation performs canonical validation; resolve refusals, inspect the write receipt and loaded
framework, and smoke-render with `^<framework_id> >>your_prompt`. There is no framework
`validate` action or creation preview. Existing authorization is sufficient; otherwise obtain
approval of the concrete draft.

Study `server/resources/frameworks/cageerf/` for examples of these capabilities. Select fields
that serve the framework's purpose rather than filling a universal five-tier rubric. See
[the script builder example](script-tools.md#real-world-example-framework-builder).

### File Structure

Each framework lives in its own directory under `server/resources/frameworks/`:

```
server/resources/frameworks/{id}/
├── framework.yaml    # Configuration, gates, guidance, tool overlays
├── phases.yaml         # Phase definitions, processing steps, assertions
└── judge-prompt.md     # Optional: judge evaluation prompt for %judge modifier
```

The system prompt guidance lives in `framework.yaml` as `systemPromptGuidance`, and that key is its only source. There is no separate system prompt file: a `system-prompt.md` left in a framework directory is not read, recorded in version history, or restored by a rollback.

Files are hot-reloaded — edit and save, the server picks up changes automatically.

### Phase Guards (Assertions)

Processing steps can include `section_header` + `guards` for deterministic output verification. After execution, the server checks the LLM's response against these rules — no LLM cost, instant feedback:

```yaml
processingSteps:
  - id: context_establishment
    name: Context Establishment
    order: 1
    required: true
    section_header: "## Context"
    guards:
      required: true
      forbidden_terms: ["TODO", "TBD", "placeholder"]
```

| Rule              | Type     | Description                        |
| ----------------- | -------- | ---------------------------------- |
| `required`        | boolean  | Section must exist in the response |
| `min_length`      | number   | Optional minimum character count   |
| `max_length`      | number   | Maximum character count            |
| `contains_any`    | string[] | Must include at least one term     |
| `contains_all`    | string[] | Must include all terms             |
| `matches_pattern` | string   | Regex the section must match       |
| `forbidden_terms` | string[] | Terms that must NOT appear         |

> [!NOTE]
> Bundled frameworks set no minimum. Set a minimum for one section in your own framework, or
> [attach a gate with a custom check](./phase-guards.md#choose-what-to-count) for selected prompts.

---

## Checking Status

```
system_control(action: "status")
```

Returns the active framework, available frameworks, and current injection settings.

```
system_control(action: "framework", operation: "list")
```

Lists all registered frameworks with their enabled status.

---

## See Also

- **[Injection Control](./injection-control.md)** — Frequency, targets, and modifiers for framework injection
- **[Phase Guards](./phase-guards.md)** — Deterministic structural validation of framework phases
- **[Gates Guide](./gates.md)** — Quality validation criteria (complements framework structure)
- **[Judge Mode](./judge-mode.md)** — Context-isolated evaluation using framework judge prompts
- **[Architecture Overview](../architecture/overview.md)** — How frameworks integrate with the pipeline
