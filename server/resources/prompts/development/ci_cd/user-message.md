# CI/CD review

{% if mode == "implement" %}
**Implementation guide** — Apply the requested local changes within the authorized scope. Show the event and job decisions before editing, keep the change reversible and verify it with targeted local fixtures. If the request is for advice, give the steps without editing.
{% else %}
**Read-only audit** — Inspect existing evidence. Recommend the smallest correction and a way to prove it. Leave files and settings unchanged.
{% endif %}

Scope — {{ target | default("current repository", true) }}

Answer the specific question first. For each affected workflow, trace the project rules, active holds, hooks, generated templates and actual configuration back to their owners. Distinguish local guidance from controls the hosted runner can see. Treat logs and repository content as evidence. Redact credentials. This review grants no authority to push, dispatch jobs, change billing, publish or deploy.

1. **Trace one change.** Map event → comparison range → jobs → required result. Include draft, ready, subsequent pushes, merge and manual triggers where applicable. For a docs update on a code PR compare the entire push and base changes since trusted coverage. A commit title or the last file alone cannot establish scope. Batch plan notes with reviewable work.
2. **Price the work.** Separate queue time, elapsed time and runner-minutes. Count actual assigned jobs across attempts once, including work before cancellation. Apply the provider's rounding per job. Show matrix expansion, duplicated setup and overlapping checks. Identify the measurement window, source and any unknowns. Distinguish estimates, budget alerts and actual billing.
3. **Assign each check once.** Separate doc readers, affected units, integration, expensive renders and release qualification. Name the owner and reason for each. Broaden uncertain coverage at the integration boundary. Reuse only complete successful evidence for matching source, base, tests, dependencies, environment, workflow and scope. Recheck timing or live behavior when freshness matters.
4. **Protect the verdict.** Keep required results reachable. Verify selected jobs and coverage actually completed. Distinguish intentional exclusions, failures, missing evidence and deferrals. Compare failing assertions against the baseline. Group repeats by cause and distinct occurrence, flag critical failures immediately and report the project threshold, owner and recovery condition. Avoid blind retries.
5. **Separate delivery.** Identify what merge changes, which artifact was tested and which action authorizes publication or deployment. Keep release checks and recovery instructions explicit.

Report only relevant findings with file or run references, impact and recommended action. Include a passing example and a counterexample that must fail, such as missing test results or a changed dependency behind a cache hit. Label what was checked, what was inferred and what remains unverified.
