import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  type AgentSession, createAgentSession, type CreateAgentSessionOptions, createMcpExtension, DefaultResourceLoader, type ExtensionFactory,
  type McpTransportFactory, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";

export async function piSession(t: TestContext, createTransport?: McpTransportFactory, inspect?: ExtensionFactory,
  { persistSession, ...selection }: Pick<CreateAgentSessionOptions, "tools" | "excludeTools"> & { persistSession?: boolean } = { tools: ["web_search", "web_fetch"] }) {
  const cwd = mkdtempSync(resolve(".kensaku-test-"));
  const agentDir = join(cwd, "agent");
  const tempVar = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, [tempVar]: process.env[tempVar] };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env[tempVar] = cwd;
  let session: AgentSession | undefined;
  t.after(async () => {
    try {
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session?.dispose();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(agentDir, "models-cache.json"), refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const mcp = createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }), createTransport });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: inspect ? [mcp, inspect] : [mcp],
    additionalExtensionPaths: [resolve("src/index.ts")],
  });
  await resourceLoader.reload();
  const created = await createAgentSession({
    cwd, agentDir, settingsManager, modelRuntime, resourceLoader, model: faux.getModel(),
    sessionManager: persistSession ? SessionManager.create(cwd, join(cwd, "sessions")) : SessionManager.inMemory(cwd),
    ...selection,
  });
  session = created.session;
  assert.deepEqual(created.extensionsResult.errors, []);
  await session.bindExtensions({});
  return { session, faux };
}
