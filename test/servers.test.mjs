// Behaviour tests for the Servers tools (APL-926): each tool hits the route
// and query the lattice-api handler reads, against an in-process mock.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let server, client;
const calls = [];

before(async () => {
    server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            calls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: true, message: "OK", data: { ok: true } }));
        });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    client = new Client({ name: "servers-test", version: "0.0.0" });
    await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["index.js"],
        env: { PATH: process.env.PATH ?? "", LATTICE_API_URL: `http://127.0.0.1:${server.address().port}`, LATTICE_API_TOKEN: "test-token" },
        stderr: "ignore",
    }));
});

after(async () => {
    await client?.close();
    await new Promise((r) => server?.close(r));
});

const cases = [
    ["lattice_list_servers", {}, "GET", "/admin/servers"],
    ["lattice_get_server", { id: 3 }, "GET", "/admin/servers/3"],
    ["lattice_get_server_inventory", { id: 3 }, "GET", "/admin/servers/3/inventory"],
    ["lattice_get_server_health", { id: 3 }, "GET", "/admin/servers/3/health"],
    ["lattice_get_server_metrics", { id: 3, range: "7d" }, "GET", "/admin/servers/3/metrics?range=7d"],
    ["lattice_get_server_metrics", { id: 3 }, "GET", "/admin/servers/3/metrics"],
    ["lattice_get_server_updates", { id: 3 }, "GET", "/admin/servers/3/updates"],
    ["lattice_get_server_capacity", { id: 3 }, "GET", "/admin/servers/3/capacity"],
    ["lattice_list_server_vms", { id: 3 }, "GET", "/admin/servers/3/vms"],
    ["lattice_get_vm_metrics", { id: 3 }, "GET", "/admin/servers/3/vms/all/metrics"],
    ["lattice_get_vm_metrics", { id: 3, hv_id: "6f1c-ab", range: "24h" }, "GET", "/admin/servers/3/vms/6f1c-ab/metrics?range=24h"],
    ["lattice_get_capacity_forecast", { id: 3 }, "GET", "/admin/servers/3/forecast"],
    ["lattice_get_server_alerts", { id: 3 }, "GET", "/admin/servers/3/alerts"],
    ["lattice_get_fleet_updates", {}, "GET", "/admin/updates"],
    ["lattice_refresh_server", { id: 3, what: "health" }, "POST", "/admin/servers/3/refresh", { what: "health" }],
];

test("servers tools call the handlers' routes", async () => {
    for (const [name, args, method, url, body] of cases) {
        calls.length = 0;
        const r = await client.callTool({ name, arguments: args });
        assert.ok(!r.isError, `${name} errored: ${JSON.stringify(r.content)}`);
        assert.equal(calls.length, 1, name);
        assert.equal(calls[0].method, method, name);
        assert.equal(calls[0].url, url, name);
        assert.deepEqual(calls[0].body, body, name);
    }
});

test("range and refresh target are enums", async () => {
    calls.length = 0;
    for (const [name, args] of [["lattice_get_server_metrics", { id: 3, range: "90d" }], ["lattice_refresh_server", { id: 3, what: "everything" }]]) {
        const r = await client.callTool({ name, arguments: args });
        assert.ok(r.isError, `${name} accepted ${JSON.stringify(args)}`);
    }
    assert.equal(calls.length, 0);
});

test("no session-only server writes are exposed", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const banned of ["lattice_create_host_join_token", "lattice_update_server", "lattice_delete_server", "lattice_set_server_maintenance", "lattice_create_server_snooze"]) {
        assert.ok(!names.includes(banned), banned);
    }
});
