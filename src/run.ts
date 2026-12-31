import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chalkStderr as c } from "chalk";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";

import { describeUpdate, lastCheckpoint, readCheckpoint, saveCheckpoint } from "./checkpoint.js";
import { Git } from "./git.js";
import { VERSION } from "./env.js";
import { hasTestomatio } from "./mcp.js";
import { UsageError } from "./model.js";
import {
  decorate,
  defaultFooter,
  defaultHeader,
  deliver,
  marker,
  markdownPath,
  parseDestinations,
  preflight,
  modelName,
  commentNumber,
  postsOnGithub,
  threadComments,
  threadName,
  type Destination,
  type MarkerFields,
  type RunEnvelope,
} from "./output.js";
import { commentThread, threadHost } from "../prompt/thread.js";
import { openSessionManager, shortId, type SessionArgs } from "./sessions.js";
import { createTesteiyaSession } from "./session.js";
import { expandSkills } from "./skills.js";
import { EXTRACT_TOOL, type ExtractField, type RunResult } from "./result.js";

/** One task, start to end. Never exits, never traps signals: the caller owns the process. */
export async function runTask(request: TaskRequest, control: TaskControl = {}): Promise<TaskOutcome> {
  return execute(await prepareTask(request, process.cwd()), control);
}

/** Delivers a report no agent wrote as a task delivers its own: signed, in its thread. Returns why it could not. */
export async function postReport(request: TaskRequest, report: string, status: "pass" | "fail"): Promise<string | null> {
  const destinations = parseDestinations(request.outputs);
  if (typeof destinations === "string") return destinations;
  const unreachable = await preflight(destinations);
  if (unreachable) return unreachable;
  const posts = postsOnGithub(destinations);
  const { commit } = await new Git(process.cwd()).repo();
  const stamp = marks({}, threadName(request.thread ?? process.env.TESTEIYA_THREAD), commit, posts);
  const earlier = await threadComments(commentNumber(destinations), stamp.thread);
  const envelope: RunEnvelope = {
    status,
    reason: request.reason ?? null,
    report: sign(report, request, "", stamp, posts),
    reportPath: null,
    model: "",
    steps: 0,
    tokens: { input: 0, output: 0 },
    durationMs: 0,
    sessionId: null,
  };
  return deliver(destinations, envelope, { earlier, thread: stamp.thread });
}

/** Everything a task needs, checked before a single token is spent. */
export async function prepareTask(request: TaskRequest, cwd: string): Promise<PrintOptions> {
  let destinations = parseDestinations(request.outputs, request.json);
  if (typeof destinations === "string") throw new UsageError(destinations);
  // The values are the answer: the caller prints them, never the model's last words.
  if (request.extract) destinations = destinations.filter((destination) => destination.kind !== "stdout");
  const unreachable = await preflight(destinations);
  if (unreachable) throw new UsageError(unreachable);

  // A job-level TESTEIYA_SESSION_FILE must not quietly redirect a run that named its own session.
  const args: SessionArgs = { ...request };
  if (!args.session && !args.resume && !args.continueLast) args.sessionFile ??= process.env.TESTEIYA_SESSION_FILE;
  const sessionManager = await openSessionManager(cwd, args);
  if (typeof sessionManager === "string") throw new UsageError(sessionManager);
  if (request.name) sessionManager.appendSessionInfo(request.name);

  let sessionId: string | null = null;
  if (!request.noSession) sessionId = sessionManager.getSessionId();
  return {
    prompt: request.prompt,
    followUp: request.followUp,
    destinations,
    sessionManager,
    sessionId,
    brief: request.brief,
    extract: request.extract,
    thread: request.thread ?? process.env.TESTEIYA_THREAD,
    model: request.model,
    exitZero: request.exitZero,
    verdict: request.verdict,
    reason: request.reason,
    header: request.header,
    footer: request.footer,
    // Values go into a shell variable or a file: no thread, no signature around them.
    noDefaultFooter: request.noDefaultFooter || Boolean(request.extract),
    noThread: request.noThread || Boolean(request.extract),
  };
}

async function execute(options: PrintOptions, control: TaskControl): Promise<TaskOutcome> {
  const started = Date.now();
  const result: RunResult = {};
  const outputPath = markdownPath(options.destinations) ?? impliedReport(options.destinations);
  const stampBefore = fileStamp(outputPath);
  const cwd = process.cwd();

  // A run that can use none of it never pays for the git calls: the checkout is
  // read for a session with a next round to catch up, for a pull request to
  // comment on, and in a CI job whose thread rules apply.
  const pr = commentNumber(options.destinations);
  const posts = postsOnGithub(options.destinations);
  // A pipeline stage that is not the one reporting keeps out of the thread, but
  // still saves its checkpoint so the next round tells it what changed.
  const host = options.noThread ? null : threadHost(process.env);
  const inThread = posts || Boolean(host);
  const wantsRepo = inThread || options.sessionManager.isPersisted();
  const repo = wantsRepo ? await new Git(cwd).repo() : { commit: null, branch: null, remote: null };

  let checkpoint = null;
  if (options.sessionManager.isPersisted()) checkpoint = readCheckpoint(repo, pr);
  const update = describeUpdate(lastCheckpoint(options.sessionManager), checkpoint);

  // How a thread is kept on this host. Rendered only in a job that has one.
  const thread = threadName(options.thread);
  const stamp = marks(options, thread, repo.commit, inThread);

  // Read before the run: the answer delivered afterwards cannot be in it, so
  // collapsing this list needs no judgement about which comment is the new one.
  // Its length is also whether this thread already has answers: the prompt
  // wants to know first or continuing before the session is built.
  const earlier = inThread ? await threadComments(pr, stamp.thread) : [];

  // First or continuing: a checkpoint left by a previous round of this
  // session, or an answer already visible in the thread, makes this a later
  // round. Nothing does: the run opens the thread.
  const threadMode: "first" | "continuing" | undefined = !inThread
    ? undefined
    : lastCheckpoint(options.sessionManager) || earlier.length > 0
      ? "continuing"
      : "first";

  const created = await createTesteiyaSession({
    cwd,
    result,
    sessionManager: options.sessionManager,
    model: options.model,
    outputFile: outputPath,
    brief: options.brief,
    extract: options.extract,
    threadMode,
    // The model names itself in the default footer, and the agent posts that
    // footer, so the section cannot be built until the model is resolved.
    sections: (model) => {
      if (!host) return [];
      return [
        commentThread({
          host,
          thread,
          marker: marker(stamp),
          reportFile: outputPath,
          header: headerFor(options, inThread),
          footer: footerFor(options, model),
          delivered: posts,
          threadMode,
        }),
      ];
    },
    ...connectionOptions(),
  });

  const { session, model, skills } = created;
  const task = expandSkills(compose(options.prompt, update, options.followUp), skills);

  // With nothing but stdout to write to, the answer is the output: one line of
  // run info on stderr, no banner in front of it.
  const verbose = options.destinations.some((destination) => destination.kind !== "stdout");
  if (verbose) {
    note(`  Testeiya ${c.dim(`v${VERSION}`)} ${c.dim("·")} ${model} ${c.dim("·")} ${cwd}`);
    note(c.dim(`  ${skills.length} skills`));
    if (task.loaded.length > 0) note(c.dim(`  ↳ ${task.loaded.join(", ")}`));
    if (update) note(c.dim("  ↻ catching up on what changed since the last round"));
    for (const line of describe(options.destinations)) note(c.dim(`  → ${line}`));
    note("");
  }

  // Read before the run: the answer delivered afterwards cannot be in it, so
  // collapsing this list needs no judgement about which comment is the new one.
  const run = watchRun(session);

  // Watched through the report nudge too: that is a second agent turn.
  const abort = new TaskAbort(session, control.signal);
  abort.watch();
  if (!abort.reason) await promptOnce(session, task.prompt, run);
  if (abort.reason) run.error = abort.reason;
  let written = options.extract ? null : await collectReport(session, run, outputPath, stampBefore);
  if (options.extract && !abort.reason) await collectValues(session, run, result);
  abort.release();
  if (abort.reason) {
    run.error = abort.reason;
    written = null;
  }
  if (!run.error && checkpoint) saveCheckpoint(options.sessionManager, checkpoint);
  const report = sign(written, options, model, stamp, inThread);

  run.unsubscribe();
  if (verbose) note("");

  let code = exitCode(run.error, result.status, Boolean(outputPath), report, options.exitZero);
  // An extraction with no values found nothing, whatever the verdict says.
  if (options.extract && !result.values && !run.error) code = 1;
  const envelope: RunEnvelope = {
    status: options.verdict ?? result.status ?? (code === 0 ? "pass" : "fail"),
    reason: options.reason ?? result.reason ?? run.error,
    report,
    reportPath: outputPath ?? null,
    model,
    steps: run.steps,
    tokens: { input: run.input, output: run.output },
    durationMs: Date.now() - started,
    sessionId: options.sessionId ?? null,
  };
  if (result.values) envelope.values = result.values;

  // Nobody is watching this run, so the status goes above the answer rather
  // than after it: the last thing on screen should be the agent's output.
  summarize({ run, result, envelope, started, resume: resumeHint(options) });
  if (willPrint(options.destinations, report)) {
    note(c.dim(`  ${"─".repeat(rule())}`));
    note("");
  }

  const failure = await deliver(options.destinations, envelope, { earlier, thread: stamp.thread });
  if (failure) {
    note(`  ${c.red(`✗ ${failure}`)}`);
    code = 1;
  }

  await session.dispose();
  return { code, envelope, undelivered: Boolean(failure) };
}


/**
 * What the agent is asked, in the order it reads: the task, what moved since
 * the last round, then the user's reply. The task stays in front of both —
 * session restore is best-effort in CI, and a round that lost its thread must
 * still know what it was asked to do. An empty reply changes nothing, so a job
 * can pass a comment body that is not there.
 */
export function compose(prompt: string, update?: string | null, followUp?: string): string {
  const parts = [prompt.trim(), update?.trim()].filter(Boolean);
  const reply = followUp?.trim();
  if (reply) {
    parts.push(`User replied:\n\n<user_reply>\n${reply}\n</user_reply>`);
    parts.push(parts.length > 1 ? "Answer the reply. The task above stands." : "Answer the reply.");
  }
  return parts.join("\n\n");
}

export function exitCode(
  error: string | null,
  status: "pass" | "fail" | undefined,
  wantsReport: boolean,
  report: string | null,
  exitZero?: boolean
): number {
  if (error) return 1;
  // --exit-zero only forgives the verdict. A run that broke still broke, and a
  // pipeline that reads the envelope still sees status "fail".
  if (exitZero) return 0;
  if (status === "fail") return 1;
  if (wantsReport && !report) return 1;
  return 0;
}

// The marker, header and footer go wherever the report goes, so they are added
// once, before anything is delivered.
function sign(
  report: string | null,
  options: Signature,
  model: string,
  fields: MarkerFields,
  inThread: boolean
): string | null {
  if (!report) return report;
  return decorate(report, { ...fields, header: headerFor(options, inThread), footer: footerFor(options, model) });
}

// The thread and the commit are what a later round matches and diffs against,
// so they are stamped only where a thread exists to match them in.
function marks(
  options: { sessionId?: string | null },
  thread: string,
  commit: string | null,
  inThread: boolean
): MarkerFields {
  const fields: MarkerFields = {};
  if (options.sessionId) fields.session = shortId(options.sessionId);
  if (!inThread) return fields;
  fields.thread = thread;
  if (commit) fields.commit = commit;
  return fields;
}

// Every report says what wrote it, until someone says otherwise.
function footerFor(options: Signature, model: string): string | undefined {
  if (options.footer !== undefined) return options.footer;
  if (options.noDefaultFooter) return undefined;
  if (process.env.TESTEIYA_NO_DEFAULT_FOOTER) return undefined;
  return defaultFooter(model);
}

// A posted comment opens with the logo, so a reader knows whose answer it is.
function headerFor(options: Signature, inThread: boolean): string | undefined {
  if (options.header !== undefined) return options.header;
  if (!inThread) return undefined;
  if (options.noDefaultFooter) return undefined;
  if (process.env.TESTEIYA_NO_DEFAULT_FOOTER) return undefined;
  return defaultHeader();
}

// A tool name alone says the run is alive and nothing else. The command or the
// path is what a watcher actually reads.
function target(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const values = args as Record<string, unknown>;
  const raw = text(values.command) || text(values.pattern) || text(values.path);
  if (!raw) return "";
  let line = raw.split("\n")[0]!.trim();
  const cwd = `${process.cwd()}/`;
  if (line.startsWith(cwd)) line = line.slice(cwd.length);
  if (line.length <= 64) return line;
  return `${line.slice(0, 63)}…`;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  return "";
}

function pad(name: string): string {
  return name.padEnd(6);
}

function rule(): number {
  const width = process.stderr.columns ?? 60;
  return Math.max(20, Math.min(width - 4, 68));
}

// Only rule off the status when something actually follows it on stdout.
function willPrint(destinations: Destination[], report: string | null): boolean {
  return destinations.some((destination) => {
    if (destination.kind === "json" && !destination.path) return true;
    return destination.kind === "stdout" && Boolean(report);
  });
}

function describe(destinations: Destination[]): string[] {
  const lines: string[] = [];
  for (const destination of destinations) {
    if (destination.kind === "markdown") lines.push(destination.path);
    if (destination.kind === "json") lines.push(destination.path ?? "stdout (json)");
    if (destination.kind === "gh") lines.push(`comment on #${destination.number}`);
    if (destination.kind === "gh-issue") lines.push("a new issue, on a negative verdict");
  }
  return lines;
}

// A project token in the environment is the CLI's whole notion of a connection:
// no slugs, nothing pulled per project. `tokenAvailable` renders the section
// that says exactly that, and the TMS rules alongside it.
function connectionOptions(): { connection?: { tokenAvailable: boolean }; backendUrl?: string } {
  if (!hasTestomatio()) return {};
  return {
    connection: { tokenAvailable: true },
    backendUrl: process.env.TESTOMATIO_URL,
  };
}

function watchRun(session: AgentSession): RunState {
  const run: RunState = { steps: 0, input: 0, output: 0, error: null, unsubscribe: () => {} };
  run.unsubscribe = session.subscribe((event) => {
    if (event.type === "tool_execution_start") {
      run.steps++;
      note(`  ${c.dim("▸")} ${c.cyan(pad(event.toolName))}  ${c.dim(target(event.args))}`);
    }
    if (event.type === "tool_execution_end" && event.isError) {
      note(`  ${c.red("✗")} ${c.red(pad(event.toolName))}`);
    }
    if (event.type === "turn_end" && event.message.role === "assistant") {
      run.input += event.message.usage.input;
      run.output += event.message.usage.output;
      run.error = null;
      if (event.message.stopReason === "error") {
        run.error = event.message.errorMessage || "The model request failed.";
      }
    }
    if (event.type === "agent_end" && event.willRetry) {
      run.error = null;
    }
  });
  return run;
}

async function promptOnce(session: AgentSession, text: string, run: RunState): Promise<void> {
  try {
    await session.prompt(text, { expandPromptTemplates: false });
  } catch (err) {
    run.error = errorText(err);
  }
}

async function collectReport(
  session: AgentSession,
  run: RunState,
  path: string | undefined,
  before: string | null
): Promise<string | null> {
  if (run.error) return null;
  if (!path) return lastAssistantText(session);
  const report = await readIfFresh(path, before);
  if (report) return report;
  return nudgeForReport(session, run, path, before);
}

async function nudgeForReport(
  session: AgentSession,
  run: RunState,
  path: string,
  before: string | null
): Promise<string | null> {
  note(c.yellow("  ⟳ report missing, asking once more"));
  await promptOnce(
    session,
    `You have not written the report to ${path} yet. Write it now with the write tool: ` +
      `the complete report in markdown, nothing else.`,
    run
  );
  if (run.error) return null;
  const report = await readIfFresh(path, before);
  if (report) return report;
  run.error = `no report written to ${path}`;
  return null;
}

/** The model finished without submitting and without saying it could not: ask once. */
async function collectValues(session: AgentSession, run: RunState, result: RunResult): Promise<void> {
  const settled = () => Boolean(run.error || result.values || result.status === "fail");
  if (settled()) return;
  note(c.yellow("  ⟳ values missing, asking once more"));
  await promptOnce(
    session,
    `You have not submitted the values. Call ${EXTRACT_TOOL} now, or set_result with fail if a value cannot be found.`,
    run
  );
  if (settled()) return;
  run.error = "no values submitted";
}

function summarize(s: Summary): void {
  const parts = [elapsed(s.started), modelName(s.envelope.model)];
  if (s.run.steps === 1) parts.push("1 step");
  if (s.run.steps > 1) parts.push(`${s.run.steps} steps`);
  parts.push(`tokens ${tokens(s.run.input)} in / ${tokens(s.run.output)} out`);
  if (s.resume) parts.push(s.resume);
  const stats = parts.join(` ${c.dim("·")} `);

  if (s.run.error) {
    note(`  ${c.red("✗ failed")} ${c.dim("·")} ${stats}`);
    note(`  ${c.red(s.run.error)}`);
    return;
  }
  if (s.result.status === "fail") {
    note(`  ${c.red("✗ fail")} ${c.dim("·")} ${stats}`);
    if (s.result.reason) note(`  ${c.red(s.result.reason)}`);
    return;
  }
  note(`  ${c.green("✓")} ${stats}`);
}

async function readIfFresh(path: string, before: string | null): Promise<string | null> {
  if (fileStamp(path) === before) return null;
  const text = await readFile(path, "utf8").catch(() => "");
  if (!text.trim()) return null;
  if (text.endsWith("\n")) return text;
  return `${text}\n`;
}

/**
 * A posted comment is read by people, so it must be the report the agent wrote,
 * not whatever it happened to say last. Without a markdown `--output` the run
 * gets a scratch one anyway, and the report file the prompt demands with it.
 */
function impliedReport(destinations: Destination[]): string | undefined {
  if (!postsOnGithub(destinations)) return undefined;
  return join(tmpdir(), `testeiya-report-${process.pid}.md`);
}

function fileStamp(path: string | undefined): string | null {
  if (!path || !existsSync(path)) return null;
  const stat = statSync(path);
  return `${stat.mtimeMs}:${stat.size}`;
}

function lastAssistantText(session: AgentSession): string | null {
  const messages = session.state.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const parts: string[] = [];
    for (const part of message.content) {
      if (part.type === "text") parts.push(part.text);
    }
    const text = parts.join("").trim();
    if (text) return `${text}\n`;
  }
  return null;
}

/** How to reopen this run. A session outside the default store has no id to look up. */
function resumeHint(options: PrintOptions): string | null {
  if (!options.sessionId) return null;
  if (options.sessionManager.usesDefaultSessionDir()) {
    return `--resume ${shortId(options.sessionId)}`;
  }
  const file = options.sessionManager.getSessionFile();
  if (!file) return null;
  return `--session-file ${file}`;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function note(line: string): void {
  process.stderr.write(`${line}\n`);
}

function elapsed(started: number): string {
  const seconds = Math.round((Date.now() - started) / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function tokens(count: number): string {
  if (count < 1000) return String(count);
  return `${(count / 1000).toFixed(1)}k`;
}

/** Stops the session when the caller aborts, for as long as it is watched. */
export class TaskAbort {
  private readonly stop = () => void this.session.abort();

  constructor(
    private readonly session: Pick<AgentSession, "abort">,
    private readonly signal?: AbortSignal
  ) {}

  watch(): void {
    this.signal?.addEventListener("abort", this.stop, { once: true });
  }

  release(): void {
    this.signal?.removeEventListener("abort", this.stop);
  }

  get reason(): string | null {
    if (!this.signal?.aborted) return null;
    if (this.signal.reason === "timeout") return "ran past its timeout";
    return "interrupted";
  }
}

type Signature = Pick<TaskRequest, "header" | "footer" | "noDefaultFooter">;

export interface TaskRequest extends SessionArgs {
  prompt: string;
  followUp?: string;
  /** Same strings as -o. */
  outputs: string[];
  json?: boolean;
  brief?: boolean;
  /** `testeiya extract`: the values to find. The run submits them instead of reporting. */
  extract?: ExtractField[];
  name?: string;
  model?: string;
  thread?: string;
  header?: string;
  footer?: string;
  noDefaultFooter?: boolean;
  noThread?: boolean;
  exitZero?: boolean;
  /** The verdict and its reason a pipeline already gave, for the summary that reports it. */
  verdict?: "pass" | "fail";
  reason?: string;
}

export interface TaskControl {
  signal?: AbortSignal;
}

export interface TaskOutcome {
  code: number;
  envelope: RunEnvelope;
  /** A destination failed: the caller keeps the report. */
  undelivered: boolean;
}

export type TaskRunner = (request: TaskRequest, control?: TaskControl) => Promise<TaskOutcome>;

export interface PrintOptions {
  prompt: string;
  followUp?: string;
  /** Which conversation this run is, for pull request comments (`--thread`). */
  thread?: string;
  destinations: Destination[];
  sessionManager: SessionManager;
  sessionId?: string | null;
  model?: string;
  brief?: boolean;
  extract?: ExtractField[];
  exitZero?: boolean;
  verdict?: "pass" | "fail";
  reason?: string;
  header?: string;
  footer?: string;
  noDefaultFooter?: boolean;
  /** Leave the comment thread alone: no thread rules, no thread comments read. */
  noThread?: boolean;
}

interface Summary {
  run: RunState;
  result: RunResult;
  envelope: RunEnvelope;
  started: number;
  resume: string | null;
}

interface RunState {
  steps: number;
  input: number;
  output: number;
  error: string | null;
  unsubscribe: () => void;
}
