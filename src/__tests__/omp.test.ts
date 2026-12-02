import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import adapter from "../omp.js";

type TestContext = {
  cwd: string;
  hasUI: boolean;
  ui: { notify: Mock; setStatus: Mock };
  sessionManager: { getBranch: () => unknown[] };
};
type TestCommand = {
  handler: (args: string, ctx: TestContext) => Promise<void>;
  getArgumentCompletions: (prefix: string) => unknown;
};
type TestAPI = {
  registerCommand: (name: string, command: TestCommand) => void;
  on: (name: string, handler: (event: unknown, ctx: TestContext) => unknown) => void;
  appendEntry: Mock;
  events: { emit: Mock };
};

describe("OMP adapter", () => {
  let root: string;
  let cwd: string;
  let handlers: Record<string, (event: unknown, ctx: TestContext) => unknown>;
  let command: TestCommand;
  let branch: unknown[];
  let ctx: TestContext;
  let api: TestAPI;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-cwd-omp-")));
    cwd = join(root, "working dir");
    mkdirSync(cwd);
    mkdirSync(join(cwd, "child"));
    writeFileSync(join(cwd, "file"), "test");
    handlers = {};
    branch = [];
    ctx = {
      cwd: process.cwd(),
      hasUI: true,
      ui: { notify: vi.fn(), setStatus: vi.fn() },
      sessionManager: { getBranch: () => branch },
    };
    api = {
      registerCommand: (_name, value) => {
        command = value;
      },
      on: (name, handler) => {
        handlers[name] = handler;
      },
      appendEntry: vi.fn(),
      events: { emit: vi.fn() },
    };
    adapter(api as unknown as ExtensionAPI);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function change() {
    await command.handler(cwd, ctx);
  }
  function call(toolName: string, input: Record<string, unknown>) {
    return handlers.tool_call!({ toolName, input }, ctx);
  }

  it("changes relative directories, reports errors, completes and persists changes", async () => {
    await change();
    expect(api.appendEntry).toHaveBeenCalledWith("cwd-change", { cwd });
    expect(api.events.emit).toHaveBeenCalledWith("cwd-change", { cwd });
    expect(command.getArgumentCompletions("ch")).toContainEqual({ label: "child", value: "child" });
    await command.handler("child", ctx);
    expect(api.appendEntry).toHaveBeenLastCalledWith("cwd-change", { cwd: join(cwd, "child") });
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      `Current working directory: ${join(cwd, "child")}`,
      "info",
    );
    await command.handler("missing", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Directory does not exist"),
      "error",
    );
    await command.handler(join(cwd, "file"), ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Not a directory"),
      "error",
    );
  });

  it("routes tool input immutably and preserves scopes and selectors", async () => {
    expect(call("bash", { command: "pwd" })).toBeUndefined();
    await change();
    const bash = { command: "pwd", timeout: 4 };
    expect(call("bash", bash)).toEqual({ input: { command: `cd '${cwd}' && pwd`, timeout: 4 } });
    expect(bash.command).toBe("pwd");
    expect(call("read", { path: "data.json?q=.items | map(.x; .y)" })).toEqual({
      input: { path: `${cwd}/data.json?q=.items | map(.x; .y)` },
    });
    expect(call("read", { path: "a.ts:10-20;https://example.com/a" })).toEqual({
      input: { path: `${cwd}/a.ts:10-20;https://example.com/a` },
    });
    expect(call("write", { path: "/tmp/a", content: "x" })).toBeUndefined();
    expect(call("write", { path: "part;name.txt", content: "x" })).toEqual({
      input: { path: `${cwd}/part;name.txt`, content: "x" },
    });
    expect(call("grep", { pattern: "x" })).toEqual({ input: { pattern: "x", path: cwd } });
    expect(call("glob", { path: "src/**/*.ts;!src/generated/**;local://*.md" })).toEqual({
      input: { path: `${cwd}/src/**/*.ts;!${cwd}/src/generated/**;local://*.md` },
    });
    expect(call("glob", { pattern: "**/*.ts" })).toEqual({
      input: { pattern: "**/*.ts", path: cwd },
    });
    expect(call("other", { path: "x" })).toBeUndefined();
  });

  it("preserves selectors, absolute paths and optional search defaults", async () => {
    await change();
    expect(call("read", { path: "~/notes" })).toEqual({
      input: { path: `${process.env.HOME}/notes` },
    });
    expect(call("read", { path: "https://example.com" })).toBeUndefined();
    expect(call("grep", { pattern: "x", path: "" })).toEqual({
      input: { pattern: "x", path: cwd },
    });
    expect(call("read", { path: "" })).toBeUndefined();
    expect(call("glob", { path: "a.json?q=.a;b.json?q=.b" })).toEqual({
      input: { path: `${cwd}/a.json?q=.a;${cwd}/b.json?q=.b` },
    });
    expect(call("read", { path: 'a.json?query=("a;b"); /tmp/b' })).toEqual({
      input: { path: `${cwd}/a.json?query=("a;b"); /tmp/b` },
    });
    expect(
      call("edit", { input: "*** Begin Patch\n[src/a#ABCD]\nMV dest\n*** End Patch" }),
    ).toEqual({
      input: { input: `*** Begin Patch\n[${cwd}/src/a#ABCD]\nMV ${cwd}/dest\n*** End Patch` },
    });
  });

  it("restores valid persisted directories past malformed and obsolete entries without a UI", () => {
    ctx.hasUI = false;
    branch = [
      { type: "custom", customType: "cwd-change", data: { cwd } },
      { type: "custom", customType: "cwd-change", data: { cwd: join(cwd, "file") } },
      { type: "custom", customType: "cwd-change", data: { cwd: 123 } },
      { type: "custom", customType: "other", data: { cwd: root } },
      { type: "custom", customType: "cwd-change", data: null },
    ];
    handlers.session_branch!({}, ctx);
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();
    expect(call("bash", { command: "pwd" })).toEqual({ input: { command: `cd '${cwd}' && pwd` } });
    branch = [];
    handlers.session_clear!({}, ctx);
    expect(call("bash", { command: "pwd" })).toBeUndefined();
    expect(handlers.before_agent_start!({ systemPrompt: ["policy"] }, ctx)).toBeUndefined();
  });

  it("routes hashline headers and moves, without derived approval fields", async () => {
    await change();
    const patch = '*** Begin Patch\n[a.ts#1A2B]\nMV "dir/b.ts"\n[/tmp/c#AAAA]\nREM\n*** End Patch';
    const result = call("edit", { input: patch, path: "a.ts", paths: ["a.ts"] });
    expect(result).toEqual({
      input: {
        input: `*** Begin Patch\n[${cwd}/a.ts#1A2B]\nMV "${cwd}/dir/b.ts"\n[/tmp/c#AAAA]\nREM\n*** End Patch`,
      },
    });
  });

  it("uses each session's host cwd as its initial directory", async () => {
    ctx.cwd = root;
    handlers.session_start!({}, ctx);
    await command.handler("working dir", ctx);
    expect(api.appendEntry).toHaveBeenLastCalledWith("cwd-change", { cwd });
    ctx.cwd = join(cwd, "child");
    handlers.session_switch!({}, ctx);
    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(`Current working directory: ${ctx.cwd}`, "info");
    expect(call("bash", { command: "pwd" })).toBeUndefined();
  });

  it("clears routing and status when returning to a symlinked session directory", async () => {
    const link = join(root, "session-link");
    symlinkSync(cwd, link);
    ctx.cwd = link;
    handlers.session_start!({}, ctx);
    await command.handler("child", ctx);
    await command.handler(link, ctx);
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("cwd", undefined);
    const input = { command: "pwd" };
    expect(call("bash", input)).toBeUndefined();
    expect(input).toEqual({ command: "pwd" });
  });

  it("updates array prompts and restores the latest valid branch on session transitions", async () => {
    await change();
    expect(
      handlers.before_agent_start!(
        { systemPrompt: ["policy", "Today; current working directory: '/old'. Do not repeat."] },
        ctx,
      ),
    ).toEqual({
      systemPrompt: [
        "policy",
        "Today; current working directory: '/old'. Do not repeat.",
        `The effective working directory for tools is ${cwd}. Any session reminder stating a different current working directory describes the original session directory, not the effective tool directory.`,
      ],
    });
    branch = [
      { type: "custom", customType: "cwd-change", data: { cwd } },
      { type: "custom", customType: "cwd-change", data: { cwd: join(root, "missing") } },
    ];
    handlers.session_switch!({}, ctx);
    expect(call("grep", { pattern: "x" })).toEqual({ input: { pattern: "x", path: cwd } });
    branch = [];
    handlers.session_tree!({}, ctx);
    expect(call("grep", { pattern: "x" })).toBeUndefined();
    branch = [{ type: "custom", customType: "cwd-change", data: { cwd } }];
    handlers.session_start!({}, ctx);
    expect(api.events.emit).toHaveBeenLastCalledWith("cwd-change", { cwd });
    expect(handlers.user_bash).toBeUndefined();
  });
});
