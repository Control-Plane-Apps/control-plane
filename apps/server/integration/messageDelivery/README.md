# Message delivery failure harness

Runs two real, linked servers with a fake provider and made-up data, breaks them or the connection
between them at a chosen moment, and checks that every message was delivered exactly once or
reported as failed exactly once. A run of everything takes well over half an hour, so it is not part of the default tests.

From the repository root, on Linux:

```sh
node apps/server/integration/messageDelivery/run.ts --build <worktree path, commit or tag>
```

- `--only <regex>` runs matching scenarios. `--list` prints them instead of running them.
- `--all` adds the scenarios of group 22 with an older release that are left out by default.
- `--repeat <n>` runs each scenario n times. Killing a server races against its own work, so some
  failures only show in some runs. Use at least 3 for groups 4 and 5 before calling a fix good.
- `--concurrency <n>` sets how many server pairs run at once (default 8, about 1 GB each).
- `--deadline <seconds>` is how long a message may stay without an outcome (default 420). A home server
  gives an older peer 5 minutes to say what became of a message, so less than that reports false
  failures.
- `--dead-machine-limit <seconds>` is how soon a sender has to hear that the other machine is gone
  (default 60). Only the `dead-machine` scenarios of group 22 use it.
- `--load` measures the home server's main thread instead. Compare builds only with runs made on
  the same machine while it was otherwise quiet. `--database small` makes a quick check of it.
- `--out <new folder>` receives `results.md`, `results.json` and the homes of failed scenarios.
- `--keep` also keeps the homes of scenarios that passed.
- `--record <file>` appends one JSON line for each finished case and skips the cases that the file
  already has. So the same command, with a new `--out`, continues an interrupted run. A case that was
  cut off runs again. A line only counts for the same build commit, harness commit and time limits, and
  nothing is recorded while the harness or a build has uncommitted changes. An earlier FAIL or ERROR
  is not run again, but listed and counted in the totals and the exit code.
- `--done <file>` skips the cases of another record file, for example from a second machine. It can be
  given more than once. Two runs at the same time need different `--only` patterns.
- `--order <regex>` runs matching scenarios first. Given more than once, in that order.
- `--stop-file <file>` starts no new case once that file exists. Running ones finish. A FAIL or ERROR
  creates it, except for an ERROR because of a time limit, or a notice that came but took too long.
  The exit code is 3 if cases are left and none failed.

A commit or tag is checked out and installed as `.worktrees/delivery-build-<commit>`, and that
folder is used again later. The scenarios with an older server do the same for the releases they
need, which `RELEASES` in `scenarios.ts` lists by commit. Other worktrees are never used unless `--build` names their path. Let the first run on a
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
| an answer the build gives on purpose, described below                     | documented behaviour       |
| the one false notice of an older home described below                     | accepted old-version limit |
| duplicate delivery                                                        | FAIL                       |
| delivered and reported as failed                                          | FAIL                       |
| delivered and reported as unconfirmed, no older release                   | FAIL                       |
| reported more than once                                                   | FAIL                       |
| silent, still queued: no outcome before the deadline                      | FAIL                       |
| silent, lost: no outcome and no record of it                              | FAIL                       |

`accepted old-version limit` is exactly this: the home server runs a released version throughout, it
sent a direct instruction or the group 10 message described below, that arrived once, and the only notice is that home's own answer
"Could not reach the linked machine" or "The linked machine did not answer in time". A second notice,
a loss, a duplicate, or the same notice from the build under test is a FAIL.

Every result records the machine's load and available memory. Repeat a failure on its own while the
machine is quiet before calling it a fault of the build.

`unconfirmed`, `documented behaviour`, `accepted old-version limit` and `known limit` are listed apart and are not passes. `ERROR` means the scenario never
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
it answers. The false notice of an older home is accepted there in one place only: a `manager-message`
when the machine was `killed`. Such a home stores that message first, tells its sender that it could
not reach the machine, and then sends it again under the same ID. In every other case the machine
under test must not run a message that its home reports as not arrived. With an older machine (`peer-`) the home under
test has to find out what became of the message.

`documented behaviour` is exactly two answers to these cut-off sends. The same words said on purpose a third time while the
second is still waiting are answered as a duplicate and not sent. And a linked manager's repeat
while its home is unreachable is answered with "may have arrived", followed by one notice that it did not.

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

- `16-half-answer-ended`: like `11-half-answer`, but nothing goes on with the turn, because the user
  switched that off or because the server dies again while it resumes it. The one result has to say
  that a restart cut the agent off.

Groups 17 to 21 look at links in trouble and at older releases:

- `17-flapping-link`: the link drops for 20 seconds every minute while a linked worker starts. A
  worker that starts after four minutes must not be reported as failed to start. One that really
  fails has to be reported once, after about ten minutes at most, also when its machine is an older
  release that forgot the message and recorded nothing.
- `18-twice-in-shutdown`: the same words twice in one turn while the server shuts down, and the
  first request or its answer is lost.
- `19-home-out-of-reach`: a linked manager or worker cannot reach its home while its own machine
  shuts down, before (`asking`) or after (`sending`) the home has said who the recipient is.
- `20-between-agents`: a worker writes to a worker on the other machine and the answer is lost. The
  false notice of an older home is not accepted here, since this is no instruction.
- `21-back-to-0.0.150`: one server goes back to that release and then to the build again, while the
  home holds a message, a start has been accepted but not begun, and a result is unread.
  `unconfirmed` is the right outcome for the start on the linked machine: its sender is told once that it is
  unknown whether the message was sent. With `named-model` the agents were created with a named
  model, and an older home believes a failed start of those only with a mark of its own.
  `keep-watching` leaves both servers up for 6.5 more minutes, in which nothing more may happen.
  `coordinator-moved` puts an old thread with the coordinator's ID on the linked machine. It does not
  move the Project, so it lacks the mark that a real move leaves there. In `from-same-machine` one
  linked agent writes to another one on its own machine.

Group 22 sends the same messages over a slow link to a machine whose Project has 600 threads. A home
reads that list before it sends anything: about 900 KB, or 55 to 60 KB compressed. Its names are
`22-slow-link/<pair>/<speed>/<fault>/<send>`, and `no-fault` has the connection before the send:

- `rtt-750ms` and `rtt-1500ms` are the round trip. The kernel (`tc netem`) delays every packet to and
  from the address of this pair's links by half of it, inside the run's own network namespace and
  never on a real interface. So opening a connection costs a round trip, and a large answer several.
- `new-connection`: the machines have none open when the message is sent. `open-connection`: the
  sending agent has just read another agent over the same link. That happens at 750 ms, also for
  `rtt-1500ms`, and the send only counts if it really used that connection. The other faults, `busy`
  and `result` always start without one.

The message goes to a worker that is `idle`, `busy` or `settled`, is the `first-start` of a new one,
or is a `manager-follow-up` from a linked manager to its own worker, which crosses the link to the
home and back. There the killed receiver is the home. `result` is the worker's answer on its way to
the coordinator, who has to read the real one exactly once: a report that it is missing is a FAIL.
The agents get ready on a fast link, which slows down ten seconds before the send. Nothing is a known
limit in this group, also not after a crash. In `no-fault` nothing is broken, so only one delivery
without a failure notice is a pass, also with an older release on either side. The other faults
follow the usual rule.
`results.json` has the first requests after each send and the size of the list.

`link-down-60s` loses the message and then breaks every request in both directions for a minute. For
`dead-machine` the machine is gone for good just before the send, and its address does not refuse
connections but never opens them. The sender has to hear once, within `--dead-machine-limit`, that
the message failed. "It may have arrived" is a FAIL there, because it never left.

With an older release on one side only `no-fault` runs, without `manager-follow-up`. `--all` adds the
rest, which takes hours. A `result` has no `dead-machine` scenario.

The `idle-too-long` scenarios wait 16 minutes in real time, because an instruction is only outdated
after 15. `17-flapping-link` takes between 5 and 13, and `dead-machine` 9, since it watches for a second
notice until the deadline.

To leave out every pair with an older release: `--only '^(?!.*0\.0\.1)(?!.*idle-too-long)'`.

## Safety

The whole run lives in its own network and process namespace. Only loopback exists there, so no
provider or live server can be reached, and no outside process can be signalled. Every server gets a
new home inside the run folder and an environment built from scratch. A server does not start if
its home resolves anywhere else or already holds state.
