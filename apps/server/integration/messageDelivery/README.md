# Message delivery failure harness

Runs two real, linked servers with a fake provider and made-up data, breaks them or the connection
between them at a chosen moment, and checks that every message was delivered exactly once or
reported as failed exactly once. A run of everything takes well over half an hour, so it is not part of the default tests.

From the repository root, on Linux:

```sh
node apps/server/integration/messageDelivery/run.ts --build <worktree path, commit or tag>
```

- `--only <regex>` runs matching scenarios. `--list` prints them all.
- `--repeat <n>` runs each scenario n times. Killing a server races against its own work, so some
  failures only show in some runs. Use at least 3 for groups 4 and 5 before calling a fix good.
- `--concurrency <n>` sets how many server pairs run at once (default 8, about 1 GB each).
- `--deadline <seconds>` is how long a message may stay without an outcome (default 420). A home server
  gives an older peer 5 minutes to say what became of a message, so less than that reports false
  failures.
- `--load` measures the home server's main thread instead. Compare builds only with runs made on
  the same machine while it was otherwise quiet. `--database small` makes a quick check of it.
- `--out <new folder>` receives `results.md`, `results.json` and the homes of failed scenarios.
- `--keep` also keeps the homes of scenarios that passed.

A commit or tag is checked out and installed as `.worktrees/delivery-build-<commit>`, and that
folder is used again later. The scenarios with an older server do the same for the released tags
they need. Other worktrees are never used unless `--build` names their path. Let the first run on a
commit finish installing before starting a second one.

Each run folder also has `servers.log` (process ID, start time, home and build of every server) and,
per scenario, `turns.jsonl` with the text of every turn a fake agent was given.

## What a result means

| Outcome                                                                   | Result                     |
| ------------------------------------------------------------------------- | -------------------------- |
| delivered once                                                            | pass                       |
| reported once: not delivered, one failure notice                          | pass                       |
| unconfirmed: one side is an older release, one notice, at most 1 delivery | unconfirmed                |
| an outcome below that the scenario lists under `knownLimits`              | known limit                |
| the one false notice of an older home described below                     | accepted old-version limit |
| duplicate delivery                                                        | FAIL                       |
| delivered and reported as failed                                          | FAIL                       |
| delivered and reported as unconfirmed, no older release                   | FAIL                       |
| reported more than once                                                   | FAIL                       |
| silent, still queued: no outcome before the deadline                      | FAIL                       |
| silent, lost: no outcome and no record of it                              | FAIL                       |

`accepted old-version limit` is exactly this: the home server runs a released version throughout, it
sent a direct instruction, the instruction arrived once, and the only notice is that home's own answer
"Could not reach the linked machine". A timeout, a second notice, a loss, a duplicate, or the same
notice from the build under test is a FAIL.

Every result records the machine's load and available memory. Repeat a failure on its own while the
machine is quiet before calling it a fault of the build.

`unconfirmed`, `accepted old-version limit` and `known limit` are listed apart and are not passes. `ERROR` means the scenario never
reached its fault, so it proves nothing.

A delivery is a turn the fake provider was asked to run with the message in it. A notice is a tool
error to the sending agent, an error in the sender's conversation, or a message telling it what
became of the request. A report and its entry in the conversation are one notice. Notices that only
say the message is still waiting, or that it arrived, are not counted.

The `4-home-killed`, `4-manager-machine-killed`, `9-home-shut-down` and `9-manager-machine-shut-down`
scenarios cut off the sending agent before it gets an answer. The last part of their name says what
it does after the restart: `nothing`, `repeat` the same words, send them `again` on purpose once it knows
the outcome, do so in other words (`reworded`), `repeat` after a `second-crash`, or `repeat` while the other machine is `unreachable`. A
repeat belongs to the first message: together they may arrive once. A deliberate `again` counts as
a message of its own. All of them restart the server once more at the end, and nothing new may happen.

The `10-stopped-before-answer` scenarios stop the linked machine once it has stored a message and before
it answers. The false notice of an older home is not accepted there: the machine under test must not
run a message that its home reports as not arrived.

Two known limits come from these cut-off sends. The same words said on purpose a third time while the
second is still waiting are answered as a duplicate and not sent. And a repeat while the other
machine is unreachable is answered with "may have arrived", followed by one notice that it did not.

Groups 11 to 15 look at the result the coordinator reads, which has to be one, and the real one:

- `11-half-answer` and `14-half-answer-at-home`: an agent has written half of its answer when its
  server goes away. The turn goes on (`resumed`) or its provider refuses to (`refused`). In the
  second case the result must not say that the agent finished.
- `12-answer-again`: the home server sent an answer to a linked worker's question twice, and it still
  waits behind the worker's interrupted turn. It must not count as run before that.
- `13-slow-start`: the last turn of a linked worker failed, and its next one takes long to start
  because its worktree is checked out again. It must not be reported as failed to start.
- `15-refused-in-shutdown`: the linked machine refuses a message while the sender's server shuts down.
  The sender is told once after the restart, also when it said the same words twice.

Groups 11 to 13 also run with an older release on either side. A fault that lies in the older
release still shows as a FAIL there.

The `idle-too-long` scenarios wait 16 minutes in real time, because an instruction is only outdated
after 15.

## Safety

The whole run lives in its own network and process namespace. Only loopback exists there, so no
provider or live server can be reached, and no outside process can be signalled. Every server gets a
new home inside the run folder and an environment built from scratch. A server does not start if
its home resolves anywhere else or already holds state.
