import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { UsageError } from "../model.js";
import { parseDestinations, preflight } from "../output.js";
import { postReport, type TaskRequest } from "../run.js";

/**
 * Where the pipeline's report goes. Only the reporting stage gets these
 * destinations: the summary, or the one stage of a one-stage pipeline.
 */
export class Report {
  private readonly passed: string[] = [];
  /** Markdown paths: the stage writes its own report, copied there after. */
  private readonly copies: string[] = [];
  /** The pipeline's verdict, given to the summary: it explains the verdict, the stages decided it. */
  private verdict?: { status: "pass" | "fail"; reason?: string };

  private constructor(
    outputs: string[],
    private readonly options: ReportOptions
  ) {
    for (const output of outputs) {
      const kind = parseDestinations([output]);
      if (typeof kind !== "string" && kind[0]?.kind === "markdown") this.copies.push(output);
      else this.passed.push(output);
    }
  }

  /** Checked before the first stage, like any task: a run that cannot post spends nothing. */
  static async prepare(options: ReportOptions): Promise<Report> {
    const outputs = options.outputs ?? [];
    const parsed = parseDestinations(outputs);
    if (typeof parsed === "string") throw new UsageError(parsed);
    const unreachable = await preflight(parsed);
    if (unreachable) throw new UsageError(unreachable);
    return new Report(outputs, options);
  }

  /** The stages' verdict, which the summary reports as its own. */
  decided(status: "pass" | "fail", reason?: string): void {
    this.verdict = { status, reason };
  }

  /** The `task` options that post the report. */
  args(): string[] {
    const { options } = this;
    const args: string[] = [];
    for (const output of this.passed) args.push("-o", output);
    if (options.thread) args.push("--thread", options.thread);
    if (options.header !== undefined) args.push("--header", options.header);
    if (options.footer !== undefined) args.push("--footer", options.footer);
    if (options.noDefaultFooter) args.push("--no-default-footer");
    if (this.verdict) args.push("--verdict", this.verdict.status);
    if (this.verdict?.reason) args.push("--reason", this.verdict.reason);
    return args;
  }

  /** The same, on a request run in this process. */
  fill(request: TaskRequest): void {
    const { options } = this;
    request.outputs.push(...this.passed);
    if (options.thread) request.thread = options.thread;
    if (options.header !== undefined) request.header = options.header;
    if (options.footer !== undefined) request.footer = options.footer;
    if (options.noDefaultFooter) request.noDefaultFooter = true;
    if (this.verdict) request.verdict = this.verdict.status;
    if (this.verdict?.reason) request.reason = this.verdict.reason;
  }

  /** Posts the report a command wrote. Returns why it could not. */
  async post(report: string, status: "pass" | "fail", reason?: string): Promise<string | null> {
    this.copy(report);
    if (!this.passed.length) return null;
    const request: TaskRequest = { prompt: "", outputs: [], reason };
    this.fill(request);
    return postReport(request, readFileSync(report, "utf8"), status);
  }

  // The stage already writes its own markdown report, and a task takes only one.
  copy(report: string): void {
    if (!existsSync(report)) return;
    for (const path of this.copies) {
      mkdirSync(dirname(resolve(path)), { recursive: true });
      copyFileSync(report, path);
    }
  }
}

export interface ReportOptions {
  outputs?: string[];
  thread?: string;
  header?: string;
  footer?: string;
  noDefaultFooter?: boolean;
}
