import { access, constants, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { run } from "./exec.js";
import { Git } from "./git.js";
import { threadMarker } from "../prompt/thread.js";

const GH_SCHEME = "gh:";
const MINIMIZE =
  "mutation($id:ID!){minimizeComment(input:{subjectId:$id,classifier:OUTDATED}){minimizedComment{isMinimized}}}";
const MARKER = "<!-- testeiya";
const RULE = "---";
const LOGO = "https://raw.githubusercontent.com/testomatio/testeiya-app/main/assets/testeiya-cli-logo-64.png";

/**
 * Where the report goes. Only known schemes are recognised: a generic
 * `<word>:` test would swallow `C:\reports\out.md` on Windows.
 */
export function parseDestinations(values: string[], json?: boolean): Destination[] | string {
  const destinations: Destination[] = [];
  for (const value of values) {
    const destination = parseOne(value.trim());
    if (typeof destination === "string") return destination;
    destinations.push(destination);
  }
  if (destinations.filter((d) => d.kind === "markdown").length > 1) {
    return "only one markdown --output — the agent writes that file itself";
  }
  if (json) destinations.push({ kind: "json" });
  if (destinations.length === 0) destinations.push({ kind: "stdout" });
  return destinations;
}

/** The file the agent is told to write, if any. */
export function markdownPath(destinations: Destination[]): string | undefined {
  for (const destination of destinations) {
    if (destination.kind === "markdown") return destination.path;
  }
  return undefined;
}

/**
 * Check every destination before the run starts. A ten-minute run that then
 * cannot post is the worst outcome, so this spends no tokens to find out.
 */
export async function preflight(destinations: Destination[]): Promise<string | null> {
  for (const destination of destinations) {
    const path = filePath(destination);
    if (path) {
      const dir = dirname(resolve(path));
      const writable = await access(dir, constants.W_OK).then(pass, fail);
      if (!writable) return `cannot write to ${dir}`;
    }
    if (destination.kind !== "gh" && destination.kind !== "gh-issue") continue;
    const gh = await run("gh", ["--version"]);
    if (gh.code !== 0) return "gh is not installed — see https://cli.github.com";
    if (destination.kind === "gh-issue") continue;
    const pr = await resolvePullRequest(destination.pr);
    if (!pr) return "no pull request for this branch or commit — pass gh:pr#<number>";
    destination.pr = pr;
  }
  return null;
}

/** Route the finished report. Returns a message when a destination failed. */
export async function deliver(
  destinations: Destination[],
  envelope: RunEnvelope,
  thread?: ThreadState
): Promise<string | null> {
  for (const destination of destinations) {
    const failure = await deliverOne(destination, envelope, thread);
    if (failure) return failure;
  }
  return null;
}

/**
 * This thread's comments, read before the run. Collapsing them afterwards needs
 * no judgement: the answer posted in between cannot be in a list taken before
 * it existed, which is the one thing an agent working the thread cannot know.
 */
export async function threadComments(target: CommentTarget | undefined, thread?: string): Promise<string[]> {
  if (!target || !thread) return [];
  const view = await run("gh", [target.on, "view", String(target.number), "--json", "comments"]);
  if (view.code !== 0) return [];
  // The trailing space stops `thread=qa` from matching `thread=qa-nightly`.
  const prefix = `${threadMarker(thread)} `;
  const ids: string[] = [];
  for (const comment of parseComments(view.stdout)) {
    if (comment.isMinimized) continue;
    if (!comment.body?.startsWith(prefix)) continue;
    if (comment.id) ids.push(comment.id);
  }
  return ids;
}

/**
 * The report as delivered, header above it and footer under it. The marker goes
 * on top only in a thread: it is how a later round finds the comments we posted.
 */
export function decorate(report: string, decoration?: Decoration): string {
  const header = decoration?.header?.trim();
  const footer = decoration?.footer?.trim();
  // The agent is told to write the header and footer too, so they are rebuilt, never stacked.
  let body = stripMarker(report.trim()).trim();
  if (header && body.startsWith(header)) body = stripRule(body.slice(header.length));
  if (footer && body.endsWith(footer)) body = body.slice(0, -footer.length).trimEnd();
  if (header) body = `${header}\n\n${RULE}\n\n${body}`;
  if (footer) body = `${body}\n\n${footer}`;
  if (!decoration?.thread) return `${body}\n`;
  return `${marker(decoration)}\n${body}\n`;
}

/**
 * What signs the text as ours. An HTML comment is invisible wherever markdown
 * renders, and a later round reading the thread back knows which comments it
 * wrote, which conversation they belong to, and what they were written against.
 * Key=value, so a round with nothing restored can still parse it with `split`.
 */
export function marker(fields?: MarkerFields): string {
  const parts: string[] = [];
  if (fields?.thread) parts.push(`thread=${fields.thread}`);
  if (fields?.commit) parts.push(`commit=${fields.commit}`);
  if (fields?.session) parts.push(`session=${fields.session}`);
  if (parts.length === 0) return `${MARKER} -->`;
  return `${MARKER} ${parts.join(" ")} -->`;
}

/** A thread name safe inside an HTML comment, which cannot contain `--`. */
export function threadName(value?: string): string {
  const clean = (value ?? "").toLowerCase().replaceAll(/[^a-z0-9._/]+/g, "-");
  return clean.replaceAll(/-+/g, "-").replaceAll(/^-|-$/g, "") || "default";
}

/** What a posted comment opens with when the caller writes no header of their own. */
export function defaultHeader(): string {
  return `### <img src="${LOGO}" width="32" height="32" align="top" alt=""> Testeiya QA Agent`;
}

/** What signs the report when the caller writes no footer of their own. */
export function defaultFooter(model: string): string {
  return `*🧚🏻‍♀️ Provided by [Testeiya QA Agent](https://testomat.ai/testeiya) & ${modelName(model)}*`;
}

/** The pull request `preflight` resolved, when the report is posted to one. */
export function pullRequestNumber(destinations: Destination[]): number | undefined {
  for (const destination of destinations) {
    if (destination.kind === "gh") return destination.pr;
  }
  return undefined;
}

/** The pull request or issue the report is posted on, once `preflight` resolved it. */
export function commentTarget(destinations: Destination[]): CommentTarget | undefined {
  for (const destination of destinations) {
    if (destination.kind === "gh" && destination.pr) return { on: "pr", number: destination.pr };
    if (destination.kind === "gh-issue") return { on: "issue", number: destination.issue };
  }
  return undefined;
}

/** The model name you would recognise, without the provider namespace. */
export function modelName(model: string): string {
  return model.slice(model.lastIndexOf("/") + 1);
}

async function deliverOne(
  destination: Destination,
  envelope: RunEnvelope,
  thread?: ThreadState
): Promise<string | null> {
  // The agent wrote this file, so it is rewritten rather than written: what
  // lands on disk is the same body every other destination gets.
  if (destination.kind === "markdown") {
    if (!envelope.report) return null;
    const written = await writeFile(destination.path, envelope.report, "utf8").then(pass, fail);
    if (!written) return `could not write ${destination.path}`;
    return null;
  }

  if (destination.kind === "json") {
    const body = `${JSON.stringify(envelope, null, 2)}\n`;
    if (!destination.path) {
      process.stdout.write(body);
      return null;
    }
    const written = await writeFile(destination.path, body, "utf8").then(pass, fail);
    if (!written) return `could not write ${destination.path}`;
    return null;
  }

  if (!envelope.report) return null;

  if (destination.kind === "stdout") {
    process.stdout.write(envelope.report);
    return null;
  }

  const target = commentTarget([destination]);
  if (!target) return null;
  const result = await run("gh", [target.on, "comment", String(target.number), "--body-file", "-"], {
    stdin: envelope.report,
  });
  if (result.code !== 0) return `gh ${target.on} comment failed: ${result.stderr.trim() || result.code}`;
  await collapse(thread?.earlier ?? []);
  return null;
}

// The answer is already posted, so a comment that will not collapse is a
// blemish on the thread, never a failed delivery.
async function collapse(ids: string[]): Promise<void> {
  for (const id of ids) {
    const result = await run("gh", ["api", "graphql", "-f", `query=${MINIMIZE}`, "-f", `id=${id}`]);
    if (result.code === 0) continue;
    process.stderr.write(`  could not collapse ${id}: ${result.stderr.trim() || result.code}\n`);
  }
}

function parseComments(stdout: string): ThreadComment[] {
  try {
    return (JSON.parse(stdout) as { comments?: ThreadComment[] }).comments ?? [];
  } catch {
    return [];
  }
}

function parseOne(value: string): Destination | string {
  if (!value) return "empty --output";
  if (value.startsWith(GH_SCHEME)) return parseGithub(value.slice(GH_SCHEME.length));
  if (value.endsWith(".json")) return { kind: "json", path: value };
  return { kind: "markdown", path: value };
}

function parseGithub(target: string): Destination | string {
  if (target === "pr" || target === "pr-comment") return { kind: "gh" };
  if (target.startsWith("pr#")) {
    const number = Number(target.slice(3));
    if (Number.isInteger(number) && number > 0) return { kind: "gh", pr: number };
  }
  if (target.startsWith("issue#")) {
    const number = Number(target.slice(6));
    if (Number.isInteger(number) && number > 0) return { kind: "gh-issue", issue: number };
  }
  return `unknown output "gh:${target}" — use gh:pr-comment, gh:pr#123 or gh:issue#123`;
}

function filePath(destination: Destination): string | undefined {
  if (destination.kind === "markdown") return destination.path;
  if (destination.kind === "json") return destination.path;
  return undefined;
}

async function resolvePullRequest(explicit?: number): Promise<number | null> {
  if (explicit) return explicit;

  const fromEvent = await pullRequestFromEvent();
  if (fromEvent) return fromEvent;

  const fromRef = pullRequestFromRef();
  if (fromRef) return fromRef;

  const view = await run("gh", ["pr", "view", "--json", "number", "-q", ".number"]);
  if (view.code === 0) return positive(view.stdout.trim());

  return pullRequestFromCommit();
}

// A push to the main branch has no pull request of its own: ask which one brought the commit in.
async function pullRequestFromCommit(): Promise<number | null> {
  let sha = process.env.GITHUB_SHA;
  if (!sha) sha = (await new Git(process.cwd()).headCommit()) ?? undefined;
  if (!sha) return null;
  const pulls = await run("gh", ["api", `repos/{owner}/{repo}/commits/${sha}/pulls`, "--jq", ".[0].number // empty"]);
  if (pulls.code !== 0) return null;
  return positive(pulls.stdout.trim());
}

// GitHub Actions describes the event it triggered on in a file, and that is the
// only place a `pull_request_target` run states its number.
async function pullRequestFromEvent(): Promise<number | null> {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) return null;
  const raw = await readFile(path, "utf8").catch(() => "");
  if (!raw) return null;
  let event: { pull_request?: { number?: number }; issue?: { number?: number } };
  try {
    event = JSON.parse(raw);
  } catch {
    return null;
  }
  return event.pull_request?.number ?? event.issue?.number ?? null;
}

function pullRequestFromRef(): number | null {
  const ref = process.env.GITHUB_REF ?? "";
  if (!ref.startsWith("refs/pull/")) return null;
  return positive(ref.split("/")[2] ?? "");
}

function positive(value: string): number | null {
  const number = Number(value);
  if (Number.isInteger(number) && number > 0) return number;
  return null;
}

// The prompt tells the agent to open a comment it writes with a bare marker, so
// a report often arrives already carrying one. Replace that line rather than
// leave it: the marker with the thread on it is what a later round matches on.
function stripMarker(body: string): string {
  if (!body.startsWith(MARKER)) return body;
  const end = body.indexOf("\n");
  if (end === -1) return "";
  return body.slice(end + 1);
}

function stripRule(body: string): string {
  const rest = body.trim();
  if (!rest.startsWith(RULE)) return rest;
  return rest.slice(RULE.length).trim();
}

function pass(): true {
  return true;
}

function fail(): false {
  return false;
}

export interface Decoration extends MarkerFields {
  header?: string;
  footer?: string;
}

export interface MarkerFields {
  /** Which conversation this comment belongs to, so parallel runs never mix. */
  thread?: string;
  /** The commit the review was written against, read by the next round. */
  commit?: string;
  /** Short session id. Omitted on an unsaved run. */
  session?: string;
}

interface ThreadComment {
  /** The GraphQL node id the collapse mutation takes, which is what `gh` returns. */
  id?: string;
  body?: string;
  isMinimized?: boolean;
}

/** This thread's comments as they were before the run. */
export interface ThreadState {
  earlier: string[];
}

export type Destination =
  | { kind: "stdout" }
  | { kind: "markdown"; path: string }
  | { kind: "json"; path?: string }
  | { kind: "gh"; pr?: number }
  | { kind: "gh-issue"; issue: number };

/** Where `gh` posts and reads a thread: `gh pr …` or `gh issue …`. */
export interface CommentTarget {
  on: "pr" | "issue";
  number: number;
}

export interface RunEnvelope {
  status: "pass" | "fail";
  reason: string | null;
  report: string | null;
  reportPath: string | null;
  model: string;
  steps: number;
  tokens: { input: number; output: number };
  durationMs: number;
  sessionId: string | null;
  /** `extract` only: the values found, by field name. */
  values?: Record<string, string>;
}
