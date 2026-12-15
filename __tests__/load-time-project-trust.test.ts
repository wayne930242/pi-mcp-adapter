import { registerMcpProtocol } from "../runtime-protocol.ts";
const testProtocols = new WeakMap<object, ReturnType<typeof registerMcpProtocol>>();
const testProtocolSession = (pi: any, name: string) => {
  let protocol = testProtocols.get(pi);
  if (!protocol) {
    protocol = registerMcpProtocol(pi, { namespace: "demo", requests: ["demo/list"], streams: ["demo/stream"], notifications: ["notifications/demo/event"] });
    testProtocols.set(pi, protocol);
  }
  return protocol.connect(name);
};
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const connect = vi.hoisted(() => vi.fn(async (name: string) => {
  throw new Error(`${name} offline`);
}));

const makeManager = vi.hoisted(() => function (this: any) {
  this.setDefaultRequestTimeoutMs = vi.fn();
  this.setAuthStorageOptions = vi.fn();
  this.setSamplingConfig = vi.fn();
  this.setElicitationConfig = vi.fn();
  this.getConnection = vi.fn();
  this.getAllConnections = vi.fn(() => new Map());
  this.isConnecting = vi.fn(() => false);
  this.connect = connect;
  this.close = vi.fn(async () => {});
  this.closeAll = vi.fn(async () => {});
});
vi.mock("../server-manager.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../server-manager.ts")>(),
  McpServerManager: vi.fn().mockImplementation(makeManager),
}));

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function createPi() {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let activeTools: string[] = [];
  const listeners = new Map<string, (data: unknown) => void>();
  return {
    handlers,
    api: {
      registerTool: vi.fn(),
      unregisterTool: vi.fn(() => true),
      registerFlag: vi.fn(),
      registerCommand: vi.fn(),
      getFlag: vi.fn(),
      on: vi.fn((event: string, handler: (...args: any[]) => unknown) => {
        handlers.set(event, handler);
      }),
      events: { on: (name: string, fn: (data: unknown) => void) => listeners.set(name, fn), emit: (name: string, data: unknown) => listeners.get(name)?.(data) },
      getAllTools: vi.fn(() => []),
      getCommands: vi.fn(() => []),
      getActiveTools: vi.fn(() => activeTools),
      setActiveTools: vi.fn((next: string[]) => {
        activeTools = next;
      }),
    } as any,
  };
}

describe("load-time initialization with project server overrides", () => {
  let root: string;
  let cwd: string;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-load-time-trust-")));
    const home = join(root, "home");
    cwd = join(root, "project");
    vi.resetModules();
    vi.mocked((await import("../server-manager.ts")).McpServerManager).mockImplementation(makeManager);
    connect.mockClear();
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_PACKAGE_DIR", "");
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    vi.stubEnv("MCP_DIRECT_TOOLS", undefined);
    // Issue #713: global servers, one of them starting at load, and a project file that only enables one.
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { mcpServers: {
      equibles: { command: "equibles-server", lifecycle: "keep-alive", disabled: true },
      always: { command: "always-server", lifecycle: "keep-alive" },
    } });
    writeJson(join(cwd, ".pi", "mcp-adapter.json"), { mcpServers: { equibles: { disabled: false } } });
    vi.spyOn(process, "cwd").mockReturnValue(cwd);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("does not report trusted-project servers as blocked by project trust before session_start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { default: mcpAdapter } = await import("../index.ts");
    const pi = createPi();
    mcpAdapter(pi.api);

    // The load-time runtime starts the global keep-alive server without a Pi context.
    const connected = () => connect.mock.calls.map(call => call[0]);
    await vi.waitFor(() => expect(connected()).toContain("always"));
    const warnings = () => warn.mock.calls.map(call => String(call[0]));
    expect(warnings().filter(message => message.includes("Project servers blocked"))).toEqual([]);
    expect(connected()).not.toContain("equibles");

    // session_start still gates the project-enabled server, and connects it once approved.
    const select = vi.fn(async () => "Allow");
    await pi.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, {
      cwd,
      hasUI: true,
      mode: "tui",
      isProjectTrusted: () => true,
      ui: { select, notify: vi.fn(), setStatus: vi.fn(), theme: undefined },
      modelRegistry: {},
      signal: undefined,
    });
    expect(select).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[0][0]).toContain("equibles");
    expect(warnings().filter(message => message.includes("blocked by project trust"))).toEqual([]);
    await vi.waitFor(() => expect(connected()).toContain("equibles"));

    await pi.handlers.get("session_shutdown")?.({ type: "session_shutdown" });
  });

  it.each([undefined, "allow"])("skips unapproved servers at child TUI startup and reload (flag=%s)", async flag => {
    vi.stubEnv("PI_SUBAGENT_ID", "child");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const agent = join(root, "home", ".pi", "agent");
    writeJson(join(root, "home", ".config", "mcp", "mcp.json"), { settings: { projectServers: "allow" } });
    const { default: mcpAdapter, registerMcpServer } = await import("../index.ts");
    const pi = createPi();
    pi.api.getFlag.mockImplementation((name: string) => name === "mcp-project-servers" ? flag : undefined);
    const select = vi.fn(async () => "Allow");
    mcpAdapter(pi.api);
    try {
      for (const reason of ["startup", "reload"]) {
        await pi.handlers.get("session_start")?.({ type: "session_start", reason }, {
          cwd, hasUI: true, mode: "tui", isProjectTrusted: () => true, modelRegistry: {},
          ui: { select, notify: vi.fn(), setStatus: vi.fn() },
        });
        await expect(testProtocolSession(pi.api, "equibles")).rejects.toThrow("not configured or enabled");
        expect(select).not.toHaveBeenCalled();
        expect(existsSync(join(agent, "mcp-project-approvals.json"))).toBe(false);
        const connected = connect.mock.calls.map(call => call[0]);
        expect(connected).toContain("always");
        expect(connected).not.toContain("equibles");
        expect(() => registerMcpServer({ pi: pi.api, name: "equibles", definition: { command: "other" } }))
          .toThrow('MCP server "equibles" is already registered');
      }
    } finally {
      await pi.handlers.get("session_shutdown")?.({ type: "session_shutdown" });
    }
  });

  async function childWithProjectCopy() {
    vi.stubEnv("PI_SUBAGENT_ID", "child");
    const agent = join(root, "home", ".pi", "agent");
    writeJson(join(agent, "mcp-adapter.json"), { mcpServers: {} });
    writeJson(join(cwd, ".pi", "mcp-adapter.json"), { mcpServers: {} });
    const project = { command: "project-copy", env: { SOURCE: "project" }, lifecycle: "eager", directTools: true } as const;
    writeJson(join(cwd, ".mcp.json"), { mcpServers: { local: project } });
    const { default: adapter, registerMcpServer, getRuntimeMcpServerSnapshot, MCP_STATUS_EVENT } = await import("../index.ts");
    const { handlers, api } = createPi();
    const status = vi.fn();
    api.events.on(MCP_STATUS_EVENT, status);
    const ui = { select: vi.fn(async () => "Allow"), confirm: vi.fn(), notify: vi.fn(), setStatus: vi.fn() };
    const ctx = { cwd, hasUI: true, mode: "tui", isProjectTrusted: () => true, modelRegistry: {}, ui };
    adapter(api);
    const layer = { command: "trusted-layer", args: ["own"] };
    const request = { pi: api, name: "local" };
    return {
      api, ctx, ui, status, project, layer, store: join(agent, "mcp-project-approvals.json"),
      register: () => registerMcpServer({ ...request, definition: layer }),
      snapshot: () => getRuntimeMcpServerSnapshot(request),
      async start(reason: "startup" | "reload") {
        await handlers.get("session_start")?.({ type: "session_start", reason }, ctx);
        // A missing protocol target waits for initialization without connecting.
        await expect(testProtocolSession(api, "missing")).rejects.toThrow("not configured or enabled");
      },
      shutdown: () => handlers.get("session_shutdown")?.({ type: "session_shutdown" }),
    };
  }

  it.each(["early", "late"])("keeps an independent %s registration across child TUI reload without project attributes", async timing => {
    const child = await childWithProjectCopy();
    try {
      if (timing === "late") await child.start("startup");
      const registration = child.register();
      if (timing === "early") await child.start("startup");
      for (const reason of ["startup", "reload"]) {
        if (reason === "reload") await child.start(reason);
        expect(child.snapshot().definition).toEqual(child.layer);
        expect(child.ui.select).not.toHaveBeenCalled();
        expect(child.ui.notify).not.toHaveBeenCalled();
        expect(existsSync(child.store)).toBe(false);
        expect(connect).not.toHaveBeenCalled();
        await expect(testProtocolSession(child.api, "local")).rejects.toThrow("could not connect");
        expect(connect.mock.calls).toEqual([["local", { ...child.layer, directTools: false }, expect.anything()]]);
        connect.mockClear();
      }
      await registration.dispose();
      await expect(testProtocolSession(child.api, "local")).rejects.toThrow("not configured or enabled");
    } finally {
      await child.shutdown();
    }
  });

  it("omits a skipped project copy from child status and notifications without freeing it for URL installation", async () => {
    const child = await childWithProjectCopy();
    try {
      writeJson(join(cwd, ".mcp.json"), { mcpServers: {
        local: child.project, hidden: { url: "https://other.test:443/mcp" },
      } });
      await child.start("startup");
      await expect(testProtocolSession(child.api, "local")).rejects.toThrow("not configured or enabled");
      const gateway = child.api.registerTool.mock.calls.find(([tool]: [{ name: string }]) => tool.name === "mcp")[0];
      const result = await gateway.execute("install", {
        action: "install", server: "local", target: "project", url: "https://different.test/mcp",
      }, undefined, undefined, child.ctx);
      expect(result.details.error).toBe("name_conflict");
      const implicit = await gateway.execute("install", {
        action: "install", target: "project", url: "https://other.test/mcp",
      }, undefined, undefined, child.ctx);
      expect(implicit.details.error).toBe("name_conflict");
      expect(JSON.stringify(implicit)).not.toContain("hidden");
      expect(child.ui.confirm).not.toHaveBeenCalled();
      expect(child.ui.select).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      expect(existsSync(child.store)).toBe(false);
      expect(child.ui.notify).not.toHaveBeenCalled();
      expect(child.status).toHaveBeenLastCalledWith(expect.objectContaining({ servers: [], disabledCount: 0 }));
    } finally {
      await child.shutdown();
    }
  });

  it("keeps config precedence when a skipped project copy is approved, disabled or untrusted on reload", async () => {
    const child = await childWithProjectCopy();
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const registration = child.register();
      await child.start("startup");
      expect(child.snapshot().definition).toEqual(child.layer);
      const { approveProjectServer } = await import("../project-server-trust.ts");
      approveProjectServer(cwd, "local", child.project);
      await child.start("reload");
      expect(child.snapshot).toThrow("shadowed by a configured server");
      expect(connect.mock.calls).toEqual([["local", child.project, expect.anything()]]);
      connect.mockClear();
      await registration.dispose();
      for (const trusted of [false, true]) {
        child.ctx.isProjectTrusted = () => trusted;
        if (trusted) writeJson(join(cwd, ".pi", "mcp-adapter.json"), { mcpServers: { local: { disabled: true } } });
        await child.start("reload");
        expect(child.register).toThrow('MCP server "local" is already registered');
        await expect(testProtocolSession(child.api, "local")).rejects.toThrow("not configured or enabled");
        expect(connect).not.toHaveBeenCalled();
      }
      expect(child.ui.select).not.toHaveBeenCalled();
    } finally {
      await child.shutdown();
    }
  });

  it.each([false, true])("protocol extensions do not bypass project approval (trusted=%s)", async trusted => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { default: mcpAdapter } = await import("../index.ts");
    const pi = createPi();
    mcpAdapter(pi.api);
    await pi.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, {
      cwd, hasUI: false, mode: "rpc", isProjectTrusted: () => trusted, modelRegistry: {},
    });
    await expect(testProtocolSession(pi.api, "equibles")).rejects.toThrow("not configured or enabled");
    expect(connect.mock.calls.map(call => call[0])).not.toContain("equibles");
    await pi.handlers.get("session_shutdown")?.({ type: "session_shutdown" });
  });

});
