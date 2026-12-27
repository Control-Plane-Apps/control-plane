# Message delivery failure harness

Runs two real, linked servers with a fake provider and made-up data, breaks them or the connection
between them at a chosen moment, and checks that every message was delivered exactly once or
reported as failed exactly once. It takes 15 to 20 minutes, so it is not part of the default tests.

From the repository root, on Linux:

```sh
node apps/server/integration/messageDelivery/run.ts --build <worktree path, commit or tag>
```

- `--only <regex>` runs matching scenarios. `--list` prints them all.
- `--repeat <n>` runs each scenario n times. Killing a server races against its own work, so some
  failures only show in some runs. Use at least 3 for groups 4 and 5 before calling a fix good.
- `--concurrency <n>` sets how many server pairs run at once (default 8, about 1 GB each).
- `--deadline <seconds>` is how long a message may stay without an outcome (default 120).
- `--load` measures the home server's main thread instead. Compare builds only with runs made on
  the same machine while it was otherwise quiet. `--database small` makes a quick check of it.
- `--out <new folder>` receives `results.md`, `results.json` and the homes of failed scenarios.
- `--keep` also keeps the homes of scenarios that passed.

A commit or tag is checked out and installed under `.worktrees/`. The mixed-version scenarios do the
same for tags `0.0.143` and `0.0.146`. An existing clean, detached worktree is reused.

## What a result means

| Outcome                                                | Result |
| ------------------------------------------------------ | ------ |
| delivered once                                         | pass   |
| reported once: not delivered, one failure notice       | pass   |
| unconfirmed (old peer): one notice, at most 1 delivery | pass   |
| duplicate delivery                                     | FAIL   |
| delivered and reported as failed                       | FAIL   |
| delivered and reported as unconfirmed, no old peer     | FAIL   |
| reported more than once                                | FAIL   |
| silent, still queued: no outcome before the deadline   | FAIL   |
| silent, lost: no outcome and no record of it           | FAIL   |

A delivery is a turn the fake provider was asked to run with the message in it. A notice is a tool
error to the sending agent, an error in the sender's conversation, or a message telling it that the
request failed. Notices that only say the message is still waiting are shown but not counted.
`ERROR` means the scenario never reached its fault, so it proves nothing.

## Safety

The whole run lives in its own network and process namespace. Only loopback exists there, so no
provider or live server can be reached, and no outside process can be signalled. Every server gets a
new home inside the run folder and an environment built from scratch. A server does not start if
its home resolves anywhere else or already holds state.
