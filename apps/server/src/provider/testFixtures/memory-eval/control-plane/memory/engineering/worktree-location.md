---
id: cp-eng-worktree-location
type: preference
scope: projects/control-plane/engineering
title: Worktree location
description: every git worktree goes in <repo>/.worktrees/<name>
status: current
supersedes: [cp-eng-sibling-worktrees]
valid_from: 2026-12-01
keywords: [worktree, git, branch]
source: Nick, 2026-12-01
---

Every git worktree goes in `<repo>/.worktrees/<name>` (for example `git -C ~/Code/control-plane worktree add .worktrees/<name> -b <branch> origin/main`), never as a sibling folder at the top of `~/Code`. `.worktrees/` must be in the repo's `.git/info/exclude`. Leave `~/.t3/worktrees` alone.
