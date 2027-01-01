# One workflow primitive (redesign, started 2026-11-27)

The platform today has three kinds of workflow, and code branches on the kind everywhere: one that works on items and
has a task queue, one whose tasks are its runs (`steps.ts` `tasksAreRuns`), and one made of other workflows
(`isMadeOfWorkflows`) that has no queue, runs or limits of its own. This redesign replaces them with one.

Alex, 2026-11-27: "a workflow is a workflow. there's no "type" of workflow", and "time to rip the bandaid off and build
the workflow platform right".

Each point is marked **decided** (Alex's words, quoted) or **proposed** (open, with the recommendation).

## The model

- **Decided: every workflow is the same primitive, drawn as one diagram.** UML activity is the base; BPMN parts are
  added as they make sense. Events are circles, steps are boxes, and each step has an icon in its upper-left corner for
  what kind of step it is: code, an agent, or a sub-workflow. The icon changes nothing about how the step is queued,
  counted or budgeted. ("I've actually landed on a BPMN diagram as the way workflows are modelled. I think we'll have UML
  activity actually be the entrypoint and then we'll bolt on things from BPMN as it makes sense.")
- **Decided: a workflow has a task schema**: the file or files a task carries, plus attributes stored directly in the
  database. ("A workflow has a schema for a task probably some combo of a file or files for a task plus some attributes
  that can be stored directly in a db.")
- **Decided: tasks are counted at every place.** Every step and every connecting line shows the number of tasks at
  that place. ("Every step or connector in the diagram might have some green icon with a number representing the
  number of tasks at that place.")
- **Decided: budgets belong to the workflow**: an agent budget and a CPU budget. Every connecting line can be a queue,
  because tasks wait behind a step their workflow's budget limits. ("There could be an agentic budget or a cpu budget
  placed at the workflow level. a consequence is that every joining line can become a queue since tasks can be queued
  behind a task that's limited.")
- **Decided: an agent step takes an agent from its workflow's budget** when a task enters it, and tasks about to enter
  it wait on the line into it. ("an agent step takes an agent from the workflow. which would queue up tasks about to
  enter into the workflow.")
- **Decided: no concurrent-runs limit.** ("i think we get rid of the concurrent runs limit it doesn't quite make sense")
- **Decided: no "blocked" status in the platform.** A workflow defines its own end states. A step added later that
  consumes one of them turns that end state into a queue feeding the new step. ("blocked is now no longer a platform
  concept. rather a workflow can have different terminal states it defines. overtime someone can add a new workflow
  step which consumes one of the states and then that state becomes a queue feeding into the new step")
- **Decided: a workflow's tasks can come from the task schema of the workflow above.** Where the outer workflow's task
  is the whole program, its schema lists the functions, and each becomes a task of an inner workflow whose task is a
  function. ("there'll have to be a workflow where the task is functions and these come from the task schema of the
  outer workflow where the task is the entire program.") Whole-program checks (Byte coverage, Composition proof, Full
  byte check, Bank closest trials) are steps on the program's task.
- **Decided (2026-11-28, replacing PlantUML): BPMN 2.0 XML is the contract that defines a workflow, written by a heavily
  customized bpmn-js editor.** ("seems like bpmn is the better option here. we'll need to customize stuff heavily but
  we'll get there", after "maybe human readability isn't as important as i thought ... I'm moreso concerned with having
  the UX we talked about".) People write the steps as Effect code, and `jive-abstract-agentic-workflow` validates the
  diagram against them and compiles both into the Convex workflow ("the abstract agentic workflow library knows how to
  validate and compile this into the resulting convex workflow ... people will write effect code and then we have this
  in between step which generates valid convex from it"). Layout is automatic for now ("auto layout is how we'll do
  things for now").
- **Decided: the diagrams look like classic activity diagrams** with a vertical layout and clean lines.
  ("i do like the look and feel of the classic activity diagrams better (vertical layout,
  the lines look cleaner, the gates are less confusing. the bpmn gates are weird)") The [activity diagram](dashboard/README.md)
  uses the compiled workflow graph for layout and selection. Each task receives a line at its top point.
  Each outcome has its own label and exit on the task’s bottom edge. Paths that share a destination meet
  at a merge with one peak per path and a single outlet. A crossing has a fixed-radius semicircle.
  Lines meet tasks, merges and ends directly. The direction comes from each task's intake and outcome points.
- **Decided (2026-12-24): one outcome names one queue.** Its label appears on the step and on its path.
  An exclusive gateway in the BPMN source maps the step's outcome IDs to their destinations. In the activity
  diagram, each outcome appears on the step itself.
- **Decided (2026-12-24): each agent and decision step names a compatible model group.** Each numbered
  preference names a workflow resource and an exact model. The organization binds the resource to an account.
  The active choice applies to new work. The run record keeps the choice made when that worker took the step.
  Both the model groups and step assignments are read-only on the workflow page.
- **Default in effect: the editor offers only the platform's types**: its palette, its change-type menu and its rules
  are replaced so only our step kinds, event types, decisions and end states can be placed, each with its icon, and the
  compiler's checks are enforced live as rules while drawing.
- **Decided: a workflow package's deploy only publishes a library** (the next point replaces its "workforce is a Convex
  server"). `jive-abstract-agentic-workflow` packages publish their compiled Convex component as a library. Each Jive
  account spins up a workforce, hosted locally or in the cloud. ("the deploy of a workflow
  just publishes a library. there should be an abstract-agentic-workforce which is an actual convex server which pulls
  in specific workflows. When someone creates an account on jive they spin up a workforce and that can be hosted
  locally or in the cloud.") Decomp's workflows run in a workforce of their own.
- **Decided (2026-11-28, replacing "a workforce is a Convex server"): a workforce is a Convex component too, and
  `jive-abstract-organization` is the Convex server.** The organization initializes the Convex deployment, is where people
  define their connectors (Jive's resource providers) and repos, and provides implementations of the standard pieces
  to a workforce. ("i want workforce to also be a convex component and then abstract-organization is what initializes
  a convex server. it's where people define their connectors and repos too. and then they provide implementations of
  the standard things to a workforce") So: workflow component (library) inside a workforce component (library) inside
  an organization (the Convex app, hosted locally or in the cloud).
- **Decided: a workflow takes interfaces, the organization provides the implementations.** ("as in a workflow takes an
  interface for saving files and running agents and then the organization provides the implementation") A workflow
  declares the standard interfaces it uses; the workforce passes the organization's implementations down to each
  workflow it installs. Default set: saving files, running agents, and the workers (machines) that run steps.
- **Decided (2026-11-28): an organization is a repo, and its deploy gets its Convex server from the Jive server.** It is
  a package extending `jive-abstract-organization`; on deploy, `@jive-sh/server` either provisions a new Convex
  deployment itself or uses a self-hosted one the person provides. ("that's a repo like i said and then on deploy the
  jive server provisions either a new convex server itself or someone provides the self hosted one.") This follows the
  jive skill's rule that every deploy provisions what it deploys to, through `@jive-sh/server`.
- **Decided: the workflow executes and is durable in Convex**; its tasks are rows in Convex. ("the workflow should
  execute in convex, so the task entries are entries within convex and the workflow is durable within convex.")
- **Decided: where a task's files are stored is configurable**, so files don't drive up the Convex bill. ("where files
  are stored can be a bit more configurable so people don't blow up their convex costs")
- **Decided: no feature is stripped to fit the format**; the renderer is extended so diagrams show everything above:
  typed start-event circles, step-kind icons, counts on every step and line. ("we need to get to a point where it has
  everything we want. so no stripping out features here.") The PlantUML fork built for this (jive-sh/plantuml,
  /Users/alex/github.com/open-empires/plantuml-fork) is no longer used since the switch to BPMN.

- **Decided: a change to a task is an event** that can start steps of the workflow it belongs to: linking, supplying
  Windows calls and running in the browser start when the program's built functions change, not after every function's
  task has ended. ("there'll be an event for when a task changes in some kind of way that can kick off other steps in
  the outer program as a whole workflow")
- **Decided: built beside the old platform, then everything moves at once.** ("build in parallel then migrate everything
  over once it's ready")
- **Decided: it runs on Convex, as a Convex component the agentic-workflow abstract builds, from standard building
  blocks.** ("it's probably time to make this run on convex. Can confect work here? Like ideally the abstract agentic
  workflow builds a convex component and then we provide the standard building blocks to create this") This changes the
  rule that only connectors are Convex components.

- **Decided (2026-11-28): clicking a step or a queue opens its tasks and its stats.** A step shows the tasks in it and
  its stats, at least token spend and time; a queue (a line) shows the tasks waiting on it. Every stat today's page
  shows per step (calls, cost, time per task, endings) stays available this way. ("we probably want the ability to
  click on a step or queue to get all the tasks in it plus stats like for steps the token spend and time.")
- **Decided (2026-11-28): each workflow diagram has a metric picker** (tasks, time, tokens, cost), and the chosen
  metric shows on every step and every queue where it applies: tokens and cost only on agent steps and on
  sub-workflows that contain them. A pie chart beside the task list splits the chosen metric across the workflow's
  steps. ("each workflow should have a dropdown for what metric we want to focus on like tokens or time and then that
  selected metric shows in each box and queue. tokens would only show on the agentic workflows for example. and then we
  could get a pie chart to the side above or below the task list which shows the breakdown of the metric by" step,
  corrected to "by step i meant".) Default in effect: on a queue, time is how long its tasks have waited.
- **Decided (2026-11-28): a step takes one task, but may read related tasks and record work on them.** There is no
  step that takes several tasks at once. A step reads related tasks that are waiting (for Learn from blocked, the
  functions with the same blocking mechanism) and may write fields and a note on them. When one of those tasks comes
  off the queue later, its step sees the work was already done and ends early. ("one task is dequeued, as part of that
  step it reads some other nearby or related functions it marks its own tasks and other tasks as being modified in some
  way then when those other blocked functions get dequeued the step sees work was already done on them and thus it can
  end sooner".) Its purpose is general: "to keep the workflow platform simple while giving the step logic more
  flexibility in what it can access. like imagining a sdlc workflow i bet a step working on one ticket might want to
  read and refine other related tickets".
  - A step's code can find any task of its own workflow, whatever its state, and return changes to others with its
    result. Which tasks count as related is the step's logic, never the platform's.
  - The writes to other tasks land in the same transaction as the step's own result. A failed run writes nothing, and a
    task in a step at that moment is skipped and listed on the run.
  - A field written on another task fires that task's change events, like any other change.
  - Default in effect: the service is named `Tasks`.
- **Decided (2026-11-28): each step declares what its logic can access**, and gets nothing else. ("when configuring a
  step it should be possible to configure what the logic on the step does or doesn't have access to".)
  - A step's definition lists the services it can use (agents, files, program build, tasks) and which workflows of its
    workforce it can read and change tasks in. A step that declares nothing sees only its own task.
  - The rule is enforced twice: a step whose code uses an undeclared service doesn't type-check, and at run time the
    worker gives it only what it declared, while Convex refuses a write to a workflow it can't change.
  - The step's click panel shows its access in words.
- **Decided (2026-11-28): no machine-wide CPU limit in the platform, and no special support for steps that change
  code.** ("what's special about steps that edit the service's own code? everything is a repo and it has deploy code? we
  can drop this whole cpu limit thing from the platform")
  - Load on a machine is bounded by its workers: each worker takes at most as many tasks at once as whoever runs it
    sets. A workflow's CPU budget stays.
  - A step that changes code commits to that code's repo, and the repo's own Jive pipeline checks and deploys it. The
    task waits in an end state until the deploy's result resumes it; undo is a revert through the same path.

- **Decided (2026-12-28): git-backed task affinity uses `affinityBranch` over bare git mirror volumes and disposable per-task worktrees.**
  ("why not just have like a volume with a git repo in it or something? Like a task can name a base git repo / branch (substitute for affinity key) Like an affinityBranch and then the workflow engine can keep volumes up to date with that branch as new commits land on it.")
  - Workflows and tasks declare an optional `affinityBranch?: { repo: string; branch: string }` (on steps via `maybeAffinityBranch` or per task via `tasks.create`), mapped deterministically by `formatAffinityKey` to `<repo>#<branch>` as a generic workpool `affinityKey` matched against O(1) indexed `warmKeys` (`<= 32` per worker) with instant fallback to any free eligible worker.
  - On the worker side, `GitMirrorWorkspace` keeps one shared bare git mirror per repository (`<mirrorsRoot>/<repo>.git`) on a volume several machines may mount.
  - 6.8.0 ([issue 60](https://github.com/jive-sh/workflow-platform/issues/60)) connects it to the machines the launcher starts, and replaces two parts that were wrong with two machines on one volume:
    - **Declaring it.** A step's machine names the mount that holds its mirrors (`gitMirrors`), and the step lists the repository as a git-host `repository` resource with `read`.
    - **Repository reach.** A run fetches only a repository bound to one of those resources, whatever its task's `affinityBranch` names. The organization's server checks this when it hands the task out and fails the run otherwise; the worker checks it again.
    - **Where to fetch from.** The worker fetches from the `url` that resource's `repositories.get` answers, so the platform names no git host. 6.8.0 fetches only public repositories.
    - **Checkouts.** A checkout is a `git clone --shared` on the machine's own disk, never a `git worktree` of the mirror. A worktree's record lives in the mirror, and `git worktree prune` on one machine deleted the records of another machine's checkouts.
    - **The lock.** Each mirror write holds an exclusive `flock`, which works across machines on NFS and is released when its holder dies, with a limit on how long a writer waits. The lock it replaces was taken over by its age, compared clocks across machines, and let two waiters both take it over.
    - **Garbage collection.** A mirror never collects garbage, because checkouts borrow its objects.
    - **Read-only mounts.** A read-only mount is never written. A run on one fails when the mirror is missing or older than its branch, saying which.
  - Decided (2026-12-31), the next release:
    - **Who refreshes the mirror.** The engine refreshes the mirror as commits land, through a small workflow of the platform's own whose one step runs on a machine that mounts the volume read-write. A git-host `push` event starts it, through 6.1.0's resource events. Each task still fetches before its checkout, so it never works on a commit older than its branch.
    - **Private repositories.** A private repository is read with the installation token `jive-connector-github`'s `connection.issue` already mints for a `repository` `read` grant on an App connection: one repository, read-only, at most an hour. Whether that token may be handed to a machine for the length of one task is Alex's open decision.

- **Decided (2026-12-30): a workflow says in its settings how its machines stay warm (`keepWarm`)**
  ([issue 54](https://github.com/jive-sh/workflow-platform/issues/54)). ("Probably needs to go into settings when declaring
  a workflow, setting about keeping workers warm." "Should probably be an enum so someone can permanently keep a worker
  available.")
  - `never`, the default, removes a machine once nothing waits for it, as before; the graph leaves it out, so the
    workflow keeps its version. `idle` with `seconds` keeps a machine waiting that long after each task. `always` keeps
    one machine of each step that declares one, started with no task waiting.
  - A warm machine is a VM with an image and no fixed lifetime (decided 2026-12-28: launching a warm machine is just
    launching a VM with an image, with no timeout expiry). The launcher creates it without `timeoutSeconds`; its step's
    `timeoutSeconds` limits each task instead.
  - Its session still ends: 30 minutes past one task's limit, renewed by the machine between tasks through the
    launcher's `renew`, which refuses a launch that is draining, ended or no longer its step's current assignment. A
    thread of the worker's own ends the process when the session passes its deadline without a renewal, so a hung
    machine ends itself even where the launcher may no longer remove it.
  - A waiting machine watches the launcher's live `waiting` query and never asks `take` on a short timer (2026-12-28:
    "workers should not be updating their availability every 5 seconds"). While an answer shows a task `take` gave it
    nothing for, it asks again every 60 seconds, the launcher's own turn.
  - The worker loop decides when a machine stops asking for work, the launcher decides which machines exist, and the
    connector only creates and removes what it is told to.
  - An idle warm machine never holds back another step's waiting task: the launcher drains it for the room.
  - The launcher's wake claims a workflow only while it has a machine starting or running, or a task waiting for a
    machine step whose machines are bound ([issue 66](https://github.com/jive-sh/workflow-platform/issues/66)): before,
    every wake claimed every machine workflow, 5,760 claims a day on an idle server with four of them. An `always`
    workflow with no machine is claimed every five minutes instead, since a raised budget, a lifted pause or a new binding
    enqueues nothing, so its machine starts at most about six minutes after one.

- **Decided (2026-12-30): a machine runs the platform version its organization's server runs, and a workflow package
  names only its own packages** ([issue 57](https://github.com/jive-sh/workflow-platform/issues/57)). 6.0.0 changed what
  a machine is told at start, and machines of packages that still installed 5.x ended before taking a task.
  - The launcher sets the version when it starts a machine (`JIVE_PLATFORM_VERSION`, from its own stamped
    `package.json`), so the graph never names one: a platform upgrade changes no workflow's graph or version.
    `machineCommand` installs that version and leaves out any platform version a package names. Rejected: writing the
    version into the command, which would give every machine workflow a new graph on every release, and read a nested
    copy's version where a package depends on the platform directly.
  - Each launch records the version that started it, and the launcher's check of whether a machine is still its step's
    current one compares it beside the fingerprint, so an upgrade drains the previous version's machines. The worker
    checks its own version at start and says so when it differs.
- **Decided (2026-12-30): a machine that ends before taking a task is shown with its reason, and its step is held after 3
  in a row** ([issue 57](https://github.com/jive-sh/workflow-platform/issues/57)). Without it, the launcher started a new
  machine about every two minutes for as long as the task waited.
  - The launch keeps the end of the machine's output, with session tokens removed, for members reading the workflow.
  - A held step starts nothing, `always` included, and tries one machine an hour after its last failure, so a temporary
    cause such as a registry outage doesn't stop it until a person changes something. A machine that takes a task, or a
    change of fingerprint or platform version, ends the hold.
- **Decided (2026-12-31): connectors do no authorization, so the platform decides in code which machines its launcher
  starts, reads and removes** ([issue 69](https://github.com/jive-sh/workflow-platform/issues/69); the interface is
  agreed on [jive-abstract-organization#64](https://github.com/jive-sh/jive-abstract-organization/issues/64#issuecomment-8267517115)).
  ("The connector should really get the immutable id to make things simple.")
  - The launcher proves a machine is its own from its own launch row. `workers.createBound`, `getBound` and `removeBound`
    take `{ connection, organization, id: <pool>, owner, … }` and no caller. `owner` is `workflowHolder(workflow)`, the
    holder string the connector's grants named before, kept on the row as `holder`; the connector stores it with the
    machine and compares it on each get and remove. Only the launcher calls these three.
  - Each filesystem a machine mounts carries the immutable ID its binding stores, so it mounts the share that was bound,
    never another given the same name since. A step whose filesystem binding stores none gets no machine.
  - Reading and removing a machine read the launch's row only: neither the workflow's declaration nor its binding now.
    A machine whose workflow was removed or rebound is still read and removed, since a missed removal is a machine that
    keeps costing money; one whose workflow is no longer installed is drained at once. A row of a person's machine, of
    another organization, pool or connector, or holding another workflow's owner, is never read or removed.
  - Rows keep 6.13.1's shape: the immutable IDs are read from the bindings again just before creation, never stored. A
    rollback to 6.13.1 therefore reads and removes the machines 7.0.0 started.
  - Deleted, as nothing exposes them any more: the compute functions for people and jobs (`run`, `get`, `remove`, the
    filesystem and volume ones), their `/ci/compute/*` routes, the owner's `allow`, and `provisionComputeFilesystem` with
    `workflows:provisionResource` and `prepareCompute`'s `provision`. People and jobs reach the connector through the
    organization's own connector API.
  - One switch, not a chain: an organization's connectors, the platform and the organization package go live in one
    deploy. A connector of another version refuses a call by its arguments, before running anything.
- **Default in effect (2027-01-01): a machine's bootstrap needs no root, and the whole machine runs as its image's user**
  ([jive-sh/organization#29](https://github.com/jive-sh/organization/issues/29) needs an image whose user isn't root).
  `jive-connector-digitalocean` runs the container without `--user` and with `no-new-privileges`, so the platform can't
  become root inside it; before 7.0.4, `machineCommand`'s `mkdir -p /work` was its only step that needed root.
  - `machineCommand` installs into `/work` where the user may write it (every image that runs as root, which starts as
    before), and otherwise into a new mode-700 directory from `mktemp -d`, with Bun's cache there when the home can't be
    written. The launcher is unchanged, so what it stores and asks its connector is too.
  - A step that keeps git mirrors checks at start that the image has git and that its user may write a read-write mount,
    so a machine that can't keep them ends before taking a task. A mirror lock whose file can't be opened fails at once:
    busybox's `flock` exits 1 for that as for a held lock, and was read as held.
  - Rejected: running the bootstrap as root and the step as the image's user. It needs the connector to run every
    container as root (`--user 0`), a flag its run-flag check refuses today, and a tool on the image to drop to its user
    (`setpriv`, `su-exec`, `gosu`) that most images lack, so it would change two packages to do what one can.
    Rejected too: `$HOME` as the install directory, which a user without an account doesn't have, and changing `/work`'s
    place for root images, which would move every existing machine for no gain.
  - Open, for the connector: who may write a share is set where it is made. A share a non-root image mounts read-write
    needs to be writable by that image's user, which only the connector, mounting the share on the droplet as root, can
    arrange (for example by giving the share's root to the image's configured user before `docker run`).
- **Decided (2027-01-01): connectors are stateless, so a machine's run lives on its launch row (8.0.0)**
  ([issue 78](https://github.com/jive-sh/workflow-platform/issues/78)). Alex: connectors hold nothing but the sign-in,
  offer no storage and no timers, and no connector-specific logic moves into organizations. The design, accepted on
  1 January, is posted on the issue.
  - A connector of `jive-resource-provider-compute` 0.8.0's machine contract answers only what its cloud shows:
    `createMachine`, `getMachine`, `destroyMachine` and `listMachines`, each by the worker id the launcher chose and this
    deployment's own address (`deployment`), from which, with the organization, it derives the label it puts on every
    resource it makes. So two deployments of one organization never see each other's machines.
  - The launch row keeps the rest: the hash of the one-time report secret (the secret goes to the machine alone), when
    the create was sent, the output file (session tokens removed, kept 7 days), and the removal: due, attempts, the
    last reason, and when the connector said nothing is left. The launcher's own wake is the one clock: no timer per
    machine.
  - One rule covers every failure: a launch whose create was sent ends with the connector saying nothing carrying the
    machine's label is left. A removal that leaves something is tried again after 1, 2, 4 … minutes, at most an hour,
    without end, through the machine's own connection and then the organization's others to the same account, and
    members see that the machine may still be running. An empty listing within 5 minutes of a create that lost its
    answer settles nothing. Each hour the launcher lists the pools of machines it confirmed gone that day, and removes
    one listed again; a listed machine with no launch is left to whoever made it.
  - The organization says which contract its connector has (`connector: { contract: "machine", system }` or
    `{ contract: "bound" }`), since Convex's component reference answers every function name and can't be asked. A
    launch keeps the contract it was started with: one of the bound contract is read and removed through `getBound` and
    `removeBound` to its end, and its report still goes to its connector (a tag without `/`).
  - Rejected: the launcher finding the connector's contract by itself, which no Convex call can; and a report checked
    against the machine's organization session, which a warm machine renews inside the container while the host's copy
    of it doesn't move.

## Constraints found (2026-11-27)

- **Confect 10.6.0** needs effect ~4.1 and convex ^1.48; this package and decomp-service are on effect 4.0.0, so both
  move to 4.1. Its docs show Confect only in an app, and say to configure components with plain Convex
  ([components](https://confect.dev/server/components.md)). A local test (2026-11-27, convex 1.51.0, effect 4.1.7,
  Confect 10.6.0) ran Confect-written functions inside a component, called from an app through `components.queue`, with
  Effect Schema validating their arguments. It needs the component's config named `convex.config.js`: with
  `convex.config.ts`, `confect codegen` fails ("it must default-export the app definition created by `defineApp()`",
  `@confect/cli` `ConvexConfig.discoverInstalledComponents`). With the `.js` name, Convex generates no types for the
  component, so the app sees `components.queue` as `any`. The component also needs its own `package.json`, because
  Confect requires `confect/` beside `convex/`.
- **A Convex action stops at 30 minutes** (10 in the Node runtime) and runs on Convex's servers
  ([limits](https://docs.convex.dev/production/state/limits)). Steps that run the 1999 compiler, emcc, a headless
  browser or an agent session on the repo can't run inside Convex. So Convex holds the tasks, the lines, the budgets and
  the records, and decides which task goes next; worker processes on the machines take a task from it, run the step and
  report back.

## The BPMN contract (default in effect, 2026-11-28)

Every element the system acts on binds to code explicitly, by the name of a value exported from the workflow
package's `src/index.ts`, never by its display text, through attributes in the `jive` namespace
(`xmlns:jive="https://jive.sh/schema/workflow/1"`). The first draft is
/Users/alex/github.com/open-empires/bpmn-try/diagrams/match-a-function.bpmn.

| What | BPMN element | `jive` attributes |
|---|---|---|
| The workflow | `bpmn:process` | `jive:export`, `jive:module` (its task schema, file store, budgets' defaults) |
| A task arrives | message start event | `jive:kind="task"`, `jive:schema` |
| A field of the task changes | conditional start event | `jive:kind="change"`, `jive:field`, and `jive:resumes` (the end state it resumes) when it resumes one |
| A timer | timer start event | `jive:kind="timer"` |
| A request | signal start event | `jive:kind="request"` |
| A code step | service task | `jive:kind="code"`, `jive:export` |
| An agent step | task with its generative model resources drawn in priority order | `jive:kind="agent"`, `jive:export` |
| A sub-workflow | call activity; parallel multi-instance for one task per list entry | `jive:kind="workflow"`, `jive:export`, `jive:each` |
| A decision on a step's end state | exclusive gateway with one point per outgoing route | `jive:ends` (the step), each outgoing flow named by an end state |
| An end state | end event | `jive:end` |

The compiler fails when an export is missing or its kind differs, when a branch names a state its step doesn't declare,
when a step's end state has nowhere to go, and on an unknown event or field; the editor enforces the same as rules.
Counts are live data, never in the file.

The contract has no attribute yet for a line's `limit` (1.9.0, `LineLimit` in `src/graph.ts`), so a limit is set only
in `Workflow.make`'s lines today. The inspection panel shows the limit when the reader selects the line.

## Work under way (2026-11-28)

Three threads build beside the old platform, nothing of which is imported by anything running:
- the Convex core (the standard building blocks): `@jive-sh/workflow-platform`'s next major version, plus the
  workforce and organization abstracts;
- the parser, validator and compiler of the BPMN contract: the new package `jive-abstract-agentic-workflow`;
- the [activity diagram and inspection panel](dashboard/README.md) for compiled workflow graphs.
