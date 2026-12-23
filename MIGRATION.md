# Moving decomp-service onto the redesigned platform

This is the checklist for the one change that moves decomp-service's workflows from this package's current platform
(`src/`, on `effect/workflow`, records in `decomp.db`) to the redesigned one (`next/`, a Convex component).

- **What's below:** every workflow and step decomp-service runs today, and where each one goes. "Where" means three
  things: which package, which step kind (code, agent, sub-workflow, or a check that marks a task done), and which
  interface the organization implements for it.
- **Where the inventory comes from:** decomp-service's code at 2026-11-28 (`packages/aoe2-in-browser/decomp-service/src`,
  shortened to `DS` below, with `WF` = `DS/workflows`).
- **Earlier design:** decomp-service's own migration plan is `WF/PLAN-workflows-to-jive.md`. Its 2026-11-19 design (one
  Decompile workflow, workflows all the way down) is the target this list assumes, with one change since: Alex decided
  that blocked is no longer a platform concept (`DESIGN.md`). A task that stops for a reason ends in an end state its
  workflow names for that reason, and a step or a change event that consumes that end state takes it up again.
- **Names:** the package and interface names below are the defaults in effect (the coordinator, 2026-11-28). A name
  changes only by a decision that renames it everywhere.

A line is done when its workflow runs on the new platform in `open-empires-organization` with its step bodies ported.
After that, decomp-service no longer runs it.

## How the new platform is laid out

| Layer | Package | What it holds |
|---|---|---|
| Platform | `@jive-sh/workflow-platform` (`next/`, version 1.0.0) | The engine as a Convex component: tasks, flows, queues on lines, budgets, end states, events (task, change, timer, request), sub-workflow steps (`each` and `collect`), step stats. Also the worker loop, and the interfaces steps use (`AgentRunner`, `FileStore`, `ProgramBuild`). |
| Workflow | `@open-empires/agentic-workflow-<name>`, one package per workflow, built with `jive-abstract-agentic-workflow` | A BPMN diagram plus its step code. Example: `@open-empires/agentic-workflow-match-a-function`. |
| Workforce | `@open-empires/agentic-workforce-decomp` | The Convex component installing every decomp workflow. |
| Organization | `open-empires-organization` | The Convex app installing the workforce, its workers, and the implementations of every interface. |

**The interfaces.**
- **Built:** `AgentRunner` (`ClaudeAgentRunner`, the same Agent SDK call decomp-service makes), `FileStore` (a
  directory store) and `ProgramBuild` (`DecompProgramBuild`, over decomp-service's Wasm module).
- **Built in the platform (2026-11-28):** `Tasks`, a step's view of other tasks. `find({ workflow?, where, at?,
  limit })` returns tasks whatever their state, with their fields, notes, files and place, and a step writes to them
  through its outcome's `others` in the same transaction as its own result. A task in a step at that moment is skipped
  and listed on the run. A field written so starts that task's change events, as any other change does.
- **Access (2026-11-28):** each code and agent step declares `access`: the services it uses (the platform's or the
  organization's), and the workflows of the same workforce whose tasks it may read and write. Nothing declared grants
  nothing. A step's `run` may require only what it declares, so using anything else fails to compile. The worker gives
  a run only those services and refuses to start without one a step lists. Convex refuses reads and writes outside a
  step's access. The registered graph keeps each step's access.
- **Not built yet:** the rest, under the names the tables give them.

## What the platform still lacks, needed by several workflows

Each workflow line below cites these by number.

| # | Missing | What needs it today | Shape |
|---|---|---|---|
| P1 | **A reason a task stops, and taking it up again when the reason lapses.** Decomp-service blocks tasks with a reason; the new platform has no blocked status or place. | Decompile, Learn from blocked, Discovery's holds, every Pick that stops a task | **Built (2026-11-28):** an end state per reason (`"waits for a name"`). Then either a step that consumes that end state, as a queue (a line out of the end state), or a change event with `resumes: "<end state>"`, which moves the task's flow waiting there back onto its line when the watched field changes. |
| P2 | **Manual reorder**: move these tasks to the front | Composition proof's send-back, the proven functions going first | **Built (2026-11-28):** the workforce's `moveToFront({ workflow, tasks, note })` puts the given tasks at the front of the queues they wait in, in the order given, ahead of any moved before, with `note` kept on each as why. A task waiting out a retry delay is taken now. It returns `{ moved, notWaiting }`: a task in a step, ended, or not of that workflow is named, not moved. |
| P3 | **Requeue with new input**: send a task back to a workflow's first line with a note | Discovery's corrections, stale proofs, Byte check refusals, Judge claim | **Built (2026-11-28):** `requeueTask({ workflow, task, event, fields?, note })` moves a task stopped at an end state onto a task or request event's line, with the fields changed first and `note` kept as a task note. A task still on a line keeps its place and gets both; a task in a step now is refused. |
| P4 | **Task notes**: a task's history of notes that agents read (`notesForAgent`) | Decompile, Learn from blocked, every agent step's input | **Built (2026-11-28):** every step is given `notes`, everything said about its task oldest first: its runs' notes, the reasons calls sent it back, and the notes on the tasks above it whose sub-workflow steps made it. An agent step puts them in its prompt, as decomp's `withTaskNotes` does. |
| P5 | **Timers that run only when their inputs changed** (`runIfInputsChanged`) | Discovery, Composition proof, Byte coverage, the conversion workflows, Build and link, Windows calls, Browser run, Compiler host | **Built (2026-11-28):** `step.inputsChanged({ read, settledBy })`, put first in a timer's workflow. `read` fingerprints the inputs in the organization's code. The step ends "changed" or "unchanged" against the fingerprint of the last turn that settled one, meaning its task ended in one of `settledBy`, the workflow's success end states. That matches decomp's `runIfInputsChanged`, which compares with its last successful run. A turn that saw a change and then failed settles nothing, so the next tick sees the change again. Every tick still makes a task, which ends "unchanged" quickly (P12 prunes them). |
| P6 | **Declared item lists**: a workflow's `items` or `pending` list kept in sync as tasks (Declared work) | Decompile (every function), Fix conflicts, Browser replacements, Fix compile and link failures, Judge differences, Learn from blocked | **Built (2026-11-28):** a `list` event (`key`, a string field naming the item; `leftAs`, an end state) and `step.syncList({ list, read })`, put in a workflow a timer starts. `read` returns every item on the list now, as task fields. The sync makes a task for each item without one, on the list event's line. A task whose item left the list before it ended ends in `leftAs`, with a note saying so. If its item is listed again, it goes back on the line. A task that ended any other way stays as it ended. A task in a step at the time is left to that step, and a later sync ends it. The sync run's note counts what changed. Both kinds of the old platform's list (`items` and `pending`) map onto this one, except that a done task listed again stays done. One sync reads every task of its list in one mutation, which Convex limits to a few thousand tasks. |
| P7 | **A machine-wide CPU limit** (slots shared by every process, paused and resumed) | Nothing | **Dropped (2026-11-28).** Alex: "we can drop this whole cpu limit thing from the platform". Each worker bounds the load it puts on its machine: it takes at most the number of tasks at once that whoever runs it on that machine sets. The per-workflow `cpu` budget stays. |
| P8 | **Agent runs with tools**: working steps (Read, Edit, Write, Grep, Glob, Bash; `git` refused; 50 turns; working folder the repo) and the reading review (read-only, 80 turns). Also tool-output limits, write scopes (`mayWrite`), cached input, and waiting out the account limit. | Fix build, Fix check, Fix browser stop, Provide Windows call, Design review | **Built (2026-11-28):** `AgentRunInput.tools` is `none` (the default: one turn, no tools), `reading` (`folder`, `maxTurns`; Read, Grep, Glob) or `working` (`folder`, `maxTurns`, `mayWrite` globs; the reading tools plus Edit, Write and Bash, with `git` refused). `AgentRunInput.cached` is sent after the instructions, so the provider caches it. `AgentRunResult.stoppedAtTurnLimit` says a run used all its turns, with its spend kept. `ClaudeAgentRunner` sets decomp's tool-output limits and refuses an edit or write outside `mayWrite`. As in decomp-service, commands a working run starts are not checked. At the account's limit, it waits `limitWait` (5 minutes) and calls again. decomp-service waits for the reset its usage reading names; that waits on `AccountUsage`. |
| P9 | **Cross-workflow claims and locks**: a function claimed for 2 hours, the check-suite edit lock, the runtime lock | Decompile's Pick, Browser replacements' check fixes, Provide Windows call's Apply | **Built (2026-11-28):** `inProgress: { limit, per? }` on a workflow. At most `limit` of its tasks may be past their arrival line and not yet ended, counted per value of the field `per` when given. A budget of 1 was not enough: it counts running steps, so a lock spanning two steps (edit, then check) could hold one task in each. The check-suite and runtime locks are each a workflow with `{ limit: 1 }`, holding the locked work's steps. A claim on a function is a workflow with `{ limit: 1, per: "function" }` that every workflow touching a function goes through as a sub-workflow step. A task waiting on a held value doesn't block others behind it: a step looks up to 50 tasks deep for one it may start. A lease, not two hours, bounds how long a stopped worker holds a claim. Rewrite search's release of the claim while it runs becomes a separate step outside the lock workflow. |
| P10 | **Steps that edit the service's code and wait for it to reload** ("Go live", "Rebuild", "Undo") | Fix build, Fix browser stop, Judge differences' check fixes, Provide Windows call | **Not an engine feature (2026-11-28).** Alex: "what's special about steps that edit the service's own code? everything is a repo and it has deploy code?" A step that changes code works in a checkout of that code's repo and commits the change, and the repo's own Jive pipeline checks and deploys it. The step ends in an end state such as "submitted". The task resumes on the deploy's result through a request or change event with `resumes`, and ends "deployed" or "checks failed". Undo is a revert commit through the same path. It needs only the `RepoCheckout` interface. |
| P11 | **Retries of a failed timer turn**: 3 tries, 60 seconds apart | Every timer-started workflow | **Built (2026-11-28):** a code or agent step's `retries: { limit, delayMs, giveUp }`. A failed run goes back to the front of its queue, and no worker takes it until `delayMs` has passed. After `limit` failures in a row the task leaves through `giveUp`, one of the step's end states, with why as a task note. |
| P12 | **Retention**: step records kept 7 days | The platform's own Retention workflow | **Built (2026-11-28):** `retention: { days?, keepAtLeastRuns? }` on a workflow and on a step, which overrides it, defaulting to 7 days and 10,000 runs as Alex set. Once a day after registration, each workflow runs a pass, an action paging through its records. A run of a task that has ended goes once it ended longer ago than its step keeps, unless it is among the step's newest kept. Its note stays on its task. A turn task (one a timer made) goes the same way, with its flows, runs and notes, keeping the newest at each end state. An item's task never goes. Each workflow keeps its last pass's counts, and the workforce's `prune({ now? })` runs a pass on demand. Every step keeps at least its newest run, so an inputs gate always has its settled fingerprint. A run of a task still in progress is never deleted, however old: its notes and retry count read it. |
| P13 | **The dashboard** | Every workflow | [Activity diagrams and inspection](dashboard/README.md) from the compiled graph and live workforce queries |

## The organization's interfaces

Each is implemented in `open-empires-organization` over decomp-service's modules, imported read-only until they move.

| Interface | Over (`DS/modules/…`) | Used by |
|---|---|---|
| `AgentRunner` (built) | `workflows/decompile/agent.ts`'s SDK call | Every agent step |
| `FileStore` (built) | Directory store; could also hold `records/sources` | Every step with files |
| `ProgramBuild` (built) | `wasm` (`openBuild`, `compileTree`, `linkTree`, `compileUnit`) | Build and link, Fix compile and link failures |
| `ByteGate` | `levers` (`prove`, `trial`, `digestCheck`, `sweepRow`), `work` (`amend`, `park`, `claim`), `gate` | Decompile and its attempts, Composition proof, Fix conflicts |
| `Composition` | `compose` | Composition proof, Fix build's Gates |
| `GameBinary` | `subject`, `disasm`, `discovery` | Discovery, C library match, Find C library |
| `DecompRecords` | `db` (`decomp.db`: functions, proven, attempts, trials, parks, notes) | Everything, until the records move into task fields and files |
| `AddressBook` | `db/address-book.ts`, `names`, `import-names`, `globals` | Repair names, Map globals, Name imports |
| `Equivalence` | `equivalence` (unicorn x86 against C), clang | Browser replacements, Conversion check, Judge differences |
| `WineReference` | `windows-calls`, `wine-reference` | Windows calls, Provide Windows call |
| `BrowserRunner` | `browser-run` (playwright-core, headless Chromium) | Browser run, Fix browser stop |
| `RepoCheckout` | `step-files.ts` snapshots, hot-reload health; becomes a checkout of the code's repo, a commit, and a revert commit to undo | Steps that edit code (P10), which the repo's own pipeline then checks and deploys |
| `RecordsRepo` | `records-commit.ts` (signed commit and push of `records/`) | Records export and commit |
| `AccountUsage` | `usage` | Usage pacing, the agent runner's limit wait |

**Copies of decomp-service's step logic, deleted at the cutover.** Stage 2's first run (2026-11-29) needed
`DecompRecords`, `ByteGate` and `Equivalence` methods whose logic lives in decomp-service's step bodies, which only
its engine runs and which may not change. So open-empires-organization's `src/decomp-live/` rewrites them, each citing
its source file and line and marked "Delete when decomp-service retires (MIGRATION.md cutover)":

| File | Rewrites (`DS/workflows/…`) | For |
|---|---|---|
| `decompile-run.ts`, `tries.ts`, `write-c.ts` | `decompile/decompile.ts` (Pick), `try-without-an-agent.ts` and its four tries, `write-c.ts`, `keep-closest.ts`, `function-gate.ts`, `byte-check.ts`, `agent.ts` | `decompileState`, `writingTechniques`, `writeCInput`, `keepClosest`, `tryWithoutAnAgent`, `verifyWrite`, `byteCheck` |
| `stored-proofs.ts` | `stale-proofs.ts` | `checkStoredProof` |
| `conflicts.ts`, `decomp-files.ts` | `fix-conflicts/fix-conflicts.ts`, `function-notes.ts` | `conflictingNames`, `testConflicts`, `amend` |
| `decomp-records-live.ts` | `learn-from-blocked/learn-from-blocked.ts` | `blockedEvidence` |
| `equivalence-live.ts` | `judge-differences.ts`, `check-verdicts.ts`, `browser-replacements/browser-replacements.ts` | `checkFunction`, `judgeInput`, `replacementState`, `replaceInput`, `checkReplacement`, `recordReplacement` |
| `decomp-runtime.ts` | `server.ts`'s `layerLive` | Every method above: decomp-service's modules, run in its own runtime |

## The workflows

### Per function: Match a function (`@open-empires/agentic-workflow-match-a-function`)

Match a function exists as a compiled diagram: Decompile → Fit the source → Build → Behave, with Learn from blocked
on Decompile's "no progress". Its four sub-workflows are stand-ins (`subWorkflowNotPorted`), and Learn from blocked is
`notPorted`. One task per function.

#### 1. Decompile (`WF/decompile/decompile.ts`)

- **Goes to:** a new package `@open-empires/agentic-workflow-decompile`, used as Match a function's `decompile` step.
- **Ends:** "matched" or "no progress".
- **Triggered by:** Match a function's task. Its item list (every function) needs P6.

| Step | Today | New kind | Interface | Missing |
|---|---|---|---|---|
| Pick | Code. Claims the head of the queue; takes up to 64 proven functions with no claim; stops a task that "waits for a book name" or meets the "compiler wall". | The queue itself, plus a code step ending in the end states "waits for a book name" and "compiler wall", each resumed by a change event | `DecompRecords` | P1, P9 (the claim). No batch of 64: one task is taken alone, and its step reads related tasks through `Tasks.find` and marks them through `others`, so their own turns end sooner (Alex, 2026-11-28) |
| Try without an agent | Sub-workflow running these four in order until one hands a source on: | Sub-workflow of sub-workflows | — | — |
| ↳ Stored source | Code: the banked or staged source, or the proofs in force | Code | `DecompRecords`, `FileStore` | — |
| ↳ C library match | Code: Match (masked byte compare with the MS libraries), then Insert | Two code steps | `GameBinary`, `FileStore` | — |
| ↳ Repair names | Code: Rename, or Book names, from the address book | **Ported (2026-11-29) as its own workflow, `@open-empires/agentic-workflow-repair-names`**, as decomp-service's own limit (1 run) needs: Decompile's tries end "repair names next" on reaching it, Decompile runs it as a sub-workflow step, and Take repair hands its source to the Byte check, the tries going on from Rewrite search; its live `ByteGate` methods landed in the organization (9183320) | `ByteGate` (`repairWaits`, `rename`, `bookNames`) | — |
| ↳ Rewrite search | Code: Search (a compiling beam search), Rank candidates | Code | `ByteGate` | P9 (releases the claim while it runs) |
| Write C | Sub-workflow: Read row → Write C (agent: `write.md` + `techniques.md`, one turn, no tools, cached input) → Verify (digest, then compile) → Keep closest. Up to 16 writes. | Sub-workflow: code, agent, code, code | `AgentRunner` (`instructions` = prompt file + cached part), `ByteGate` | P4 (notes in the input), the claim format (`file-claims.ts`) |
| Byte check | Check: compile with MSVC 1999 under Wine, link every address, compare every byte, store the proof | Code step, the only one ending "matched" | `ByteGate` | P3 (a proof that fails is sent back) |
| Judge claim about another file | Sub-workflow: Pick claim → Judge (agent: `other-file-claim.md`) → Record | Sub-workflow on its own line from Pick | `AgentRunner`, `DecompRecords` | P3 (reopening the target task), P4 |
| Keep closest | Code: one park line | Code, ending in "no progress" when nothing new can be tried | `DecompRecords` | P1 (the end state "no progress", which Learn from blocked consumes) |

#### 2. Learn from blocked (`WF/learn-from-blocked/learn-from-blocked.ts`)

- **Goes to:** Match a function's `learnFromBlocked` step. That step's body becomes a sub-workflow package
  `@open-empires/agentic-workflow-learn-from-blocked`, or stays a single agent step.

| Step | Today | New kind | Interface | Missing |
|---|---|---|---|---|
| Pick, Test | Code: tasks stopped as "nothing new" with no guidance since | The line into the step: Decompile's "no progress" end state | `DecompRecords` | P1 |
| Group | Agent: `group.md` | Agent | `AgentRunner` | P4 |
| Guide | Agent: `guide.md` + `techniques.md`, per group in chunks of 8 | Agent, with `each` over groups | `AgentRunner` | P4 |
| Record, Finish | Code: guidance notes | Code; ends "found something new" or "nothing new" | `DecompRecords` | P4 (writing notes) |

#### 3. Fit the source

- **Goes to:** `@open-empires/agentic-workflow-fit-the-source`, Match a function's `fitTheSource` step. Decomp-service runs
  each part below as its own workflow over every function, not per function.

| Workflow (file) | Steps today | Goes to | Interface | Missing |
|---|---|---|---|---|
| Fix conflicts (`WF/fix-conflicts/fix-conflicts.ts`) | Find, Test, Fix (agent `fix.md`), Amend (through the byte gate); 2 tries | Per function: agent then code | `AgentRunner`, `ByteGate` | P6 |
| Convert for browser (`WF/conversion-inputs.ts`) | Convert: claims, boot path, stand-ins, then `portable-regenerate.ts` | Program-wide code workflow (below), which Fit the source waits on | `ProgramBuild` or a `Converter` | P5 |
| Find C library | Identify CRT functions | Program-wide code | `GameBinary` | P5 |
| Map globals | `Globals.rebuild` | Program-wide code | `AddressBook` | P5 |
| Name imports | Name, Compute call sites | Program-wide code | `AddressBook`, `GameBinary` | P5 |
| Find DirectX calls | `ComSurface.sweep` | Program-wide code | `GameBinary` | P5 |
| Browser replacements (`WF/browser-replacements/browser-replacements.ts`) | Recheck (on the new platform, Recheck replacements' alone); Pick and Judge claim (agent `judge-claim.md`); Judge difference (agent `judge-difference.md`); Fix the check (working agent `fix-check.md`), Check goes live, Nothing weakened, Undo; Replace (agent `replace.md`); Check (unicorn); Record | Per function: agents, code and checks | `AgentRunner`, `Equivalence`, `RepoCheckout` | P8, P9 (the check-suite lock), P10 |
| Recheck replacements (same file, `RecheckReplacements`) | Recheck every replacement, then Planted bugs | **Ported (2026-11-29) as its own package, `@open-empires/agentic-workflow-recheck-replacements`**: a timer every 5 minutes, then an inputs gate over the replacements and their specs, the check's versions, the proven set and the compiler settings; and a request. Recheck and Planted bugs (up to 30 run again) are code steps, with no agent. Split from Browser replacements so each registers decomp-service's own budget: Browser replacements 1 agent and 1 run, Recheck replacements 0 and 0 | `Equivalence` (`replacementRecheckInputs`, `recheckReplacements`, `plantedReplacementBugs`) | — |

#### 4. Build for the browser

- **Goes to:** `@open-empires/agentic-workflow-build-for-the-browser`, Match a function's `build` step.

| Workflow (file) | Steps today | Goes to | Interface | Missing |
|---|---|---|---|---|
| Build and link (`WF/build-link.ts`) | Start, Compile, Link, Package page | **Ported (2026-11-29) as its own package, `@open-empires/agentic-workflow-build-and-link`**: a timer every 15 minutes, then an inputs gate over the portable tree, the browser runtime's source and the build's code, then Link (`ProgramBuild.build`, which finds what changed itself); and a request past the gate, as decomp-service's `build-link` request. A new proof reaches it through the tree, which Convert for browser writes. It left Decompile game, whose lists no longer start it | `ProgramBuild`, `DecompRecords` (`buildAndLinkInputs`) | — |
| Fix compile failures (`WF/fix-build.ts`) | Pick, Test (compile the unit), Fix (working agent `fix-build.md`), Go live, Rebuild, Gates, Undo, Record, Finish | Per function: agent, code and checks | `AgentRunner`, `ProgramBuild`, `RepoCheckout`, `Composition` | P8, P10 |
| Fix link failures (same file) | The same, over the newest build | Program-wide; one task per build | Same | P8, P10 |

#### 5. Behave like the original

- **Goes to:** `@open-empires/agentic-workflow-behave`, Match a function's `behave` step.

| Workflow (file) | Steps today | Goes to | Interface | Missing |
|---|---|---|---|---|
| Conversion check (`WF/conversion-check.ts`) | Find changed, Run beside original, Count missing returns (clang), Planted bugs | Per function: a code check in Behave. **The program-wide scan is ported (2026-11-29) as its own package, `@open-empires/agentic-workflow-conversion-check`**: a timer every 30 seconds, then an inputs gate over the next batch with no check of its current text and the portable tree (decomp-service reads its own platform's last Convert for browser run, which stops once that moves), then the four steps, 48 a turn, two at once. Split from Behave so each registers decomp-service's own budget: Conversion check 1 run, Judge differences 0 | `Equivalence` (`conversionCheckInputs`, `conversionTargets`, `checkFunction`, `countMissingReturns`, `plantedConversionBugs`) | — |
| Judge differences (`WF/judge-differences.ts`) | Pick, Test, Judge (agent `judge-difference.md`), Record verdict; Fix the check (working agent), Check goes live, Nothing weakened, Undo | Per function: agent and code | `AgentRunner`, `Equivalence`, `RepoCheckout` | P8, P10 |

### Program-wide workflows

One task per turn: a timer event creates it, or a request event does. Each is its own package, named
`@open-empires/agentic-workflow-<workflow>` unless the table says otherwise.

| Workflow (file) | Steps today | Kind on the new platform | Interface | Missing |
|---|---|---|---|---|
| Discovery (`WF/discovery.ts`) | Find callees, Measure lengths, Check boundaries, Hand corrected functions to Decompile, Hold functions waiting on Discovery, Scan gaps, Record exception code, Record jump places, Check extents (fails the run on overlaps) | 9 code steps in a line | `GameBinary`, `DecompRecords` | P3, P1, P5 |
| Bank closest trials (`WF/bank-closest-trials.ts`) | Bank | **Ported (2026-11-28) as a step of Decompile game** (`@open-empires/agentic-workflow-decompile-game` `src/proofs.ts`), started by its request event: decomp-service starts it only on request, with no inputs gate, so it needs no freshness beyond that and no workflow of its own | `ByteGate` | — |
| Composition proof (`WF/background-checks.ts`) | Find stale, Re-check (up to 1,024 compiles), Send back, Check changed, Compose | **Ported (2026-11-29) as its own package, `@open-empires/agentic-workflow-composition-proof`**: a timer every 30 minutes, then an inputs gate over the proven set, the proofs still stale, the address book, the compiler settings and the gate's checks and code, then decomp-service's turn: stale proofs first, failed ones sent back through Match a function's request event, nothing composed while any is left; and a request past the gate, which decomp-service has none of, for the organization's tests. It left Decompile game, whose `matchedFunctions` no longer start it | `ByteGate`, `Composition` (`compositionProofInputs`) | — |
| Full byte check (same file) | Recompile all: its own process, 3 restarts, polled | **Ported (2026-11-29) as its own package, `@open-empires/agentic-workflow-full-byte-check`**: a look every 15 minutes with no inputs gate, as decomp-service's has none, and a look on request, as its `full-byte-check` request. Recompile all decides itself whether a full recompile is due (`fullCheckIsDue`: daily, after a change to the converter or the build, or one left going), runs it in decomp-service's own process and files, and ends "holds" or "differs" by the newest result, where decomp-service fails the turn | `Composition` (`fullByteCheck`) | — |
| Byte coverage | Inputs changed?, Measure | **Ported (2026-11-29) as its own package, `@open-empires/agentic-workflow-byte-coverage`**: a timer every 30 minutes, then an inputs gate (`step.inputsChanged`) over the proven set, the proofs' relocations, the address book, the inventory and its code, then Measure, as decomp-service's inputs gate did. It left Decompile game, whose one lifetime program task can't carry a timer's turns | `DecompRecords` | — |
| Closability, Hand-written evidence, Verification sources (same file) | One code step each | Code | `DecompRecords`, `GameBinary` | P5 |
| Windows calls (`WF/windows-calls.ts`) | Generate cases, Compare with Wine, Inventory | Code | `WineReference` | P5 |
| Provide Windows call (`WF/provide-windows-call.ts`) | Claims; Pick; Test; Generate cases; Runtime sound; Verify cases; Implement (working agent); Apply; Check runtime; Undo; Compare with Wine; Judge (agent); Record verdict; Fix the test (agent); Apply test fix; Check test fix; Record; Finish | One task per Windows call: agents and code | `AgentRunner`, `WineReference`, `RepoCheckout` | P8, P9 (the runtime lock), P10 |
| Browser run (`WF/browser-run.ts`) | Run (headless Chromium), Boot path | **Ported (2026-11-29) as its own package, `@open-empires/agentic-workflow-browser-run`**: a timer every 5 minutes, then an inputs gate over the newest build, the browser runtime's source and the page's code, then Run in the browser and Boot path; and a request past the gate, which decomp-service has none of, for the organization's tests. A provided Windows call changes the runtime, so a run follows it; Provide Windows call no longer writes a `runtimeVersion` | `BrowserRunner` (`browserRunInputs`) | — |
| Fix browser stop (`WF/fix-browser-stop.ts`) | Read stop (routes to Provide Windows call or Decompile), Fix (working agent), Go live, Rebuild, Re-run, Record, Finish | One task per stop | `AgentRunner`, `BrowserRunner`, `ProgramBuild`, `RepoCheckout` | P3, P8, P10 |
| Compiler host (`WF/choose-compiler-host.ts`) | Find a full composition, Choose the compiler host | Code | `Composition` | P5 |
| Design review (`WF/design-review.ts`) | Measure, Read (reading agent, 80 turns), Record | Code, agent, code | `AgentRunner` | P8 |
| Install inputs (`WF/inputs-install.ts`) | Check inputs, Get archive, Verify, Unpack, Install Wine, Install emsdk | Code; a request event | `MachineSetup` | — |
| Publish inputs (`WF/publish-inputs.ts`) | Compare, Pack, Upload (R2) | Code | `InputsStore`; the upload belongs behind a Jive resource provider | — |
| Fresh clone check (`WF/fresh-clone-check.ts`) | Clone, Set up, Inputs, Service answers, Restored, Re-gate, Remove, Record | **Ported (2026-11-29) as `@open-empires/agentic-workflow-fresh-clone-check`**: a timer every 15 minutes, then an inputs gate over the branch's remote head settled only by a verdict, so a try that couldn't connect is tried again; and a request. Clone, Set up, Inputs, Service answers, Restored and Re-gate are code steps over `MachineSetup`. A phase that fails is the verdict, Remove always runs after a clone, and its end is the verdict: passed, failed, or no connection. Record isn't a step: the task's end state and fields are the record. Agent budget 0, decomp-service's | `MachineSetup` | — |
| Request checks (`WF/request-checks/request-checks.ts`) | Read owners, Check | Code | — (reads T3 threads) | — |
| Project review (`WF/review.ts`) | 22 checks, then Store | 23 code steps | Mostly host checks | It mostly checks decomp-service itself, so it is rewritten for the organization rather than ported |

### The two containers

| Workflow | Today | Goes to |
|---|---|---|
| Decompile game (`WF/decompile-game.ts`) | Made of eight part workflows, no runs of its own | Match a function per function, plus the program-wide workflows. The parts become the diagram's grouping; nothing runs in a container. **On the new system (2026-11-29)** `@open-empires/agentic-workflow-decompile-game` keeps only Find functions, Match a function per function, and Bank closest trials on request. Build and link, Browser run, Composition proof and Full byte check are workflows of their own, each started by its timer and inputs gate as in decomp-service, so the program task carries no lists for them, and its budget is Bank closest trials'. |
| Upkeep (same file) | Made of the upkeep workflows below | No package; each upkeep workflow is listed below |

### Upkeep: what goes away and what stays

| Workflow | Today | On the new platform |
|---|---|---|
| Prune logs | Deletes log rows past 30 days | Goes away with `decomp.db`'s logs; replaced by P12 |
| Records export, Records commit | Exports authored tables to `records/`, then a signed commit and push | Stays while `records/` is the data's home: a workflow using `RecordsRepo` |
| Reaper | Returns expired claims | Goes away: leases expire in the engine (`expireLease`) |
| Health figures, Funnel history, Machine use, Disk use | Measures | Health and funnel become queries over `counts` and `stepStats`. Machine and disk use stay as an organization workflow. |
| Agent transcripts, Token split, Usage split | Read Claude Code's transcripts and split their tokens | Go away: every run's spend and transcript are on its step record (`AgentRunner`, `stepStats`) |
| Usage pacing | Reads the account's usage for the spending limit | Stays, using `AccountUsage`; it is what would record the spending limit's readings, if the limit judges the account's week (P14 below) |
| Declared work | Syncs every workflow's item list into tasks | Becomes P6 |
| Migration snapshot | A snapshot for this migration | Goes away after the change |
| Checkpoint logs | Checkpoints SQLite's WAL | Goes away: Convex holds the state |
| Supervisor checks | Service and dashboard probes, power guard, firewall, draining runners | The service-level checks stay with the machine (organization workflow); draining runners goes away |
| Retention (the platform's own) | Prunes step records past 7 days | P12 |

**P14: the spending limit, partly built (1.13.0).** The old platform stops agent steps when the account's weekly usage
runs ahead of its pace (`spending`). The new platform now has one limit across every workflow (`SpendingLimit`, held in
the organization's `take`, `jive-abstract-organization` 0.15.0): at or past it, no agent step is given out. Still open:
what a reading measures (the account's week, as the old platform judged it, or the US dollars the step records hold) and
what records each reading.

### Not workflows today: the processes around them

On the new platform these are replaced, not ported:

| Process (file) | What it does | Replaced by |
|---|---|---|
| Scheduler and job runner (`DS/scheduler.ts`, `DS/job-runner.ts`) | Timers, the job ledger, retries | Timer events in each workflow; P11 |
| Keep workflows running (`WP/keep-running.ts`) | Starts runs up to each workflow's run limit | The workers' `take` loop with workflow budgets |
| Workflow requests (`WF/requests.ts`, `POST /api/workflows/<name>`) | HTTP-started workflows | Request events (`createTask` with an event) |
| Hot reload, API worker, supervisor (`DS/hot-reload.ts`, `DS/api-worker.ts`, `scripts/supervise.ts`) | Keep the service up | The organization's Convex deployment and its workers, kept up by the machine's service manager |
| CPU limiter (`WP/cpu-limit/limiter.ts`, `install/cpu-slots.ts`) | Machine-wide slots, pause and resume | Nothing: each worker bounds its own load (P7, dropped) |

## The order of the change

1. **Platform features:** P1 (end states as reasons, built), P3 (requeue), P4 (notes), P6 (item lists) and P8 (agent tools). Decompile
   can't run without them.
2. **Interfaces and Decompile:** `DecompRecords`, `ByteGate` and `ProgramBuild` in `open-empires-organization`. Then
   `@open-empires/agentic-workflow-decompile` replaces Match a function's stand-in, and runs on a copy of `decomp.db` against a local
   backend before it takes live tasks.
3. **The rest of the per-function path:** Fit the source, Build for the browser, Behave like the original, and Learn
   from blocked.
4. **The program-wide workflows**, with P5.
5. **The cutover:** upkeep's survivors move, and decomp-service stops running each workflow that has moved.

### Stage 5: the cutover, step by step

A draft (2026-11-29), not yet run. **Held before step 0 (2026-11-29 16:05 UTC):** the Records commit prerequisite fails.
The live checkout's `main` is 127 commits ahead of `origin/main`, and Records commit has pushed nothing since
2026-11-27 23:02 (4d458d88). Each push is refused because `main` holds b51b16da, a code commit that isn't pushed. The
dry run passes, with its shared-limit check. At 16:55 UTC `main` was pushed. Records commit still can't finish: the
byte gate's compile canary has failed since 2026-11-28, because the live wine prefix's wineserver has hung since 00:10
that day. So the supervisor restarts decomp-service every 5.5 minutes, which is shorter than a commit takes. Until the last step both systems write the same `decomp.db`: the organization's
`src/live/` implementations run decomp-service's own modules against it. So each workflow has exactly one owner at a
time. It is stopped in decomp-service before it starts on the new system, and started again there if it is rolled back.
Each step is one or a few workflows, checked before the next starts.

**How to stop a workflow in decomp-service.** Set its run limit to 0 on decomp-service's dashboard, or set
`workflow_budgets.runs` to 0. Its trigger then starts no run, and a run in progress finishes. Note the limit it had,
for the rollback. A workflow is stopped by its run limit and by nothing else (`DS/modules/db/schema.ts`, migration
`155-workflow-run-limits`).

**How to stop one on the new system.** Set its run limit to 0 in the organization (the platform's `setBudgets`). Its
tasks then wait on their lines, and nothing is lost.

**Before the first step:**

- Stage 2 has run Match a function on a copy of `decomp.db` to built and behaves, through Convert for browser.
- The organization's workforce is deployed, with every live layer wired: `src/decomp-live/` and `src/live/`.
- The organization's `DECOMP_*` paths name the live checkout, which they never did in a test.
- `records/` is committed and pushed (Records commit), so the database can be rebuilt from the records whatever
  happens.
- Each workflow's budgets on the new system are at most decomp-service's: agents at most `workflow_budgets.budget`,
  code steps at most `workflow_budgets.runs`. A workflow that takes over several of decomp-service's gets the lowest of
  theirs (`live/budgets.ts` `targetOf`), and nobody raises one above what the dry run prints. Where several new
  workflows take over one, their targets are shares of its limits that together come to no more (`share` in
  `live/workflows.ts`); the dry run checks that, and fails if not.

**What those limits allow (decomp-service's `workflow_budgets`, 2026-11-29).** Many workflows have a run limit of 0 in
decomp-service, so they run nowhere today, and their target on the new system is 0 too. Such a workflow moves
*stopped*: its check is only that its tasks wait on their lines. It first runs when Alex raises its limit, from then on
on the new system only.

**One new workflow per decomp-service workflow it takes over, so each target is that workflow's own limit.** Where a new
workflow took over several, its target was the lowest of theirs, and a running one would have stopped running
anywhere. So each of those is split out (2026-11-29), as Recheck replacements was from Browser replacements:
Composition proof, Full byte check, Build and link and Browser run out of Decompile game, which keeps Bank closest
trials and Match a function; Conversion check's program-wide scan out of Behave; Repair names out of Decompile's tries
without an agent, as `@open-empires/agentic-workflow-repair-names` (0 agents, 1 run), which Decompile runs as a sub-workflow step when
its tries reach it, its `ByteGate` methods in the organization (`repairWaits`, `rename`, `bookNames`, 9183320). Every
running decomp-service workflow now has a new workflow that may run it at its own limit.

Retry near-misses has a row in `workflow_budgets` (1 run) but no workflow: decomp-service folded it into Decompile's
Rewrite search (`decompile/rewrite-search.ts:7`), which the new system's Decompile has. It isn't ported, and nothing
stops for it.

**Step 0: the new system up on this machine, running nothing.** The organization runs self-hosted here until the cloud
deploy is unblocked (`open-empires-organization/live/`).

1. `bun live/dry-run.ts` in open-empires-organization. It starts nothing and prints the following; check each:
   - The live checkout's paths the worker gets, each existing.
   - Ports 3250 and 3251 free.
   - Every workflow installed in the ported workforce.
   - Each workflow's target budgets, decomp-service's `workflow_budgets` as they are now, and the 0 it is registered at.
2. `bun live/start.ts`. It installs and enables three systemd user units (`live/supervisor.ts`), the machine's own
   service manager, as decomp-service's supervisor is. They are `org.open-empires.live-backend.service`,
   `org.open-empires.live-worker.service` and the stall check's timer, all under `~/.config/systemd/user/`. The units
   restart a process that ends and start at boot, since linger is on. decomp-service's own supervisor isn't used,
   because adding to it would change its code. `start.ts` starts the backend on 3250 and registers every workflow. A
   workflow registered for the first time is set to `{ agents: 0, cpu: 0 }`, and the worker is stopped while that
   happens: a first registration takes the package's own budgets, which are above decomp-service's (Decompile's 8 code
   steps against its 4). A workflow registered before keeps the budgets the runbook set. It refuses to start the worker
   if a first registration isn't at 0, or if any budget is above its target from decomp-service's limits before the
   cutover (`live/starting-limits.ts`). Then it starts the worker and the stall check. The units' main PIDs are
   recorded in `.home/live/pids.json`, and the logs are in `.home/live/`.
   - **The stall check** (`live/stall.ts`, every 10 minutes) restarts the worker when all three of these hold:
     - it has run for at least 3 hours;
     - a workflow above 0 has tasks waiting;
     - no step of any workflow above 0 has finished in those 3 hours.

     The window is above the slowest normal step in decomp-service's records, Decompile's Write C at 126 minutes.
     Each check is a line of `.home/live/stall-checks.jsonl`, with its reason.
3. Check:
   - The backend answers on `http://127.0.0.1:3250`.
   - The worker's log says it takes the workflows.
   - No task leaves its line, since every budget is 0.
   - decomp-service is unchanged: nothing has stopped there yet.
   - Each timer workflow gains one waiting task per tick, whatever its budget: Recheck replacements one every 5
     minutes, Verification sources one every 15. Keep the time from step 0 to the step that moves each one short. Its
     inputs gate ends the extra turns "unchanged" once it runs.
4. Each step below then follows these four parts in order:
   1. **Probe:** `bun live/dry-run.ts <workflow ...>`, naming the step's workflows. It makes each one's read-only calls
      once against the live database (`live/probes.ts`). It fails on any refusal or error, and then the step doesn't
      move.
   2. **Stop it in decomp-service:** set the workflow's run limit there to 0 (`POST /api/workflows/<name>/runs`).
   3. **Raise it on the new system:** set its budgets to the target the dry run printed, never above.
   4. **Start the step's check:** `bun live/cutover-check.ts start <step> <window minutes> <workflow ...>`, naming the
      workflows the step raised above 0. It runs as a systemd unit of its own (`org.open-empires.live-cutover-step-<n>`),
      with no one watching. It reads each workflow's step records every minute, and only successful steps count for
      it:
      - 10 failed steps in a row roll the workflow back at once;
      - at the window's end, the workflow passes with at least one successful step and no more failures than
        successes, and is rolled back otherwise.

      A rollback sets the workflow to 0 on the new system, along with any other workflow taking over the same
      decomp-service workflow, and only then gives decomp-service back its run limit from before the cutover
      (`live/starting-limits.ts`). Each verdict is a line of `.home/live/cutover.jsonl`, with its reason.
5. To roll back step 0, run `bun live/stop.ts`. It stops and disables the stall check, then the worker, then the
   backend, through their units, so none comes back at boot. The tasks stay in the backend's state.

| Step | Moves to the new system | Stops in decomp-service | Check it runs on the new system | Roll back |
|---|---|---|---|---|
| 1 | Byte coverage, Closability, Hand-written evidence, Verification sources | Byte coverage, Closability, Hand-written evidence, Verification sources | Byte coverage and Verification sources (target 0 agents, 1 run) run: each turn ends "measured" or "written", or "unchanged", and `byte_coverage_reports` and the verification tree change as decomp-service's did. Closability and Hand-written evidence move stopped (0 runs): their turns wait on their lines. | Set the four's run limits to 0 on the new system, and restore their limits in decomp-service |
| 2 | Design review (agent budget 0), Request checks (agent budget 0), Compiler host | Design review, Request checks, Compiler host | Compiler host (0 agents, 1 run) runs: it ends "matched" or "to investigate" with its reason on the task. Design review and Request checks move stopped (0 runs): their turns wait. When Alex raises Request checks' limit, its turns write `request_checks` rows for due requests. | The same, for these three |
| 3 | Install inputs, Publish inputs (no bucket named, so it compares and packs only), Fresh clone check | Install inputs, Publish inputs, Fresh clone check | All three move stopped (0 runs in decomp-service): their tasks, a request's too, wait on their lines. When Alex raises a limit: Install inputs on request ends "installed" with none missing, and Publish inputs' daily Compare ends "match". **Fresh clone check's Set up, Service answers, Re-gate and Remove are first proven on the live machine only once Alex raises its limit:** then request one run and check that it ends "passed". Check that the supervisor label it used is gone from `systemctl --user list-units --all` (launchd on a Mac), and that nothing listens on its port afterwards. | The same. A failed Fresh clone check run's clone is removed by its Remove step; if Remove itself failed, remove the unit by its exact label and end its processes by PID |
| 4 | Windows calls, Discovery | Windows calls, Discovery | Windows calls moves stopped (0 runs): its turns wait; once Alex raises it, a turn takes the inventory of the newest build. Discovery (0 agents, 1 run) runs: its Check extents finds no overlap or joined record, and Check boundaries 0 proven unenterable entries. | The same |
| 5 | Convert for browser | Convert for browser | Its turn ends "converted" and every proven function has a `port_files` row. Build for the browser has no task at "waits for conversion" for longer than one turn. | The same |
| 6 | Composition proof (0 agents, 1 run), Full byte check (1 run), Build and link (0 runs), Browser run (0 runs), and Decompile game's program task for Bank closest trials (0 runs) | Composition proof, Full byte check, Build and link, Browser run, Bank closest trials | Composition proof's turns end "proven", "stale proofs left", "composition differs" or "unchanged", and `composition_runs` gains a run when the proven set changed. Full byte check's looks end "holds" or "differs", recompiling only when one is due, and a run decomp-service left going is continued from its files. Build and link, Browser run and Bank closest trials move stopped: their turns wait. When Alex raises them, Link builds and links the newest tree, and Run in the browser records a run in `browser_runs`. | The same, for each |
| 7 | Fix browser stop (budget 0), Provide Windows call (budget 1) | Fix browser stop, Provide Windows call | Provide Windows call (1 agent, 1 run) runs: one task per unprovided call. A provided call changes the browser runtime's source, which Browser run's gate reads, so a run follows once Browser run is raised. Fix browser stop moves stopped (0 runs): its tasks wait. | The same |
| 8 | Match a function (0 agents, 1 code step) and its children: Decompile (1 agent, 3 code steps: the two share decomp-service's Decompile, 1 agent and 4 runs), Learn from blocked (waits: Match a function's agent step at 0 agents), Repair names (0 agents, 1 run), Fit the source (0 runs), Browser replacements (1 agent, 1 run), Recheck replacements (0 runs), Build for the browser (2 runs), Behave like the original (0 runs, Judge differences'), Conversion check's scan (1 run) | Decompile, Fix conflicts, Browser replacements, Recheck replacements, Fix compile failures, Judge differences, Conversion check, Repair names, Retry near-misses (no workflow left to stop) | One function, then a few, go from picked to matched, writing `proven` through the byte gate as decomp-service's Decompile did. They then wait at Fit the source, which is at 0 runs as Fix conflicts is in decomp-service, so none reaches built and behaves until Alex raises it. A submitted fix resumes on its deploy's result. Agent spend per function is at most decomp-service's. | Set Match a function's run limit to 0; its tasks wait. Restore the stopped workflows' limits in decomp-service. A task half way through is picked again by decomp-service, which reads the same records. |
| 9 | Upkeep survivors: Records export and Records commit, Usage pacing, Machine use and Disk use. **Not ported yet:** no package exists for any of them, so this step waits for them, and they go on in decomp-service | None until each is ported | Records commit's signed commit and push of `records/` as before. Usage pacing reads the account's usage. | The same |
| 10 | Nothing new | decomp-service's scheduler and job runner, only once every workflow it runs (run limit above 0) runs on the new system instead. On 2026-11-29 these run there with no counterpart: the upkeep survivors of step 9, Find C library, Map globals, Name imports, C library sources, Project review, Declared work, Retention, Migration snapshot, Funnel history, Agent transcripts and Token split. Those the upkeep table says go away stop here only once what replaces them is built | decomp-service starts no run for a day. The new system's dashboard shows every workflow. | Restore the run limits noted at each step |

**Each step's real result**, kept as the cutover runs (UTC, 2026-11-29):

| Step | Result |
|---|---|
| Prerequisites | **Held at 16:05:** Records commit couldn't push, since `main` held b51b16da, a code commit that wasn't pushed. `main` was pushed at 16:55. **Cleared at 17:09:** Records commit pushed 9b908a90, after the hung wineserver was ended. |
| Condition 1 | **Passed at 17:25:** the live workforce pushed with all 30 components in 18.9 s, and every workflow was registered at 0. |
| 0 | **Passed at 17:41:** the backend answered, the worker took the workflows, no task left its line, and decomp-service was unchanged. **Moved under systemd at 18:08** (`live/supervisor.ts`). |
| 1 | **Rolled back at 18:00:** Verification sources' inputs gate failed 125 turns in 17 minutes. Its live method was a stage-2 refusal ("not implemented for the stage-2 run"), and so were Byte coverage's, Closability's and Hand-written evidence's. Both raised workflows went back to 0 on the new system, and decomp-service got its runs back (Byte coverage 1, Verification sources 1). **Re-run at 18:53 and passed at 19:33**, after the methods were implemented (`open-empires-organization` bd23b4f) and every probe answered: 17 successful steps (Byte coverage 5, Verification sources 12) and no failures. `byte_coverage_reports` gained rows 315 and 316, with the same figures as decomp-service's last. |
| 2 | **Moved at 19:52, passed at 20:17:** Design review and Request checks moved stopped. Compiler host ran at 0 agents and 1 code step: 44 successful steps and no failures, each turn ending "matched". |
| 3 | **Moved stopped at 20:21:** Install inputs, Publish inputs and Fresh clone check, all at 0 in decomp-service. Each probe answered. |
| 4 | **Windows calls moved stopped at 20:24. Discovery is held in decomp-service:** decomp-service runs it on a 10-minute timer, but `@open-empires/agentic-workflow-discovery` has only a task event, so on the new system it would never run. It moves once its port has the timer and inputs gate. |
| 5 | **Moved at 20:25:** Convert for browser runs at 0 agents and 1 code step, with its check's 40-minute window ending at 21:05. Its 11 queued turns all passed the gate as "changed": the gates of queued turns run before the first turn records its fingerprint. So 11 full conversions run once. **Passed at 21:14** with 19 successful steps and 2 failed. Both failures were the local backend timing out under the machine's load: a heartbeat over the 1 s mutation limit, and a lease that expired. **Re-run after the fix:** platform 1.4.4 and 1.4.5 put heartbeats in a thread of their own, and the lease is 300 s, three times the longest heartbeat gap measured under load (96.5 s). The fresh window runs from 22:34 to 23:14. |
| 6 | **Moved at 21:16, rolled back at 21:25** when the Command Thread held step 6 until the backend's timeouts were fixed. Composition proof went back to decomp-service at 21:25. Full byte check went back at 21:31, after the new system's Recompile all ended, so it never had two owners. |

**After the last step,** decomp-service runs no workflow, but its modules still do all the work: every `src/live/` and
`src/decomp-live/` implementation runs them in its own runtime. Retiring decomp-service means replacing each of those
implementations with the organization's own, then deleting the files marked "delete when decomp-service retires
(MIGRATION.md cutover)". That is the stage after this one.
