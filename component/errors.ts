import { Data } from "effect";

export class WorkflowNotRegistered extends Data.TaggedError("WorkflowNotRegistered")<{ readonly workflow: string }> {
  override get message() {
    return `workflow ${this.workflow} is not registered`;
  }
}

export class InvalidGraph extends Data.TaggedError("InvalidGraph")<{ readonly workflow: string; readonly problems: ReadonlyArray<string> }> {
  override get message() {
    return `workflow ${this.workflow} is invalid: ${this.problems.join("; ")}`;
  }
}

export class StepNotFound extends Data.TaggedError("StepNotFound")<{ readonly workflow: string; readonly step: string }> {
  override get message() {
    return `workflow ${this.workflow} has no step ${this.step}`;
  }
}

export class UnknownStep extends Data.TaggedError("UnknownStep")<{
  readonly workflow: string;
  readonly step: string;
  readonly steps: ReadonlyArray<string>;
}> {
  override get message() {
    return `workflow ${this.workflow} has no step ${this.step}; its steps are ${this.steps.join(", ")}`;
  }
}

export class UnknownEndState extends Data.TaggedError("UnknownEndState")<{ readonly workflow: string; readonly step: string; readonly endState: string }> {
  override get message() {
    return `step ${this.step} of workflow ${this.workflow} has no end state ${this.endState}`;
  }
}

export class UnknownEvent extends Data.TaggedError("UnknownEvent")<{ readonly workflow: string; readonly event: string }> {
  override get message() {
    return `workflow ${this.workflow} has no event ${this.event} that creates tasks`;
  }
}

export class TaskNotFound extends Data.TaggedError("TaskNotFound")<{ readonly task: string }> {
  override get message() {
    return `task ${this.task} does not exist`;
  }
}

export class InvalidTaskFields extends Data.TaggedError("InvalidTaskFields")<{ readonly task: string; readonly problem: string }> {
  override get message() {
    return `task ${this.task} has invalid fields: ${this.problem}`;
  }
}

export class StepRunNotRunning extends Data.TaggedError("StepRunNotRunning")<{ readonly run: string; readonly status: string }> {
  override get message() {
    return `step run ${this.run} is ${this.status}, not running`;
  }
}

export class TaskInProgress extends Data.TaggedError("TaskInProgress")<{ readonly task: string; readonly step: string }> {
  override get message() {
    return `task ${this.task} is in step ${this.step} now, so it cannot be sent back until that step ends`;
  }
}

export class TaskWithdrawn extends Data.TaggedError("TaskWithdrawn")<{ readonly task: string; readonly endState: string }> {
  override get message() {
    return `task ${this.task} was withdrawn to ${this.endState}, so it is never sent back`;
  }
}

export class EndStateNotFinal extends Data.TaggedError("EndStateNotFinal")<{ readonly workflow: string; readonly endState: string }> {
  override get message() {
    return `workflow ${this.workflow} has no final end state ${this.endState}: a withdrawn task goes to one of its end states that no line leaves and no change event resumes`;
  }
}

export class InvalidAffinityBranch extends Data.TaggedError("InvalidAffinityBranch")<{
  readonly workflow: string;
  readonly problems: ReadonlyArray<string>;
}> {
  override get message() {
    return `invalid affinityBranch for workflow ${this.workflow}: ${this.problems.join("; ")}`;
  }
}

export class InvalidResourceEvent extends Data.TaggedError("InvalidResourceEvent")<{
  readonly workflow: string;
  readonly reason: string;
}> {
  override get message() {
    return `invalid resource event for workflow ${this.workflow}: ${this.reason}`;
  }
}

export type EngineError =
  | WorkflowNotRegistered
  | InvalidGraph
  | StepNotFound
  | UnknownStep
  | UnknownEndState
  | UnknownEvent
  | TaskNotFound
  | InvalidTaskFields
  | StepRunNotRunning
  | TaskInProgress
  | TaskWithdrawn
  | EndStateNotFinal
  | InvalidAffinityBranch
  | InvalidResourceEvent;
