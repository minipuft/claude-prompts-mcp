---
title: "resource write location: implementation notes"
date: 2026-12-02
status: backlog
tags: []
---

# Resource write location: implementation notes

## Rulings

| Id  | Date       | Ruling                                                                                                                                                                                                                                                                |
| --- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | 2026-12-02 | Planner: this plan is the per-call half of R3j (`plans/resource-locations-and-gate-examples-2026-11-05-implementation-notes.md`). The config key `paths.writeTarget` stays the default a call's `location` overrides; the project folder's precedence is not changed. |
| R2  | 2026-12-02 | Planner: no row edits `server/src/runtime/paths.ts`. The location list is read through a new member of `ResourcePathSource`; another session holds an uncommitted edit of that file on `main`.                                                                        |

## Findings

| Date       | Finding                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-02 | Sighting: from a project with `.claude-prompts/`, `resource_manager update design_muse` copied the bundled prompt into the project folder (version 0 to 2) and reported the fork after the write. |
| 2026-12-02 | The three file writers already take a `root` option, used only by a rebuilt rollback; the category writer has none. Twelve receipt and `saved:` readers re-read the default write location.       |
| 2026-12-02 | A marketplace install is a git clone with `src/`, so a source checkout cannot be told from an install by its files.                                                                               |
| 2026-12-02 | A version row carries no location; two locations' edits of one id share one sequence inside a workspace.                                                                                          |

## Handoffs
