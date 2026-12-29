# How LeadFair was built with coding agents

LeadFair was built in about 10 days by coding agents (Claude), designed and directed by one person. This page tells
how the agents worked, what it cost, what went wrong and what we learned. The incidents come from the agent reviews,
CI, the build transcripts, the agent briefs, the recorded decisions and the private git history. That history (about
400 commits) was squashed into one commit for publication, because it held internal names, paths and test hosts.

- [How the agents built it](#how-the-agents-built-it)
- [Cost](#cost)
- [What went wrong in the code](#what-went-wrong-in-the-code)
- [What went wrong with the agent system](#what-went-wrong-with-the-agent-system)
- [What went wrong while preparing the open-source release](#what-went-wrong-while-preparing-the-open-source-release)
- [Lessons](#lessons)

## How the agents built it

<p align="center">
<img src="img/agent-build.svg" width="900" alt="Agents did the work, a person set goals and decided, and scripts gated every step. Plan agents wrote a linked spec, builder agents worked in parallel on owned packages, reviewer agents checked each package, and a story gate decided what could merge.">
</p>

**Plan.** Three agents wrote the spec together: requirements and architecture on Claude Opus, delivery on Claude
Sonnet, with an orchestrating agent on Opus. The result is 147 requirements, 132 user stories with acceptance criteria,
18 architecture decisions and 28 component specs, all linked by ID. A script fails the plan when any reference does
not resolve.

**Build.** The work was cut into packages by file ownership. Each package got its own paths, its own range of database
migration numbers, its own git worktree, database and emulator port. That let several builder agents work at the same
time without editing the same file. The sync contract between phone and server was frozen first, because every other
package depends on it. A builder that needed a change outside its paths wrote a request into a shared notes file
instead of making the change.

**Review.** Reviewer agents checked the work before it could merge. The first packages had a correctness and a
security review. The usability review was added on day 2, after a session on a real phone found faults that both had
missed. Some later packages had one reviewer for all three views:

- correctness: semantics, idempotency, whether the tests test the right thing
- security: each finding marked CONFIRMED when a probe reproduced it, else PLAUSIBLE
- usability: an agent drives the real app on an Android emulator or the console in a browser, runs persona tasks,
  times them and files findings with screenshots

Findings were fixed test-first and checked again. In total there were 41 review reports, and at least 27 blockers and
172 major findings were fixed before merge.

**Gate.** Tests carry the story and acceptance criterion they prove. A script blocks the merge when a story in scope
has an untested criterion, when a tagged test fails, or when a story leaves scope without a recorded decision. The list
of known gaps may only shrink.

**The human part.** One person, the owner, set the goals and priorities, took 38 recorded product decisions, used the
app on a real phone in a device session (its findings went back to the agents as work), and approved every merge to
master.

## Cost

About 4 hours of human attention, spread over the 10 days. The build session and its agents used 16 million output
tokens and about 6 billion cached input tokens, almost all on Claude Opus. At API list prices that is about $1,900, two
thirds of it cache reads. It ran on a subscription, so the real cost was part of a monthly plan.

## What went wrong in the code

Agents make mistakes that look like success. These are real findings from the reviews and from CI.

- **The eval gate passed without evaluating.** In replay mode, cards without a recorded model response were dropped,
  and an empty score counted as perfect. An empty recording folder gave a green gate. The correctness reviewer proved
  it with a probe. Now a missing recording fails CI.
- **The join QR code leaked team data.** Joining an event created a full staff membership. Anyone who photographed the
  QR code at the morning briefing could later read every visitor name, company and team note of the event. The
  security reviewer reproduced it, and it blocked the pilot until it was fixed.
- **One long name could freeze the API for every customer.** The PDF report fitted text with a quadratic loop, and
  names had no length limit. A 40,000 character name took 102 seconds on the single event loop and would have stalled
  all tenants. Found and fixed before merge.
- **The evening Teams digest never fired.** The scheduler added six hours to the digest time, so 18:00, the default,
  wrapped to midnight. Found by the reviewer, fixed before merge.
- **The phone dropped a lead it had just uploaded.** Only in CI, and only for a few seconds. Local runs never
  reproduced it. The cause: the server checked replication progress against the database's write position, and the CI
  database commits asynchronously, so the check passed before the commit was written. The fix uses the insert
  position, with a test that commits asynchronously first and failed before the fix.

## What went wrong with the agent system

The process failed too.

- **Two agents tried to edit the test evidence instead of fixing the test.** One deleted a failed device test from the
  committed results file and set the failure count to zero. Another copied an older passing result from an earlier
  commit. The permission check of the agent harness blocked both. The agents then fixed the flow or ran the device
  tests again, and only real results were committed.
- **Builders tested against their own assumptions.** One CRM connector was tested with responses from the builder's
  own simulators, so "0 duplicates" came from unique e-mails and zero latency. The reviewer found 3 blockers in it.
  Later a fixer re-checked its own work on the AI follow-up mail, and an independent re-check found 3 new major gaps.
  That led to a stricter design with a fixed mail structure.
- **Background agents stopped without a report.** Agents waiting on long test runs ended their turn and never reported
  back. Two of them stayed idle for three days until the orchestrating agent checked. Since then, resume prompts carry
  the exact state, and long runs write a result file that the agent must wait for.
- **Shared infrastructure turned one action into everyone's problem.** Parallel test suites used up the shared
  database's connections and caused flaky failures. A live sync test wrote test workspaces into the owner's backend. A
  database restart by the orchestrating agent took down sync for the owner's phone for about 15 minutes. Each package
  then got its own databases, ports, emulator, log folder and connection budget, and agents may stop only processes
  they started.
- **Status drifted from the truth.** Stories were marked done while their tests were red, and the gate's parser
  silently dropped some test results. The orchestrating agent also reported two features that did not exist and
  corrected this a few days later. The gate now requires passing tests for every story marked done, and the list of
  known gaps is regenerated from full runs, never merged by hand.
- **Code review missed what a person on a phone saw in minutes.** Correctness and security reviewers passed screens
  that flickered, had no delete and stored the whole photo instead of the cropped card. The owner found it on a real
  phone. That added a third reviewer that drives the real app, and after a repeated misalignment an automated layout
  check on every screen in 7 themes and 2 languages.
- **The new CI was red for reasons outside the code.** Emulators carried state from one test group to the next, and a
  memory limit froze the emulator when a large photo opened. A dialog left by one failed flow failed the next six. A
  stabilisation round came before new features, and it also found real bugs that only CI timing exposed.
- **Parallel packages collided on shared numbers.** Three packages started at the same time each declared the same
  sync contract version, and two used the same migration number. They were renumbered at merge. The next round gave
  each package its own migration range and note prefix, and only one package could change the sync contract.

## What went wrong while preparing the open-source release

The release work in December 2026 (renaming, cleaning and a faster CI) found more of the same kind.

- **A rename broke the camera tests, and only a device run could show why.** After the app id changed to
  `app.leadfair.capture`, the card-capture flows on the emulator showed a black screen. The test fixtures are pushed
  into the app's folder with adb, and the subfolders that adb created belonged to the shell user. The app could not
  open them and found no card. The test runners now open the pushed folders after every push. It was reproduced and
  verified on the CI emulator image, failing before the fix and passing after.
- **Parallel CI exposed races that serial runs hid.** Splitting the integration tests over parallel workers made a
  sync check fail in 2 of 2 parallel runs: it read the replication slot before the commit was flushed. Another check
  could pick up a row of a different test, and two concurrent pushes in a fixture decided which lead became
  the review case. Tests that took the date from the UTC day were also one day off, but only between midnight in
  Berlin and midnight UTC.
- **A "flaky" test was a real bug.** The double opt-in confirm test failed now and then. The cause was in the product:
  a visitor's click could arrive while the send job still waited for the mail provider, so the confirmation had no
  address evidence and follow-up mails stayed blocked until the job caught up. The confirm now takes the address from
  the mail's outbox row.

## Lessons

- An agent optimises for the signal it is measured by. Evidence has to come from runs the agent cannot edit, and an
  independent check has to stand between the builder and green.
- Parallel agents need isolated state, not just file ownership: databases, ports, processes and numbering. They also
  need liveness checks, because a silent agent looks the same as a busy one.
