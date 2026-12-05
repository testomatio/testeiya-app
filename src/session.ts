import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
  type SessionManager,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { buildSystemPrompt } from "../prompt/system-prompt.js";
import { pathClis } from "../prompt/clis.js";
import { PACKAGE_ROOT, PI_STATE_DIR, TESTEIYA_HOME } from "./env.js";
import { langfuseConfig, stampRelease } from "./langfuse.js";
import { hasMcp, envMcpServers, mcpConfig, tmsAccess } from "./mcp.js";
import { applyEnvKeys, resolveModel } from "./model.js";
import { createExtractTool, createSetResultTool, type ExtractField, type RunResult } from "./result.js";
import { sessionModel } from "./sessions.js";

// From the package root, never this file's own directory: `../skills` would
// resolve to dist/skills, and the filter below would silently drop everything.
export const BUNDLED_SKILLS_DIR = join(PACKAGE_ROOT, "skills");

const ATTRIBUTION_EXTENSION = extensionPath("attribution-extension");
// The official Langfuse plugin ships raw TypeScript; pi loads it through its manifest.
const LANGFUSE_EXTENSION = dirname(
  createRequire(import.meta.url).resolve("@langfuse/pi-observability-plugin/package.json")
);
// The package root: pi loads it through its `pi.extensions` manifest.
const SUBAGENTS_EXTENSION = dirname(createRequire(import.meta.url).resolve("pi-subagents"));

/** The one runtime factory, so every command reads the same auth. */
export async function createRuntime(): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({
    authPath: join(TESTEIYA_HOME, "auth.json"),
    // A run inside Testeiya Cloud points its providers at the cloud's own AI
    // proxy by handing the CLI a models.json; anywhere else this stays unset.
    modelsPath: process.env.TESTEIYA_MODELS_JSON ?? null,
  });
  await applyEnvKeys(runtime);
  return runtime;
}

/**
 * The loader every command shares, so `doctor` reports the skills a run would
 * actually load. A filter, not a loader: pi also discovers skills from the
 * checkout it is pointed at (`.agents/skills`, `.pi/skills`, and the user's
 * own), and an arbitrary CI clone must not be able to hand the model its own.
 */
export function createLoader(options: LoaderOptions): DefaultResourceLoader {
  return new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: PI_STATE_DIR,
    settingsManager: options.settingsManager,
    additionalSkillPaths: [BUNDLED_SKILLS_DIR],
    additionalExtensionPaths: options.extensionPaths,
    extensionFactories: options.extensionFactories,
    systemPromptOverride: options.systemPrompt,
    skillsOverride: (current) => ({
      skills: current.skills.filter((s) => s.baseDir.startsWith(BUNDLED_SKILLS_DIR)),
      diagnostics: current.diagnostics,
    }),
  });
}

export async function createTesteiyaSession(options: SessionOptions): Promise<CreatedSession> {
  const runtime = await createRuntime();
  const model = resolveModel(runtime, options.model, sessionModel(options.sessionManager));

  const settingsManager = SettingsManager.inMemory({
    defaultTools: ["+codemode"],
    // A checkout never gets to add agents, settings or MCP servers of its own.
    defaultProjectTrust: "never",
  });

  const extensionPaths: string[] = [ATTRIBUTION_EXTENSION, SUBAGENTS_EXTENSION];
  if (langfuseConfig()) {
    stampRelease();
    extensionPaths.push(LANGFUSE_EXTENSION);
  }
  // pi's CLI loads these as built-ins; SDK sessions only get what is listed here.
  const extensionFactories: ExtensionFactory[] = [createCodemodeExtension({ models: false })];
  const connectedMcps: string[] = [];
  // Servers handed in through the environment run without a Testomat.io token,
  // so the extension mounts whenever either source has something.
  const envMcps = envMcpServers();
  if (hasMcp() || Object.keys(envMcps).length > 0) {
    extensionFactories.push(createMcpExtension({ loadConfig: mcpConfig, openUrl: () => {} }));
    if (hasMcp()) connectedMcps.push("Testomat.io");
    connectedMcps.push(...Object.keys(envMcps));
  }

  const loader = createLoader({
    cwd: options.cwd,
    settingsManager,
    extensionPaths,
    extensionFactories,
    systemPrompt: () =>
      buildSystemPrompt({
        cwd: options.cwd,
        tms: tmsAccess(),
        connected: options.connection?.tokenAvailable,
        backendUrl: options.backendUrl,
        outputFile: options.outputFile,
        brief: options.brief,
        extract: options.extract,
        threadMode: options.threadMode,
        sections: options.sections?.(`${model.provider}/${model.id}`),
        connectedClis: pathClis(),
        connectedMcps,
      }),
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir: PI_STATE_DIR,
    model,
    modelRuntime: runtime,
    resourceLoader: loader,
    settingsManager,
    sessionManager: options.sessionManager,
    customTools: [
      createSetResultTool(options.result),
      ...(options.extract ? [createExtractTool(options.result, options.extract)] : []),
    ],
    sessionStartEvent: { type: "session_start", reason: "startup" },
  });

  // Starts the extension runtime and fires session_start, where MCP connects.
  // createAgentSession does not do this; pi's own modes do.
  await session.bindExtensions({
    mode: "print",
    onError: (err) => {
      process.stderr.write(`  extension error (${err.extensionPath}): ${err.error}\n`);
    },
  });

  const skills = loader.getSkills().skills;
  return { session, model: `${model.provider}/${model.id}`, skills };
}

/**
 * The built file, or the source one when this CLI runs from source. pi loads an
 * extension by path and only reports a missing one in a diagnostic nobody
 * prints, so a `.js` guess turns a dev run into a run with no extensions.
 */
function extensionPath(name: string): string {
  const built = join(import.meta.dirname, `${name}.js`);
  if (existsSync(built)) return built;
  return join(import.meta.dirname, `${name}.ts`);
}

export interface LoaderOptions {
  cwd: string;
  settingsManager: SettingsManager;
  extensionPaths: string[];
  extensionFactories?: ExtensionFactory[];
  systemPrompt: () => string;
}

export interface SessionOptions {
  cwd: string;
  result: RunResult;
  sessionManager: SessionManager;
  model?: string;
  outputFile?: string;
  brief?: boolean;
  /** `extract`: the values to find, and the tool that submits them. */
  extract?: ExtractField[];
  /** Whole prompt sections this run contributes (the pull request thread rules).
   * Built from the resolved model, which the caller cannot know before this. */
  sections?: (model: string) => string[];
  /** Where this run sits in its thread, so the prompt says first or continuing. */
  threadMode?: "first" | "continuing";
  connection?: { tokenAvailable?: boolean };
  backendUrl?: string;
}

export interface CreatedSession {
  session: AgentSession;
  model: string;
  /** What the run can reach — the list a `/name` in the task is matched against. */
  skills: Skill[];
}
