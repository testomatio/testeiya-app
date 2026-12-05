import assert from "node:assert/strict";
import { test } from "node:test";
import { langfuseConfig, stampRelease } from "../dist/src/langfuse.js";

test("tracing stays off until both keys are set", () => {
  assert.equal(langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk" }), null);
  assert.equal(langfuseConfig({ LANGFUSE_SECRET_KEY: "sk" }), null);

  const cloud = langfuseConfig({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" });
  assert.equal(cloud.baseUrl, "https://cloud.langfuse.com");

  const own = langfuseConfig({
    LANGFUSE_PUBLIC_KEY: "pk",
    LANGFUSE_SECRET_KEY: "sk",
    LANGFUSE_BASE_URL: "http://localhost:3001/",
  });
  assert.equal(own.baseUrl, "http://localhost:3001");
});

test("the kill switch turns tracing off even with keys", () => {
  const env = { LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_TRACING_ENABLED: "false" };
  assert.equal(langfuseConfig(env), null);
});

test("traces carry the testeiya version unless a release is given", () => {
  const env = {};
  stampRelease(env);
  assert.match(env.LANGFUSE_RELEASE, /^testeiya@\d/);

  const own = { LANGFUSE_RELEASE: "v9" };
  stampRelease(own);
  assert.equal(own.LANGFUSE_RELEASE, "v9");
});
