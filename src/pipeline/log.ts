import { chalkStderr as c } from "chalk";

import type { Changes } from "../git.js";
import type { Override } from "./override.js";
import type { StageRecord } from "./state.js";

const MARKS: Record<string, string> = {
  pass: c.green("✓"),
  fail: c.red("✗"),
  broken: c.red("✗"),
  timeout: c.red("✗"),
  skipped: c.yellow("⨯"),
};

/** What a pipeline prints while it runs. All of it goes to stderr. */
export class PipelineLog {
  header(name: string, round: number, changes: Changes, dir: string): void {
    let counted = `${changes.files?.length} files changed since ${changes.from.slice(0, 12)}`;
    if (!changes.files) counted = c.dim(`changes unknown: ${changes.error}`);
    this.note(`  Pipeline ${c.bold(name)} ${c.dim("·")} round ${round} ${c.dim("·")} ${counted}`);
    this.note(c.dim(`  ${dir}`));
  }

  valid(name: string, path: string): void {
    this.note(`  ${c.green("✓")} Pipeline ${c.bold(name)} is valid ${c.dim(`· ${path}`)}`);
  }

  /** One line per override: where it came from and the keys it changes. */
  overrides(overrides: Override[]): void {
    for (const override of overrides) this.note(`  ${c.magenta("±")} ${override.source}${c.dim(`  ${override.keys().join(", ")}`)}`);
  }

  /** One line per `$tests` case of the file, and what did not hold. */
  test(about: string, failures: string[]): void {
    if (failures.length === 0) return this.note(`  ${c.green("✓")} test ${about}`);
    this.note(`  ${c.red("✗")} test ${about}`);
    for (const failure of failures) this.note(c.dim(`      ${failure}`));
  }

  checked(failed: number): void {
    if (!failed) return this.note("\n  All gates pass.");
    if (failed === 1) return this.note("\n  1 gate does not pass.");
    this.note(`\n  ${failed} gates do not pass.`);
  }

  skipped(reason: string): void {
    this.note(`  ${c.yellow("⨯")} skipped: ${reason}`);
  }

  interrupted(): void {
    this.note(c.yellow("\n  ⨯ interrupted"));
  }

  /** One line per stage: its mark, time, and status or a note. */
  stage(record: StageRecord, detail?: string): void {
    let time = "";
    if (record.seconds !== undefined) time = `${record.seconds}s`;
    const text = detail ?? [record.status, record.reason].filter(Boolean).join(": ");
    this.note(`  ${MARKS[record.status] ?? c.dim("·")} ${record.id.padEnd(14)} ${time.padEnd(6)} ${text}`);
  }

  /** The files a stage wrote, one path per line, so they can be opened. */
  outputs(paths: string[]): void {
    for (const path of paths) this.note(`    ${c.dim("→")} ${path}`);
  }

  starting(name: string, item?: string): void {
    let line = `\n  ▸ ${name}`;
    if (item !== undefined) line += `  ${item}`;
    this.note(c.dim(line));
  }

  /** An agent stage starting in this process. */
  task(id: string, model: string | undefined, session: string | null, task: string): void {
    this.note(`  ${c.dim("→")} ${id} ${c.dim("·")} ${model ?? "default model"} ${c.dim("·")} ${session ? `session ${session}` : "no session"}`);
    this.note(c.dim(`    ${task.split("\n")[0]}`));
  }

  /** A task that did not stop when asked: it runs on, its result is ignored. */
  abandoned(id: string): void {
    this.note(c.yellow(`  ⨯ ${id} did not stop, left running`));
  }

  command(text: string): void {
    this.note(c.dim(`  $ ${text}`));
  }

  gate(name: string, passed: boolean, message: string, mark = c.yellow("✗")): void {
    if (passed) this.note(`  ${c.green("✓")} gate ${name}`);
    else this.note(`  ${mark} gate ${name}${c.dim(`  ${message}`)}`);
  }

  /** A `$value!extract` prerequisite: what it found, or what it did not. */
  extracted(name: string, values: Record<string, string> | undefined, message: string): void {
    if (!values) return this.gate(name, false, message);
    const found = Object.entries(values).map(([field, value]) => `${field}=${value}`).join(" ");
    this.note(`  ${c.green("✓")} ${name}${c.dim(`  ${found}`)}`);
  }

  /** A check a dry run or `pipeline-check` leaves to a run: it asks a model. */
  pending(name: string, note: string): void {
    this.note(`  ${c.cyan("○")} gate ${name}${c.dim(`  ${note}`)}`);
  }

  aiGate(problem: string | null): void {
    this.gate("ai", !problem, problem ?? "", c.red("✗"));
  }

  /** A dry run's line for a stage. */
  plan(id: string, mark: PlanMark, text: string): void {
    const marks: Record<PlanMark, string> = { runs: c.green("▸"), skipped: c.yellow("⨯"), "not-run": c.dim("·") };
    this.note(`  ${marks[mark]} ${id.padEnd(14)} ${c.dim(text)}`);
  }

  /** A dry run's line for a stage's `prepend` or `append` addition: added, or the condition that does not hold. */
  addition(name: string, added: boolean, condition?: string): void {
    if (added) this.note(`      ${c.green("+")} ${name}`);
    else this.note(`      ${c.dim(`· ${name}  not added: ${condition ?? ""}`)}`);
  }

  note(message: string): void {
    process.stderr.write(`${message}\n`);
  }
}

export const log = new PipelineLog();

type PlanMark = "runs" | "skipped" | "not-run";
