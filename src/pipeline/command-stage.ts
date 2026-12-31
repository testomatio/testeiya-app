import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { Launched } from "./launcher.js";
import { log } from "./log.js";
import { Stage, type Item, type StageContext } from "./stage.js";
import type { StageResult } from "./state.js";
import type { Variables } from "./variables.js";

/**
 * A shell command. Exit 0 passes, anything else fails. Its output goes to `<id>.log` in its folder.
 * The commands of `prepend` run before it and those of `append` after it, into the same log: each
 * runs only when the one before passed, all within the stage's timeout.
 * A `<id>.md` it writes in its folder is its report.
 */
export class CommandStage extends Stage {
  protected readonly result = { field: "log" as const, extension: "log" };

  files(): string[] {
    return [`${this.id}.log`];
  }

  protected async runItem(context: StageContext, item: Item, vars: Variables): Promise<StageResult> {
    const { before, after } = context.added(this, vars);
    const commands = [...before.map((added) => ({ ...added, side: "prepend" })), { name: "", command: this.spec.run!, side: "" }, ...after.map((added) => ({ ...added, side: "append" }))];
    const logFile = `${this.folder}/${this.id}${item.suffix}.log`;
    const report = `${this.folder}/${this.id}${item.suffix}.md`;
    rmSync(join(context.dir, report), { force: true });
    const started = Date.now();
    let done: Launched = { code: 0, timedOut: false, interrupted: false };
    let failed = "";
    for (const [index, { name, command, side }] of commands.entries()) {
      log.command(command.trim().split("\n")[0]!);
      const timeout = this.timeout === undefined ? undefined : Math.max(1, this.timeout - (Date.now() - started));
      done = await context.launcher.start({ command, args: null, vars, log: join(context.dir, logFile), append: index > 0, timeout });
      if (done.code === 0 && !done.timedOut && !done.interrupted) continue;
      if (side) failed = `${side}.${name}: `;
      break;
    }
    let status: "pass" | "fail" = "fail";
    if (done.code === 0) status = "pass";
    const result: StageResult = { ...this.outcome(done, status, `${failed}exit ${done.code}`), log: logFile };
    if (!existsSync(join(context.dir, report))) return result;
    result.report = report;
    if (result.status !== "pass" && result.status !== "fail") return result;
    const failure = await context.report?.post(join(context.dir, report), status, result.reason);
    if (failure) return { ...result, status: "broken", reason: failure };
    return result;
  }
}
