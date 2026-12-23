// Behaviour tests for the VM tools (APL-929/930): routes and bodies match
// lattice-api's handlers, X-Agent-Session is sent, and agent refusals come
// back verbatim (error_code + data) flagged as errors.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let server, client;
const calls = [];
let reply = null;

before(async () => {
    server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            calls.push({ method: req.method, url: req.url, session: req.headers["x-agent-session"], body: raw ? JSON.parse(raw) : undefined });
            const [status, payload] = reply ?? [200, { success: true, message: "OK", data: { ok: true } }];
            res.writeHead(status, { "Content-Type": "application/json" });
            res.end(JSON.stringify(payload));
        });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    client = new Client({ name: "vms-test", version: "0.0.0" });
    await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["index.js"],
        env: { PATH: process.env.PATH ?? "", LATTICE_API_URL: `http://127.0.0.1:${server.address().port}`, LATTICE_API_TOKEN: "test-token", RELAY_AGENT_ID: "umber-walrus" },
        stderr: "ignore",
    }));
});

after(async () => {
    await client?.close();
    await new Promise((r) => server?.close(r));
});

const cases = [
    ["lattice_list_vm_presets", {}, "GET", "/admin/vms/presets"],
    ["lattice_list_vms", {}, "GET", "/admin/vms"],
    ["lattice_list_vms", { server_id: 2, status: "running,failed", include_destroyed: true }, "GET", "/admin/vms?server_id=2&status=running%2Cfailed&include_destroyed=true"],
    ["lattice_get_vm", { id: 9 }, "GET", "/admin/vms/9"],
    ["lattice_plan_vm", { image: "ubuntu-2404", preset: "M" }, "POST", "/admin/vms/plan", { image: "ubuntu-2404", preset: "M", server_id: "auto" }],
    ["lattice_plan_vm", { image: "ubuntu-2404", server_id: 1, vcpu: 4, ram_mb: 8192, disk_gb: 60 }, "POST", "/admin/vms/plan", { image: "ubuntu-2404", server_id: 1, vcpu: 4, ram_mb: 8192, disk_gb: 60 }],
    ["lattice_create_vm", { plan_id: "p1", reason: "load test", ref: "APL-1" }, "POST", "/admin/vms", { plan_id: "p1", reason: "load test", ref: "APL-1" }],
    ["lattice_destroy_vm", { id: 9, reason: "done: APL-1 & cleanup/50%" }, "DELETE", "/admin/vms/9?reason=done%3A%20APL-1%20%26%20cleanup%2F50%25"],
];

test("vm tools call the handlers' routes with X-Agent-Session", async () => {
    reply = null;
    for (const [name, args, method, url, body] of cases) {
        calls.length = 0;
        const r = await client.callTool({ name, arguments: args });
        assert.ok(!r.isError, `${name} errored: ${JSON.stringify(r.content)}`);
        assert.equal(calls.length, 1, name);
        assert.equal(calls[0].method, method, name);
        assert.equal(calls[0].url, url, name);
        assert.equal(calls[0].session, "umber-walrus", name);
        assert.deepEqual(calls[0].body, body, name);
    }
});

test("create needs reason and ref", async () => {
    for (const args of [{ plan_id: "p1", ref: "APL-1" }, { plan_id: "p1", reason: "x" }, { plan_id: "p1", reason: "", ref: "APL-1" }]) {
        calls.length = 0;
        const r = await client.callTool({ name: "lattice_create_vm", arguments: args });
        assert.ok(r.isError, JSON.stringify(args));
        assert.equal(calls.length, 0);
    }
});

test("destroy needs a reason of at most 512 characters", async () => {
    for (const args of [{ id: 9 }, { id: 9, reason: "" }, { id: 9, reason: "x".repeat(513) }]) {
        calls.length = 0;
        const r = await client.callTool({ name: "lattice_destroy_vm", arguments: args });
        assert.ok(r.isError, JSON.stringify(args).slice(0, 60));
        assert.equal(calls.length, 0);
    }
    calls.length = 0;
    const r = await client.callTool({ name: "lattice_destroy_vm", arguments: { id: 9, reason: "y".repeat(512) } });
    assert.ok(!r.isError);
    assert.equal(calls[0].url, `/admin/vms/9?reason=${"y".repeat(512)}`);
});

test("agent refusals are returned verbatim with their data", async () => {
    const refusals = [
        [403, 4102, { code: "quota_exceeded", remaining: { vms: 0, vcpu: 2, ram_mb: 0, disk_gb: 10 }, exceeded: ["vms"] }],
        [429, 4104, { code: "rate_limited", retry_after: 1200 }],
        [503, 4105, { code: "circuit_open", until: "2026-12-22T18:00:00Z" }],
        [403, 4103, { code: "provisioning_disabled", scope: "global" }],
        [409, 4107, { code: "spec_drift" }],
        [410, 4108, { code: "plan_expired" }],
        [403, 4106, { code: "not_owner" }],
        [403, 4101, { code: "scope_missing", needed: "vms:create" }],
    ];
    for (const [status, code, data] of refusals) {
        const payload = { success: false, error: "denied", error_message: data.code, error_code: code, data };
        reply = [status, payload];
        const r = await client.callTool({ name: "lattice_create_vm", arguments: { plan_id: "p1", reason: "r", ref: "APL-1" } });
        assert.ok(r.isError, data.code);
        assert.deepEqual(JSON.parse(r.content[0].text), payload, data.code);
    }
    reply = null;
});
