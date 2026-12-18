import type { ChannelEvent } from "@aliou/pi-durable-channels";

const MAX_TASKS = 50;
const HEAD_TASKS = 10;
const MAX_DETAILS = 300;
const WORKING = "Working…";
const MAX_TITLE = 60;

export type PlanStep = {
  id: string;
  title: string;
  status: "in_progress" | "complete" | "error";
  details?: string;
  narration?: boolean;
};

export type PlanOutcome = "done" | "stopped" | "failed";

const TITLES: Readonly<Record<PlanOutcome, (steps: number) => string>> = {
  done: (steps) => `Done: ${steps} ${steps === 1 ? "step" : "steps"}`,
  stopped: (steps) =>
    `Stopped after ${steps} ${steps === 1 ? "step" : "steps"}`,
  failed: (steps) => `Failed after ${steps} ${steps === 1 ? "step" : "steps"}`,
};

function oneLine(value: string): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > MAX_TITLE ? `${flat.slice(0, MAX_TITLE)}…` : flat;
}

function titleOf(name: string, args: unknown): string {
  const values =
    typeof args === "object" && args !== null ? Object.values(args) : [];
  const first = values.find((value) => typeof value === "string");
  return typeof first === "string" ? oneLine(`${name} ${first}`) : name;
}

function narrationStep(id: string, text: string): PlanStep {
  return {
    id,
    title: oneLine(text),
    status: "complete",
    details: boundedDetails(text),
    narration: true,
  };
}

function boundedDetails(text: string) {
  return text.length > MAX_DETAILS ? `${text.slice(0, MAX_DETAILS)}…` : text;
}

function richText(text: string) {
  return {
    type: "rich_text",
    elements: [
      { type: "rich_text_section", elements: [{ type: "text", text }] },
    ],
  };
}

function taskOf(step: PlanStep) {
  return {
    task_id: step.id,
    title: step.title,
    status: step.status,
    ...(step.narration === true ? { hide_title: true } : {}),
    ...(step.details === undefined ? {} : { details: richText(step.details) }),
  };
}

function tasksOf(steps: readonly PlanStep[]) {
  if (steps.length <= MAX_TASKS) return steps.map(taskOf);
  const tail = steps.slice(steps.length - (MAX_TASKS - HEAD_TASKS - 1));
  const hidden = steps.length - HEAD_TASKS - tail.length;
  const folded = {
    task_id: "folded",
    title: `… ${hidden} more steps`,
    status: "complete",
  };
  return [
    ...steps.slice(0, HEAD_TASKS).map(taskOf),
    folded,
    ...tail.map(taskOf),
  ];
}

function settle(steps: Map<string, PlanStep>, outcome: PlanOutcome): void {
  const status = outcome === "done" ? "complete" : "error";
  for (const [id, step] of steps)
    if (step.status === "in_progress") steps.set(id, { ...step, status });
}

export function planSteps(
  existing: readonly PlanStep[],
  progress: readonly ChannelEvent[],
): PlanStep[] {
  const steps = new Map(existing.map((step) => [step.id, step]));
  for (const event of progress) {
    switch (event.type) {
      case "text":
        steps.set(event.id, narrationStep(event.id, event.text));
        break;
      case "tool_started":
        steps.set(event.id, {
          id: event.id,
          title: titleOf(event.name, event.args),
          status: "in_progress",
        });
        break;
      case "tool_finished": {
        const step = steps.get(event.id);
        if (step !== undefined)
          steps.set(event.id, {
            ...step,
            status: event.isError ? "error" : "complete",
          });
        break;
      }
    }
  }
  return [...steps.values()];
}

export function planContent(steps: readonly PlanStep[], outcome?: PlanOutcome) {
  const known = new Map(steps.map((step) => [step.id, step]));
  if (outcome !== undefined) settle(known, outcome);
  const title =
    outcome === undefined
      ? WORKING
      : TITLES[outcome](steps.filter((step) => !step.narration).length);
  return {
    text: title,
    blocks: [{ type: "plan", title, tasks: tasksOf([...known.values()]) }],
  };
}
