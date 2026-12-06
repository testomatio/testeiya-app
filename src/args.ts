import { parseArgs, type ParseArgsConfig } from "node:util";
import { ENVIRONMENT_VARIABLES, type EnvironmentVariable } from "./environment.js";

export const WELCOME = `
  Testeiya, an AI testing agent.

  testeiya task "analyze this pr and find inconsistencies"
  testeiya ask "is this feature ready"
  testeiya decide "can we release" --context report.md
  testeiya extract "the deployment url of this PR" -o "url: public url"
  testeiya pipeline web-testing

  testeiya doctor    check your setup
  testeiya --help    options and environment
  testeiya help      the full guide
`;

/** The `Environment:` block, one line per variable Testeiya reads. */
function environmentUsage(): string {
  const width = Math.max(...ENVIRONMENT_VARIABLES.map((variable) => variable.name.length)) + 2;
  return ENVIRONMENT_VARIABLES.map((variable: EnvironmentVariable) => {
    let line = `  ${variable.name.padEnd(width)}${variable.description}`;
    if (variable.flag) line += ` (same as ${variable.flag})`;
    return line;
  }).join("\n");
}

export const USAGE = `testeiya, an AI testing agent

Usage:
  testeiya task "<task>"      run one task and write a report
  testeiya ask "<question>"   answer a question
  testeiya decide "<question>"  yes or no from a decision model: exit 0 yes, 1 no
  testeiya extract "<what>"   find values and print them one per line
  testeiya pipeline <name>    run a multi-stage pipeline, or list them with no name
  testeiya pipeline-check <name>  check a pipeline file and its prerequisites, run nothing
  testeiya doctor             check what a run would resolve
  testeiya models [pattern]   list the models your key can reach
  testeiya skills [pattern]   list the skills bundled with this package
  testeiya sessions           list saved sessions for this folder
  testeiya install-app        install the desktop app for this OS, if it is not there yet

Options:
  -o, --output <dest>        report destination, repeatable: file.md, file.json, gh:comment, gh:issue
                             extract: "<name>: <description>" of a value to find, repeatable
      --model <id>           provider/model to run
      --project <id>         Testomat.io project id
      --followup <text>      the user's reply, added to the task as a new message
      --thread <name>        which conversation this is, for posted comments
      --mcp <json>           extra MCP servers, {"<name>": {"url": "…", "headers": {…}}}
  -c, --continue             continue the last session in this folder
      --resume <id>          continue that session
      --session <label>      continue the session with that name, or start it
      --session-file <path>  keep the session in that file, for CI caches
      --name <label>         name the session
      --no-session           do not save the session
      --exit-zero            a negative verdict exits 0
      --header <text>        line added above the report
      --footer <text>        line added under the report
      --no-default-footer    do not sign the report
      --no-thread            keep out of the comment thread: post nothing, read no comments
      --json                 machine-readable output
      --context <path>       decide only: a file the question is judged against, repeatable; - is stdin
      --threshold <p>        decide only: the probability of yes that counts as yes, 0.5
      --probe                doctor only: test the key with one request
      --force                install-app only: reinstall over an existing app

Pipeline options:
      --dir <path>           the pipeline folder; keep it between runs for rounds
      --dry-run              show prerequisites and stages, spend no tokens
      --set KEY=VALUE        set a variable for every stage, repeatable
      --gate NAME:COMMAND    skip the whole run unless COMMAND exits 0, repeatable
      --stage ID:YAML        patch one stage, e.g. 'explore:$replace: { timeout: 45m }'
      --pipeline YAML        patch the pipeline, e.g. '$replace: { summary: Be brief. }'
  -h, --help                 show this
  -v, --version              show version

Environment:
${environmentUsage()}

Run "testeiya help" for the full guide.`;

export const HELP = `${USAGE}

Running a task

  The agent runs one task and exits. There is no interactive mode. Progress and
  errors go to stderr, so a run drops into CI as-is.

  A task can also come from stdin:  cat task.md | testeiya task
  A task starting with "-" must follow "--":  testeiya task -- "-weird task"

  Exit codes: 0 pass, 1 failed run or negative verdict, 2 bad usage, 130 interrupted.

  --exit-zero keeps a negative verdict from failing the command: a broken run
  still exits 1 and bad usage still exits 2. The verdict is still in the report
  and in the run envelope, so a pipeline can gate on it when it wants to.

Deciding

  "testeiya decide" asks a decision model (TypeSafe's Jev, Cloudflare's Clef, …)
  a yes or no question and exits 0 for yes and 1 for no, so it drops into an if.
  It prints "yes" or "no", and --json prints the answer with its probability.

    testeiya decide "Can we release?" --context report.md --context ci.log

  A decision model does not chat and has no tools: it judges the question
  against what it is given. Pass files with --context, or pipe text on stdin
  (with --context files too, add --context - to read stdin as well).
  A failed call is not a "no": it prints why and exits 1 too, so a gate fails
  closed. Bad usage exits 2.

  The model is --model or TESTEIYA_DECISION_MODEL, never TESTEIYA_MODEL:

    openrouter/cloudflare/clef       openrouter/typesafe/jev-1.14
    cloudflare-workers-ai/@cf/cloudflare/clef    typesafe/jev-latest

  --threshold sets how sure it must be to say yes, 0.5 by default.

Extracting

  "testeiya extract" runs the agent like a task, with its tools, but its answer
  is values, not a report. Each --output names one value and says what it is.
  Each value is printed on its own line in that format, or as an object with --json:

    testeiya extract "The public url of this PR's deployment" --output "url: public url of a page"
    url: https://pr-42.preview.example.com

  When a value cannot be found nothing is printed and it exits 1. An --output
  without a name is the value "value", printed alone:

    VERSION=$(testeiya extract "the version being released" -o "a semver")

  In a pipeline both are stages and prerequisites: run!decide: { question,
  context, threshold } judges the stages, sessions, files and sh it is given;
  run!extract: { what, values } finds the values with the agent's tools.

Where the report goes

  --output names a destination and can repeat. Without one the report goes to
  stdout. --json prints the run envelope to stdout instead.

  report.md       the agent writes the report there
  run.json        the run envelope: verdict, reason, report, tokens, session id
  gh:comment      a comment on this run's pull request or issue, through the GitHub CLI
  gh:comment#123  a comment on that pull request or issue
  gh:issue        a new issue when the verdict is negative; the thread's open issue gets a comment instead
  gh:pr-comment and gh:pr#123 are the same as gh:comment and gh:comment#123.

  --footer adds a line under the report and --header adds one above. Both go
  wherever the report goes: stdout, the file, the posted comment. Use --footer
  to say how to answer a comment, e.g. --footer "> Reply with /testeiya".

  The report is signed, unless you write your own footer:

    *🧚🏻‍♀️ Provided by [Testeiya QA Agent](https://testomat.ai/testeiya) & <model>*

  A posted comment also opens with the Testeiya logo and heading, unless you
  write your own --header.

  --no-default-footer drops the signature and the heading, so does
  TESTEIYA_NO_DEFAULT_FOOTER.

  Every destination is checked before the run starts, so a missing gh costs no
  tokens.

Comment threads

  In a thread the agent looks after its own comments instead of piling them up.
  A thread is any subject it posts into: a pull request, a merge request, an
  issue. Every comment it writes opens with an invisible marker naming the
  conversation and the commit it answered, so the next round finds its earlier
  work even when nothing was cached.

  Each round writes the complete current answer and makes the earlier ones
  recede. GitHub folds them, Bitbucket resolves them, GitLab keeps one note and
  rewrites it. Nothing is ever deleted. The host comes from the CI job, so a
  local run is never in a thread.

  --thread <name> says which conversation this is. Run two jobs on one pull
  request, say one grilling it and one writing test cases, and give each its own
  name so neither touches the other's comments. The default is "default".

    testeiya task "Review this pull request" --thread qa-review -o gh:pr-comment

Models and keys

  There is no default model. Pass --model or set TESTEIYA_MODEL. A resumed run
  reuses its session's model. "testeiya models" lists what your key can reach.

  The provider key comes from the environment, from ~/.testeiya/.env, or from
  ~/.testeiya/auth.json. The desktop app reads ~/.testeiya/.env too, so a key
  there works in both.

Answering a reply

  --followup carries what the user said back to the agent. The task stays the
  standing instruction and the reply is added under it as a new user message,
  so one command serves both the first round and every answer after it.

  Set TESTEIYA_FOLLOW_UP instead when the text is a comment body: an empty
  value is ignored, so the same job runs unchanged when nobody replied.

    TESTEIYA_FOLLOW_UP="\${{ github.event.comment.body || '' }}" \\
      testeiya task "Review this pull request" --session pr-42 -o gh:pr-comment

  Pair it with --session <label> and the agent answers with its earlier work in
  front of it. Without a session the reply is still delivered, just without the
  thread behind it.

Sessions

  Runs are saved under ~/.testeiya, so a follow-up picks up where the last one
  stopped. -c continues the last session in this folder, --resume <id> picks
  another, --name labels one, and --no-session saves nothing.

  --session <label> is for a job that runs again and again on the same machine:
  it continues the session with that name, and starts it the first time. Give
  each thread its own label and they never mix.

  --session-file <path> is the one for CI. The whole session is that one file,
  so a runner that keeps nothing carries it between rounds as a cache or an
  artifact. It is written the first time and continued after that, with no
  "does it exist yet" branch. Keep it out of the working tree, or ignore it
  there, so the agent does not read its own transcript back as a file.

    testeiya task "Review this pull request" --session-file .cache/pr-42.jsonl

  A saved session also records the commit it ran on, its branch and origin, and
  the pull request it posted to. When the next round opens it on a newer commit,
  the agent is told the range it has not read and reads that first. On a pull
  request it is also told to read the comments added since. A round that broke
  records nothing, so the one after it still catches up from where work stopped.
  That history rides inside the session, so restoring it is all a round needs.
  The checkout still needs enough history to reach the commit it stopped on.

Skills

  The package ships the skills the agent reads, and only those: skills found in
  the folder it runs in are ignored, so a checkout cannot hand it its own.
  "testeiya skills" lists them. Name one in the task with a slash and it is
  loaded before the run, e.g. "/qa-thinking". A name we do not ship is left
  alone, so a stray "/word" in the task is just a word.

Pipelines

  A pipeline is several stages in one YAML file: agent tasks and shell commands,
  run in order, passing files through one folder. "testeiya pipeline" lists the
  bundled ones; pass a path to run your own.

    testeiya pipeline web-testing -o gh:pr-comment
    testeiya pipeline .github/testeiya/regression.yml --set TEST_COMMAND="npx playwright test"

  --gate adds a check from the CI job, e.g. --gate 'pr:test -n "$PR_NUMBER"'.
  When it fails the whole run is skipped and exits 0.

  --stage and --pipeline change a pipeline without copying it. Their value is a
  scripted-yaml patch: $replace overwrites, $add adds a key, $before and $after
  add text or stages, $remove drops.

    testeiya pipeline web-testing --stage 'explore:$replace: { timeout: 45m }'

  A file of your own can start with "$extends: <name>" and hold the same patch.

  A stage whose prerequisite fails is skipped with its message. A final summary
  reads every stage and is the only thing posted. Keep --dir between runs, as a
  CI cache per pull request, and a re-run on the same commit retries from the
  stage that stopped, while a new commit starts a round that updates the last one.
  --dry-run shows the plan and spends nothing. "testeiya pipeline-check" checks
  the file and every prerequisite it declares, and prints the message of each one that
  does not pass. It exits 1 when one does not, 2 when the file is invalid.
  --diagram also writes <name>.diagram.md: a Mermaid chart of the stages, the
  files they pass on, and the prerequisites, coloured by the check.

Testomat.io

  Set TESTOMATIO to a project API key and the agent reads and writes that
  project's tests, suites, runs and plans through check-tests and the REST API.
  Add the project id, with --project or TESTOMATIO_PROJECT_ID, and it also gets
  the Testomat.io tools. The MCP server needs the id: a token alone does not say
  which project to talk to.

MCP servers

  TESTEIYA_MCP_SERVERS, or --mcp, hands a run more MCP servers over HTTP: the
  Testeiya Hub passes a company's connected services (Linear, Jira, …) this way.
  The value is JSON, a server name to its url and headers:

    TESTEIYA_MCP_SERVERS='{"linear": {"url": "https://mcp.linear.app/mcp",
      "headers": {"Authorization": "Bearer lin_xxx"}}}' testeiya task "…"

  Their tools are on in every stage of a pipeline too, and they need no
  Testomat.io token. Prefer the variable when a header holds a key: an option is
  visible to anyone who lists the machine's processes. Bad JSON warns and the run
  goes on without them; an entry without a url is skipped. A cloned repo cannot
  add a server of its own: .pi/mcp.json is never read, and the variable in a
  .env in the checkout is ignored. Set it in the job or in ~/.testeiya/.env.`;

export const COMMANDS = ["task", "ask", "decide", "extract", "pipeline", "pipeline-check", "models", "skills", "doctor", "sessions", "install-app", "help"] as const;

export function parseCliArgs(argv: string[]): CliArgs {
  const first = argv[0];
  if (!first) return { command: "welcome" };
  if (first === "-h" || first === "--help") return { command: "usage" };
  if (first === "-v" || first === "--version") return { command: "version" };
  if (!isCommand(first)) return { error: unknownCommand(first) };
  if (first === "help") return { command: "help" };

  const options = OPTIONS[first];
  let parsed;
  try {
    parsed = parseArgs({ args: argv.slice(1), options, allowPositionals: true, strict: true });
  } catch (err) {
    if (err instanceof Error) return { error: err.message };
    return { error: String(err) };
  }

  const values = parsed.values as Record<string, unknown>;
  if (values.help) return { command: "usage" };

  const args: CliArgs = { command: first };
  const text = parsed.positionals.join(" ").trim();
  if ((first === "task" || first === "ask" || first === "decide" || first === "extract") && text) args.prompt = text;
  if (Array.isArray(values.context)) args.contexts = values.context as string[];
  if (typeof values.threshold === "string") args.threshold = values.threshold;
  if ((first === "models" || first === "skills") && text) args.pattern = text;
  if ((first === "pipeline" || first === "pipeline-check") && text) args.pipeline = text;
  if (first === "pipeline-check" && !text) return { error: "pipeline-check needs a pipeline name or a .yml path" };
  if (typeof values.dir === "string") args.dir = values.dir;
  if (values["dry-run"]) args.dryRun = true;
  if (values.diagram) args.diagram = true;
  if (Array.isArray(values.set)) {
    const sets = parseSets(values.set as string[]);
    if (typeof sets === "string") return { error: sets };
    args.sets = sets;
  }
  if (Array.isArray(values.gate)) {
    const gates = parseGates(values.gate as string[]);
    if (typeof gates === "string") return { error: gates };
    args.gates = gates;
  }
  if (Array.isArray(values.pipeline)) args.pipelineOverrides = values.pipeline as string[];
  if (Array.isArray(values.stage)) args.stageOverrides = values.stage as string[];
  if (Array.isArray(values.output) && first === "extract") args.formats = values.output as string[];
  else if (Array.isArray(values.output)) args.outputs = values.output as string[];
  if (values.json) args.json = true;
  if (values.probe) args.probe = true;
  if (values.force) args.force = true;
  if (typeof values.model === "string") args.model = values.model;
  if (typeof values.project === "string") args.project = values.project;
  if (typeof values.followup === "string") args.followUp = values.followup;
  if (typeof values.thread === "string") args.thread = values.thread;
  if (typeof values.mcp === "string") args.mcp = values.mcp;
  if (values.continue) args.continueLast = true;
  if (typeof values.resume === "string") args.resume = values.resume;
  if (typeof values.session === "string") args.session = values.session;
  if (typeof values["session-file"] === "string") args.sessionFile = values["session-file"];
  if (typeof values.name === "string") args.name = values.name;
  if (values["no-session"]) args.noSession = true;
  if (values["exit-zero"]) args.exitZero = true;
  if (values.verdict === "pass" || values.verdict === "fail") args.verdict = values.verdict;
  if (typeof values.reason === "string") args.reason = values.reason;
  if (typeof values.header === "string") args.header = values.header;
  if (typeof values.footer === "string") args.footer = values.footer;
  if (values["no-default-footer"]) args.noDefaultFooter = true;
  if (values["no-thread"]) args.noThread = true;
  if (args.session && (args.continueLast || args.resume || args.name || args.noSession)) {
    return { error: "--session already names and continues a session" };
  }
  if (args.sessionFile && (args.session || args.continueLast || args.resume || args.noSession)) {
    return { error: "--session-file already says which session to continue" };
  }
  return args;
}

const HELP_FLAG = { type: "boolean", short: "h" } as const;
const JSON_FLAG = { type: "boolean" } as const;

const RUN_OPTIONS: ParseArgsConfig["options"] = {
  output: { type: "string", short: "o", multiple: true },
  json: JSON_FLAG,
  model: { type: "string" },
  project: { type: "string" },
  followup: { type: "string" },
  thread: { type: "string" },
  mcp: { type: "string" },
  continue: { type: "boolean", short: "c" },
  resume: { type: "string" },
  session: { type: "string" },
  "session-file": { type: "string" },
  name: { type: "string" },
  "no-session": { type: "boolean" },
  "exit-zero": { type: "boolean" },
  verdict: { type: "string" },
  reason: { type: "string" },
  header: { type: "string" },
  footer: { type: "string" },
  "no-default-footer": { type: "boolean" },
  "no-thread": { type: "boolean" },
  help: HELP_FLAG,
};

const PIPELINE_OPTIONS: ParseArgsConfig["options"] = {
  output: RUN_OPTIONS.output!,
  json: JSON_FLAG,
  model: { type: "string" },
  project: { type: "string" },
  thread: { type: "string" },
  mcp: { type: "string" },
  "exit-zero": { type: "boolean" },
  header: { type: "string" },
  footer: { type: "string" },
  "no-default-footer": { type: "boolean" },
  dir: { type: "string" },
  "dry-run": { type: "boolean" },
  set: { type: "string", multiple: true },
  gate: { type: "string", multiple: true },
  pipeline: { type: "string", multiple: true },
  stage: { type: "string", multiple: true },
  help: HELP_FLAG,
};

const OPTIONS: Record<Command, ParseArgsConfig["options"]> = {
  task: RUN_OPTIONS,
  ask: RUN_OPTIONS,
  decide: {
    json: JSON_FLAG,
    model: { type: "string" },
    context: { type: "string", multiple: true },
    threshold: { type: "string" },
    help: HELP_FLAG,
  },
  extract: {
    output: { type: "string", short: "o", multiple: true },
    json: JSON_FLAG,
    model: { type: "string" },
    project: { type: "string" },
    mcp: { type: "string" },
    help: HELP_FLAG,
  },
  pipeline: PIPELINE_OPTIONS,
  "pipeline-check": {
    json: JSON_FLAG,
    model: { type: "string" },
    dir: PIPELINE_OPTIONS.dir!,
    set: PIPELINE_OPTIONS.set!,
    gate: PIPELINE_OPTIONS.gate!,
    pipeline: PIPELINE_OPTIONS.pipeline!,
    stage: PIPELINE_OPTIONS.stage!,
    diagram: { type: "boolean" },
    help: HELP_FLAG,
  },
  models: { json: JSON_FLAG, help: HELP_FLAG },
  skills: { json: JSON_FLAG, help: HELP_FLAG },
  doctor: { json: JSON_FLAG, probe: { type: "boolean" }, model: { type: "string" }, help: HELP_FLAG },
  sessions: { json: JSON_FLAG, help: HELP_FLAG },
  "install-app": { json: JSON_FLAG, force: { type: "boolean" }, help: HELP_FLAG },
  help: {},
};

function parseSets(values: string[]): Record<string, string> | string {
  const sets: Record<string, string> = {};
  for (const value of values) {
    const equals = value.indexOf("=");
    if (equals <= 0) return `--set takes KEY=VALUE, got "${value}"`;
    sets[value.slice(0, equals)] = value.slice(equals + 1);
  }
  return sets;
}

function parseGates(values: string[]): Record<string, string> | string {
  const gates: Record<string, string> = {};
  for (const value of values) {
    const colon = value.indexOf(":");
    if (colon <= 0 || !value.slice(colon + 1).trim()) return `--gate takes NAME:COMMAND, got "${value}"`;
    gates[value.slice(0, colon)] = value.slice(colon + 1);
  }
  return gates;
}

function isCommand(value: string): value is Command {
  return (COMMANDS as readonly string[]).includes(value);
}

// The task used to be the first positional, so a bare prompt is the mistake to
// expect. Name the fix rather than printing the whole usage at them.
function unknownCommand(value: string): string {
  if (value.startsWith("-")) return `unknown option "${value}"`;
  return `unknown command "${value}" — did you mean:  testeiya task "${value}"`;
}

export type Command = (typeof COMMANDS)[number];

export interface CliArgs {
  command?: Command | "welcome" | "usage" | "version";
  prompt?: string;
  pattern?: string;
  outputs?: string[];
  /** extract: the `--output` values, one per value to find. */
  formats?: string[];
  /** decide: files the question is judged against. */
  contexts?: string[];
  /** decide: as written, checked when the command runs. */
  threshold?: string;
  json?: boolean;
  probe?: boolean;
  force?: boolean;
  model?: string;
  project?: string;
  followUp?: string;
  thread?: string;
  /** TESTEIYA_MCP_SERVERS given on the command line. */
  mcp?: string;
  continueLast?: boolean;
  resume?: string;
  session?: string;
  sessionFile?: string;
  name?: string;
  noSession?: boolean;
  exitZero?: boolean;
  /** Set by a pipeline on its summary: the stages already decided the verdict. */
  verdict?: "pass" | "fail";
  reason?: string;
  header?: string;
  footer?: string;
  noDefaultFooter?: boolean;
  noThread?: boolean;
  pipeline?: string;
  dir?: string;
  dryRun?: boolean;
  diagram?: boolean;
  sets?: Record<string, string>;
  gates?: Record<string, string>;
  pipelineOverrides?: string[];
  stageOverrides?: string[];
  /** Set when argv was malformed; the caller prints the message and exits 2. */
  error?: string;
}
