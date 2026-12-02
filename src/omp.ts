import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { getDirectoryCompletions } from "./completions.js";
import { bashSingleQuote, escapeRegex, expandTilde } from "./helpers.js";

const CWD_CHANGE_TYPE = "cwd-change";

/** Keep OMP URL routing and absolute paths intact, including inline selectors. */
function routePath(path: string, cwd: string): string {
  if (!path || isAbsolute(path) || /^[a-z][a-z\d+.-]*:\/\//i.test(path)) return path;
  if (path.startsWith("~/")) return expandTilde(path);
  return `${cwd}/${path}`;
}

/** Split path lists without splitting selectors containing quoted or nested semicolons. */
function splitPathList(value: string): string[] {
  let start = 0;
  let depth = 0;
  let quoted = false;
  const parts: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === ";" && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function routeList(value: string, cwd: string): string {
  if (value.includes("?q=") && !/;[^;]+\?q=/.test(value)) return routePath(value, cwd);
  return splitPathList(value)
    .map((part) => {
      const leading = part.match(/^\s*!?/)?.[0] ?? "";
      const trailing = part.match(/\s*$/)?.[0] ?? "";
      return `${leading}${routePath(part.slice(leading.length, part.length - trailing.length), cwd)}${trailing}`;
    })
    .join(";");
}

function routePatch(input: string, cwd: string): string {
  return input
    .replace(
      /^\[(.+)(#[0-9a-fA-F]{4}\])$/gm,
      (_line, path: string, tag: string) => `[${routePath(path, cwd)}${tag}`,
    )
    .replace(/^MV (.+)$/gm, (_line, dest: string) => {
      const quoted = dest.startsWith('"') && dest.endsWith('"');
      const path = quoted ? dest.slice(1, -1) : dest;
      const routed = routePath(path, cwd);
      return `MV ${quoted ? `"${routed}"` : routed}`;
    });
}

function routeTool(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): Record<string, unknown> | undefined {
  if (toolName === "bash" && typeof input.command === "string") {
    return { ...input, command: `cd ${bashSingleQuote(cwd)} && ${input.command}` };
  }
  if (toolName === "edit" && typeof input.input === "string") {
    const params: Record<string, unknown> = { ...input, input: routePatch(input.input, cwd) };
    delete params.path;
    delete params.paths;
    return params;
  }
  const optional = toolName === "grep" || toolName === "glob";
  if (!optional && toolName !== "read" && toolName !== "write") return undefined;
  if (typeof input.path !== "string") return optional ? { ...input, path: cwd } : undefined;
  const path = input.path
    ? toolName === "write"
      ? routePath(input.path, cwd)
      : routeList(input.path, cwd)
    : optional
      ? cwd
      : input.path;
  return path === input.path ? undefined : { ...input, path };
}

export default function (pi: ExtensionAPI): void {
  let original = process.cwd();
  let cwd = original;

  function update(ctx: ExtensionContext): void {
    if (ctx.hasUI) {
      const home = process.env.HOME || "";
      const display = home ? cwd.replace(new RegExp(`^${escapeRegex(home)}(?=/|$)`), "~") : cwd;
      ctx.ui.setStatus("cwd", cwd === original ? undefined : JSON.stringify({ cwd: display }));
    }
    pi.events.emit(CWD_CHANGE_TYPE, { cwd });
  }

  function restore(ctx: ExtensionContext): void {
    original = realpathSync(ctx.cwd);
    cwd = original;
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (
        entry?.type !== "custom" ||
        entry.customType !== CWD_CHANGE_TYPE ||
        !entry.data ||
        typeof entry.data !== "object" ||
        !("cwd" in entry.data) ||
        typeof entry.data.cwd !== "string"
      )
        continue;
      const candidate = entry.data.cwd;
      try {
        if (statSync(candidate).isDirectory()) {
          cwd = candidate;
          break;
        }
      } catch {
        /* An earlier entry may still be valid. */
      }
    }
    update(ctx);
  }

  pi.registerCommand("cwd", {
    description:
      "Change working directory for tool execution (/cwd <path> or /cwd to show current)",
    // eslint-disable-next-line @typescript-eslint/require-await
    handler: async (args, ctx) => {
      const input = args.trim();
      if (!input) {
        ctx.ui.notify(`Current working directory: ${cwd}`, "info");
        return;
      }
      const target = resolve(cwd, expandTilde(input));
      try {
        if (!statSync(target).isDirectory()) {
          ctx.ui.notify(`Not a directory: ${target}`, "error");
          return;
        }
        cwd = realpathSync(target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const message =
          code === "ENOENT"
            ? "Directory does not exist"
            : code === "EACCES"
              ? "Permission denied"
              : "Cannot access directory";
        ctx.ui.notify(`${message}: ${target}`, "error");
        return;
      }
      pi.appendEntry(CWD_CHANGE_TYPE, { cwd });
      update(ctx);
      ctx.ui.notify(`Changed working directory to ${cwd}`, "info");
    },
    getArgumentCompletions: (prefix) => getDirectoryCompletions(prefix, cwd),
  });

  pi.on("tool_call", (event) => {
    if (cwd === original) return undefined;
    const input = routeTool(event.toolName, event.input as Record<string, unknown>, cwd);
    return input ? { input } : undefined;
  });

  pi.on("before_agent_start", (event) => {
    if (cwd === original) return;
    return {
      systemPrompt: [
        ...event.systemPrompt,
        `The effective working directory for tools is ${cwd}. Any session reminder stating a different current working directory describes the original session directory, not the effective tool directory.`,
      ],
    };
  });
  pi.on("session_start", (_event, ctx) => {
    restore(ctx);
  });
  pi.on("session_switch", (_event, ctx) => {
    restore(ctx);
  });
  pi.on("session_clear", (_event, ctx) => {
    restore(ctx);
  });
  pi.on("session_branch", (_event, ctx) => {
    restore(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    restore(ctx);
  });
}
