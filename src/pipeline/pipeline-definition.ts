import { ResolveFailed, type Document, type Marked as DocumentMark } from "scripted-yaml/core";

import { ExtractFields } from "../extract-fields.js";
import { DecideContexts } from "./decide-contexts.js";
import { DecideMarker, ExtractMarker, ShellMarker, TaskMarker, type Marked } from "./markers.js";
import { PipelineError } from "./pipeline-error.js";
import type { DecideContext, InputUse, PipelineSpec } from "./spec.js";

/** Where the file reads a variable. `within` is the `env:` key whose value reads it. */
export interface InputRead {
  name: string;
  use: InputUse;
  /** A shell `${NAME:-default}`. */
  default?: string;
  within?: string;
  /** A `when` read: the stage it is in. None for the top-level `when`. */
  stage?: string;
}

/** A variable of `$vars`. Required: neither `optional: true` nor a `default`, so a run without it is bad usage. */
export interface DeclaredVariable {
  name: string;
  required: boolean;
  default?: string;
  about?: string;
  secret: boolean;
}

type Raw = Record<string, unknown>;

/**
 * A checked pipeline: its spec, the one YAML file it runs from, and the
 * loaded scripted-yaml document that computes its formulas for a run.
 */
export class PipelineDefinition {
  constructor(
    readonly spec: PipelineSpec,
    /** The file with `$extends` and overrides applied. It needs nothing else to run. */
    readonly text: string,
    /** Every variable the file reads, and where. */
    readonly reads: InputRead[],
    private readonly document: Document,
    private readonly markers: Map<string, Marked>,
  ) {
    this.found();
  }

  /** The checks the runner makes before the first stage, by prerequisite: `$value!sh`, `$value!file`, `$value!changes`, `$value!extract`. */
  checks(): Map<string, Marked> {
    return new Map(this.markers);
  }

  /** The variables `$vars` declares, with what a UI needs to ask for one. */
  variables(): DeclaredVariable[] {
    return this.document.variables
      .filter((variable) => !variable.host)
      .map((variable) => {
        const declared: DeclaredVariable = { name: variable.name, required: variable.required, secret: variable.secret };
        if (variable.default !== undefined && variable.default !== null) declared.default = String(variable.default);
        if (variable.about !== undefined) declared.about = variable.about;
        return declared;
      });
  }

  /** The `default` of each variable `$vars` declares: a stage's shell sees it when no one set the variable. */
  defaults(): Record<string, string> {
    return Object.fromEntries(this.variables().flatMap((variable) => (variable.default === undefined ? [] : [[variable.name, variable.default]])));
  }

  /**
   * Runs the file's `$tests`: each gives variables and the values it expects.
   * Call it before the checks: an unchecked check reads as false, as a test says.
   */
  async test(): Promise<Array<{ about: string; failures: string[] }>> {
    return (await this.document.test()).map(({ about, failures }) => ({ about, failures }));
  }

  /** Every formula and `{{ }}` computed with these variables. Checks the runner has not made read as false. */
  values(vars: Record<string, string | undefined>): PipelineValues {
    this.found();
    try {
      return new PipelineValues(this.spec, this.document.resolve({ vars }) as Raw, this.reasons(), this.answers());
    } catch (err) {
      if (err instanceof ResolveFailed) throw new PipelineError(err.message);
      throw err;
    }
  }

  /**
   * What a formula reads for a `$value!extract`: the values once every one was found, else null,
   * so `prerequisites.git.sha` is null until then and `prerequisites.git != null` says if they were.
   * For a `$value!decide`: the answer, true for yes, once asked; false before.
   */
  private found(): void {
    for (const [name, check] of this.markers) {
      if (check instanceof ExtractMarker) {
        const mark = this.mark(`prerequisites.${name}.$value!extract`);
        if (mark) mark.value = check.values ? { ...check.values } : null;
      } else if (check instanceof DecideMarker) {
        const mark = this.mark(`prerequisites.${name}.$value!decide`);
        if (mark) mark.value = check.passed === true;
      }
    }
  }

  /** Whether each `$value!decide` and `$value!extract` passed: their results hold the question and the task, not the answer. */
  private answers(): Record<string, boolean> {
    const answers: Record<string, boolean> = {};
    for (const [name, check] of this.markers) {
      if (check instanceof DecideMarker || check instanceof ExtractMarker) answers[name] = check.passed === true;
    }
    return answers;
  }

  /** What a `$value!extract` that did not pass says: the values it did not find. */
  private reasons(): Record<string, string> {
    const reasons: Record<string, string> = {};
    for (const [name, check] of this.markers) {
      const gate = this.spec.prerequisites[name];
      if (!(check instanceof ExtractMarker) || !gate?.extract) continue;
      reasons[name] = check.reason(gate.message, ExtractFields.names(gate.extract.values));
    }
    return reasons;
  }

  private mark(path: string): DocumentMark | undefined {
    return this.document.marked.find((mark) => mark.path === path);
  }
}

/** What a stage's additions add to one run: their context, and the commands around a `run!sh`. */
export interface StageAdded {
  context: DecideContext;
  before: AddedCommand[];
  after: AddedCommand[];
}

export interface AddedCommand {
  /** The addition's name. */
  name: string;
  command: string;
}

interface Addition {
  name: string;
  run: unknown;
  context: unknown;
}

/** One run's values of a pipeline: what passes, what runs, the texts with `{{ }}` filled in. */
export class PipelineValues {
  constructor(
    private readonly spec: PipelineSpec,
    private readonly data: Raw,
    /** A prerequisite's message for this run, where it is not the one written. */
    private readonly reasons: Record<string, string> = {},
    /** Whether each `$value!decide` and `$value!extract` passed. */
    private readonly answers: Record<string, boolean> = {},
  ) {}

  passes(name: string): boolean {
    if (name in this.answers) return this.answers[name]!;
    const gate = (this.data.prerequisites as Raw | undefined)?.[name];
    const value = PipelineValues.isRecord(gate) ? gate.$value : gate;
    return this.truth(value, `prerequisite "${name}"`, this.spec.prerequisites[name]?.formula);
  }

  /** The top-level `when`. */
  runs(): boolean {
    return this.truth(this.data.when ?? true, "when", this.spec.condition);
  }

  stageRuns(id: string): boolean {
    const stage = this.stage(id);
    return this.truth(stage.when ?? true, `stage "${id}" when`, this.spec.stages.find((spec) => spec.id === id)?.condition);
  }

  /** Why `when` is false: the message of the first prerequisite it reads that does not pass. */
  reason(names: string[], formula: string | undefined): string {
    const closed = names.find((name) => !this.passes(name));
    if (closed) return this.reasons[closed] ?? this.spec.prerequisites[closed]!.message;
    return `when is false: ${formula ?? ""}`.trim();
  }

  /** A stage's task, its question or what it extracts, with its additions, `{{ }}` filled in. */
  task(id: string): string {
    return this.withAdditions(id, PipelineValues.text(this.stage(id).run));
  }

  /** A task stage's `print`, `{{ }}` filled in: how its answer looks. Empty when it has none. */
  print(id: string): string {
    const print = this.stage(id).print;
    return print === undefined || print === null ? "" : String(print).trim();
  }

  /** A stage's or a prerequisite's decide: the question, with a stage's additions, and the context, `{{ }}` filled in. */
  decide(id: string, prerequisite = false): { question: string; context: DecideContext } {
    const run = prerequisite ? PipelineValues.value((this.data.prerequisites as Raw | undefined)?.[id]) : this.stage(id).run;
    if (!(run instanceof DecideMarker)) return { question: "", context: DecideContexts.empty() };
    const question = String(run.question ?? "");
    return { question: prerequisite ? question : this.withAdditions(id, question), context: DecideContexts.read(run.context, String) };
  }

  /**
   * What a stage's additions add for this run: those whose `$if!` holds, in order. The context
   * of the `append` ones; and for a `run!sh` stage, the commands to run before and after its own.
   */
  added(id: string): StageAdded {
    const prepend = this.additions(id, "prepend");
    const append = this.additions(id, "append");
    const commands = (additions: Addition[]) =>
      additions.flatMap(({ name, run }) => (run instanceof ShellMarker && typeof run.command === "string" ? [{ name, command: run.command }] : []));
    return {
      context: DecideContexts.merge(...append.map(({ context }) => DecideContexts.read(context, String))),
      before: commands(prepend),
      after: commands(append),
    };
  }

  /** The names of a stage's additions that apply to this run. */
  applied(id: string): string[] {
    return [...this.additions(id, "prepend"), ...this.additions(id, "append")].map(({ name }) => name);
  }

  /** The prepend texts, the text, the append texts, a blank line between each. */
  private withAdditions(id: string, text: string): string {
    const texts = (additions: Addition[]) => additions.map(({ run }) => PipelineValues.text(run).trim()).filter(Boolean);
    return [...texts(this.additions(id, "prepend")), text, ...texts(this.additions(id, "append"))].join("\n\n");
  }

  /** A `$if!` that does not hold has dropped its addition from the map already. */
  private additions(id: string, side: "prepend" | "append"): Addition[] {
    const map = this.stage(id)[side];
    if (!PipelineValues.isRecord(map)) return [];
    return Object.entries(map).flatMap(([name, entry]) => (PipelineValues.isRecord(entry) ? [{ name, run: entry.run, context: entry.context }] : []));
  }

  /** What a prerequisite's `$value!extract` is to find, `{{ }}` filled in. */
  extracts(name: string): string {
    return PipelineValues.text(PipelineValues.value((this.data.prerequisites as Raw | undefined)?.[name]));
  }

  private static value(gate: unknown): unknown {
    return PipelineValues.isRecord(gate) ? gate.$value : gate;
  }

  private static text(run: unknown): string {
    if (run instanceof TaskMarker) return String(run.text ?? "");
    if (run instanceof DecideMarker) return String(run.question ?? "");
    if (run instanceof ExtractMarker) return String(run.what ?? "");
    return "";
  }

  summary(): string | undefined {
    const summary = this.data.summary;
    return summary === undefined || summary === null ? undefined : String(summary);
  }

  /** `env:` as the shell gets it. A value that is null is not set. */
  env(): Record<string, string> {
    return PipelineValues.texts(this.data.env);
  }

  packages(): Record<string, string> {
    return PipelineValues.texts(this.data.packages);
  }

  private stage(id: string): Raw {
    const stages = Array.isArray(this.data.stages) ? (this.data.stages as Raw[]) : [];
    return stages.find((stage) => stage.id === id) ?? {};
  }

  // A check reads as "1" or "0"; a formula has to say true or false.
  private truth(value: unknown, what: string, formula?: string): boolean {
    if (value === true || value === "1") return true;
    if (value === false || value === "0") return false;
    throw new PipelineError(`${what} is ${JSON.stringify(value ?? null)}, not true or false: ${formula ?? ""}. Compare a variable with null: vars.NAME != null`);
  }

  private static texts(value: unknown): Record<string, string> {
    if (!PipelineValues.isRecord(value)) return {};
    const texts: Record<string, string> = {};
    for (const [key, item] of Object.entries(value)) if (item !== null && item !== undefined) texts[key] = String(item);
    return texts;
  }

  private static isRecord(value: unknown): value is Raw {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}
