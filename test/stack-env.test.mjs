// Behaviour tests for lattice_set_stack_env_var / lattice_unset_stack_env_var
// (APL-668). index.js cannot be imported (its top-level await connects stdio),
// so it is spawned as a real MCP server over stdio and pointed at an in-process
// mock of lattice-api's GET/PUT /admin/stacks/{id}. Test values are assembled at
// runtime so no literal looks like a real credential.

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SECRET = "sk-" + "proj-" + "z".repeat(40);
const DB_URL = "postgres://app:" + "hunter" + "2@db.example:5432/app";

// Stored stack 7. Mixed types on purpose: the API keeps env values as `any`.
const initialStack = () => ({
    id: 7,
    name: "demo",
    env_vars: JSON.stringify({
        PORT: "8080",
        OPENAI_KEY: SECRET,
        DATABASE_URL: DB_URL,
        REPLICAS: 3,
        DEBUG: false,
        NOTHING: null,
        NESTED: { a: [1, "two"] },
        EMPTY: "",
    }),
    secret_env_keys: JSON.stringify(["OPENAI_KEY"]),
});

let stack;
let puts;
let server;
let client;

before(async () => {
    server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            const send = (status, obj) => {
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(JSON.stringify(obj));
            };
            if (req.headers.authorization !== "Bearer test-token") return send(401, { success: false, error_message: "unauthorized" });
            const m = req.url.match(/^\/admin\/stacks\/(\d+)$/);
            if (!m) return send(404, { success: false, error_message: "not found" });
            if (Number(m[1]) !== stack.id) return send(404, { success: false, error_message: "not found", error_code: 404 });
            if (req.method === "GET") return send(200, { success: true, message: "stack retrieved", data: stack });
            if (req.method === "PUT") {
                const body = JSON.parse(raw);
                puts.push(body);
                if (body.env_vars !== undefined) stack.env_vars = body.env_vars;
                if (body.secret_env_keys !== undefined) stack.secret_env_keys = body.secret_env_keys || null;
                return send(200, { success: true, message: "stack updated", data: stack });
            }
            return send(405, { success: false, error_message: "method not allowed" });
        });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();

    client = new Client({ name: "stack-env-test", version: "0.0.0" });
    await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["index.js"],
        env: { PATH: process.env.PATH ?? "", LATTICE_API_URL: `http://127.0.0.1:${port}`, LATTICE_API_TOKEN: "test-token" },
        stderr: "ignore",
    }));
});

after(async () => {
    await client?.close();
    await new Promise((r) => server?.close(r));
});

beforeEach(() => {
    stack = initialStack();
    puts = [];
});

async function call(name, args) {
    const res = await client.callTool({ name, arguments: args });
    const body = res.content?.[0]?.text ?? "";
    let json = null;
    try { json = JSON.parse(body); } catch { /* refusal text */ }
    return { isError: res.isError === true, body, json };
}

const storedEnv = () => JSON.parse(stack.env_vars);
const storedSecrets = () => (stack.secret_env_keys ? JSON.parse(stack.secret_env_keys) : []);

// Every key except `changed` must hold exactly what it held before, type included.
function assertOthersPreserved(changed) {
    const before = JSON.parse(initialStack().env_vars);
    const now = storedEnv();
    for (const [k, v] of Object.entries(before)) {
        if (k === changed) continue;
        assert.ok(Object.hasOwn(now, k), `${k} was dropped`);
        assert.deepStrictEqual(now[k], v, `${k} changed`);
    }
}

// No tool response may carry a stored value, masked or not.
function assertNoValues(body) {
    for (const needle of [SECRET, SECRET.slice(0, 2) + "**********", "hunter", "8080", "**********"]) {
        assert.ok(!body.includes(needle), `response echoed a value (${needle.slice(0, 4)}…): ${body}`);
    }
}

test("both tools are registered", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("lattice_set_stack_env_var"));
    assert.ok(names.includes("lattice_unset_stack_env_var"));
    for (const t of tools.filter((t) => /stack_env_var$/.test(t.name))) {
        assert.match(t.description, /lattice_deploy_stack/, `${t.name} must say it applies on the next deploy`);
    }
});

test("set adds a new key and keeps every other key byte-for-byte", async () => {
    const r = await call("lattice_set_stack_env_var", { id: 7, key: "LOG_LEVEL", value: "debug" });
    assert.equal(r.isError, false, r.body);
    assert.equal(r.json.action, "added");
    assert.equal(r.json.existed, false);
    assert.equal(r.json.is_secret, false);
    assert.equal(puts.length, 1);
    assert.equal(storedEnv().LOG_LEVEL, "debug");
    assertOthersPreserved("LOG_LEVEL");
    // Secret set unchanged, so secret_env_keys is not sent at all.
    assert.equal(Object.hasOwn(puts[0], "secret_env_keys"), false);
    // The real secret went back unmasked (not "sk**********").
    assert.equal(storedEnv().OPENAI_KEY, SECRET);
    assertNoValues(r.body);
});

test("set overwrites an existing key in place", async () => {
    const r = await call("lattice_set_stack_env_var", { id: 7, key: "PORT", value: "9090" });
    assert.equal(r.isError, false, r.body);
    assert.equal(r.json.action, "overwritten");
    assert.equal(r.json.existed, true);
    assert.equal(storedEnv().PORT, "9090");
    assert.equal(Object.keys(storedEnv())[0], "PORT", "an existing key keeps its position");
    assertOthersPreserved("PORT");
    assertNoValues(r.body);
});

test("set keeps an existing secret flag when is_secret is omitted", async () => {
    const r = await call("lattice_set_stack_env_var", { id: 7, key: "OPENAI_KEY", value: "rotated-" + "x".repeat(8) });
    assert.equal(r.isError, false, r.body);
    assert.equal(r.json.was_secret, true);
    assert.equal(r.json.is_secret, true);
    assert.deepEqual(storedSecrets(), ["OPENAI_KEY"]);
    assertOthersPreserved("OPENAI_KEY");
});

test("set with is_secret marks and unmarks the flag", async () => {
    const marked = await call("lattice_set_stack_env_var", { id: 7, key: "DATABASE_URL", value: DB_URL, is_secret: true });
    assert.equal(marked.isError, false, marked.body);
    assert.equal(marked.json.is_secret, true);
    assert.equal(puts[0].secret_env_keys, JSON.stringify(["DATABASE_URL", "OPENAI_KEY"]));
    assertOthersPreserved("DATABASE_URL");
    assertNoValues(marked.body);

    const unmarked = await call("lattice_set_stack_env_var", { id: 7, key: "OPENAI_KEY", value: SECRET, is_secret: false });
    assert.equal(unmarked.isError, false, unmarked.body);
    assert.equal(unmarked.json.was_secret, true);
    assert.equal(unmarked.json.is_secret, false);
    assert.deepEqual(storedSecrets(), ["DATABASE_URL"]);
});

test("unmarking the last secret clears secret_env_keys", async () => {
    const r = await call("lattice_set_stack_env_var", { id: 7, key: "OPENAI_KEY", value: SECRET, is_secret: false });
    assert.equal(r.isError, false, r.body);
    assert.equal(puts[0].secret_env_keys, "");
});

test("unset removes the key and its secret flag, keeping the rest", async () => {
    const r = await call("lattice_unset_stack_env_var", { id: 7, key: "OPENAI_KEY" });
    assert.equal(r.isError, false, r.body);
    assert.equal(r.json.action, "removed");
    assert.equal(r.json.existed, true);
    assert.equal(r.json.was_secret, true);
    assert.equal(Object.hasOwn(storedEnv(), "OPENAI_KEY"), false);
    assert.deepEqual(storedSecrets(), []);
    assertOthersPreserved("OPENAI_KEY");
    assertNoValues(r.body);
});

test("unset of a missing key writes nothing", async () => {
    const r = await call("lattice_unset_stack_env_var", { id: 7, key: "NOT_THERE" });
    assert.equal(r.isError, false, r.body);
    assert.equal(r.json.existed, false);
    assert.equal(puts.length, 0);
});

test("a value carrying either mask is refused before any write", async () => {
    for (const value of [SECRET.slice(0, 2) + "**********", "***"]) {
        const r = await call("lattice_set_stack_env_var", { id: 7, key: "OPENAI_KEY", value });
        assert.equal(r.isError, true, `${value} was accepted`);
        assert.match(r.body, /Refused/);
    }
    assert.equal(puts.length, 0);
    assert.equal(storedEnv().OPENAI_KEY, SECRET);
});

test("an invalid key name is refused", async () => {
    for (const key of ["1ABC", "BAD-NAME", "A B", "", "X=Y"]) {
        const set = await call("lattice_set_stack_env_var", { id: 7, key, value: "v" });
        assert.equal(set.isError, true, `set accepted ${JSON.stringify(key)}`);
        const unset = await call("lattice_unset_stack_env_var", { id: 7, key });
        assert.equal(unset.isError, true, `unset accepted ${JSON.stringify(key)}`);
    }
    assert.equal(puts.length, 0);
});

test("env_vars that is not a JSON object is refused, not rewritten", async () => {
    for (const bad of ["not json", "[1,2]", "null"]) {
        stack.env_vars = bad;
        const r = await call("lattice_set_stack_env_var", { id: 7, key: "PORT", value: "1" });
        assert.equal(r.isError, true, `accepted env_vars ${bad}`);
        assert.ok(!r.body.includes("not json"), "echoed the stored blob");
    }
    assert.equal(puts.length, 0);
});

test("an integer that cannot round-trip is refused", async () => {
    stack.env_vars = '{"BIG":12345678901234567890,"PORT":"8080"}';
    const r = await call("lattice_set_stack_env_var", { id: 7, key: "PORT", value: "1" });
    assert.equal(r.isError, true);
    assert.equal(puts.length, 0);
});

test("a stack with no env_vars yet gets its first key", async () => {
    stack.env_vars = null;
    stack.secret_env_keys = null;
    const r = await call("lattice_set_stack_env_var", { id: 7, key: "PORT", value: "8080", is_secret: false });
    assert.equal(r.isError, false, r.body);
    assert.deepEqual(storedEnv(), { PORT: "8080" });
    assert.equal(Object.hasOwn(puts[0], "secret_env_keys"), false);
});

test("an unknown stack surfaces the API error", async () => {
    const r = await call("lattice_set_stack_env_var", { id: 999, key: "PORT", value: "1" });
    assert.equal(r.isError, true);
    assert.match(r.body, /not found/);
    assert.equal(puts.length, 0);
});
