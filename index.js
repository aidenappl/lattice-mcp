#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createInterface } from "readline";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";

// --- Interactive setup ---

if (process.argv.includes("--setup")) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

    console.log("\n  Lattice MCP Setup\n");

    const apiUrl = (await ask("  Lattice API URL (https://lattice-api.appleby.cloud): ")).trim() || "https://lattice-api.appleby.cloud";
    const apiToken = (await ask("  Lattice API Token: ")).trim();
    rl.close();

    if (!apiToken) {
        console.error("\n  Error: API token is required.\n");
        process.exit(1);
    }

    const mcpPath = join(homedir(), ".mcp.json");
    let config = { mcpServers: {} };
    if (existsSync(mcpPath)) {
        try { config = JSON.parse(readFileSync(mcpPath, "utf-8")); } catch {}
        if (!config.mcpServers) config.mcpServers = {};
    }

    config.mcpServers.lattice = {
        command: "npx",
        args: ["-y", "lattice-mcp"],
        env: {
            LATTICE_API_URL: apiUrl,
            LATTICE_API_TOKEN: apiToken,
        },
    };

    writeFileSync(mcpPath, JSON.stringify(config, null, 2) + "\n");
    console.log(`\n  Written to ${mcpPath}`);
    console.log("  Restart Claude Code to load the Lattice MCP server.\n");
    process.exit(0);
}

// --- MCP Server ---

const API_URL = process.env.LATTICE_API_URL;
const API_TOKEN = process.env.LATTICE_API_TOKEN;
// Which agent session is acting, for the VM audit trail (X-Agent-Session).
// LATTICE_AGENT_SESSION wins; otherwise the relay agent id the harness sets.
// lattice-api keeps only letters, digits and . _ : @ / - (max 128).
const AGENT_SESSION = process.env.LATTICE_AGENT_SESSION || process.env.RELAY_AGENT_ID || "";

if (!API_URL || !API_TOKEN) {
    console.error("LATTICE_API_URL and LATTICE_API_TOKEN are required.");
    console.error("Run `npx lattice-mcp --setup` to configure.");
    process.exit(1);
}

// --- Sensitive value masking ---
//
// Lattice's admin API answers to an admin token, so it returns live
// credentials in full: container and stack env vars, global env var values
// (masking there is server-side and non-admin-only), database passwords,
// freshly minted deploy/worker/API tokens. None of that is needed to answer
// the questions these tools exist to answer, and anything that reaches a
// model's context is in a transcript forever.
//
// Sensitive values are masked to their first two characters plus a
// fixed-width tail: "supersecret" -> "su**********". The prefix keeps a value
// identifiable and comparable — you can still tell a frt_ token from an obk_
// one, or spot that two containers share the same key — while the fixed tail
// avoids disclosing the length.
//
// Set LATTICE_ALLOW_SECRET_VALUES=1 to pass values through unmasked.

const ALLOW_SECRETS = process.env.LATTICE_ALLOW_SECRET_VALUES === "1";

function mask(value) {
    if (typeof value !== "string" || value === "") return value;
    // Under three characters there is no prefix worth keeping — a two-char
    // secret would otherwise round-trip as itself.
    if (value.length < 3) return "**********";
    return value.slice(0, 2) + "**********";
}

// Response fields that are a credential wherever they appear.
const SECRET_FIELDS = new Set([
    "password", "root_password", "client_secret", "secret", "secret_key",
    "secret_access_key", "access_key", "access_key_id", "token", "api_token",
    "admin_token", "deploy_token", "worker_token", "plaintext", "private_key",
    "encryption_key", "signing_key", "connection_string", "dsn",
    // An automation's webhook secret, and the path that embeds it — either one
    // is the whole credential for firing the automation.
    "webhook_token", "webhook_path",
]);

// An automation's http_request step is an outbound request someone wrote, and
// its credentials live in three places: header values (Authorization,
// X-Api-Key, …), the body, and — for Slack/Discord-style hooks — the URL path
// itself. lattice-api returns all three to an admin, and this MCP is an admin.
// The method, the host and the header NAMES stay readable, because those are
// what a diagnosis needs.
const BENIGN_HEADERS = new Set(["content-type", "accept", "user-agent"]);

function maskUrlPath(raw) {
    if (typeof raw !== "string" || raw === "") return raw;
    try {
        const u = new URL(raw);
        const rest = raw.slice(u.origin.length);
        return rest && rest !== "/" ? u.origin + mask(rest) : raw;
    } catch {
        return mask(raw);
    }
}

function maskHttpRequestConfig(cfg) {
    const out = sanitise(cfg);
    if (out === null || typeof out !== "object" || Array.isArray(out)) return out;
    if (typeof out.url === "string") out.url = maskUrlPath(out.url);
    if (out.headers && typeof out.headers === "object" && !Array.isArray(out.headers)) {
        out.headers = Object.fromEntries(
            Object.entries(out.headers).map(([name, value]) => [
                name,
                BENIGN_HEADERS.has(name.toLowerCase()) ? value : mask(value),
            ]),
        );
    }
    if (typeof out.body === "string") out.body = mask(out.body);
    return out;
}

// Env-var and compose keys are free-form, so they are matched by shape rather
// than by name. The `_url`/`_uri`/`_endpoint` exclusion keeps TOKEN_URL and
// AUTH_URL readable — they are addresses, not credentials, and masking them
// makes an SSO misconfiguration much harder to diagnose.
// A bare `_key` suffix counts too: OPENAI_KEY and STRIPE_KEY are credentials
// that the api_key/access_key shapes missed. So does a bare `_pw`/`_pwd`
// suffix — REDIS_CACHE_PW slipped past `pass`.
const SECRET_NAME = /(pass(word|wd)?|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|signing[-_]?key|encryption[-_]?key|credential|dsn|salt|(^|_)key$|(^|_)pwd?$)/i;
const ADDRESS_NAME = /_(url|uri|endpoint|host|port|issuer)$/i;

function isSecretName(name) {
    return SECRET_NAME.test(name) && !ADDRESS_NAME.test(name);
}

// A name rule only catches what someone thought to call a secret, so values
// are checked too. Provider keys are recognised by their fixed prefixes and
// masked whole, whatever the variable is called.
const SECRET_VALUE = /^(sk-[A-Za-z0-9_-]{20,}|(sk|rk)_(live|test)_|whsec_|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_|glpat-|xox[abpors]-|AKIA[0-9A-Z]{16}$|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.)/;

// A connection string carries its password inline — ROOTED_DB=postgres://
// user:pass@host names nothing secret. Only the password is masked, so the
// scheme, user, host and database stay readable for diagnosis.
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/[^:@\/\s]*:)([^@\/\s]+)(@)/gi;
// Go's MySQL DSN form: user:password@tcp(host:port)/db
const DSN_CREDENTIALS = /^([^:@\/\s]+:)([^@\s]+)(@(tcp|unix)\()/;

function maskEmbeddedCredentials(value) {
    return value
        .replace(URL_CREDENTIALS, (_, head, pass, at) => head + mask(pass) + at)
        .replace(DSN_CREDENTIALS, (_, head, pass, at) => head + mask(pass) + at);
}

// A pure interpolation reference — ${NAME} or $NAME — is a variable name, not a
// value: `ENCRYPTION_KEY: ${ENCRYPTION_KEY}` discloses nothing. Masking it made
// compose YAML read back as `${**********`, which is unusable for diagnosis and,
// written back, replaced every reference with a literal (stack 21, 2026-10-16).
// With a default (${NAME:-x}, ${NAME-x}) only the default can be a secret, so
// only the default is masked.
const ENV_REFERENCE = /^\$(\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/;
const ENV_REFERENCE_DEFAULT = /^(\$\{[A-Za-z_][A-Za-z0-9_]*:?[-=?+])(.*)(\})$/;

// One env value, judged by its name and then by its content. Compose values
// are often quoted, so the quotes are kept outside the mask.
function maskEnvValue(name, value) {
    if (typeof value !== "string" || value === "") return value;
    const quoted = value.match(/^(["'])(.*)\1$/);
    const [quote, bare] = quoted ? [quoted[1], quoted[2]] : ["", value];
    if (ENV_REFERENCE.test(bare)) return value;
    const withDefault = bare.match(ENV_REFERENCE_DEFAULT);
    if (withDefault) {
        const def = withDefault[2];
        if (def === "" || !(isSecretName(name) || SECRET_VALUE.test(def))) return quote + withDefault[1] + maskEmbeddedCredentials(def) + withDefault[3] + quote;
        return quote + withDefault[1] + mask(def) + withDefault[3] + quote;
    }
    if (isSecretName(name) || SECRET_VALUE.test(bare)) return quote + mask(bare) + quote;
    return maskEmbeddedCredentials(value);
}

// Container and stack env vars arrive as a JSON object encoded in a string.
// Masking the whole blob would hide the variable names too, which are the
// useful half — so it is parsed, filtered by key, and re-encoded.
function maskEnvBlob(raw) {
    if (typeof raw !== "string" || raw === "") return raw;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        // Not the JSON object shape we expect — mask it wholesale rather than
        // pass an unknown blob through.
        return mask(raw);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
        out[k] = maskEnvValue(k, v);
    }
    return JSON.stringify(out);
}

// Compose YAML carries the same secrets in `environment:` blocks, in either
// `- NAME=value` or `NAME: value` form. Matching the assignment line directly
// avoids having to track YAML block structure.
const COMPOSE_ENV_LINE = /^(\s*-?\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*[:=]\s*)(.+)$/;

function maskComposeYAML(raw) {
    if (typeof raw !== "string" || raw === "") return raw;
    return raw
        .split("\n")
        .map((line) => {
            const m = line.match(COMPOSE_ENV_LINE);
            if (!m) return line;
            const value = m[4].trim();
            const masked = maskEnvValue(m[2], value);
            return masked === value ? line : m[1] + m[2] + m[3] + masked;
        })
        .join("\n");
}

// Write guard. A value this server masked on the way out must never be written
// back on the way in: reading a stack's compose, editing one line and saving it
// would replace every masked secret with the literal "xx**********". The API
// cannot tell — the mask is this server's, not Lattice's ("***") — so write
// tools refuse any field carrying the mask tail. Returns an error result, or
// null when the fields are clean.
const MASK_TAIL = "**********";

function refuseMasked(fields) {
    if (ALLOW_SECRETS) return null;
    const tainted = Object.entries(fields)
        .filter(([, v]) => typeof v === "string" && v.includes(MASK_TAIL))
        .map(([k]) => k);
    if (tainted.length === 0) return null;
    return {
        isError: true,
        content: [{
            type: "text",
            text: `Refused: ${tainted.join(", ")} contains "${MASK_TAIL}" — a value lattice-mcp masked when it was read. ` +
                "Writing it back would replace the real secret with that literal. Edit in lattice-web (which shows real values), " +
                "or change only fields that were never masked.",
        }],
    };
}

// Walks a decoded response and masks every sensitive value in place.
function sanitise(node) {
    if (ALLOW_SECRETS || node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(sanitise);
    const out = {};
    for (const [k, v] of Object.entries(node)) {
        if (k === "env_vars") {
            out[k] = maskEnvBlob(v);
        } else if (k === "compose_yaml") {
            out[k] = maskComposeYAML(v);
        } else if (k === "config" && node.type === "http_request") {
            out[k] = maskHttpRequestConfig(v);
        } else if (k === "value" && node.is_secret === true) {
            // Global env vars: the value is only a secret when flagged as one,
            // and masking the rest would hide image tags, ports and hostnames.
            out[k] = mask(v);
        } else if (k === "value" && node.is_secret === false) {
            // An unflagged global var still gets the name and content checks —
            // the flag is set by hand and is easy to forget.
            out[k] = maskEnvValue(typeof node.key === "string" ? node.key : "", v);
        } else if (SECRET_FIELDS.has(k) && typeof v === "string") {
            out[k] = mask(v);
        } else {
            out[k] = sanitise(v);
        }
    }
    return out;
}

// --- HTTP helper ---

// timeoutMs defaults to 30s. The one caller that raises it is
// lattice_run_automation: a run is synchronous and bounded by lattice-api's 50s
// budget, and aborting early would report a failure for a run still going.
async function api(method, path, params, body, timeoutMs = 30000) {
    const sent = await send(method, path, params, body, timeoutMs);
    if (sent.error) return sent.error;
    const { status, raw } = sent;
    try {
        return sanitise(JSON.parse(raw));
    } catch {
        return nonJSON(status, raw);
    }
}

// send performs one request and returns { status, raw } with the body UNMASKED,
// or { error } when no response arrived. Only api() and readStackEnv() call it:
// anything else would hand a client real secret values (verify.mjs counts the
// call sites).
async function send(method, path, params, body, timeoutMs) {
    const url = new URL(path, API_URL);
    if (params) {
        for (const [k, v] of Object.entries(params)) {
            if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
        }
    }
    const opts = {
        method,
        headers: {
            Authorization: `Bearer ${API_TOKEN}`,
            ...(AGENT_SESSION ? { "X-Agent-Session": AGENT_SESSION } : {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
    };
    if (body) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
    }
    let res;
    try {
        res = await fetch(url.toString(), opts);
    } catch (err) {
        // Network-level failure (DNS, connection refused, timeout) — no response at all.
        return { error: { success: false, error: err.message, error_message: `API request failed: ${err.message}` } };
    }
    // Response arrived. Read the body once as text; callers parse it. Never log
    // bodies anywhere; responses can carry secrets.
    return { status: res.status, raw: await res.text() };
}

// A body that is not JSON: surface the HTTP status and a truncated text body
// rather than an opaque parse error — a 502/504 HTML page from the TLS proxy
// lands here.
function nonJSON(status, raw) {
    return {
        success: false,
        error_code: status,
        error_message: `API returned a non-JSON response (HTTP ${status})${raw ? `: ${raw.slice(0, 500)}` : ""}`,
    };
}

function text(data) {
    return [{ type: "text", text: JSON.stringify(data, null, 2) }];
}

// Strips undefined keys so a PUT only sends the fields the caller supplied —
// the API treats a present-but-null field as an explicit clear.
function body(obj) {
    return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

// --- MCP Server ---

const server = new McpServer({
    name: "lattice",
    version: "1.11.0",
});

// Overview
server.tool("lattice_overview", "Get fleet overview: worker counts, stack counts, container counts, failed stacks, recent deployments, fleet CPU/memory averages", {}, async () => {
    const res = await api("GET", "/admin/overview");
    return { content: text(res) };
});

// Healthcheck
server.tool("lattice_health", "Check API health, database connectivity, Monitor telemetry counters (sent, dropped, spooled, pending) and the control-plane host's own free disk (control_plane_disk: root fs, compose dir and MariaDB data dir, each with free_mb, free_pct and low; status is degraded while any is low)", {}, async () => {
    // /healthcheck is public and says only {status}; the detail is behind auth.
    const res = await api("GET", "/admin/health");
    return { content: text(res) };
});

// Version
server.tool("lattice_get_version", "Get the deployed lattice-api version string. Use to check deploy drift against GitHub tags/commits (e.g. for /howfarbehind).", {}, async () => {
    const res = await api("GET", "/version");
    return { content: text(res) };
});

// Workers
server.tool("lattice_list_workers", "List all workers with status, IP, Docker version, runner version, last heartbeat", {
    status: z.enum(["online", "offline", "disconnected"]).optional().describe("Filter by worker status"),
}, async ({ status }) => {
    const res = await api("GET", "/admin/workers", { status });
    return { content: text(res) };
});

server.tool("lattice_get_worker", "Get detailed worker info including metrics", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/workers/${id}`);
    return { content: text(res) };
});

server.tool("lattice_get_worker_metrics", "Get recent worker metrics (CPU, memory, disk, network)", {
    id: z.number().describe("Worker ID"),
    range: z.string().optional().describe("Time range (e.g. '1h', '6h', '24h')"),
}, async ({ id, range }) => {
    const res = await api("GET", `/admin/workers/${id}/metrics`, { range });
    return { content: text(res) };
});

// Stacks
server.tool("lattice_list_stacks", "List all stacks with status, worker assignment, and deployment strategy", {
    status: z.string().optional().describe("Filter by status (deployed, deploying, failed, error)"),
    worker_id: z.number().optional().describe("Filter by worker ID"),
}, async ({ status, worker_id }) => {
    const res = await api("GET", "/admin/stacks", { status, worker_id });
    return { content: text(res) };
});

server.tool("lattice_get_stack", "Get full stack details including compose YAML and env vars", {
    id: z.number().describe("Stack ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/stacks/${id}`);
    return { content: text(res) };
});

// Containers
server.tool("lattice_list_containers", "List containers with status, image, ports, health. Filter by stack or status", {
    stack_id: z.number().optional().describe("Filter by stack ID"),
    worker_id: z.number().optional().describe("Filter by worker ID"),
    status: z.string().optional().describe("Filter by status (running, stopped, pending, paused)"),
    name: z.string().optional().describe("Filter by container name"),
}, async ({ stack_id, worker_id, status, name }) => {
    const res = await api("GET", "/admin/containers", { stack_id, worker_id, status, name });
    return { content: text(res) };
});

server.tool("lattice_get_container", "Get full container details including config, health, env vars, ports. Container IDs are not stable: saving a stack's compose (lattice_update_stack_compose or lattice-web) replaces its container records with new IDs, so resolve the current ID by name (lattice_get_stack_containers) right before acting on one", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/containers/${id}`);
    return { content: text(res) };
});

server.tool("lattice_get_container_logs", "Get recent container logs (stdout/stderr)", {
    id: z.number().describe("Container ID"),
    limit: z.number().optional().describe("Number of log lines (default 50)"),
    offset: z.number().optional().describe("Skip this many lines — paginate past the tail into older logs"),
    stream: z.enum(["stdout", "stderr"]).optional().describe("Filter by stream"),
    worker_id: z.number().optional().describe("Filter by worker ID"),
}, async ({ id, limit, offset, stream, worker_id }) => {
    const res = await api("GET", `/admin/containers/${id}/logs`, { limit, offset, stream, worker_id });
    return { content: text(res) };
});

// Reads every stored log row in the window (handler: HandleGetContainerLogVolume).
server.tool("lattice_get_container_log_volume", "Report how much each container stored in container_logs per UTC day (lines, and bytes of message text), largest first — finds the containers that fill the control-plane disk. Rows: day, container_id (null for unmanaged), container_name, stack_id, lines, bytes. Lower a noisy stack's cap with lattice_update_stack log_lines_per_minute", {
    days: z.number().int().min(1).max(7).optional().describe("UTC days back including today (1-7, default 1 = today only). Every row in the window is read, so keep it small"),
    limit: z.number().int().min(1).max(500).optional().describe("Max rows (default 50, max 500)"),
}, async ({ days, limit }) => {
    const res = await api("GET", "/admin/container-logs/volume", { days, limit });
    return { content: text(res) };
});

server.tool("lattice_get_container_lifecycle", "Get container lifecycle events (start, stop, restart, health changes)", {
    id: z.number().describe("Container ID"),
    limit: z.number().optional().describe("Number of events (default 50)"),
}, async ({ id, limit }) => {
    const res = await api("GET", `/admin/containers/${id}/lifecycle`, { limit });
    return { content: text(res) };
});

// Deployments
server.tool("lattice_list_deployments", "List deployments with status, strategy, timing. Filter by stack or status", {
    stack_id: z.number().optional().describe("Filter by stack ID"),
    status: z.string().optional().describe("Filter by status (pending, deploying, deployed, failed, rolled_back)"),
    limit: z.number().optional().describe("Number of deployments (default 50)"),
}, async ({ stack_id, status, limit }) => {
    const res = await api("GET", "/admin/deployments", { stack_id, status, limit });
    return { content: text(res) };
});

server.tool("lattice_get_deployment", "Get deployment details including container-level status", {
    id: z.number().describe("Deployment ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/deployments/${id}`);
    return { content: text(res) };
});

server.tool("lattice_get_deployment_logs", "Get deployment logs: pull, create, start, swap, rollback events with timing", {
    id: z.number().describe("Deployment ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/deployments/${id}/logs`);
    return { content: text(res) };
});

// Audit log
server.tool("lattice_get_audit_log", "Get recent audit log entries (who did what, when). Filter by user, action, or resource type to answer 'who deleted X' without scanning.", {
    limit: z.number().optional().describe("Number of entries (default 50)"),
    offset: z.number().optional().describe("Skip this many entries for pagination"),
    user_id: z.number().optional().describe("Filter by the user who performed the action"),
    action: z.string().optional().describe("Filter by action (e.g. create, update, delete, deploy)"),
    resource_type: z.string().optional().describe("Filter by resource type (e.g. stack, container, worker, registry)"),
}, async ({ limit, offset, user_id, action, resource_type }) => {
    const res = await api("GET", "/admin/audit-log", { limit, offset, user_id, action, resource_type });
    return { content: text(res) };
});

// Stack actions
server.tool("lattice_deploy_stack", "Deploy a stack (all containers or specific ones). Container IDs are not stable: saving a stack's compose (lattice_update_stack_compose or lattice-web) replaces its container records with new IDs, so resolve the current ID by name (lattice_get_stack_containers) right before acting on one", {
    id: z.number().describe("Stack ID"),
    container_ids: z.array(z.number()).optional().describe("Specific container IDs to deploy (omit for all)"),
    force: z.boolean().optional().describe("Force redeploy — removes all containers and recreates from scratch"),
}, async ({ id, container_ids, force }) => {
    const body = {};
    if (container_ids?.length) body.container_ids = container_ids;
    if (force) body.force = true;
    const res = await api("POST", `/admin/stacks/${id}/deploy`, null, body);
    return { content: text(res) };
});

server.tool("lattice_restart_stack", "Restart all containers in a stack", {
    id: z.number().describe("Stack ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/stacks/${id}/restart-all`);
    return { content: text(res) };
});

server.tool("lattice_stop_stack", "Stop all containers in a stack", {
    id: z.number().describe("Stack ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/stacks/${id}/stop-all`);
    return { content: text(res) };
});

server.tool("lattice_start_stack", "Start all containers in a stack", {
    id: z.number().describe("Stack ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/stacks/${id}/start-all`);
    return { content: text(res) };
});

server.tool("lattice_update_stack", "Update stack configuration (name, description, strategy, worker, etc.)", {
    id: z.number().describe("Stack ID"),
    status: z.string().optional().describe("Stack status"),
    name: z.string().optional().describe("Stack name"),
    description: z.string().optional().describe("Stack description"),
    deployment_strategy: z.enum(["rolling", "blue-green", "canary"]).optional().describe("Deployment strategy: rolling, blue-green or canary (the values lattice-runner executes; anything else is a database 500)"),
    worker_id: z.number().optional().describe("Assigned worker ID"),
    auto_deploy: z.boolean().optional().describe("Enable auto-deploy on image push"),
    active: z.boolean().optional().describe("Whether the stack is active"),
    image_prune_keep: z.number().int().min(-1).max(20).optional().describe("Previous images per repository the runner keeps when it prunes after a successful deploy (default 2). 0 keeps none, -1 turns the prune off for this stack"),
    log_lines_per_minute: z.number().int().min(-1).max(100000).optional().describe("Log lines each of the stack's containers may STORE per minute (default 1000); the rest are replaced by one '[lattice] N log lines dropped' row. The live log view still shows every line. -1 is unlimited, otherwise 1-100000"),
}, async ({ id, status, name, description, deployment_strategy, worker_id, auto_deploy, active, image_prune_keep, log_lines_per_minute }) => {
    const body = {};
    if (status !== undefined) body.status = status;
    if (name !== undefined) body.name = name;
    if (description !== undefined) body.description = description;
    if (deployment_strategy !== undefined) body.deployment_strategy = deployment_strategy;
    if (worker_id !== undefined) body.worker_id = worker_id;
    if (auto_deploy !== undefined) body.auto_deploy = auto_deploy;
    if (active !== undefined) body.active = active;
    if (image_prune_keep !== undefined) body.image_prune_keep = image_prune_keep;
    if (log_lines_per_minute !== undefined) body.log_lines_per_minute = log_lines_per_minute;
    const res = await api("PUT", `/admin/stacks/${id}`, null, body);
    return { content: text(res) };
});

// --- Stack env vars: change one key (APL-668) ---
//
// A stack's env_vars is one JSON object and PUT /admin/stacks/{id} replaces it
// whole; secret_env_keys is a JSON array naming its secret keys. Changing one
// key is therefore read-modify-write, and the read has to be UNMASKED: a masked
// value written back would replace the real secret with "xx**********". So the
// stack is read with send(), not api(), and its values never leave these
// helpers — the tools report the key, whether it existed and its secret flag,
// never a value. Nothing is cached; the race with a concurrent lattice-web edit
// is the same one lattice-web itself has.

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function refusal(message) {
    return { isError: true, content: [{ type: "text", text: message }] };
}

// Integers beyond 2^53 would come back changed from JSON.parse; refuse rather
// than silently rewrite another key's value.
function hasUnsafeNumber(node) {
    if (typeof node === "number") return Number.isInteger(node) && !Number.isSafeInteger(node);
    if (node !== null && typeof node === "object") return Object.values(node).some(hasUnsafeNumber);
    return false;
}

// Returns { env, secret } (env: the stored object, real values; secret: Set of
// key names) or { error } — an error result safe to return to the client.
async function readStackEnv(id) {
    const sent = await send("GET", `/admin/stacks/${id}`, null, null, 30000);
    if (sent.error) return { error: refusal(JSON.stringify(sent.error, null, 2)) };
    let parsed;
    try {
        parsed = JSON.parse(sent.raw);
    } catch {
        // Not nonJSON(status, raw): this body is unmasked, so none of it is echoed.
        return { error: refusal(`Could not read stack ${id}: the API returned a non-JSON response (HTTP ${sent.status})`) };
    }
    if (!parsed || parsed.success === false || !parsed.data || typeof parsed.data !== "object") {
        return { error: { isError: true, content: text(sanitise(parsed)) } };
    }
    const env = parseStoredJSON(parsed.data.env_vars, {});
    if (env === null || typeof env !== "object" || Array.isArray(env)) {
        return { error: refusal(`Refused: stack ${id}'s env_vars is not a JSON object, so one key cannot be changed without rewriting it. Fix it in lattice-web.`) };
    }
    if (hasUnsafeNumber(env)) {
        return { error: refusal(`Refused: stack ${id}'s env_vars holds an integer too large to round-trip exactly; writing it back would change it. Edit this stack in lattice-web.`) };
    }
    const list = parseStoredJSON(parsed.data.secret_env_keys, []);
    if (!Array.isArray(list) || list.some((k) => typeof k !== "string")) {
        return { error: refusal(`Refused: stack ${id}'s secret_env_keys is not a JSON array of names; fix it in lattice-web first.`) };
    }
    return { env, secret: new Set(list.filter((k) => k !== "")) };
}

// A stored JSON-in-a-string field: null/absent/"" is `empty`, a string is
// parsed, anything unparseable or of another type is null (the caller refuses).
function parseStoredJSON(field, empty) {
    if (field === null || field === undefined || field === "") return empty;
    if (typeof field !== "string") return null;
    try {
        return JSON.parse(field);
    } catch {
        return null;
    }
}

// PUTs the whole env object back, plus secret_env_keys only when the set of
// secret keys changed (the API normalises it: sorted, de-duplicated, "" = none).
async function writeStackEnv(id, env, before, after, summary) {
    const put = { env_vars: JSON.stringify(env) };
    const changed = before.size !== after.size || [...after].some((k) => !before.has(k));
    if (changed) put.secret_env_keys = after.size ? JSON.stringify([...after].sort()) : "";
    const res = await api("PUT", `/admin/stacks/${id}`, null, put);
    if (!res || res.success === false) return { isError: true, content: text(res) };
    return {
        content: text({
            success: true,
            stack_id: id,
            ...summary,
            other_keys_unchanged: Object.keys(env).filter((k) => k !== summary.key).length,
            applies: "on the next deploy (lattice_deploy_stack); running containers keep their old environment until then",
        }),
    };
}

server.tool("lattice_set_stack_env_var", "Set ONE env var on a stack, adding or overwriting it, and optionally mark or unmark it secret. Every other key and its value are kept exactly as stored (the stack is read and written back inside this server; values are never echoed). Takes effect on the next deploy — call lattice_deploy_stack. Refuses a value carrying this server's mask (**********) or Lattice's (***). For global vars use lattice_update_env_var", {
    id: z.number().int().describe("Stack ID"),
    key: z.string().describe("Env var name: letters, digits and underscores, not starting with a digit"),
    value: z.string().describe("New value, stored as a string. Never echoed back"),
    is_secret: z.boolean().optional().describe("true marks the key secret (masked for non-admins and in this server's output), false unmarks it. Omit to keep its current flag; a new key is not secret"),
}, async ({ id, key, value, is_secret }) => {
    if (!ENV_NAME.test(key)) return refusal(`Refused: "${key}" is not a valid env var name (letters, digits and underscores, not starting with a digit).`);
    const refused = refuseMasked({ value });
    if (refused) return refused;
    if (value === "***") {
        return refusal('Refused: "***" is Lattice\'s own secret mask — the API treats it as "keep the stored value", so this would silently change nothing.');
    }
    const cur = await readStackEnv(id);
    if (cur.error) return cur.error;
    const existed = Object.hasOwn(cur.env, key);
    const wasSecret = cur.secret.has(key);
    const nowSecret = is_secret ?? wasSecret;
    // A computed key in a literal defines an own property even for "__proto__";
    // an existing key keeps its position.
    const env = { ...cur.env, [key]: value };
    const secret = new Set(cur.secret);
    if (nowSecret) secret.add(key);
    else secret.delete(key);
    return writeStackEnv(id, env, cur.secret, secret, {
        key,
        action: existed ? "overwritten" : "added",
        existed,
        was_secret: wasSecret,
        is_secret: nowSecret,
    });
});

server.tool("lattice_unset_stack_env_var", "Remove ONE env var from a stack (and its secret flag). Every other key and its value are kept exactly as stored; values are never echoed. Takes effect on the next deploy — call lattice_deploy_stack. A compose ${KEY} reference to it then resolves from global env vars or fails to interpolate", {
    id: z.number().int().describe("Stack ID"),
    key: z.string().describe("Env var name to remove"),
}, async ({ id, key }) => {
    if (!ENV_NAME.test(key)) return refusal(`Refused: "${key}" is not a valid env var name (letters, digits and underscores, not starting with a digit).`);
    const cur = await readStackEnv(id);
    if (cur.error) return cur.error;
    const existed = Object.hasOwn(cur.env, key);
    const wasSecret = cur.secret.has(key);
    if (!existed && !wasSecret) {
        return { content: text({ success: true, stack_id: id, key, action: "none", existed: false, note: "No such key on this stack; nothing was written" }) };
    }
    const env = Object.fromEntries(Object.entries(cur.env).filter(([k]) => k !== key));
    const secret = new Set(cur.secret);
    secret.delete(key);
    return writeStackEnv(id, env, cur.secret, secret, { key, action: "removed", existed, was_secret: wasSecret });
});

// Container actions
server.tool("lattice_start_container", "Start a stopped container", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/containers/${id}/start`);
    return { content: text(res) };
});

server.tool("lattice_stop_container", "Stop a running container", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/containers/${id}/stop`);
    return { content: text(res) };
});

server.tool("lattice_restart_container", "Restart a container", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/containers/${id}/restart`);
    return { content: text(res) };
});

server.tool("lattice_kill_container", "Force kill a container", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/containers/${id}/kill`);
    return { content: text(res) };
});

server.tool("lattice_pause_container", "Pause a running container", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/containers/${id}/pause`);
    return { content: text(res) };
});

server.tool("lattice_unpause_container", "Unpause a paused container", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/containers/${id}/unpause`);
    return { content: text(res) };
});

server.tool("lattice_remove_container", "Remove a container entirely", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/containers/${id}/remove`);
    return { content: text(res) };
});

server.tool("lattice_recreate_container", "Recreate a container (remove and create fresh)", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/containers/${id}/recreate`);
    return { content: text(res) };
});

// Worker actions
server.tool("lattice_reboot_worker", "Reboot a worker machine", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/workers/${id}/reboot`);
    return { content: text(res) };
});

server.tool("lattice_upgrade_worker", "Upgrade worker runner to latest version", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/workers/${id}/upgrade`);
    return { content: text(res) };
});

server.tool("lattice_stop_all_worker", "Stop all containers on a worker", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/workers/${id}/stop-all`);
    return { content: text(res) };
});

server.tool("lattice_start_all_worker", "Start all containers on a worker", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/workers/${id}/start-all`);
    return { content: text(res) };
});

// Dashboard controls
server.tool("lattice_update_api", "Update the Lattice API container. Pass `version` to deploy or roll back to a specific tag; omit it to take whatever the compose file resolves to. Returns 'already up to date' without restarting when the resolved image is the one already running", {
    version: z.string().optional().describe("Image tag to deploy, e.g. v1.3.21. Written to the compose env file, so it persists across restarts. Omit to follow the existing tag"),
    force: z.boolean().optional().describe("Recreate even when the image is unchanged — use after an environment-variable change"),
}, async ({ version, force }) => {
    const res = await api("POST", "/admin/update/api", force ? { force: "true" } : null, body({ version }));
    return { content: text(res) };
});

server.tool("lattice_update_web", "Update the Lattice web container. Pass `version` to deploy or roll back to a specific tag; omit it to take whatever the compose file resolves to", {
    version: z.string().optional().describe("Image tag to deploy, e.g. v1.3.25. Written to the compose env file, so it persists across restarts. Omit to follow the existing tag"),
    force: z.boolean().optional().describe("Recreate even when the image is unchanged"),
}, async ({ version, force }) => {
    const res = await api("POST", "/admin/update/web", force ? { force: "true" } : null, body({ version }));
    return { content: text(res) };
});

server.tool("lattice_rollback_deployment", "Rollback a deployment to its previous state", {
    id: z.number().describe("Deployment ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/deployments/${id}/rollback`);
    return { content: text(res) };
});

// API token management
server.tool("lattice_list_api_tokens", "List all API tokens", {}, async () => {
    const res = await api("GET", "/admin/api-tokens");
    return { content: text(res) };
});

server.tool("lattice_create_api_token", "Create a new API token for AI tools or automation", {
    name: z.string().describe("Token name"),
    expires_in: z.string().optional().describe("Expiration: '30d', '90d', '365d', or 'never'. Defaults to 90d"),
}, async ({ name, expires_in }) => {
    const body = { name };
    if (expires_in) body.expires_in = expires_in;
    const res = await api("POST", "/admin/api-tokens", null, body);
    return { content: text(res) };
});

server.tool("lattice_delete_api_token", "Delete an API token", {
    id: z.number().describe("API token ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/api-tokens/${id}`);
    return { content: text(res) };
});


// ─────────────────────────────────────────────────────────────────────────────
// Database instances
// ─────────────────────────────────────────────────────────────────────────────

server.tool("lattice_list_database_instances", "List managed database instances with engine, version, status, worker and health. Filter by worker, engine or status", {
    worker_id: z.number().optional().describe("Filter by worker ID"),
    engine: z.enum(["mysql", "mariadb", "postgres"]).optional().describe("Filter by engine"),
    status: z.enum(["pending", "provisioning", "running", "stopped", "restarting", "degraded", "deleting", "error"]).optional().describe("Filter by lifecycle status"),
    limit: z.number().optional().describe("Max instances to return"),
    offset: z.number().optional().describe("Pagination offset"),
}, async (args) => {
    const res = await api("GET", "/admin/database-instances", args);
    return { content: text(res) };
});

server.tool("lattice_get_database_instance", "Get one database instance: engine, port, limits, snapshot schedule, retention and backup destination", {
    id: z.number().describe("Database instance ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/database-instances/${id}`);
    return { content: text(res) };
});

server.tool("lattice_create_database_instance", "Provision a database instance on a worker. Creates a real container. Omit `port` to have a free one allocated automatically — that is the recommended path; a port already in use returns 409 naming the conflict", {
    name: z.string().describe("Instance name (must be unique)"),
    engine: z.enum(["mysql", "mariadb", "postgres"]).describe("Database engine"),
    worker_id: z.number().describe("Worker to provision on"),
    engine_version: z.string().optional().describe("Engine version tag; the API picks a default when omitted"),
    port: z.number().optional().describe("Host port to expose. Omit to auto-allocate a free port from the managed range (20000-29999)"),
    root_password: z.string().optional().describe("Root/superuser password"),
    database_name: z.string().optional().describe("Initial database to create"),
    username: z.string().optional().describe("Application user to create"),
    password: z.string().optional().describe("Application user's password"),
    cpu_limit: z.number().optional().describe("CPU limit in cores"),
    memory_limit: z.number().optional().describe("Memory limit in MEGABYTES (the API converts to bytes; values under 6MB are rejected by Docker)"),
    snapshot_schedule: z.string().optional().describe("5-field cron expression for automatic snapshots, evaluated on the worker. Requires backup_destination_id — a schedule with no destination is rejected, because the control plane only registers schedules that have somewhere to write and it would otherwise save and never run"),
    retention_count: z.number().optional().describe("How many automatic snapshots to keep"),
    backup_destination_id: z.number().optional().describe("Backup destination for snapshots"),
    adopt_existing_volume: z.boolean().optional().describe("Reuse a leftover data volume of the same name. Off by default — the engine skips initialisation when its data directory is non-empty, so it keeps its OLD credentials while the API records the new ones, and nothing looks wrong until a connection fails"),
}, async (args) => {
    const res = await api("POST", "/admin/database-instances", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_update_database_instance", "Update a database instance's configuration. Only the fields you pass are changed", {
    id: z.number().describe("Database instance ID"),
    name: z.string().optional(),
    status: z.enum(["pending", "provisioning", "running", "stopped", "restarting", "degraded", "deleting", "error"]).optional().describe("Lifecycle status — normally managed by the reconciler; set manually only to correct drift"),
    port: z.number().optional().describe("New host port; rejected with 409 if already claimed on the worker"),
    root_password: z.string().optional().describe("New root password"),
    password: z.string().optional().describe("New application user password"),
    cpu_limit: z.number().optional(),
    memory_limit: z.number().optional().describe("Memory limit in MEGABYTES"),
    health_status: z.enum(["none", "starting", "healthy", "unhealthy"]).optional(),
    snapshot_schedule: z.string().optional().describe("5-field cron expression for automatic snapshots, evaluated on the worker. Requires backup_destination_id — a schedule with no destination is rejected, because the control plane only registers schedules that have somewhere to write and it would otherwise save and never run"),
    retention_count: z.number().optional(),
    backup_destination_id: z.number().optional(),
    mirror_backup_destination_id: z.number().optional().describe("Second destination each snapshot is copied to after the primary succeeds. An off-site mirror is what satisfies the '1' in 3-2-1; a mirror failure degrades backup posture without failing the backup"),
    active: z.boolean().optional(),
    deletion_protection: z.boolean().optional().describe("Refuse any delete of this database while true, including a forced one"),
}, async ({ id, ...fields }) => {
    const res = await api("PUT", `/admin/database-instances/${id}`, null, body(fields));
    return { content: text(res) };
});

server.tool("lattice_delete_database_instance", "Permanently destroy a database: its container AND its data volume are removed on the worker, then the record is retired once the worker confirms. Irreversible — every table is gone; only existing snapshots survive, so check lattice_list_database_snapshots first. Asynchronous: the instance sits in 'deleting' until the worker confirms, and a failed teardown leaves it in 'error' rather than disappearing. Returns 409 if the worker is offline, since nothing can be destroyed then — pass force to retire the record anyway and abandon the container and volume on disk. To keep the data, use lattice_database_action with 'remove' instead", {
    id: z.number().describe("Database instance ID"),
    force: z.boolean().optional().describe("Retire the record even though the worker is offline, abandoning its container and data volume on the worker (default false). Does NOT override deletion protection"),
    final_snapshot: z.boolean().optional().describe("Take one last snapshot first and destroy the database only once it completes. Returns with the database still present; a failed snapshot means nothing is deleted. Requires a backup destination and a running instance"),
}, async ({ id, force, final_snapshot }) => {
    const qs = [force ? "force=true" : null, final_snapshot ? "final_snapshot=true" : null].filter(Boolean).join("&");
    const res = await api("DELETE", `/admin/database-instances/${id}${qs ? `?${qs}` : ""}`);
    return { content: text(res) };
});

server.tool("lattice_database_action", "Start, stop, restart or remove a database instance's container. 'remove' destroys the container but KEEPS the data volume and the record, so the database can be started again with its data — it is not a delete, and is idempotent on an already-removed container. Use lattice_delete_database_instance to destroy the data too", {
    id: z.number().describe("Database instance ID"),
    action: z.enum(["start", "stop", "restart", "remove"]).describe("Action to perform"),
}, async ({ id, action }) => {
    const res = await api("POST", `/admin/database-instances/${id}/${action}`);
    return { content: text(res) };
});

server.tool("lattice_get_database_connection", "Get a database instance's host, port, database and username. Contains no secrets — prefer this over the credential tools when you only need to know where a database lives", {
    id: z.number().describe("Database instance ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/database-instances/${id}/connection`);
    return { content: text(res) };
});

server.tool("lattice_query_database", "Run ONE read-only SQL statement against a managed database instance and get {columns, rows, row_count, truncated, duration_ms}. The control plane connects as the instance's application user, so credentials never leave it. Only SELECT, SHOW, DESCRIBE, EXPLAIN or WITH; a single statement; no FOR UPDATE / INTO OUTFILE / SLEEP. Runs in a READ ONLY transaction that is always rolled back, with a statement timeout (default 15 s, max 60 s) and a row cap (default 500, max 5000; truncated: true past it). Every call is audited. Schema: MariaDB/MySQL 'SHOW TABLES', 'DESCRIBE t' or information_schema; Postgres information_schema.columns. Prefer a service's own MCP (Forta, Keyring, Geo, SNS...) where one exists, since it applies redaction this does not. Needs an admin token and a running instance", {
    id: z.number().describe("Database instance ID (lattice_list_database_instances)"),
    sql: z.string().min(1).max(65536).describe("One read-only statement. Use ? (MySQL/MariaDB) or $1 (Postgres) placeholders with params"),
    params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe("Placeholder values, in order"),
    database: z.string().optional().describe("Database/schema to connect to (default: the instance's own database)"),
    limit: z.number().int().min(1).max(5000).optional().describe("Max rows (default 500)"),
    timeout_seconds: z.number().int().min(1).max(60).optional().describe("Statement timeout (default 15)"),
}, async ({ id, ...payload }) => {
    const res = await api("POST", `/admin/database-instances/${id}/query`, null, body(payload));
    return { content: text(res) };
});

server.tool("lattice_reveal_database_credentials", "Reveal a database instance's live credentials. Every call is audited and recorded against the instance. Returns the application user by default; set include_root only when root access is genuinely required. Passwords come back masked to their first two characters — enough to confirm which credential is deployed, not enough to use. Set LATTICE_ALLOW_SECRET_VALUES=1 in the MCP server env to get the real values, or read them from the Lattice UI", {
    id: z.number().describe("Database instance ID"),
    include_root: z.boolean().optional().describe("Also return the root/superuser password (default false)"),
}, async ({ id, include_root }) => {
    const res = await api("POST", `/admin/database-instances/${id}/reveal`, null, body({ include_root }));
    return { content: text(res) };
});

server.tool("lattice_get_database_credentials", "DEPRECATED — returns root credentials from a plain GET. Use lattice_reveal_database_credentials instead, which is audited and scoped", {
    id: z.number().describe("Database instance ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/database-instances/${id}/credentials`);
    return { content: text(res) };
});

server.tool("lattice_get_database_events", "Get a database instance's lifecycle history — every status transition, failure, reconciliation, console open and credential reveal. START HERE when a database is in an unexpected state: this is what explains how it got there", {
    id: z.number().describe("Database instance ID"),
    kind: z.enum(["requested", "accepted", "transition", "health", "failed", "reconciled", "console_open", "reveal"]).optional().describe("Filter by event kind"),
    limit: z.number().optional().describe("Max events to return"),
}, async ({ id, ...params }) => {
    const res = await api("GET", `/admin/database-instances/${id}/events`, params);
    return { content: text(res) };
});

server.tool("lattice_get_database_backup_posture", "A database's standing against the 3-2-1 rule (three copies, two media, one off-site). Reports what is TRUE rather than what was configured: a destination that has produced no fresh snapshot is not a copy, and one whose locality nobody confirmed is never counted as off-site — Lattice cannot tell a bucket on the worker being backed up from one in another country. Returns per-axis pass/fail, detail lines and warnings", {
    id: z.number().describe("Database instance ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/database-instances/${id}/backup-posture`);
    return { content: text(res) };
});

server.tool("lattice_get_database_runs", "Recent scheduled-snapshot attempts for a database, newest first — INCLUDING slots that were skipped and why. Scheduling lives in the control plane, so every slot leaves a row whether or not it produced a snapshot. Reach for this to answer 'did the backup run?', which lattice_list_database_snapshots cannot: an absent snapshot is a mystery, a skipped run states its reason (previous run still going, database stopped, worker offline, slot beyond the catch-up window)", {
    id: z.number().describe("Database instance ID"),
    limit: z.number().optional().describe("Max runs to return, newest first (default 50, max 500)"),
}, async ({ id, ...params }) => {
    const res = await api("GET", `/admin/database-instances/${id}/runs`, params);
    return { content: text(res) };
});

server.tool("lattice_get_database_metrics", "Get CPU and memory samples for a managed database instance. These samples were always collected but had no read path: managed databases have no row in the containers table, and every other metrics reader takes a container id. Use this rather than lattice_get_container_metrics for a database", {
    id: z.number().describe("Database instance ID"),
    limit: z.number().optional().describe("Max samples, newest first (default 50, max 500)"),
    since: z.string().optional().describe("RFC3339 timestamp — only samples at or after this time"),
}, async ({ id, ...params }) => {
    const res = await api("GET", `/admin/database-instances/${id}/metrics`, params);
    return { content: text(res) };
});

server.tool("lattice_get_database_logs", "Get a database container's stdout/stderr. Use together with lattice_get_database_events when diagnosing a failed or degraded instance — the events say what happened, the logs say why", {
    id: z.number().describe("Database instance ID"),
    stream: z.enum(["stdout", "stderr"]).optional().describe("Filter by stream"),
    limit: z.number().optional().describe("Max log lines to return"),
}, async ({ id, ...params }) => {
    const res = await api("GET", `/admin/database-instances/${id}/logs`, params);
    return { content: text(res) };
});

server.tool("lattice_get_database_lifecycle_logs", "Get worker-emitted lifecycle messages for a database container, including provisioning progress and the reason a create failed", {
    id: z.number().describe("Database instance ID"),
    limit: z.number().optional().describe("Max entries to return"),
}, async ({ id, ...params }) => {
    const res = await api("GET", `/admin/database-instances/${id}/lifecycle`, params);
    return { content: text(res) };
});

server.tool("lattice_open_database_console", "Authorise an interactive console session against a running database and return the worker, container and SQL client command to run. The session itself runs over the admin WebSocket, so this returns the authorisation, not a live shell", {
    id: z.number().describe("Database instance ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/database-instances/${id}/console`);
    return { content: text(res) };
});

server.tool("lattice_get_worker_port_availability", "List host ports already claimed on a worker (by databases and by stack containers) and get a free suggestion. Check this before pinning a database to a specific port", {
    id: z.number().describe("Worker ID"),
    port: z.number().optional().describe("Check one specific port instead of listing all claims"),
}, async ({ id, ...params }) => {
    const res = await api("GET", `/admin/workers/${id}/port-availability`, params);
    return { content: text(res) };
});

server.tool("lattice_list_database_snapshots", "List snapshots for a database instance, with size and creation time. Check this before deleting or restoring an instance", {
    id: z.number().describe("Database instance ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/database-instances/${id}/snapshots`);
    return { content: text(res) };
});

server.tool("lattice_create_database_snapshot", "Take a snapshot of a database instance now, outside its schedule", {
    id: z.number().describe("Database instance ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/database-instances/${id}/snapshots`);
    return { content: text(res) };
});

server.tool("lattice_restore_database_snapshot", "Restore a database instance from one of its snapshots. Overwrites current data irreversibly — take a fresh snapshot first if the present state matters", {
    id: z.number().describe("Database instance ID"),
    snapshot_id: z.number().describe("Snapshot ID to restore from (see lattice_list_database_snapshots)"),
}, async ({ id, snapshot_id }) => {
    const res = await api("POST", `/admin/database-instances/${id}/restore`, null, { snapshot_id });
    return { content: text(res) };
});

server.tool("lattice_delete_database_snapshot", "Delete a database snapshot. Destructive — that restore point is gone", {
    snapshot_id: z.number().describe("Snapshot ID"),
}, async ({ snapshot_id }) => {
    const res = await api("DELETE", `/admin/database-snapshots/${snapshot_id}`);
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// Backup destinations
// ─────────────────────────────────────────────────────────────────────────────

server.tool("lattice_list_backup_destinations", "List configured backup destinations that database snapshots can be shipped to", {}, async () => {
    const res = await api("GET", "/admin/backup-destinations");
    return { content: text(res) };
});

server.tool("lattice_get_backup_destination", "Get one backup destination's configuration", {
    id: z.number().describe("Backup destination ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/backup-destinations/${id}`);
    return { content: text(res) };
});

server.tool("lattice_create_backup_destination", "Create a backup destination. config is a free-form object whose shape depends on type (e.g. an S3 destination takes bucket, region, endpoint and credentials)", {
    name: z.string().describe("Destination name"),
    type: z.string().describe("Destination type, e.g. 's3'"),
    config: z.record(z.any()).describe("Type-specific configuration object"),
}, async (args) => {
    const res = await api("POST", "/admin/backup-destinations", null, args);
    return { content: text(res) };
});

server.tool("lattice_update_backup_destination", "Update a backup destination. Passing config replaces the whole object, it does not merge", {
    id: z.number().describe("Backup destination ID"),
    name: z.string().optional(),
    type: z.string().optional(),
    config: z.record(z.any()).optional().describe("Replacement configuration object"),
    active: z.boolean().optional(),
}, async ({ id, ...fields }) => {
    const res = await api("PUT", `/admin/backup-destinations/${id}`, null, body(fields));
    return { content: text(res) };
});

server.tool("lattice_delete_backup_destination", "Delete a backup destination. Instances pointing at it lose their backup target. Destructive", {
    id: z.number().describe("Backup destination ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/backup-destinations/${id}`);
    return { content: text(res) };
});

server.tool("lattice_test_backup_destination", "Test connectivity and credentials for a backup destination without writing a real backup. The test is dispatched over the worker's WebSocket, so worker_id is required and that worker must be connected", {
    id: z.number().describe("Backup destination ID"),
    worker_id: z.number().describe("Worker to run the test from — required; the test runs on this worker over its WebSocket, so it must be connected"),
}, async ({ id, worker_id }) => {
    const res = await api("POST", `/admin/backup-destinations/${id}/test`, { worker_id });
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// Registries
// ─────────────────────────────────────────────────────────────────────────────

server.tool("lattice_list_registries", "List configured container registries", {}, async () => {
    const res = await api("GET", "/admin/registries");
    return { content: text(res) };
});

server.tool("lattice_create_registry", "Add a container registry", {
    name: z.string().describe("Registry name"),
    url: z.string().describe("Registry URL, e.g. registry.appleby.cloud"),
    type: z.string().describe("Registry type, e.g. 'generic', 'dockerhub', 'ghcr'"),
    username: z.string().optional().describe("Registry username"),
    password: z.string().optional().describe("Registry password or access token"),
}, async (args) => {
    const res = await api("POST", "/admin/registries", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_update_registry", "Update a registry's URL, type, credentials or active flag", {
    id: z.number().describe("Registry ID"),
    name: z.string().optional(),
    url: z.string().optional(),
    type: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
    active: z.boolean().optional(),
}, async ({ id, ...fields }) => {
    const res = await api("PUT", `/admin/registries/${id}`, null, body(fields));
    return { content: text(res) };
});

server.tool("lattice_delete_registry", "Delete a registry. Containers pulling from it fail on their next deploy. Destructive", {
    id: z.number().describe("Registry ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/registries/${id}`);
    return { content: text(res) };
});

server.tool("lattice_test_registry", "Test a saved registry's stored credentials", {
    id: z.number().describe("Registry ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/registries/${id}/test`);
    return { content: text(res) };
});

server.tool("lattice_test_registry_inline", "Test registry credentials before saving them", {
    url: z.string().describe("Registry URL"),
    username: z.string().describe("Registry username"),
    password: z.string().describe("Registry password or access token"),
}, async (args) => {
    const res = await api("POST", "/admin/registries/test", null, args);
    return { content: text(res) };
});

server.tool("lattice_list_registry_repositories", "List repositories available in a registry — what images exist to deploy", {
    id: z.number().describe("Registry ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/registries/${id}/repositories`);
    return { content: text(res) };
});

server.tool("lattice_list_registry_tags", "List the tags published for one repository. Use this to answer 'what version can I deploy' or 'is the image my CI just built actually in the registry'", {
    id: z.number().describe("Registry ID"),
    repo: z.string().describe("Repository name, e.g. 'openbucket-api'"),
}, async ({ id, repo }) => {
    const res = await api("GET", `/admin/registries/${id}/tags`, { repo });
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// Discovery & diagnostics
// ─────────────────────────────────────────────────────────────────────────────

server.tool("lattice_search", "Search across workers, stacks and containers by name in one call. Faster than listing each type and filtering when you only have a partial name", {
    q: z.string().describe("Search query"),
    limit: z.number().optional().describe("Max results"),
}, async ({ q, limit }) => {
    const res = await api("GET", "/admin/search", { q, limit });
    return { content: text(res) };
});

server.tool("lattice_get_anomalies", "Get detected fleet anomalies — restart loops, unhealthy containers, resource spikes, offline workers, low disk (low_disk: a worker under 10% or 5 GB free; control_plane_low_disk: the control-plane host itself, worker_id 0, details.label root/compose/mariadb). The best first call when asked whether anything is wrong", {}, async () => {
    const res = await api("GET", "/admin/anomalies");
    return { content: text(res) };
});

server.tool("lattice_get_fleet_metrics", "Get aggregated fleet-wide CPU, memory, disk and network metrics over a time range", {
    range: z.string().optional().describe("Time range, e.g. '1h', '6h', '24h'"),
}, async ({ range }) => {
    const res = await api("GET", "/admin/fleet-metrics", { range });
    return { content: text(res) };
});

server.tool("lattice_get_versions", "Get runner versions across workers and which are outdated. Use before lattice_upgrade_worker to see what actually needs upgrading", {}, async () => {
    const res = await api("GET", "/admin/versions");
    return { content: text(res) };
});

server.tool("lattice_refresh_versions", "Re-poll every worker for its current runner version, refreshing what lattice_get_versions reports", {}, async () => {
    const res = await api("POST", "/admin/versions/refresh");
    return { content: text(res) };
});

server.tool("lattice_get_container_metrics", "Get a single container's CPU, memory and network metrics over time", {
    id: z.number().describe("Container ID"),
    limit: z.number().optional().describe("Max data points"),
    range: z.string().optional().describe("Time range, e.g. '1h', '6h', '24h'"),
}, async ({ id, limit, range }) => {
    const res = await api("GET", `/admin/containers/${id}/metrics`, { limit, range });
    return { content: text(res) };
});

server.tool("lattice_get_self", "Get the user this API token authenticates as, including role", {}, async () => {
    const res = await api("GET", "/auth/self");
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// Stacks — lifecycle, compose and deploy tokens
// ─────────────────────────────────────────────────────────────────────────────

server.tool("lattice_create_stack", "Create an empty stack. Add containers with lattice_create_container, or use lattice_import_compose to create one from compose YAML", {
    name: z.string().describe("Stack name"),
    description: z.string().optional().describe("Description"),
    worker_id: z.number().optional().describe("Worker to pin the stack to"),
    deployment_strategy: z.enum(["rolling", "blue-green", "canary"]).optional().describe("Deployment strategy: rolling, blue-green or canary (the values lattice-runner executes; anything else is a database 500)"),
    auto_deploy: z.boolean().optional().describe("Redeploy automatically when a new image is pushed"),
    env_vars: z.string().optional().describe("Stack-level env vars as a JSON object string"),
}, async (args) => {
    const refused = refuseMasked({ env_vars: args.env_vars });
    if (refused) return refused;
    const res = await api("POST", "/admin/stacks", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_delete_stack", "Delete a stack and every container in it. Destructive and not recoverable — export it first with lattice_export_stack if you might want it back", {
    id: z.number().describe("Stack ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/stacks/${id}`);
    return { content: text(res) };
});

server.tool("lattice_get_stack_containers", "List the containers belonging to one stack — the reliable way to find a container's CURRENT ID by name. IDs are not stable: saving a stack's compose replaces its container records with new IDs", {
    id: z.number().describe("Stack ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/stacks/${id}/containers`);
    return { content: text(res) };
});

server.tool("lattice_update_stack_compose", "Replace a stack's compose YAML. This rewrites the stored definition and replaces the stack's container records (new IDs) but does not deploy — call lattice_deploy_stack afterwards. Refuses YAML carrying this server's mask (**********): never round-trip a compose read from lattice_get_stack if it contains masked values", {
    id: z.number().describe("Stack ID"),
    compose_yaml: z.string().describe("Full compose YAML document"),
}, async ({ id, compose_yaml }) => {
    const refused = refuseMasked({ compose_yaml });
    if (refused) return refused;
    const res = await api("PUT", `/admin/stacks/${id}/compose`, null, { compose_yaml });
    return { content: text(res) };
});

server.tool("lattice_sync_stack_compose", "Reconcile a stack's container records against its stored compose YAML, reporting which containers changed and why", {
    id: z.number().describe("Stack ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/stacks/${id}/sync-compose`);
    return { content: text(res) };
});

server.tool("lattice_import_compose", "Create a new stack from a docker-compose YAML document", {
    name: z.string().describe("Stack name"),
    compose_yaml: z.string().describe("Full compose YAML document"),
    description: z.string().optional().describe("Description"),
    worker_id: z.number().optional().describe("Worker to pin the stack to"),
    deployment_strategy: z.enum(["rolling", "blue-green", "canary"]).optional().describe("Deployment strategy: rolling, blue-green or canary (the values lattice-runner executes; anything else is a database 500)"),
}, async (args) => {
    const refused = refuseMasked({ compose_yaml: args.compose_yaml });
    if (refused) return refused;
    const res = await api("POST", "/admin/stacks/import", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_export_stack", "Export a stack's full definition — stack settings plus every container config — as a portable JSON document. Take one before any destructive stack change", {
    id: z.number().describe("Stack ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/stacks/${id}/export`);
    return { content: text(res) };
});

server.tool("lattice_import_stack_export", "Recreate a stack from a document produced by lattice_export_stack", {
    version: z.string().describe("Export format version, from the exported document"),
    stack: z.record(z.any()).describe("Stack object from the exported document"),
    containers: z.array(z.record(z.any())).describe("Container array from the exported document"),
}, async (args) => {
    const res = await api("POST", "/admin/stacks/import-export", null, args);
    return { content: text(res) };
});

server.tool("lattice_save_stack_as_template", "Save an existing stack's configuration as a reusable template", {
    id: z.number().describe("Stack ID to snapshot"),
    name: z.string().describe("Template name"),
    description: z.string().optional().describe("Description"),
}, async ({ id, name, description }) => {
    const res = await api("POST", `/admin/stacks/${id}/save-template`, null, body({ name, description }));
    return { content: text(res) };
});

server.tool("lattice_list_deploy_tokens", "List a stack's deploy tokens — the credentials CI uses to trigger deployments. Token values are never returned; last_used_at reveals whether CI is actually reaching Lattice", {
    id: z.number().describe("Stack ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/stacks/${id}/deploy-tokens`);
    return { content: text(res) };
});

server.tool("lattice_create_deploy_token", "Create a deploy token for a stack. The plaintext is returned once and this server masks it to its first two characters, so the usable value never enters a transcript — read it from the Lattice UI, or set LATTICE_ALLOW_SECRET_VALUES=1. Used as https://<lattice>/api/deploy/<token>?container=<name>", {
    id: z.number().describe("Stack ID"),
    name: z.string().describe("Token name, e.g. 'github-actions'"),
}, async ({ id, name }) => {
    const res = await api("POST", `/admin/stacks/${id}/deploy-tokens`, null, { name });
    return { content: text(res) };
});

server.tool("lattice_delete_deploy_token", "Delete a deploy token. Any CI pipeline using it stops being able to deploy. Destructive", {
    token_id: z.number().describe("Deploy token ID"),
}, async ({ token_id }) => {
    const res = await api("DELETE", `/admin/deploy-tokens/${token_id}`);
    return { content: text(res) };
});

server.tool("lattice_approve_deployment", "Approve a deployment that is waiting on manual approval", {
    id: z.number().describe("Deployment ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/deployments/${id}/approve`);
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// Automations
// ─────────────────────────────────────────────────────────────────────────────
//
// An automation is one trigger (webhook or UTC cron) plus ordered steps. It
// exists because a deploy token is bound to ONE stack: redeploying the same
// service in two zones needed two tokens, and monitor-core's second zone was
// silently never redeployed. Request shapes mirror
// lattice-api routers/HandleAutomations.router.go; the rules they enforce live in
// lattice-api automations/.

const automationTriggerSchema = z.object({
    type: z.enum(["webhook", "schedule"]).describe(
        "webhook: fired by POST /api/automations/<token> — requires the admin role, since the URL is a bearer credential. schedule: a 5-field cron evaluated in UTC",
    ),
    cron: z.string().optional().describe(
        "5-field UTC cron, schedule triggers only, e.g. \"0 3 * * *\". Values that could never fire (minute 60, day-of-week 7) are rejected",
    ),
});

const continueOnError = z.boolean().optional().describe(
    "Run later steps even if this one fails. It changes flow, not the verdict: the run is still marked failed",
);

const automationActionSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("redeploy_container").describe("Recreate (pull image:tag, replace) one container on whichever worker runs its stack. Editor role"),
        continue_on_error: continueOnError,
        config: z.object({
            stack_id: z.number().describe("Stack the container belongs to — lattice_list_stacks"),
            container_name: z.string().describe(
                "Container NAME within that stack — lattice_get_stack_containers. A name, not an id: a compose edit re-creates container ids",
            ),
        }),
    }),
    z.object({
        type: z.literal("http_request").describe("One outbound HTTP request; succeeds only on a 2xx. Admin role"),
        continue_on_error: continueOnError,
        config: z.object({
            method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
            url: z.string().describe("HTTPS URL on a public host — private and internal addresses are refused"),
            headers: z.record(z.string(), z.string()).optional().describe(
                "Header name → value. Stored in plaintext by lattice-api; this server masks the values in every response",
            ),
            body: z.string().optional().describe("Request body; not allowed on GET/HEAD. Content-Type defaults to application/json"),
            timeout_seconds: z.number().int().min(0).max(30).optional().describe("Per-request timeout, default 10, max 30"),
        }),
    }),
]);

server.tool("lattice_list_automations", "List automations — a trigger (webhook or cron) plus ordered steps — with each one's run_as user and last_run. Start here when a CI redeploy 'didn't happen': last_run says what the latest firing did, and an inactive run_as means every firing is being refused", {}, async () => {
    const res = await api("GET", "/admin/automations");
    return { content: text(res) };
});

server.tool("lattice_get_automation", "Get one automation: trigger, ordered steps, run_as user, running_run_id (set while a run holds its guard) and last_run. http_request header values, bodies and URL paths come back masked", {
    id: z.number().describe("Automation ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/automations/${id}`);
    return { content: text(res) };
});

server.tool("lattice_create_automation", "Create an automation: one trigger plus ordered steps. Use it to redeploy containers in SEVERAL stacks from one CI call — a deploy token only reaches one stack. Steps run in order and stop at the first failure unless continue_on_error. The automation runs as the user who owns this MCP's API token, and every step is authorised against that user each time it runs. A webhook trigger and http_request steps require the admin role. For a webhook trigger the response carries webhook_token/webhook_path once; this server masks them — read the URL from the Lattice UI, or set LATTICE_ALLOW_SECRET_VALUES=1. CI calls it as POST https://<lattice>/api/automations/<token>?commit=<sha>: 200 succeeded or disabled, 409 skipped (already running), 424 failed", {
    name: z.string().describe("Display name, up to 128 characters"),
    description: z.string().optional().describe("Optional description"),
    enabled: z.boolean().optional().describe("Default true — it fires on its trigger as soon as it is created"),
    trigger: automationTriggerSchema,
    actions: z.array(automationActionSchema).min(1).max(20).describe("Ordered steps, 1-20"),
}, async ({ name, description, enabled, trigger, actions }) => {
    const res = await api("POST", "/admin/automations", null, body({ name, description, enabled, trigger, actions }));
    return { content: text(res) };
});

server.tool("lattice_update_automation", "Update an automation. Omitted fields are left alone; description \"\" clears it. Passing trigger or actions REDEFINES it, which moves its run-as identity to this MCP token's user — who must be able to run every step — while a rename does not. Changing the trigger to webhook mints a token (returned once, masked); changing it away from webhook kills the old URL. To switch it on or off use lattice_enable_automation / lattice_disable_automation", {
    id: z.number().describe("Automation ID"),
    name: z.string().optional().describe("New name"),
    description: z.string().optional().describe("New description; \"\" clears it"),
    trigger: automationTriggerSchema.optional().describe("Replacement trigger — redefines the automation"),
    actions: z.array(automationActionSchema).min(1).max(20).optional().describe("Replacement step list — redefines the automation"),
}, async ({ id, name, description, trigger, actions }) => {
    const res = await api("PUT", `/admin/automations/${id}`, null, body({ name, description, trigger, actions }));
    return { content: text(res) };
});

server.tool("lattice_enable_automation", "Switch an automation on. Re-validates it first — a renamed container or deleted stack is refused here rather than on the next firing — and makes this MCP token's user its run-as identity", {
    id: z.number().describe("Automation ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/automations/${id}/enable`);
    return { content: text(res) };
});

server.tool("lattice_disable_automation", "Switch an automation off. It fires nothing while disabled: its webhook answers 200 with result \"disabled\", and each firing is still recorded as a skipped run", {
    id: z.number().describe("Automation ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/automations/${id}/disable`);
    return { content: text(res) };
});

server.tool("lattice_run_automation", "Fire an automation now and wait for the verdict (a run is bounded to 50s). Returns {result, run}: result is succeeded | failed | skipped | disabled, and run.steps has every step's outcome. This performs the real actions — it redeploys containers and sends HTTP requests", {
    id: z.number().describe("Automation ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/automations/${id}/run`, null, null, 65000);
    return { content: text(res) };
});

server.tool("lattice_rotate_automation_token", "Replace a webhook automation's token. The old URL stops working immediately — CI still calling it gets 401 until updated. The new token is returned once and masked by this server; read it from the Lattice UI, or set LATTICE_ALLOW_SECRET_VALUES=1", {
    id: z.number().describe("Automation ID (webhook trigger only)"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/automations/${id}/rotate-token`);
    return { content: text(res) };
});

server.tool("lattice_delete_automation", "Delete an automation. It stops firing and its webhook URL stops working immediately; its run history is no longer reachable, though the audit log keeps every action it took. Destructive — lattice_disable_automation only switches it off", {
    id: z.number().describe("Automation ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/automations/${id}`);
    return { content: text(res) };
});

server.tool("lattice_list_automation_runs", "An automation's run history, newest first — the first thing to reach for when an automation 'didn't work'. Every firing is a row, including skipped ones (disabled, already running, no runner slot, stale schedule slot) with skip_reason; failed_step names the first failing step, error explains a refused run, and steps[] carries each step's summary and error", {
    id: z.number().describe("Automation ID"),
    limit: z.number().optional().describe("Max runs (default 50, max 500)"),
    offset: z.number().optional().describe("Offset for pagination"),
}, async ({ id, limit, offset }) => {
    const res = await api("GET", `/admin/automations/${id}/runs`, { limit, offset });
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// Containers — definition CRUD
// ─────────────────────────────────────────────────────────────────────────────

server.tool("lattice_create_container", "Add a container definition to a stack. Creates the record only — deploy the stack to actually start it. JSON-shaped fields are passed as strings, matching the API", {
    stack_id: z.number().describe("Stack to add the container to"),
    name: z.string().describe("Container name"),
    image: z.string().describe("Image, e.g. registry.appleby.cloud/openbucket-api"),
    tag: z.string().describe("Image tag, e.g. 'latest'"),
    port_mappings: z.string().optional().describe("JSON array string, e.g. '[{\"container_port\":\"8000\",\"host_port\":\"8080\",\"protocol\":\"tcp\"}]'"),
    env_vars: z.string().optional().describe("JSON object string of environment variables"),
    volumes: z.string().optional().describe("JSON object string of host:container volume mappings"),
    cpu_limit: z.number().optional().describe("CPU limit in cores"),
    memory_limit: z.number().optional().describe("Memory limit in MEGABYTES (stored as MB; the deploy converts to bytes)"),
    replicas: z.number().optional().describe("Replica count"),
    restart_policy: z.string().optional().describe("e.g. 'unless-stopped', 'always'"),
    command: z.string().optional().describe("Override the image command: a shell-style string ('npm start', 'sh -c \"migrate && serve\"') or a JSON array string ('[\"npm\",\"start\"]'). An unquoted &&, |, ; is rejected (no shell runs it) — wrap it in sh -c. Needs lattice-api >= v1.4.9"),
    entrypoint: z.string().optional().describe("Override the image entrypoint: a shell-style string ('npm start', 'sh -c \"migrate && serve\"') or a JSON array string ('[\"npm\",\"start\"]'). An unquoted &&, |, ; is rejected (no shell runs it) — wrap it in sh -c. Needs lattice-api >= v1.4.9"),
    health_check: z.string().optional().describe("JSON object string describing the healthcheck"),
    ulimits: z.string().optional().describe("JSON object string of resource limits in compose shape, e.g. '{\"nofile\":{\"soft\":262144,\"hard\":262144}}' or '{\"nproc\":65535}' (one number = soft and hard; -1 = unlimited). Validated by the API (known names, soft <= hard). Applied on the next deploy. Needs lattice-api >= v1.4.7"),
}, async ({ stack_id, ...fields }) => {
    const refused = refuseMasked({ env_vars: fields.env_vars });
    if (refused) return refused;
    const res = await api("POST", `/admin/stacks/${stack_id}/containers`, null, body(fields));
    return { content: text(res) };
});

server.tool("lattice_update_container", "Update a container definition. Changes the stored record — redeploy or recreate the container for them to take effect", {
    id: z.number().describe("Container ID"),
    name: z.string().optional(),
    image: z.string().optional(),
    tag: z.string().optional(),
    status: z.string().optional(),
    port_mappings: z.string().optional().describe("JSON array string"),
    env_vars: z.string().optional().describe("JSON object string"),
    volumes: z.string().optional().describe("JSON object string"),
    cpu_limit: z.number().nullable().optional().describe("CPU limit in cores; null removes the limit"),
    memory_limit: z.number().nullable().optional().describe("Memory limit in MEGABYTES; null removes the limit"),
    replicas: z.number().optional(),
    restart_policy: z.string().optional(),
    command: z.string().optional().describe("Image command override: a shell-style string ('npm start', 'sh -c \"migrate && serve\"') or a JSON array string ('[\"npm\",\"start\"]'). An unquoted &&, |, ; is rejected (no shell runs it) — wrap it in sh -c. '' clears it. Needs lattice-api >= v1.4.9"),
    entrypoint: z.string().optional().describe("Image entrypoint override: a shell-style string ('npm start', 'sh -c \"migrate && serve\"') or a JSON array string ('[\"npm\",\"start\"]'). An unquoted &&, |, ; is rejected (no shell runs it) — wrap it in sh -c. '' clears it. Needs lattice-api >= v1.4.9"),
    registry_id: z.number().nullable().optional().describe("Registry to pull from and watch for image updates; null unlinks it"),
    ulimits: z.string().optional().describe("JSON object string of resource limits in compose shape, e.g. '{\"nofile\":{\"soft\":262144,\"hard\":262144}}' or '{\"nproc\":65535}' (one number = soft and hard; -1 = unlimited). Validated by the API (known names, soft <= hard). Pass '' to clear. Applied on the next deploy. Needs lattice-api >= v1.4.7"),
}, async ({ id, ...fields }) => {
    const refused = refuseMasked({ env_vars: fields.env_vars });
    if (refused) return refused;
    const res = await api("PUT", `/admin/containers/${id}`, null, body(fields));
    return { content: text(res) };
});

server.tool("lattice_delete_container", "Delete a container definition and its running container. Destructive — lattice_stop_container only stops it", {
    id: z.number().describe("Container ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/containers/${id}`);
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// Workers — registration, tokens, volumes, networks
// ─────────────────────────────────────────────────────────────────────────────

server.tool("lattice_create_worker", "Register a worker. The machine still needs the runner installed and a worker token before it connects", {
    name: z.string().describe("Worker name"),
    hostname: z.string().describe("Hostname"),
    ip_address: z.string().optional().describe("IP address"),
    labels: z.string().optional().describe("JSON object string of labels used by placement constraints"),
}, async (args) => {
    const res = await api("POST", "/admin/workers", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_update_worker", "Update a worker's name, hostname, IP, status, labels or active flag", {
    id: z.number().describe("Worker ID"),
    name: z.string().optional(),
    hostname: z.string().optional(),
    ip_address: z.string().optional(),
    status: z.string().optional(),
    labels: z.string().optional().describe("JSON object string of labels"),
    active: z.boolean().optional(),
}, async ({ id, ...fields }) => {
    const res = await api("PUT", `/admin/workers/${id}`, null, body(fields));
    return { content: text(res) };
});

server.tool("lattice_delete_worker", "Delete a worker. Every stack pinned to it becomes undeployable. Destructive", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/workers/${id}`);
    return { content: text(res) };
});

server.tool("lattice_get_worker_container_stats", "Get live per-container resource stats from one worker", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/workers/${id}/container-stats`);
    return { content: text(res) };
});

server.tool("lattice_list_worker_tokens", "List a worker's registration tokens. Values are never returned", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/workers/${id}/tokens`);
    return { content: text(res) };
});

server.tool("lattice_create_worker_token", "Create a registration token for a worker, used by the runner to connect. Plaintext is returned once and this server masks it to its first two characters — read the usable value from the Lattice UI, or set LATTICE_ALLOW_SECRET_VALUES=1", {
    id: z.number().describe("Worker ID"),
    name: z.string().describe("Token name"),
}, async ({ id, name }) => {
    const res = await api("POST", `/admin/workers/${id}/tokens`, null, { name });
    return { content: text(res) };
});

server.tool("lattice_delete_worker_token", "Delete a worker token. If the runner is using it, it cannot reconnect after a restart. Destructive", {
    token_id: z.number().describe("Worker token ID"),
}, async ({ token_id }) => {
    const res = await api("DELETE", `/admin/worker-tokens/${token_id}`);
    return { content: text(res) };
});

server.tool("lattice_list_worker_volumes", "List Docker volumes on a worker", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/workers/${id}/volumes`);
    return { content: text(res) };
});

server.tool("lattice_create_worker_volume", "Create a Docker volume on a worker", {
    id: z.number().describe("Worker ID"),
    name: z.string().describe("Volume name"),
    driver: z.string().optional().describe("Volume driver (defaults to 'local')"),
}, async ({ id, name, driver }) => {
    const res = await api("POST", `/admin/workers/${id}/volumes`, null, body({ name, driver }));
    return { content: text(res) };
});

server.tool("lattice_delete_worker_volume", "Delete a Docker volume on a worker. Any data stored in it is destroyed. Destructive", {
    id: z.number().describe("Worker ID"),
    name: z.string().describe("Volume name"),
}, async ({ id, name }) => {
    const res = await api("DELETE", `/admin/workers/${id}/volumes/${encodeURIComponent(name)}`);
    return { content: text(res) };
});

server.tool("lattice_list_worker_networks", "List Docker networks on a worker", {
    id: z.number().describe("Worker ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/workers/${id}/networks`);
    return { content: text(res) };
});

server.tool("lattice_create_worker_network", "Create a Docker network on a worker", {
    id: z.number().describe("Worker ID"),
    name: z.string().describe("Network name"),
    driver: z.string().optional().describe("Network driver (defaults to 'bridge')"),
}, async ({ id, name, driver }) => {
    const res = await api("POST", `/admin/workers/${id}/networks`, null, body({ name, driver }));
    return { content: text(res) };
});

server.tool("lattice_delete_worker_network", "Delete a Docker network on a worker. Containers attached to it lose connectivity. Destructive", {
    id: z.number().describe("Worker ID"),
    name: z.string().describe("Network name"),
}, async ({ id, name }) => {
    const res = await api("DELETE", `/admin/workers/${id}/networks/${encodeURIComponent(name)}`);
    return { content: text(res) };
});

server.tool("lattice_list_all_networks", "List every tracked Docker network across the fleet", {}, async () => {
    const res = await api("GET", "/admin/networks");
    return { content: text(res) };
});

server.tool("lattice_delete_network", "Delete a tracked network by its Lattice ID. Destructive", {
    id: z.number().describe("Network ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/networks/${id}`);
    return { content: text(res) };
});

server.tool("lattice_force_remove_container", "Force-remove a container on a worker by name, bypassing the normal lifecycle. For clearing a wedged container that ordinary remove will not shift. Destructive", {
    id: z.number().describe("Worker ID"),
    name: z.string().describe("Container name to force-remove"),
}, async ({ id, name }) => {
    const res = await api("POST", `/admin/workers/${id}/force-remove`, null, { container_name: name });
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// Global env vars, templates, webhooks
// ─────────────────────────────────────────────────────────────────────────────

server.tool("lattice_list_env_vars", "List global environment variables available for interpolation into stack and container configs as ${NAME}. Values marked is_secret are masked to their first two characters by this server — the API itself only masks them for non-admin callers, and this MCP authenticates as an admin", {}, async () => {
    const res = await api("GET", "/admin/env-vars");
    return { content: text(res) };
});

server.tool("lattice_create_env_var", "Create a global environment variable", {
    key: z.string().describe("Variable name, referenced as ${KEY}"),
    value: z.string().describe("Value"),
    is_secret: z.boolean().optional().describe("Mask the value in listings"),
}, async (args) => {
    const refused = refuseMasked({ value: args.value });
    if (refused) return refused;
    const res = await api("POST", "/admin/env-vars", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_update_env_var", "Update a global environment variable's value or secret flag. Containers pick it up on their next deploy", {
    id: z.number().describe("Env var ID"),
    value: z.string().optional().describe("New value"),
    is_secret: z.boolean().optional().describe("Mask the value in listings"),
}, async ({ id, ...fields }) => {
    const refused = refuseMasked({ value: fields.value });
    if (refused) return refused;
    const res = await api("PUT", `/admin/env-vars/${id}`, null, body(fields));
    return { content: text(res) };
});

server.tool("lattice_delete_env_var", "Delete a global environment variable. Any config referencing ${KEY} fails to interpolate on next deploy. Destructive", {
    id: z.number().describe("Env var ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/env-vars/${id}`);
    return { content: text(res) };
});

server.tool("lattice_list_templates", "List saved stack templates", {}, async () => {
    const res = await api("GET", "/admin/templates");
    return { content: text(res) };
});

server.tool("lattice_create_template", "Create a stack template from a config document", {
    name: z.string().describe("Template name"),
    config: z.string().describe("Template configuration as a JSON string"),
    description: z.string().optional().describe("Description"),
}, async (args) => {
    const res = await api("POST", "/admin/templates", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_delete_template", "Delete a stack template. Destructive", {
    id: z.number().describe("Template ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/templates/${id}`);
    return { content: text(res) };
});

server.tool("lattice_list_webhooks", "List outbound webhooks that fire on fleet events", {}, async () => {
    const res = await api("GET", "/admin/webhooks");
    return { content: text(res) };
});

server.tool("lattice_create_webhook", "Create an outbound webhook. events is a JSON array string, e.g. '[\"container.status\"]' or '[\"*\"]' for everything", {
    name: z.string().describe("Webhook name"),
    url: z.string().describe("Destination URL"),
    events: z.string().describe("JSON array string of event types, or '[\"*\"]' for all"),
    secret: z.string().optional().describe("Shared secret used to sign deliveries"),
}, async (args) => {
    const res = await api("POST", "/admin/webhooks", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_update_webhook", "Update a webhook's URL, event list, secret or active flag", {
    id: z.number().describe("Webhook ID"),
    name: z.string().optional(),
    url: z.string().optional(),
    events: z.string().optional().describe("JSON array string of event types"),
    secret: z.string().optional(),
    active: z.boolean().optional(),
}, async ({ id, ...fields }) => {
    const res = await api("PUT", `/admin/webhooks/${id}`, null, body(fields));
    return { content: text(res) };
});

server.tool("lattice_delete_webhook", "Delete a webhook. Destructive", {
    id: z.number().describe("Webhook ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/webhooks/${id}`);
    return { content: text(res) };
});

server.tool("lattice_test_webhook", "Send a test payload to a webhook to verify the endpoint accepts it", {
    id: z.number().describe("Webhook ID"),
}, async ({ id }) => {
    const res = await api("POST", `/admin/webhooks/${id}/test`);
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// Servers (Hyper-V hosts running lattice-host, APL-921) — read-only + refresh
// ─────────────────────────────────────────────────────────────────────────────
// Join tokens, settings (PATCH), maintenance, alert snoozes and delete are not
// tools on purpose: lattice-api serves them only to a session-authenticated
// admin (or editor, for maintenance/snoozes, which are human decisions), never
// an API token like this server's.

const SERVER_RANGES = ["1h", "6h", "24h", "7d", "30d", "180d", "2y"];

// Agent version and golden images per server (APL-1017 / APL-1024): a summary
// line ahead of the raw JSON, and the same facts as structuredContent.
// agent_latest_version is null until lattice-api has resolved the latest
// lattice-host release, so "unknown" is not "up to date". Updating the agent
// and building images are session-admin routes the API refuses to tokens.
function serverFacts(s, images) {
    return {
        id: s.id, name: s.name, connected: s.connected ?? null,
        agent_version: s.agent_version ?? null,
        agent_latest_version: s.agent_latest_version ?? null,
        agent_outdated: s.agent_outdated ?? false,
        image_names: s.image_names ?? [],
        ...(images ? { images: images.map((im) => ({ name: im.name, version: im.version, built_at: im.built_at ?? null, size_bytes: im.size_bytes ?? null })) } : {}),
    };
}

function agentLine(f) {
    if (f.agent_latest_version == null) return `agent ${f.agent_version ?? "unknown"} (latest release unknown)`;
    return `agent ${f.agent_version ?? "unknown"} ${f.agent_outdated ? `OUTDATED (latest ${f.agent_latest_version})` : `(latest ${f.agent_latest_version})`}`;
}

function imagesLine(f) {
    if (f.images) return f.images.length === 0 ? "no images reported" : `images ${f.images.map((im) => `${im.name} ${im.version}${im.built_at ? ` built ${im.built_at.slice(0, 10)}` : ""}`).join(", ")}`;
    return f.image_names.length === 0 ? "no images reported" : `images ${f.image_names.join(", ")}`;
}

function serverSummary(f) {
    return `${f.name} (#${f.id}): ${agentLine(f)}; ${imagesLine(f)}`;
}

function serversResult(res, facts) {
    const out = { content: [{ type: "text", text: facts.map(serverSummary).join("\n") }, ...text(res)] };
    return { ...out, structuredContent: { servers: facts } };
}

server.tool("lattice_list_servers", "List servers (Windows Hyper-V hosts enrolled with lattice-host): name, OS, hypervisor, agent version, connected, maintenance, settings, image_names, and agent_latest_version / agent_outdated (latest null until resolved). A summary line per server comes first; structuredContent.servers has the agent and image facts. Start here to find a server id. Servers are not workers: worker VMs run on them", {}, async () => {
    const res = await api("GET", "/admin/servers");
    if (!res?.success || !Array.isArray(res.data)) return { content: text(res) };
    return serversResult(res, res.data.map((s) => serverFacts(s)));
});

server.tool("lattice_get_server", "Get one server with its live sample (CPU/RAM/disk/net from the last ~15 s, null when the agent is not connected), its capacity summary (allocatable vs Lattice-managed vs unmanaged vCPU/RAM), the golden images the host reported (name, version, built_at, size) and agent_version / agent_latest_version / agent_outdated. A summary line comes first; structuredContent.servers[0] has the agent and image facts", {
    id: z.number().describe("Server ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/servers/${id}`);
    if (!res?.success || !res.data?.server) return { content: text(res) };
    return serversResult(res, [serverFacts(res.data.server, res.data.images ?? [])]);
});

server.tool("lattice_get_server_inventory", "Get a server's hardware and OS inventory as last reported: CPU, DIMM slots, disks (wear, temperature, health), NICs, vSwitches, OS build, Hyper-V version. null with a message when the host has not reported yet", {
    id: z.number().describe("Server ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/servers/${id}/inventory`);
    return { content: text(res) };
});

server.tool("lattice_get_server_health", "Get a server's health checks (services, event-log errors, disk/RAID, Hyper-V state…), each with status ok/warn/crit/unknown and its evidence", {
    id: z.number().describe("Server ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/servers/${id}/health`);
    return { content: text(res) };
});

server.tool("lattice_get_server_metrics", "Get a server's host and per-volume metric history. Resolution follows the range: 1m up to 6h, 5m for 24h/7d, 1h beyond", {
    id: z.number().describe("Server ID"),
    range: z.enum(SERVER_RANGES).optional().describe("How far back (default 6h)"),
}, async ({ id, range }) => {
    const res = await api("GET", `/admin/servers/${id}/metrics`, { range });
    return { content: text(res) };
});

server.tool("lattice_get_server_updates", "Get a server's Windows updates: pending (with classification/severity), install history (with failures), and the latest check status (reboot pending, licence, Defender)", {
    id: z.number().describe("Server ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/servers/${id}/updates`);
    return { content: text(res) };
});

server.tool("lattice_get_server_capacity", "Get a server's raw capacity report (VMs, volumes, switches, golden images) and the computed summary (allocatable, managed, unmanaged, reserve)", {
    id: z.number().describe("Server ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/servers/${id}/capacity`);
    return { content: text(res) };
});

server.tool("lattice_list_server_vms", "List the VMs Hyper-V reports on a server, Lattice-managed (lattice_vm_id set, from the VM's Notes) and unmanaged alike, with state and size. hv_id is the key for lattice_get_vm_metrics", {
    id: z.number().describe("Server ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/servers/${id}/vms`);
    return { content: text(res) };
});

server.tool("lattice_get_vm_metrics", "Get per-VM metric history on a server (CPU, RAM, disk I/O, network): one VM by its Hyper-V id, or every VM when hv_id is omitted — the way to find a noisy neighbour", {
    id: z.number().describe("Server ID"),
    hv_id: z.string().optional().describe("Hyper-V VM id from lattice_list_server_vms; omit for all VMs"),
    range: z.enum(SERVER_RANGES).optional().describe("How far back (default 6h)"),
}, async ({ id, hv_id, range }) => {
    const res = await api("GET", `/admin/servers/${id}/vms/${encodeURIComponent(hv_id || "all")}/metrics`, { range });
    return { content: text(res) };
});

server.tool("lattice_get_capacity_forecast", "Get a server's capacity forecast: days until each volume is full (from the trend), RAM headroom, and how many workers of each size still fit", {
    id: z.number().describe("Server ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/servers/${id}/forecast`);
    return { content: text(res) };
});

server.tool("lattice_get_server_alerts", "Get the alert conditions that hold on a server now (each marked snoozed or not), its active snoozes and maintenance window. This is the server's event/alert view; history lives in Monitor (zone appleby)", {
    id: z.number().describe("Server ID"),
}, async ({ id }) => {
    const res = await api("GET", `/admin/servers/${id}/alerts`);
    return { content: text(res) };
});

server.tool("lattice_get_fleet_updates", "Get pending updates and reboot status across the fleet: every server (Windows Update) and every worker (apt): pending, security_pending, critical_pending, reboot status", {}, async () => {
    const res = await api("GET", "/admin/updates");
    return { content: text(res) };
});

server.tool("lattice_refresh_server", "Ask a server's agent to report one area now instead of on its schedule (needs editor). Read the result a few seconds later with the matching get tool. 409 when the server is not connected", {
    id: z.number().describe("Server ID"),
    what: z.enum(["inventory", "health", "updates", "capacity"]).describe("What to re-collect"),
}, async ({ id, what }) => {
    const res = await api("POST", `/admin/servers/${id}/refresh`, undefined, { what });
    return { content: text(res) };
});

// ─────────────────────────────────────────────────────────────────────────────
// VMs (APL-930 / APL-929): worker VMs on Lattice servers
// ─────────────────────────────────────────────────────────────────────────────
// Left out on purpose: quotas, the agent kill switch and host share (session
// admin only, the API answers 4031 to tokens), resize, start/stop/retry and
// maintenance. Those are human decisions made in lattice-web.

const ASK_FIRST = "Ask the user before calling and show them the plan; a yes in chat never raises the token's quota.";

// Agent refusals (error_code 4101-4112) carry data.code and the numbers to act
// on (remaining quota, retry_after, until, ...). Return them verbatim, flagged
// as an error, so the caller reports the API's words instead of guessing.
function vmResult(res) {
    if (res && res.success === false) return { isError: true, content: text(res) };
    return { content: text(res) };
}

server.tool("lattice_list_vm_presets", "List the VM size presets (S/M/L: vCPU, RAM MB, disk GB) lattice_plan_vm accepts", {}, async () => {
    return vmResult(await api("GET", "/admin/vms/presets"));
});

server.tool("lattice_list_vms", "List worker VMs Lattice manages: server, spec, status, worker, who created them. Destroyed VMs only with include_destroyed", {
    server_id: z.number().optional().describe("Only VMs on this server"),
    status: z.string().optional().describe("Comma-separated statuses, e.g. 'running,failed'"),
    include_destroyed: z.boolean().optional().describe("Include destroyed VMs"),
}, async ({ server_id, status, include_destroyed }) => {
    return vmResult(await api("GET", "/admin/vms", { server_id, status, include_destroyed: include_destroyed ? "true" : undefined }));
});

server.tool("lattice_get_vm", "Get one VM: status, provisioning steps, worker and the (redacted) console tail. Poll this after lattice_create_vm to follow provisioning", {
    id: z.number().describe("VM ID"),
}, async ({ id }) => {
    return vmResult(await api("GET", `/admin/vms/${id}`));
});

server.tool("lattice_plan_vm", `Plan a worker VM without creating anything: placement, fit (fits / fits with overcommit / doesn't fit), alternatives, and a plan_id that expires. Needs editor (tokens: the vms:plan scope). ${ASK_FIRST} Refusals come back verbatim with error_code 4101-4112 and data.code (scope_missing, quota_exceeded, provisioning_disabled, circuit_open, host_limit, image_not_allowed, image_not_found with data.available_images) plus their data`, {
    image: z.string().describe("Golden image name on the host, e.g. 'ubuntu-2404'"),
    server_id: z.union([z.number(), z.literal("auto")]).optional().describe("Server ID, or 'auto' (default) to let Lattice place it"),
    preset: z.string().optional().describe("Preset name (lattice_list_vm_presets); explicit vcpu/ram_mb/disk_gb override it"),
    vcpu: z.number().int().optional().describe("vCPUs"),
    ram_mb: z.number().int().optional().describe("RAM in MB"),
    disk_gb: z.number().int().optional().describe("Disk in GB"),
    name: z.string().optional().describe("VM name (default generated)"),
}, async (args) => {
    return vmResult(await api("POST", "/admin/vms/plan", null, body({ ...args, server_id: args.server_id ?? "auto" })));
});

server.tool("lattice_create_vm", `Create the worker VM a plan described. Needs admin (tokens: the vms:create scope). ${ASK_FIRST} Idempotent on plan_id. Refusals come back verbatim with their data: quota_exceeded (data.remaining), rate_limited (data.retry_after s), circuit_open (data.until), provisioning_disabled, spec_drift, plan_expired (plan again), ref_required, host_limit`, {
    plan_id: z.string().describe("plan_id from lattice_plan_vm"),
    reason: z.string().min(1).describe("Why this VM is needed (audit log)"),
    ref: z.string().min(1).describe("What it is for: a task, ticket or PR reference (audit log)"),
}, async ({ plan_id, reason, ref }) => {
    return vmResult(await api("POST", "/admin/vms", null, { plan_id, reason, ref }));
});

server.tool("lattice_destroy_vm", `Destroy a worker VM and its disk. Irreversible. Needs admin (tokens: vms:create or vms:destroy:own, and only VMs that token created: not_owner otherwise). ${ASK_FIRST} Refused with 409 and data.stacks while its worker still runs stacks`, {
    id: z.number().describe("VM ID"),
    reason: z.string().min(1).max(512).describe("Why it is being destroyed (1-512 characters). Sent as ?reason= and recorded by lattice-api; tokens must give one"),
}, async ({ id, reason }) => {
    const res = await api("DELETE", `/admin/vms/${id}?reason=${encodeURIComponent(reason)}`);
    return vmResult(res);
});

// ─────────────────────────────────────────────────────────────────────────────
// Users & instance configuration
// ─────────────────────────────────────────────────────────────────────────────

server.tool("lattice_list_users", "List Lattice users with roles and status", {}, async () => {
    const res = await api("GET", "/admin/users");
    return { content: text(res) };
});

server.tool("lattice_create_user", "Create a local Lattice user", {
    email: z.string().describe("Email address"),
    password: z.string().describe("Initial password"),
    role: z.string().describe("Role, e.g. 'admin', 'editor', 'viewer'"),
    name: z.string().optional().describe("Display name"),
}, async (args) => {
    const res = await api("POST", "/admin/users", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_update_user", "Update a user's name, role or active flag. Setting active=false blocks their access immediately", {
    id: z.number().describe("User ID"),
    name: z.string().optional(),
    role: z.string().optional(),
    active: z.boolean().optional(),
}, async ({ id, ...fields }) => {
    const res = await api("PUT", `/admin/users/${id}`, null, body(fields));
    return { content: text(res) };
});

server.tool("lattice_delete_user", "Delete a Lattice user. Destructive", {
    id: z.number().describe("User ID"),
}, async ({ id }) => {
    const res = await api("DELETE", `/admin/users/${id}`);
    return { content: text(res) };
});

server.tool("lattice_get_sso_config", "Get the Forta SSO configuration", {}, async () => {
    const res = await api("GET", "/admin/sso-config");
    return { content: text(res) };
});

server.tool("lattice_update_sso_config", "Update the SSO configuration. Misconfiguring this can lock every SSO user out of Lattice — verify local admin access first", {
    enabled: z.boolean().optional(),
    client_id: z.string().optional(),
    client_secret: z.string().optional(),
    authorize_url: z.string().optional(),
    token_url: z.string().optional(),
    userinfo_url: z.string().optional(),
    redirect_url: z.string().optional(),
    logout_url: z.string().optional(),
    scopes: z.string().optional(),
    user_identifier: z.string().optional().describe("Claim used to identify the user, e.g. 'email' or 'sub'"),
    button_label: z.string().optional(),
    auto_provision: z.boolean().optional().describe("Create a local user on first SSO login"),
    post_login_url: z.string().optional(),
}, async (args) => {
    const res = await api("PUT", "/admin/sso-config", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_get_smtp_config", "Get the SMTP configuration used for alert emails", {}, async () => {
    const res = await api("GET", "/admin/smtp-config");
    return { content: text(res) };
});

server.tool("lattice_update_smtp_config", "Update the SMTP configuration", {
    enabled: z.boolean().optional(),
    host: z.string().optional(),
    port: z.string().optional().describe("Port as a string, matching the API"),
    username: z.string().optional(),
    password: z.string().optional(),
    from_email: z.string().optional(),
    from_name: z.string().optional(),
    recipients: z.string().optional().describe("Comma-separated recipient list"),
}, async (args) => {
    const res = await api("PUT", "/admin/smtp-config", null, body(args));
    return { content: text(res) };
});

server.tool("lattice_test_smtp", "Send a test email using the saved SMTP configuration", {}, async () => {
    const res = await api("POST", "/admin/smtp-config/test");
    return { content: text(res) };
});

server.tool("lattice_get_notification_prefs", "Get per-event notification preferences", {}, async () => {
    const res = await api("GET", "/admin/notification-prefs");
    return { content: text(res) };
});

server.tool("lattice_update_notification_prefs", "Update notification preferences. Merges into existing prefs; unknown event types are ignored rather than rejected, so verify with lattice_get_notification_prefs afterwards", {
    preferences: z.record(z.any()).describe("Object keyed by event type, e.g. {\"container.status\":{\"email\":true}}"),
}, async ({ preferences }) => {
    const res = await api("PUT", "/admin/notification-prefs", null, preferences);
    return { content: text(res) };
});

// --- Start ---

const transport = new StdioServerTransport();
await server.connect(transport);
