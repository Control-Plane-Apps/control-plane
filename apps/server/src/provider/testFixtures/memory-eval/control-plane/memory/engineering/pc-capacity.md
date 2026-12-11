---
id: cp-eng-pc-capacity
type: decision
scope: global
title: PC capacity
description: up to 6 agents and 10 worktrees on NickPC across all Projects
status: current
supersedes: [cp-eng-pc-capacity-2]
valid_from: 2026-12-02
keywords: [nickpc, pc, agents, worktrees, capacity, tests]
---

Up to 6 agents at once and 10 worktrees on NickPC across all Projects. Only heavy work is limited to one at a time (`flock ~/heavy-check.lock <command>`), at most 2 test workers.
