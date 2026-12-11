---
id: ht-eng-worktree-cleanup
type: decision
scope: projects/hometrace/engineering
title: Worktree cleanup when settling
status: current
supersedes: ht-eng-never-delete-worktree
valid_from: 2026-12-02
keywords: [worktree, settle, cleanup, disk, storage]
---

Every time an agent is settled, remove its worktree too, once it's clean and its commits are merged or pushed: `git worktree remove <path>`, never --force or rm -rf, never delete branches.
