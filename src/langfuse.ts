import { VERSION } from "./env.js";

const CLOUD = "https://cloud.langfuse.com";

/**
 * Langfuse keys, or null when this run is not traced. Tracing itself is the
 * official `@langfuse/pi-observability-plugin`; this only decides whether to
 * load it, reading the same variables it does.
 */
export function langfuseConfig(env: NodeJS.ProcessEnv = process.env): LangfuseConfig | null {
  if (env.LANGFUSE_TRACING_ENABLED?.trim().toLowerCase() === "false") return null;
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) return null;
  let baseUrl = env.LANGFUSE_BASE_URL?.trim() || env.LANGFUSE_HOST?.trim() || CLOUD;
  while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);
  return { publicKey, secretKey, baseUrl };
}

/** Traces carry the Testeiya version unless the caller names a release. */
export function stampRelease(env: NodeJS.ProcessEnv = process.env): void {
  env.LANGFUSE_RELEASE ||= `testeiya@${VERSION}`;
}

export interface LangfuseConfig {
  publicKey: string;
  secretKey: string;
  baseUrl: string;
}
