import { timingSafeEqual } from "node:crypto";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { Asterisk, RELOADS, UserError, applyEdit, configFromEnv, reloadFor } from "./asterisk.js";
import { LocalRunner, type Runner, SshRunner } from "./runner.js";
import { AppServer } from "./app.js";
import { CloudServer } from "./cloud.js";

const TOKEN = process.env.CONNECTOR_TOKEN || "";
if (TOKEN.length < 32) { console.error("CONNECTOR_TOKEN must be at least 32 characters (try: openssl rand -hex 32)."); process.exit(1); }
const runner: Runner = process.env.RUN_MODE === "local" ? new LocalRunner() : SshRunner.fromEnv();
const cfg = configFromEnv();
const ast = new Asterisk(runner, cfg);
const PORT = Number(process.env.PORT || 8787);
// App side (voice agents in /opt/...): on when APP_HELPER_CMD is set (the installer sets it).
const appSrv = process.env.APP_HELPER_CMD ? new AppServer(runner, process.env.APP_HELPER_CMD, cfg.allowWrite) : null;
// Creating shop servers on DigitalOcean: on when CLOUD_HELPER_CMD is set (the installer sets it on the phone server).
const cloud = process.env.CLOUD_HELPER_CMD ? new CloudServer(runner, process.env.CLOUD_HELPER_CMD, cfg.allowWrite) : null;

const audit = (tool: string, args: unknown, ok: boolean, note = "") =>
  console.log(JSON.stringify({ t: new Date().toISOString(), tool, args, ok, note }));
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const fail = (s: string) => ({ content: [{ type: "text" as const, text: s }], isError: true });

const SECRET_KEYS = new Set(["content", "old_text", "new_text"]); // file contents never go in the audit log
/** Wraps a tool handler: audit log + friendly errors. Config file contents are never logged. */
function wrap<A extends Record<string, unknown>>(name: string, fn: (a: A) => Promise<ReturnType<typeof text>>) {
  return async (a: A) => {
    const logged = Object.fromEntries(Object.entries(a ?? {}).map(([k, v]) => [k, typeof v === "string" && (SECRET_KEYS.has(k) || v.length > 120) ? `<${v.length} chars>` : v]));
    try { const r = await fn(a); audit(name, logged, true); return r; }
    catch (e) { const m = e instanceof Error ? e.message : String(e); audit(name, logged, false, m); return fail(e instanceof UserError ? m : `Error: ${m}`); }
  };
}

async function afterWrite(file: string, reload: boolean, rollbackOnError: boolean, res: { backup: string | null; diff: string }) {
  let out = `Saved ${file}.${res.backup ? ` Backup: ${res.backup}` : ""}\n\n${res.diff}`;
  const mod = reloadFor(file);
  if (!reload) return out + `\n\nNot reloaded. ${mod ? `Run reload with module "${mod}" to apply.` : ""}`;
  if (!mod) return out + `\n\nNo matching reload for this file; use the reload tool (module "all" = core reload) if needed.`;
  const r = await ast.reload(mod);
  out += `\n\nReloaded ${mod}: ${r.output || "ok"}`;
  if (r.problems.length) {
    out += `\n\nNew warnings/errors in the log after reload:\n${r.problems.join("\n")}`;
    if (rollbackOnError && res.backup && r.problems.some((l) => /\bERROR\b/.test(l))) {
      await ast.restore(file, res.backup);
      const again = await ast.reload(mod);
      out += `\n\nERRORS found, so the previous version was restored and ${mod} reloaded again (${again.output || "ok"}). Nothing changed on the live system.`;
    }
  } else out += "\nNo new warnings or errors in the log.";
  return out;
}

function buildServer() {
  const s = new McpServer({ name: "asterisk-connector", version: "1.1.0" }, {
    instructions: "Manages an Asterisk PBX" + (appSrv ? " and the voice-agent apps on the same server (files in the allowed /opt folders, their systemd services and logs)" : "") + ". " +
      "Always read a file before editing it and prefer edit tools over whole-file writes. Explain the change to the user before saving. " +
      "Changes are backed up automatically. Asterisk configs reload their module and roll back on ERROR; app files need restart_service to take effect, " +
      "which drops live calls on that service, so confirm with the user first. Use the restore tools to undo. CLI access is read-only. Secrets are masked and can't be read.",
  });

  if (process.env.ASTERISK_TOOLS !== "false") registerAsteriskTools(s);
  if (appSrv) registerAppTools(s, appSrv);
  if (cloud) registerCloudTools(s, cloud);
  return s;
}

function registerAsteriskTools(s: McpServer) {
  s.registerTool("server_status", { title: "Asterisk status", description: "Asterisk version, uptime and active call count.", inputSchema: {}, annotations: { readOnlyHint: true } },
    wrap("server_status", async () => text(await ast.status())));

  s.registerTool("cli", {
    title: "Run read-only Asterisk CLI", annotations: { readOnlyHint: true },
    description: "Run a read-only Asterisk CLI command, e.g. 'pjsip show endpoints', 'pjsip show contacts', 'core show channels', 'dialplan show from-internal', 'queue show', 'sip show peers', 'database show'. Changes are not allowed here.",
    inputSchema: { command: z.string().describe("CLI command, without 'asterisk -rx'") },
  }, wrap("cli", async ({ command }: { command: string }) => text(await ast.cli(command) || "(no output)")));

  s.registerTool("list_configs", { title: "List config files", description: `List config files in ${cfg.confDir} (name, size, last modified).`, inputSchema: {}, annotations: { readOnlyHint: true } },
    wrap("list_configs", async () => text(await ast.listConfigs())));

  s.registerTool("read_config", {
    title: "Read a config file", annotations: { readOnlyHint: true },
    description: "Read a config file from /etc/asterisk, e.g. extensions.conf or pjsip.conf. Returns contents with line numbers and a sha256 to pass to write_config.",
    inputSchema: { file: z.string(), from_line: z.number().int().min(1).optional(), to_line: z.number().int().min(1).optional() },
  }, wrap("read_config", async ({ file, from_line, to_line }: { file: string; from_line?: number; to_line?: number }) => {
    const { content, sha256 } = await ast.read(file);
    const lines = content.split("\n"); const a = (from_line ?? 1) - 1, b = Math.min(lines.length, to_line ?? lines.length);
    const body = lines.slice(a, b).map((l, i) => `${String(a + i + 1).padStart(5)}  ${l}`).join("\n");
    return text(`# ${file} (${lines.length} lines, sha256 ${sha256})\n${body}`);
  }));

  s.registerTool("edit_config", {
    title: "Edit a config file", annotations: { destructiveHint: false },
    description: "Replace an exact piece of text in a config file (copy old_text from read_config without the line numbers). Backs up first, shows a diff, then reloads the matching module and reports new log warnings. If reload logs an ERROR, it automatically restores the previous version unless rollback_on_error is false.",
    inputSchema: { file: z.string(), old_text: z.string(), new_text: z.string(), replace_all: z.boolean().default(false), reload: z.boolean().default(true), rollback_on_error: z.boolean().default(true) },
  }, wrap("edit_config", async (a: { file: string; old_text: string; new_text: string; replace_all: boolean; reload: boolean; rollback_on_error: boolean }) => {
    const { content, sha256 } = await ast.read(a.file);
    const next = applyEdit(content, a.old_text, a.new_text, a.replace_all);
    const res = await ast.write(a.file, next, sha256);
    return text(await afterWrite(a.file, a.reload, a.rollback_on_error, res));
  }));

  s.registerTool("write_config", {
    title: "Write a whole config file", annotations: { destructiveHint: true },
    description: "Create a new config file or replace a whole one. For existing files pass expected_sha256 from read_config. Prefer edit_config for small changes. Backs up, reloads and rolls back on ERROR like edit_config.",
    inputSchema: { file: z.string(), content: z.string(), expected_sha256: z.string().optional(), reload: z.boolean().default(true), rollback_on_error: z.boolean().default(true) },
  }, wrap("write_config", async (a: { file: string; content: string; expected_sha256?: string; reload: boolean; rollback_on_error: boolean }) => {
    let exists = true;
    try { await ast.read(a.file); } catch { exists = false; }
    if (exists && !a.expected_sha256) throw new UserError("This file exists. Read it first and pass expected_sha256, or use edit_config.");
    const res = await ast.write(a.file, a.content, a.expected_sha256 ?? null);
    return text(await afterWrite(a.file, a.reload, a.rollback_on_error, res));
  }));

  s.registerTool("reload", {
    title: "Reload an Asterisk module", annotations: { destructiveHint: false },
    description: "Reload part of Asterisk so config changes take effect, then report new log warnings/errors.",
    inputSchema: { module: z.enum(Object.keys(RELOADS) as [string, ...string[]]) },
  }, wrap("reload", async ({ module }: { module: string }) => {
    const r = await ast.reload(module);
    return text(`${RELOADS[module]}: ${r.output || "ok"}\n${r.problems.length ? `\nNew warnings/errors:\n${r.problems.join("\n")}` : "\nNo new warnings or errors in the log."}`);
  }));

  s.registerTool("list_backups", { title: "List backups", description: "List automatic backups (newest first), optionally for one file.", inputSchema: { file: z.string().optional() }, annotations: { readOnlyHint: true } },
    wrap("list_backups", async ({ file }: { file?: string }) => text(await ast.listBackups(file))));

  s.registerTool("restore_backup", {
    title: "Restore a backup", annotations: { destructiveHint: true },
    description: "Put a backed-up version of a config file back (the current version is backed up first), then reload.",
    inputSchema: { file: z.string(), backup: z.string().describe("Name from list_backups"), reload: z.boolean().default(true) },
  }, wrap("restore_backup", async (a: { file: string; backup: string; reload: boolean }) => {
    const res = await ast.restore(a.file, a.backup);
    return text(await afterWrite(a.file, a.reload, false, res));
  }));

  s.registerTool("tail_log", {
    title: "Read the Asterisk log", annotations: { readOnlyHint: true },
    description: "Last lines of an Asterisk log in /var/log/asterisk (default 'messages'; also 'full', 'queue_log', 'security' if enabled), optionally filtered by text (case-insensitive), e.g. an extension, peer or 'ERROR'.",
    inputSchema: { lines: z.number().int().min(1).max(1000).default(100), filter: z.string().optional(), log: z.string().default("messages") },
  }, wrap("tail_log", async (a: { lines: number; filter?: string; log: string }) => text(await ast.tailLog(a.lines, a.filter, a.log))));

}

/** Cloud side: create shop servers on DigitalOcean, one per shop (via claude-cloud-helper, which holds the token). */
function registerCloudTools(s: McpServer, c: CloudServer) {
  s.registerTool("cloud_status", { title: "Shop servers status", annotations: { readOnlyHint: true },
    description: "Whether the DigitalOcean token and the shop kit are in place, every shop server, and each one's install progress: " +
      "status, address, the one-time setup link once ready, or the install log if it failed.", inputSchema: {} },
  wrap("cloud_status", async () => text(await c.status())));

  s.registerTool("cloud_ssh_keys", { title: "DigitalOcean SSH keys", annotations: { readOnlyHint: true },
    description: "Names of the SSH keys on the DigitalOcean account; all of them are put on new servers.", inputSchema: {} },
  wrap("cloud_ssh_keys", async () => text(await c.sshKeys())));

  s.registerTool("create_shop_server", { title: "Create a shop server", annotations: { destructiveHint: false, openWorldHint: true },
    description: "Creates a shop's own server on DigitalOcean (London, 2 GB, Ubuntu 24.04, about $12/month each), which installs the shop " +
      "ordering system (WhatsApp + back panel, plus phone ordering if asked) and its own connector by itself, then reports back " +
      "(about 8-10 minutes; check cloud_status). One server per shop; refuses duplicates and anything over the shop limit. The menu is " +
      "the one uploaded for that shop on the private page; without one, Sweet Spot gets its own menu and other shops start empty. " +
      "phone_ordering is tuned to Sweet Spot's menu. Costs money: only call when the user has explicitly asked, with confirm: true.",
    inputSchema: { confirm: z.literal(true), shop_name: z.string().min(2).max(40), slug: z.string().max(24).optional(),
      custom_domain: z.string().max(120).optional(), phone_ordering: z.boolean().optional() } },
  wrap("create_shop_server", async ({ confirm: _c, ...a }: { confirm: true; shop_name: string; slug?: string; custom_domain?: string; phone_ordering?: boolean }) => text(await c.create(a))));
}

/** App side: the voice agents' files in /opt/... and their systemd services (via claude-app-helper). */
function registerAppTools(s: McpServer, a: AppServer) {
  const saved = (r: { backup: string | null; diff: string }, restartHint = true) =>
    `Saved.${r.backup ? ` Backup: ${r.backup}` : ""}\n\n${r.diff || "(no changes)"}${restartHint ? "\n\nThe running service still uses the old code until it is restarted (restart_service)." : ""}`;

  s.registerTool("server_services", { title: "App services", annotations: { readOnlyHint: true },
    description: "State, start time, command and folder of each allowed app service on the server (e.g. the LiveKit/Sweet Spot voice agent).", inputSchema: {} },
  wrap("server_services", async () => text(await a.services())));

  s.registerTool("service_logs", { title: "App service logs", annotations: { readOnlyHint: true },
    description: "Recent journal lines for an allowed app service, optionally filtered by text (e.g. a call id, 'error', 'fish'). Secrets are masked.",
    inputSchema: { service: z.string(), lines: z.number().int().min(1).max(2000).default(150), filter: z.string().optional() } },
  wrap("service_logs", async (x: { service: string; lines: number; filter?: string }) => text(await a.logs(x.service, x.lines, x.filter))));

  s.registerTool("restart_service", { title: "Restart an app service", annotations: { destructiveHint: true },
    description: "Restart an allowed app service so saved code changes take effect; reports its state and latest logs. Live calls on that service drop, so confirm with the user first and avoid busy times.",
    inputSchema: { service: z.string() } },
  wrap("restart_service", async ({ service }: { service: string }) => text(await a.restart(service))));

  s.registerTool("list_app_files", { title: "List app files", annotations: { readOnlyHint: true },
    description: "List files in the allowed app folders (e.g. /opt/bcu-livekit). Keys, .env files and call recordings are never shown.",
    inputSchema: { folder: z.string().optional() } },
  wrap("list_app_files", async ({ folder }: { folder?: string }) => text(await a.list(folder))));

  s.registerTool("read_app_file", { title: "Read an app file", annotations: { readOnlyHint: true },
    description: "Read a text/code file from an allowed app folder, with line numbers and a sha256 for edits. Secret values are masked as «hidden».",
    inputSchema: { path: z.string(), from_line: z.number().int().min(1).optional(), to_line: z.number().int().min(1).optional() } },
  wrap("read_app_file", async (x: { path: string; from_line?: number; to_line?: number }) => {
    const f = await a.read(x.path);
    const lines = f.content.split("\n"); const s0 = (x.from_line ?? 1) - 1, e = Math.min(lines.length, x.to_line ?? lines.length);
    return text(`# ${f.path} (${lines.length} lines, sha256 ${f.sha256}${f.secrets_masked ? ", secrets masked" : ""})\n` +
      lines.slice(s0, e).map((l, i) => `${String(s0 + i + 1).padStart(5)}  ${l}`).join("\n"));
  }));

  s.registerTool("edit_app_file", { title: "Edit an app file", annotations: { destructiveHint: false },
    description: "Replace an exact piece of text in an app file (copy old_text from read_app_file without line numbers). Backs up first; Python files must compile or nothing is saved. Does NOT restart the service.",
    inputSchema: { path: z.string(), old_text: z.string(), new_text: z.string(), replace_all: z.boolean().default(false), expected_sha256: z.string().optional() } },
  wrap("edit_app_file", async (x: { path: string; old_text: string; new_text: string; replace_all: boolean; expected_sha256?: string }) =>
    text(saved(await a.edit(x.path, x)))));

  s.registerTool("write_app_file", { title: "Write a whole app file", annotations: { destructiveHint: true },
    description: "Create a new text/code file in an allowed app folder, or replace a whole one (pass expected_sha256 from read_app_file). Files containing secrets can only be edited, not replaced. Prefer edit_app_file.",
    inputSchema: { path: z.string(), content: z.string(), expected_sha256: z.string().optional() } },
  wrap("write_app_file", async (x: { path: string; content: string; expected_sha256?: string }) => text(saved(await a.write(x.path, x.content, x.expected_sha256)))));

  s.registerTool("run_command", { title: "Run a shell command on the server", annotations: { destructiveHint: true, openWorldHint: true },
    description: "Run one bash command as root on this server and get its output (exit code, seconds). Works only if the server's " +
      "admin switched the shell on (shell = on in /etc/claude-app-helper.conf); every command is written to the server's system log. " +
      "Use it for setup and maintenance the other tools can't do (git, packages, checking disk or processes). Rules: say what you " +
      "are about to run and why before anything that changes the server; prefer read-only checks first; never print, copy or send " +
      "keys, .env files, tokens or recordings (output is masked, but don't rely on it); never restart services or reboot without " +
      "the user's go-ahead (calls drop); no interactive programs (no editors, no prompts): pass flags like -y. Timeout default 120 s, max 600.",
    inputSchema: { command: z.string().min(1).max(20000), cwd: z.string().optional(), timeout_s: z.number().int().min(1).max(600).default(120) } },
  wrap("run_command", async (x: { command: string; cwd?: string; timeout_s: number }) => {
    const r = await a.shell(x.command, x.cwd, x.timeout_s);
    return text(`exit ${r.code} · ${r.seconds} s${r.truncated ? " · output cut (too long)" : ""}\n\n${r.output || "(no output)"}`);
  }));

  s.registerTool("list_app_backups", { title: "List app file backups", annotations: { readOnlyHint: true },
    description: "Automatic backups of app files (newest first), optionally for one file.", inputSchema: { path: z.string().optional() } },
  wrap("list_app_backups", async ({ path }: { path?: string }) => text(await a.backups(path))));

  s.registerTool("restore_app_file", { title: "Restore an app file backup", annotations: { destructiveHint: true },
    description: "Put a backed-up version of an app file back (the current version is backed up first). Restart the service afterwards to apply.",
    inputSchema: { path: z.string(), backup: z.string() } },
  wrap("restore_app_file", async (x: { path: string; backup: string }) => text(saved(await a.restore(x.path, x.backup)))));
}

const tokenOk = (t: string | undefined) => {
  if (!t) return false;
  const a = Buffer.from(t), b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
};

process.on("uncaughtException", (e) => console.error("[uncaught]", e));
process.on("unhandledRejection", (e) => console.error("[unhandled]", e));

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.get("/health", (_req, res) => { res.json({ ok: true }); });

// Simple per-IP rate limit: 120 requests / minute.
const hits = new Map<string, { n: number; t: number }>();
app.use((req, res, next) => {
  const ip = req.ip || "?"; const now = Date.now(); const h = hits.get(ip);
  if (!h || now - h.t > 60_000) hits.set(ip, { n: 1, t: now }); else if (++h.n > 120) { res.status(429).end(); return; }
  next();
});

async function handle(req: express.Request, res: express.Response) {
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!tokenOk(req.params.token as string | undefined) && !tokenOk(bearer)) { await new Promise((r) => setTimeout(r, 500)); res.status(404).end(); return; }
  if (req.method !== "POST") { res.status(405).set("Allow", "POST").end(); return; }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
// The new Sweet Spot server downloads its kit and reports back here, each with its own one-time code.
if (cloud) cloud.routes(app);
app.all("/mcp/:token", handle);
app.all("/mcp", handle);

app.listen(PORT, process.env.BIND || "127.0.0.1", () => console.log(`asterisk-connector on :${PORT} using ${runner.describe()} (${cfg.allowWrite ? "read+write" : "read-only"})`));
