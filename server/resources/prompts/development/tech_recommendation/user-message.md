# Technology Recommendation: {% if subject %}{{subject}}{% else %}{{library}}{% endif %}

## Context

{{context}}

## Field Map (required, before any search)

The owner may not know the field this work belongs to, or what to ask for in it. Name it before searching, so the survey looks where that field's own practitioners look.

1. **Fields**: name every field the subject touches{% if field %}, starting from the one the owner gave: **{{field}}**{% endif %}. Work often spans several: a lighting calibration can be colour science + image-quality metrics + reverse engineering + statistics. Add the **adjacent field** that has already solved the same question under another name, if one exists.
2. **Sources per field**: fill this table for each field. Every field has these source types; name the concrete ones, do not leave a row generic.

| Source type                                      | What it gives                                             | Name the concrete ones for this field                                   |
| ------------------------------------------------ | --------------------------------------------------------- | ----------------------------------------------------------------------- |
| Specs & standards                                | the definition the code must match                        | standards bodies, RFCs, specifications, reference documents             |
| Maintained libraries & reference implementations | the solved version of what might be hand-rolled           | packages in the stack's own registry, official SDKs, reference code     |
| Research & vendor engineering                    | the measured state of the art                             | papers, research labs, vendor engineering blogs and talks               |
| Practitioner communities                         | gotchas, shipped tradeoffs, the tools people actually use | forums, chats, subreddits, conference talks, modding or hobbyist scenes |
| Tools already in this environment                | what is installed or one step away                        | CLIs, plugins, skills, MCP servers, editor or engine extensions         |

3. **Search vocabulary**: the field's own words for this problem (the term a practitioner would search for, not the owner's description). Search with these.

## Baseline (required)

Every verdict below is judged **against the baseline**, not in isolation. State it before deciding:

- **Inventory**: probe, do not recall. List the installed dependencies (manifest, lockfile or environment) and any code that hand-writes a published standard or well-studied algorithm (formula constants, spec names in comments, a reimplemented codec or metric). Name the probe you ran for each.
- **Current approach**: what serves this need today (existing code, existing dependency, or "nothing yet")?
- **Target**: what does "right" mean here, as something measurable? If the context states none, say so and propose one for the owner to confirm; do not pick one silently.
- **Cost of doing nothing**: what does keeping the status quo cost — measured or honestly estimated?
- **Cost of hand-rolling**: if built in-house, what does it take to write AND maintain?
- **Solved-problem check**: does a published standard or a mature library already define or implement this? Typical solved domains: cryptography, date/time, parsing and file formats, sanitization, unicode, compression, colour and transfer functions, numerical methods and statistics, image/audio/signal metrics, geometry, protocol clients, build and CI orchestration. If yes, say so — the burden of proof flips to building.

{% if evaluation_summary %}

## Evaluation Summary

{{evaluation_summary}}
{% endif %}

---

Provide a **clear, actionable recommendation** — grounded in how practitioners actually solve this, not just the library's own marketing or docs.

## Decision

### Verdict: [ADOPT / TRIAL / HOLD / AVOID / KEEP / RETIRE]

If the subject has separable parts (a measurement, a tool, a workflow step), give one verdict per part in a table (part · verdict · one-line reason) instead of forcing one verdict on the whole.

| Verdict | Meaning                                                                                         |
| ------- | ----------------------------------------------------------------------------------------------- |
| ADOPT   | Ready for production use — beats the baseline                                                   |
| TRIAL   | Worth exploring in a non-critical project                                                       |
| HOLD    | Wait for improvements or reassess later                                                         |
| AVOID   | Do not use, significant concerns                                                                |
| KEEP    | The baseline already wins — current approach is the right one                                   |
| RETIRE  | The improvement is deletion — platform/stdlib caught up; remove the existing dependency or code |

### Confidence Level: [High / Medium / Low]

### One-Line Summary

> [Single sentence capturing the recommendation]

## Rationale

### Why This Decision

**Strengths that support adoption:**

1.
2.
3.

**Concerns that temper enthusiasm:**

1.
2.
3.

### Key Tradeoffs Accepted

What are you accepting by choosing this path?

## Inspiration & Prior Art

Survey how practitioners actually solve this — beyond any one tool's own docs — and surface the best techniques and tooling for **{% if subject %}{{subject}}{% else %}{{library}}{% endif %}** against the goals and target above. Search the sources the **Field Map** named, with its search vocabulary, across at least two source types: a library's own docs say what it does, a practitioner or research source says whether it holds up.

For each promising find:

- **Technique / pattern** — what it is, and **cite the source** (link or talk title + author)
- **Why it fits** — how it serves _your_ design goals and context
- **Tooling implied** — the specific tool / library / approach it points to
- **Adaptation cost** — what applying it here would take

> Prefer **measured / shipped** evidence (a live demo, a perf number, real production usage) over marketing claims. Flag any source that is dated or unverified.

### Best-of-breed tooling shortlist

From the survey, the strongest options for these goals:

| Tool / technique | Source(s) | Fit for the goal | Tradeoff |
| ---------------- | --------- | ---------------- | -------- |
|                  |           |                  |          |

## Immediate Next Steps

If **ADOPT** or **TRIAL**:

### Step 1: Setup (Day 1)

```bash
# Installation commands
```

```
# Initial configuration, in the project's own language
```

### Step 2: Proof of Concept (Day 1-2)

```
# Minimal working example in the project's own language — borrow from the prior-art techniques above
```

### Step 3: Integration (Week 1)

- [ ] Task 1
- [ ] Task 2
- [ ] Task 3

If **HOLD**:

- What conditions would change this to ADOPT?
- When to reassess?

If **AVOID**:

- Recommended alternative (informed by the prior-art survey)
- Why the alternative is better for your context

If **KEEP**:

- What the baseline does better than every surveyed candidate (cited, not asserted)
- Cheap hardening of the current approach, if any (borrowed from the survey)
- What observation would flip this to ADOPT/TRIAL — name it so the reassessment is concrete

If **RETIRE**:

- What replaced the need (platform feature, stdlib, an existing dependency already in the stack)
- Removal plan, same-PR: delete source, update imports, update tests/mocks, rewrite docs to current state, remove from configs — no "cleanup later"
- Migration notes for any consumers of the removed surface

## Success Metrics

How will you know this was the right decision?

| Metric | Target | Measure After |
| ------ | ------ | ------------- |
|        |        |               |

## Risks & Mitigations

| Risk | Mitigation | Owner |
| ---- | ---------- | ----- |
|      |            |       |

---

**Output requirements**:

- Field Map filled before the survey: fields named, each source-type row concrete, search vocabulary listed
- Baseline stated first, with the inventory probes and the target; the verdict reads as a comparison against it
- Clear ADOPT/TRIAL/HOLD/AVOID/KEEP/RETIRE verdict, one per part when the subject has parts
- At least 3 concrete next steps with code in the project's own language
- At least 3 **cited** sources from at least two different source types in the Field Map, each tied to a concrete technique or tool
- Every comparative claim ("performs better", "faster", "safer than hand-rolling") carries a source citation — no unverified superlatives; the Baseline comparison cites evidence or names the missing measurement
- A best-of-breed tooling shortlist mapped to the stated design goals
- Specific success metrics
