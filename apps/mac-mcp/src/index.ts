#!/usr/bin/env node
/**
 * mac-mcp — MCP server for macOS control via AppleScript / osascript.
 *
 * Registered in ~/.codex/config.toml so Codex (voice agent codex mode)
 * can call these tools to automate the Mac.
 *
 * Tools:
 *   applescript_run         — execute arbitrary AppleScript
 *   get_frontmost_app       — get the active application name
 *   list_running_apps       — list all running GUI apps
 *   app_activate            — bring an app to the foreground
 *   show_notification       — display a macOS notification banner
 *   get_clipboard           — read the clipboard
 *   set_clipboard           — write to the clipboard
 *   key_press               — send a keystroke (with optional modifiers)
 *   open_url                — open a URL in the default browser
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

async function osascript(script: string, timeoutMs = 15_000): Promise<string> {
  const { stdout, stderr } = await execFileAsync(
    "osascript",
    ["-e", script],
    { timeout: timeoutMs },
  );
  return (stdout || stderr || "").trim();
}

const server = new McpServer({
  name: "mac-control",
  version: "1.0.0",
});

// ── Core: run arbitrary AppleScript ──────────────────────────────────────────
server.tool(
  "applescript_run",
  "Execute arbitrary AppleScript to control macOS — apps, UI elements, menus, system settings, etc. Returns the script's output or any error.",
  { script: z.string().describe("Full AppleScript code to execute") },
  async ({ script }) => {
    try {
      const out = await osascript(script);
      return { content: [{ type: "text", text: out || "(no output)" }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  },
);

// ── Convenience: get active app ───────────────────────────────────────────────
server.tool(
  "get_frontmost_app",
  "Get the name of the currently active (frontmost) macOS application.",
  {},
  async () => {
    try {
      const name = await osascript(
        'tell application "System Events" to get name of first application process whose frontmost is true',
        5_000,
      );
      return { content: [{ type: "text", text: name }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  },
);

// ── Convenience: list running GUI apps ───────────────────────────────────────
server.tool(
  "list_running_apps",
  "List all currently running macOS applications (GUI apps only).",
  {},
  async () => {
    try {
      const out = await osascript(
        'tell application "System Events" to get name of every application process whose background only is false',
        5_000,
      );
      return { content: [{ type: "text", text: out }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  },
);

// ── Convenience: activate an app ─────────────────────────────────────────────
server.tool(
  "app_activate",
  "Bring a macOS application to the foreground by name (e.g. \"Finder\", \"Safari\", \"Spotify\").",
  { name: z.string().describe("Application name as it appears in the Dock or Activity Monitor") },
  async ({ name }) => {
    // Basic sanitation — reject names with special chars that could break AppleScript injection
    if (!/^[\w\s.-]+$/.test(name)) {
      return { content: [{ type: "text", text: "Error: invalid app name" }], isError: true };
    }
    try {
      await osascript(`tell application "${name}" to activate`, 8_000);
      return { content: [{ type: "text", text: `Activated ${name}` }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  },
);

// ── Convenience: show notification ───────────────────────────────────────────
server.tool(
  "show_notification",
  "Show a macOS notification banner.",
  {
    message: z.string().describe("Main notification body text"),
    title: z.string().optional().describe("Notification title (defaults to 'Orion')"),
    subtitle: z.string().optional().describe("Optional subtitle"),
  },
  async ({ message, title = "Orion", subtitle }) => {
    const subtitlePart = subtitle ? ` subtitle "${subtitle.replace(/"/g, '\\"')}"` : "";
    const script = `display notification "${message.replace(/"/g, '\\"')}" with title "${title.replace(/"/g, '\\"')}"${subtitlePart}`;
    try {
      await osascript(script, 5_000);
      return { content: [{ type: "text", text: "Notification shown" }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  },
);

// ── Convenience: clipboard ────────────────────────────────────────────────────
server.tool(
  "get_clipboard",
  "Read the current macOS clipboard contents as plain text.",
  {},
  async () => {
    try {
      const out = await osascript("get the clipboard as text", 5_000);
      return { content: [{ type: "text", text: out }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  },
);

server.tool(
  "set_clipboard",
  "Write text to the macOS clipboard.",
  { text: z.string().describe("Text to place on the clipboard") },
  async ({ text }) => {
    try {
      await osascript(`set the clipboard to "${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`, 5_000);
      return { content: [{ type: "text", text: "Clipboard updated" }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  },
);

// ── Convenience: keystroke ────────────────────────────────────────────────────
server.tool(
  "key_press",
  "Send a keystroke to the frontmost application. Supports modifier keys.",
  {
    key: z.string().describe('Key to press, e.g. "c", "v", "return", "tab", "escape", "space"'),
    modifiers: z
      .array(z.enum(["command", "option", "control", "shift"]))
      .optional()
      .describe('Modifier keys to hold, e.g. ["command", "shift"]'),
  },
  async ({ key, modifiers }) => {
    const mods = modifiers && modifiers.length > 0
      ? ` using {${modifiers.map((m) => `${m} down`).join(", ")}}`
      : "";
    const script = `tell application "System Events" to keystroke "${key.replace(/"/g, '\\"')}"${mods}`;
    try {
      await osascript(script, 5_000);
      return { content: [{ type: "text", text: `Key pressed: ${key}${mods ? ` with ${modifiers?.join("+")}` : ""}` }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  },
);

// ── Convenience: open URL ─────────────────────────────────────────────────────
server.tool(
  "open_url",
  "Open a URL in the default web browser.",
  { url: z.string().url().describe("URL to open") },
  async ({ url }) => {
    try {
      await execFileAsync("open", [url], { timeout: 5_000 });
      return { content: [{ type: "text", text: `Opened ${url}` }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  },
);

// ── Start ─────────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
