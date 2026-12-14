import { Expression, type Document } from "scripted-yaml/core";

import { ExtractFields } from "../extract-fields.js";
import { DecideContexts } from "./decide-contexts.js";
import { Duration } from "./duration.js";
import { ChangesMarker, DecideMarker, ExtractMarker, FileMarker, Marked, ShellMarker, TaskMarker } from "./markers.js";
import { PipelineDefinition, type InputRead } from "./pipeline-definition.js";
import type { Path } from "./pipeline-source.js";
import type { ChangesSpec, DecideContext, DecideSpec, ExtractSpec, GateSpec, PipelineSpec, StageAddition, StageSpec, StopOn } from "./spec.js";
import { Variables } from "./variables.js";

/** `pipeline.json` and the summary's own files live beside the stages' files. */
const RESERVED_IDS = ["pipeline", "summary"];
const CHANGES_KEYS = ["paths", "ignore", "min_files"];
const STAGE_EMOJIS = ["🔹", "🔸", "🧪", "🔍", "🛠️", "📋", "🚀", "🧭", "📦", "🧩", "🎯", "⚙️"];

type Raw = Record<string, unknown>;
type Fail = (message: string, at?: Path) => never;

/**
 * A loaded pipeline file into a `PipelineSpec`: the checks the DSL cannot
 * make (ids, sessions, timeouts, the values of markers), the defaults, and
 * which prerequisites and variables each part reads.
 */
export class PipelineBuilder {
  private readonly reads: InputRead[] = [];
  private readonly markers = new Map<string, Marked>();
  private prerequisites: Record<string, GateSpec> = {};

  constructor(
    private readonly document: Document,
    private readonly text: string,
    private readonly name: string | undefined,
    private readonly fail: Fail,
  ) {}

  build(): PipelineDefinition {
    const data = this.document.data as Raw;
    const secrets = new Set(this.document.variables.filter((variable) => variable.secret).map((variable) => variable.name));
    const raw = PipelineBuilder.isRecord(data.prerequisites) ? data.prerequisites : {};
    for (const [name, gate] of Object.entries(raw)) this.prerequisites[name] = this.gate(name, gate, secrets);
    for (const gate of Object.values(this.prerequisites)) gate.needs = gate.needs.filter((name) => name in this.prerequisites);

    if (!Array.isArray(data.stages) || data.stages.length === 0) this.fail("stages must be a non-empty list", ["stages"]);
    const stages = (data.stages as unknown[]).map((value, index) => {
      if (!PipelineBuilder.isRecord(value)) return this.fail(`stage ${index + 1} must be a mapping`, ["stages", index]);
      return this.stage(value, index);
    });
    const ids = new Set<string>();
    for (const stage of stages) {
      if (ids.has(stage.id)) this.fail(`two stages are called "${stage.id}"`, ["stages", stage.id, "id"]);
      ids.add(stage.id);
    }
    stages.forEach((stage, index) => this.contextOf(stage, stages.slice(0, index)));

    const when = this.condition(data.when, "when", ["when"]);
    const spec: PipelineSpec = {
      name: this.plain(data.name, "name", ["name"]) ?? this.name ?? "pipeline",
      description: this.plain(data.description, "description", ["description"]) ?? "",
      target: this.plain(data.target, "target", ["target"]),
      summary: this.written(data.summary, "summary", ["summary"]),
      env: this.values(data.env, "env"),
      packages: this.values(data.packages, "packages"),
      prerequisites: this.prerequisites,
      when: when.names,
      stages,
    };
    if (when.formula !== undefined) spec.condition = when.formula;
    return new PipelineDefinition(spec, this.text, this.reads, this.document, this.markers);
  }

  private gate(name: string, value: unknown, secrets: Set<string>): GateSpec {
    const at: Path = ["prerequisites", name];
    const where = `prerequisite "${name}"`;
    if (!/^[a-z][a-z0-9_]*$/.test(name)) this.fail(`${where}: a name is lowercase words joined by underscores, like ${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`, at);
    const gate = value as Raw;
    const check = gate.$value;
    const message = this.plain(gate.message, `${where} message`, [...at, "message"]);
    const spec: GateSpec = { message: message ?? "", env: [], needs: [], secret: false };
    if (check instanceof Expression) {
      spec.formula = check.source;
      for (const read of check.reads) this.read(read, "prerequisite", (variable) => spec.env.push(variable), (other) => spec.needs.push(other));
    } else if (check instanceof ShellMarker) {
      spec.run = this.plain(check.command, `${where} $value!sh`, [...at, "$value"]) ?? "";
      this.shell(spec.run, "run");
    } else if (check instanceof FileMarker) {
      spec.file = this.list(check.paths, `${where} $value!file`, [...at, "$value"]);
    } else if (check instanceof ChangesMarker) {
      spec.changes = this.changes(check.rule, where, [...at, "$value"]);
    } else if (check instanceof ExtractMarker) {
      spec.extract = this.extract(check, `${where} $value!extract`, [...at, "$value"]);
      if (message === undefined) spec.message = ExtractMarker.notFound(ExtractFields.names(spec.extract.values));
    } else if (check instanceof DecideMarker) {
      spec.decide = this.decide(check, `${where} $value!decide`, [...at, "$value"]);
      const { context } = spec.decide;
      if (context.stages.length || context.sessions.length) this.fail(`${where} $value!decide is asked before the first stage: its context takes files and sh, not stages or sessions`, [...at, "$value"]);
      if (!context.files.length && !context.sh.length) this.fail(`${where} $value!decide needs context: files or sh for the model to judge`, [...at, "$value"]);
    } else {
      this.fail(`${where}: $value is a formula ($value!:) or a check ($value!sh:, $value!file:, $value!changes:, $value!decide:, $value!extract:)`, [...at, "$value"]);
    }
    if (message === undefined && !spec.extract) this.fail(`${where} needs a message: what to do when it does not pass`, at);
    if (check instanceof Marked) this.markers.set(name, check);
    spec.env = [...new Set(spec.env)];
    spec.secret = spec.env.some((variable) => secrets.has(variable));
    return spec;
  }

  private changes(value: unknown, where: string, at: Path): ChangesSpec {
    if (!PipelineBuilder.isRecord(value)) return this.fail(`${where} changes must be a mapping`, at);
    for (const key of Object.keys(value)) if (!CHANGES_KEYS.includes(key)) this.fail(`${where} changes has an unknown key "${key}"`, [...at, key]);
    const rule: ChangesSpec = {};
    if (value.paths !== undefined) rule.paths = this.list(value.paths, `${where} paths`, [...at, "paths"]);
    if (value.ignore !== undefined) rule.ignore = this.list(value.ignore, `${where} ignore`, [...at, "ignore"]);
    if (value.min_files !== undefined) {
      if (!Number.isInteger(value.min_files) || (value.min_files as number) < 1) this.fail(`${where} min_files must be a whole number above 0`, [...at, "min_files"]);
      rule.min_files = value.min_files as number;
    }
    return rule;
  }

  private stage(value: Raw, index: number): StageSpec {
    const id = value.id;
    if (typeof id !== "string" || !PipelineBuilder.isSlug(id)) {
      return this.fail(`stage ${index + 1} needs an id of lowercase words joined by dashes`, ["stages", index, "id"]);
    }
    const at: Path = ["stages", id];
    const where = `stage "${id}"`;
    if (RESERVED_IDS.includes(id)) this.fail(`${where}: "${id}" is reserved`, [...at, "id"]);
    const run = value.run;
    if (!(run instanceof ShellMarker || run instanceof TaskMarker || run instanceof DecideMarker || run instanceof ExtractMarker)) {
      return this.fail(`${where} runs something: run!task: <task>, run!sh: <command>, run!decide: { question } or run!extract: { what, values }`, [...at, "run"]);
    }
    if (value.session !== undefined && run instanceof DecideMarker) this.fail(`${where}: run!decide has no session, a decision model does not chat`, [...at, "session"]);
    if (value.each_line !== undefined && value.each_file !== undefined) this.fail(`${where} can loop over each_line or each_file, not both`, at);

    const when = this.condition(value.when, `${where} when`, [...at, "when"], id);
    const stage: StageSpec = {
      id,
      title: this.plain(value.title, `${where} title`, [...at, "title"]) || PipelineBuilder.titleOf(id),
      emoji: this.plain(value.emoji, `${where} emoji`, [...at, "emoji"]) || PipelineBuilder.emojiOf(id),
      inputs: this.list(value.inputs, `${where} inputs`, [...at, "inputs"]),
      outputs: this.list(value.outputs, `${where} outputs`, [...at, "outputs"]),
      when: when.names,
      stopOn: this.list(value.stopOn, `${where} stopOn`, [...at, "stopOn"]) as StopOn[],
      optional: false,
    };
    if (when.formula !== undefined) stage.condition = when.formula;
    if (value.optional !== undefined) {
      if (typeof value.optional !== "boolean") this.fail(`${where} optional must be true or false`, [...at, "optional"]);
      stage.optional = value.optional;
    }
    // A failed stage stops the pipeline, unless it is optional or says to go on.
    const goesOn = stage.optional || value.continueOn === "fail";
    if (goesOn && stage.stopOn.includes("fail")) this.fail(`${where} cannot both stop and go on after a fail`, [...at, "stopOn"]);
    if (!goesOn && !stage.stopOn.includes("fail")) stage.stopOn = ["fail", ...stage.stopOn];

    if (run instanceof DecideMarker) stage.decide = this.decide(run, `${where} run!decide`, [...at, "run"]);
    else if (run instanceof TaskMarker) stage.task = this.written(run.text, `${where} run!task`, [...at, "run"], "task") ?? "";
    else if (run instanceof ExtractMarker) stage.extract = this.extract(run, `${where} run!extract`, [...at, "run"]);
    else {
      stage.run = this.plain(run.command, `${where} run!sh`, [...at, "run"]) ?? "";
      this.shell(stage.run, "run");
    }
    if (value.session !== undefined) {
      const session = this.plain(value.session, `${where} session`, [...at, "session"]);
      if (!session || !PipelineBuilder.isSlug(session)) this.fail(`${where} session must be lowercase words joined by dashes`, [...at, "session"]);
      stage.session = session;
    }
    if (value.each_line !== undefined) stage.each_line = this.plain(value.each_line, `${where} each_line`, [...at, "each_line"]);
    if (value.each_file !== undefined) stage.each_file = this.plain(value.each_file, `${where} each_file`, [...at, "each_file"]);
    if (value.timeout !== undefined) {
      if (!Duration.ms(value.timeout)) this.fail(`${where} timeout must look like 90s, 30m or 1h`, [...at, "timeout"]);
      stage.timeout = value.timeout as string | number;
    }
    if (value.print !== undefined && value.print !== null) {
      if (!(run instanceof TaskMarker)) this.fail(`${where}: print says how an agent's answer looks; only a run!task stage has one`, [...at, "print"]);
      const print = this.written(value.print, `${where} print`, [...at, "print"], "task");
      if (print?.trim()) stage.print = print;
    }
    for (const side of ["prepend", "append"] as const) {
      const additions = this.additions(value[side], side, run, where, at);
      if (additions) stage[side] = additions;
    }
    return stage;
  }

  /**
   * `prepend:` or `append:`, a map of named additions. Each one's `run` is marked like the stage's:
   * a `run!task` adds to a task, a `run!sh` runs a command. Its `context` goes under `append` only:
   * it is read when the stage starts, as blocks after the stage's own text.
   */
  private additions(value: unknown, side: "prepend" | "append", run: Marked, where: string, at: Path): StageAddition[] | undefined {
    if (value === undefined || value === null) return undefined;
    const kind = run.marker;
    if (!PipelineBuilder.isRecord(value)) return this.fail(`${where} ${side} is a map of named additions: ${side}: { name: { run!${kind}: … } }`, [...at, side]);
    const use: InputRead["use"] = kind === "sh" ? "run" : "task";
    return Object.entries(value).map(([name, entry]) => {
      const here: Path = [...at, side, name];
      const what = `${where} ${side}.${name}`;
      if (!PipelineBuilder.isRecord(entry)) return this.fail(`${what} is a map: run!${kind}, ${side === "append" ? "context, " : ""}$if!`, here);
      const addition: StageAddition = { name };
      for (const [key, negate] of [["$if", false], ["$unless", true]] as const) {
        const condition = entry[key];
        if (!(condition instanceof Expression)) continue;
        for (const read of condition.reads) this.read(read, use, () => {}, () => {});
        addition.condition = negate ? `not(${condition.source})` : condition.source;
      }
      if (entry.run !== undefined) addition.run = this.addedRun(entry.run, run, what, [...here, "run"], use);
      if (entry.context !== undefined) {
        if (side === "prepend") this.fail(`${what}: context goes under append, after the stage's own text`, [...here, "context"]);
        if (run instanceof ShellMarker) this.fail(`${what}: a run!sh stage takes no context, it is no prompt`, [...here, "context"]);
        addition.context = this.context(entry.context, what, [...here, "context"]);
      }
      if (addition.run === undefined && addition.context === undefined) this.fail(`${what} adds run!${kind}${side === "append" && kind !== "sh" ? " or context" : ""}`, here);
      return addition;
    });
  }

  /** The `run` of an addition: the stage's marker, with the text or the command to add. */
  private addedRun(value: unknown, run: Marked, what: string, at: Path, use: InputRead["use"]): string {
    const kind = run.marker;
    if (!(value instanceof Marked)) return this.fail(`${what} run is marked like the stage's: run!${kind}`, at);
    if (value.marker !== kind) return this.fail(`${what}: run!${value.marker} cannot add to a run!${kind} stage; write run!${kind}`, at);
    if (value instanceof ShellMarker) {
      const command = this.plain(value.command, `${what} run!sh`, at) ?? "";
      this.shell(command, "run");
      return command;
    }
    if (value instanceof TaskMarker) return this.written(value.text, `${what} run!task`, at, use) ?? "";
    const only = value instanceof DecideMarker ? "question" : "what";
    const map = (value as DecideMarker | ExtractMarker).value;
    for (const key of Object.keys(PipelineBuilder.isRecord(map) ? map : {})) {
      if (key === only) continue;
      const belongs = key === "context" ? "context goes beside run, as context:" : `${key} is the stage's`;
      this.fail(`${what} run!${kind} adds to the ${only}: { ${only}: … }; ${belongs}`, [...at, key]);
    }
    const text = value instanceof DecideMarker ? value.question : (value as ExtractMarker).what;
    return this.written(text, `${what} run!${kind} ${only}`, [...at, only], use) ?? "";
  }

  /** `run!decide:` or `$value!decide:`, its shape already checked by the DSL. */
  private decide(marker: DecideMarker, what: string, at: Path): DecideSpec {
    const spec: DecideSpec = { question: this.written(marker.question, `${what} question`, [...at, "question"], "task") ?? "", context: this.context(marker.context, what, [...at, "context"]) };
    const threshold = marker.threshold;
    if (threshold !== undefined && threshold !== null) {
      if (typeof threshold !== "number" || threshold <= 0 || threshold >= 1) this.fail(`${what} threshold is a probability between 0 and 1, like 0.7`, [...at, "threshold"]);
      spec.threshold = threshold;
    }
    return spec;
  }

  /** Each kind of context, one entry or a list. `{{ }}` is filled in for a run. */
  private context(value: unknown, what: string, at: Path): DecideContext {
    const context = DecideContexts.read(value, (item, kind, index) => this.written(item, `${what} context.${kind}`, [...at, kind, index], "task") ?? "");
    for (const command of context.sh) this.shell(command, "run");
    return context;
  }

  /**
   * A context names earlier stages and their sessions: a decide stage's, and that of each `append` addition.
   * Without context a decide judges its inputs.
   */
  private contextOf(stage: StageSpec, earlier: StageSpec[]): void {
    for (const addition of stage.append ?? []) {
      if (addition.context) this.earlier(addition.context, earlier, `stage "${stage.id}" append.${addition.name}`, ["stages", stage.id, "append", addition.name, "context"]);
    }
    const decide = stage.decide;
    if (!decide) return;
    const at: Path = ["stages", stage.id, "run"];
    const where = `stage "${stage.id}" run!decide`;
    this.earlier(decide.context, earlier, where, at);
    if (DecideContexts.isEmpty(decide.context) && stage.inputs.length === 0) this.fail(`${where} needs context: stages, sessions, files or sh, or inputs for the model to judge`, at);
  }

  private earlier(context: DecideContext, earlier: StageSpec[], where: string, at: Path): void {
    for (const id of context.stages) {
      if (id.includes("{{")) continue;
      if (!earlier.some((other) => other.id === id)) this.fail(`${where}: context stage "${id}" is not a stage before it`, at);
    }
    for (const session of context.sessions) {
      if (session.includes("{{")) continue;
      if (!earlier.some((other) => other.session === session)) this.fail(`${where}: context session "${session}" is not the session of a stage before it`, at);
    }
  }

  /** `run!extract:` or `$value!extract:`: what to find, and the values. */
  private extract(marker: ExtractMarker, what: string, at: Path): ExtractSpec {
    return { what: this.written(marker.what, `${what} what`, [...at, "what"], "task") ?? "", values: this.fields(marker.fields, `${what} values`, [...at, "values"]) };
  }

  /**
   * The values of `run!extract:` or `$value!extract:`: a map of a name to what the value is. A name is
   * what a formula reads, `prerequisites.git.pr_url`, so it has no dash.
   */
  private fields(value: unknown, what: string, at: Path): string[] {
    if (!PipelineBuilder.isRecord(value) || Object.keys(value).length === 0) return this.fail(`${what} is a map of the values to find: { sha: the commit under test }`, at);
    const lines: string[] = [];
    for (const [name, description] of Object.entries(value)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) this.fail(`${what}: "${name}" is not a name a formula can read; use letters, digits and underscores`, [...at, name]);
      if (description instanceof Expression) this.fail(`${what}.${name} is plain text: no {{ }}`, [...at, name]);
      if (typeof description !== "string" || !description.trim()) this.fail(`${what}.${name} says what the value is, as text`, [...at, name]);
      lines.push(`${name}: ${description.trim()}`);
    }
    const fields = ExtractFields.parse(lines, what);
    if (typeof fields === "string") return this.fail(fields, at);
    return lines;
  }

  /** A `when!` formula, and the prerequisites it reads: directly, and through the prerequisites it reads. */
  private condition(value: unknown, what: string, at: Path, stage?: string): { formula?: string; names: string[] } {
    if (value === undefined || value === null) return { names: [] };
    if (!(value instanceof Expression)) return this.fail(`${what} is a formula: when!: prerequisites.a and prerequisites.b`, at);
    const direct: string[] = [];
    const reads = this.reads.length;
    for (const read of value.reads) this.read(read, "when", () => {}, (name) => direct.push(name));
    if (stage !== undefined) for (const read of this.reads.slice(reads)) read.stage = stage;
    const names: string[] = [];
    const add = (name: string) => {
      if (names.includes(name) || !(name in this.prerequisites)) return;
      names.push(name);
      for (const other of this.prerequisites[name]!.needs) add(other);
    };
    for (const name of direct) add(name);
    return { formula: value.source, names };
  }

  /** A formula's read: `vars.NAME` is an input, `prerequisites.name` another prerequisite. */
  private read(read: string, use: InputRead["use"], variable: (name: string) => void, prerequisite: (name: string) => void, within?: string): void {
    const [head, name] = read.split(".");
    if (head === "vars" && name) {
      variable(name);
      this.reads.push(within === undefined ? { name, use } : { name, use, within });
    } else if (head === "prerequisites" && name) {
      prerequisite(name);
    } else if (head && !name && head in this.prerequisites) {
      prerequisite(head);
    }
  }

  private shell(command: string, use: InputRead["use"]): void {
    for (const reference of Variables.shellReferences(command)) this.reads.push({ ...reference, use });
  }

  /** `env` and `packages`: text, or a formula, kept as written. */
  private values(value: unknown, key: "env" | "packages"): Record<string, string> {
    if (value === undefined || value === null) return {};
    if (!PipelineBuilder.isRecord(value)) return this.fail(`${key} must be a mapping`, [key]);
    const map: Record<string, string> = {};
    for (const [name, item] of Object.entries(value)) {
      if (item instanceof Expression) {
        map[name] = item.source;
        for (const read of item.reads) this.read(read, key, () => {}, () => {}, key === "env" ? name : undefined);
      } else if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
        map[name] = String(item);
      } else {
        this.fail(`${key}.${name} must be text or a formula`, [key, name]);
      }
    }
    return map;
  }

  /** Text that may hold `{{ }}`, as written. */
  private written(value: unknown, what: string, at: Path, use: InputRead["use"] = "summary"): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (value instanceof Expression) {
      for (const read of value.reads) this.read(read, use, () => {}, () => {});
      return value.source;
    }
    return this.plain(value, what, at);
  }

  private plain(value: unknown, what: string, at: Path): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (value instanceof Expression) return this.fail(`${what} is plain text: no formula, no {{ }}`, at);
    if (typeof value !== "string") return this.fail(`${what} must be text`, at);
    return value;
  }

  private list(value: unknown, what: string, at: Path): string[] {
    if (value === undefined || value === null) return [];
    if (typeof value === "string") return [value];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return this.fail(`${what} must be a list of plain text`, at);
    return value as string[];
  }

  private static isRecord(value: unknown): value is Raw {
    return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Expression) && !(value instanceof Marked);
  }

  // `browser-testing` reads as "Browser testing".
  private static titleOf(id: string): string {
    const words = id.split("-").join(" ");
    return words.charAt(0).toUpperCase() + words.slice(1);
  }

  // Picked from the id, so a stage keeps its emoji across runs.
  private static emojiOf(id: string): string {
    const sum = [...id].reduce((total, char) => total + char.charCodeAt(0), 0);
    return STAGE_EMOJIS[sum % STAGE_EMOJIS.length]!;
  }

  private static isSlug(value: string): boolean {
    if (!value || value.startsWith("-") || value.endsWith("-") || value.includes("--")) return false;
    return [...value].every((char) => (char >= "a" && char <= "z") || (char >= "0" && char <= "9") || char === "-");
  }
}
