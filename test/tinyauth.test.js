const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { plan } = require("../lib/tinyauth");

const base = {
  id: 1, enabled: true, domain_names: ["app.example.test"], forward_host: "dashboard",
  forward_port: 8080, forward_scheme: "http", certificate_id: 4, ssl_forced: true,
  trust_forwarded_proto: false, access_list_id: 2, allow_websocket_upgrade: true,
  hsts_enabled: true, http2_support: true, block_exploits: true, caching_enabled: false,
  advanced_config: "# independent\nproxy_read_timeout 90s;\nerror_page 502 /offline.html;",
  locations: [], meta: { nginx_online: true },
};
const settings = { portal: "https://auth.example.test", upstream: "tinyauth:3000", group: "ops", profile: "dashboard" };
const args = ["tinyauth", "--host-id", "1", "--portal", settings.portal, "--upstream", settings.upstream,
  "--group", "ops", "--profile", "dashboard"];

test("managed root and server block are idempotent and preserve independent edits", () => {
  const update = plan(base, settings);
  const managed = { ...base, ...update };
  assert.deepEqual(plan(managed, settings), update);
  assert.match(update.locations[0].advanced_config, /try_files/);
  assert.doesNotMatch(update.locations[0].advanced_config, /return|satisfy/);
  assert.match(update.advanced_config, /auth_request_set \$npm_ta_groups \$upstream_http_remote_groups/);
  assert.doesNotMatch(update.advanced_config, /http_remote_groups[^;]|satisfy any/);
  managed.advanced_config += "\nclient_max_body_size 10m;";
  assert.deepEqual(plan(managed, { remove: true }), {
    advanced_config: base.advanced_config + "\nclient_max_body_size 10m;", locations: [],
  });
});

test("reject injection, untrusted origins, bypasses and edited policy", () => {
  for (const bad of [{ group: "ops.*" }, { group: "ops,staff" }, { group: "x; deny all" },
    { group: "a\nb" }, { portal: "https://auth.example.test/a" }, { portal: "http://auth.example.test" },
    { upstream: "user@host:3000" }, { upstream: "auth:65536" }, { appCookie: "session" },
    { profile: "identity", appCookie: "tinyauth_session" }, { profile: "other" }]) {
    assert.throws(() => plan(base, { ...settings, ...bad }));
  }
  for (const bad of [{ ssl_forced: false }, { access_list_id: 0 }, { caching_enabled: true },
    { locations: [{ path: "/" }] }, { locations: [{ path: "/app" }] },
    { advanced_config: "location / { return 200; }" }, { advanced_config: "include bypass.conf;" },
    { advanced_config: "satisfy any;" }, { advanced_config: "rewrite / /b last;" }]) {
    assert.throws(() => plan({ ...base, ...bad }, settings));
  }
  const managed = { ...base, ...plan(base, settings) };
  assert.throws(() => plan({ ...managed, advanced_config: managed.advanced_config.replace("return 403", "return 200") }, settings));
  managed.locations[0].access_list_id = 9;
  assert.throws(() => plan(managed, { remove: true }));
});

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "npm-policy-"));
  const state = { host: structuredClone(base), puts: 0, reads: 0, requests: [] };
  const server = http.createServer(async (req, res) => {
    const route = req.method + " " + req.url;
    state.requests.push(route);
    let response;
    if (route === "POST /api/tokens") response = { token: "fixture-token" };
    else if (route === "GET /api/nginx/proxy-hosts") response = [state.host];
    else if (route === "GET /api/nginx/proxy-hosts/1") {
      if (++state.reads === 2 && state.race) state.host.modified_on = "newer";
      response = state.host;
    } else if (route === "GET /api/nginx/access-lists/2?expand=clients,items") {
      response = { id: 2, items: [], clients: [{ directive: "allow", address: state.public ? "all" : "192.0.2.0/24" }] };
    } else if (route === "PUT /api/nginx/proxy-hosts/1") {
      state.puts++;
      let input = "";
      for await (const chunk of req) input += chunk;
      Object.assign(state.host, JSON.parse(input));
      if (state.drop) state.host.locations = [];
      if (state.offline) state.host.meta.nginx_online = false;
      response = state.host;
    } else res.statusCode = 404;
    res.end(JSON.stringify(response ?? { message: "private-server-error" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const env = { ...process.env, NPM_HOST: "http://127.0.0.1:" + server.address().port,
    NPM_EMAIL: "admin@example.test", NPM_PASSWORD: "synthetic-password" };
  state.run = async (...flags) => {
    const { stdout } = await promisify(execFile)(process.execPath, [path.resolve(__dirname, "../bin/update.js"), ...flags],
      { env, cwd: dir, timeout: 15000 });
    assert.doesNotMatch(stdout, /example.test|fixture-token|synthetic-password|independent/);
    return JSON.parse(stdout);
  };
  state.file = name => path.join(dir, name);
  return state;
}

test("CLI defaults to redacted preview and audit is GET-only after login", async t => {
  const state = await fixture(t);
  const preview = await state.run(...args);
  assert.equal(preview.applied, false);
  assert.equal(preview.changes.length, 2);
  assert.equal(state.puts, 0);
  state.public = true;
  await assert.rejects(state.run(...args), /restrictive/);
  const file = state.file("inventory.json");
  await fs.writeFile(file, JSON.stringify({ version: 1, applications: [
    { href: "https://app.example.test", docker: { service: "dashboard", port: 8080 } },
  ] }));
  state.requests.length = 0;
  assert.equal((await state.run("audit", "--inventory", file)).counts.findings, 0);
  assert.deepEqual(state.requests, ["POST /api/tokens", "GET /api/nginx/proxy-hosts"]);
});

const posix = { skip: process.platform === "win32" };
test("CLI persists locations, protects backups, rechecks drift and restores only managed fields", posix, async t => {
  const state = await fixture(t);
  const backup = state.file("before.json");
  assert.equal((await state.run(...args, "--apply", "--backup", backup)).applied, true);
  assert.equal((await fs.stat(backup)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await fs.readFile(backup, "utf8")).host, base);
  assert.equal(state.host.locations[0].path, "/");
  assert.deepEqual((await state.run(...args, "--apply", "--backup", backup)).changes, []);
  assert.equal(state.puts, 1);
  state.host.advanced_config += "\n# independent edit";
  const remove = ["tinyauth", "--host-id", "1", "--remove", "--apply", "--backup"];
  await assert.rejects(state.run(...remove, backup), /EEXIST/);
  await state.run(...remove, state.file("managed.json"));
  assert.deepEqual(state.host, { ...base, advanced_config: base.advanced_config + "\n# independent edit" });
  await state.run("tinyauth", "--host-id", "1", "--restore", state.file("managed.json"),
    "--apply", "--backup", state.file("after.json"));
  assert.equal(state.host.locations.length, 1);
  assert.match(state.host.advanced_config, /independent edit/);
  await assert.rejects(state.run("tinyauth", "--host-id", "1", "--restore", state.file("managed.json")), /does not match/);
});

for (const mode of ["race", "offline", "drop"]) {
  test("CLI refuses " + mode, posix, async t => {
    const state = await fixture(t);
    state[mode] = true;
    await assert.rejects(state.run(...args, "--apply", "--backup", state.file("private.json")),
      /changed during planning|verification failed|Managed root changed/);
    assert.equal(state.puts, mode === "race" ? 0 : 1);
  });
}
