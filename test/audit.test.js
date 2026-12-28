const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { runAudit } = require("../lib/audit");

function proxy(names, service, port) {
  return { domain_names: names, forward_host: service, forward_port: port };
}

function app(href, service, port, extras = {}) {
  return { href, docker: { service, port }, ...extras };
}

async function makeInventory(t, value) {
  const directory = await mkdtemp(join(tmpdir(), "npm-ssl-audit-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "inventory.json");
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}

test("matches public hrefs and direct Docker widgets without returning raw data", async (t) => {
  const path = await makeInventory(t, {
    version: 1,
    applications: [
      app("https://DASH.example.test./path?token=redact-this", "dashboard", 8080, {
        widgetUrl: "http://dashboard:8080/api?key=redact-this",
      }),
      app("https://tools.example.test", "tools", 443, { widgetUrl: "https://tools" }),
    ],
  });
  const result = await runAudit([
    proxy(["dash.example.test", "alias.example.test"], "DASHBOARD", "8080"),
    proxy(["tools.example.test"], "tools", 443),
  ], path);
  assert.deepEqual(result, {
    counts: { applications: 2, proxyHosts: 2, proxyNames: 3, declaredExceptions: 0, findings: 0 },
    findings: [],
  });
});

test("describes mismatches using only finding codes and row numbers", async (t) => {
  const path = await makeInventory(t, {
    version: 1,
    applications: [
      app("https://files.example.test", "files", 8000, {
        widgetUrl: "https://files.example.test/api?secret=redact-this",
      }),
      app("https://missing.example.test", "missing", 8001),
      app("https://ambiguous.example.test", "ambiguous", 8002),
    ],
  });
  const result = await runAudit([
    proxy(["files.example.test"], "unrelated", 9000),
    proxy(["ambiguous.example.test"], "ambiguous", 8002),
    proxy(["ambiguous.example.test"], "other", 8003),
    proxy(["unlisted.example.test"], "unlisted", 80),
  ], path);
  assert.deepEqual(result.findings, [
    { code: "proxy_target_mismatch", application: 1, proxyHost: 1 },
    { code: "widget_target_mismatch", application: 1 },
    { code: "missing_proxy", application: 2 },
    { code: "ambiguous_proxy", application: 3 },
    { code: "unlisted_proxy", proxyHost: 4 },
  ]);
  assert.equal(result.counts.findings, 5);
  assert.doesNotMatch(JSON.stringify(result), /redact-this|example\.test|9000|unrelated/i);
});

test("prefers exact NPM hosts and then the longest matching leading wildcard", async (t) => {
  const path = await makeInventory(t, {
    version: 1,
    applications: [
      app("https://files.example.test", "exact", 80),
      app("https://job.services.example.test", "specific", 80),
      app("https://login.example.test", "generic", 80),
      app("https://example.test", "apex", 80),
    ],
  });
  const result = await runAudit([
    proxy(["*.example.test"], "generic", 80),
    proxy(["*.services.example.test"], "specific", 80),
    proxy(["files.example.test"], "exact", 80),
  ], path);
  assert.deepEqual(result.findings, [{ code: "missing_proxy", application: 4 }]);
});

test("applies explicit alias, private, mTLS, host networking and shared endpoint exceptions", async (t) => {
  const path = await makeInventory(t, {
    version: 1,
    applications: [
      app("https://short.example.test", "dashboard", 80, {
        exceptions: [{ kind: "alias", proxyName: "canonical.example.test" }, { kind: "shared" }],
      }),
      app("https://monitor.example.test", "dashboard", 80, {
        exceptions: [{ kind: "shared" }],
      }),
      app(undefined, "local", 80, { exceptions: [{ kind: "private" }] }),
      app("https://cert.example.test", "external", 80, { exceptions: [{ kind: "mtls" }] }),
      app("https://host-network.example.test", "monitor", 8000, {
        widgetUrl: "http://host.docker.internal:8000",
        exceptions: [{ kind: "host-network" }],
      }),
    ],
  });
  const result = await runAudit([
    proxy(["canonical.example.test", "monitor.example.test"], "dashboard", 80),
    proxy(["host-network.example.test"], "[fd00::1]", 8000),
  ], path);
  assert.deepEqual(result.findings, []);
  assert.equal(result.counts.declaredExceptions, 6);
});

test("keeps checking declared routes and requires explicit exceptions for each shared app", async (t) => {
  const path = await makeInventory(t, {
    version: 1,
    applications: [
      app("https://cert.example.test", "dashboard", 8000, {
        exceptions: [{ kind: "mtls" }, { kind: "shared" }],
      }),
      app("https://host-network.example.test", "dashboard", 8000, {
        widgetUrl: "http://host.docker.internal:9000",
        exceptions: [{ kind: "host-network" }],
      }),
    ],
  });
  const result = await runAudit([
    proxy(["cert.example.test"], "unrelated", 8000),
    proxy(["host-network.example.test"], "host.docker.internal", 9000),
  ], path);
  assert.deepEqual(result.findings, [
    { code: "proxy_target_mismatch", application: 1, proxyHost: 1 },
    { code: "proxy_target_mismatch", application: 2, proxyHost: 2 },
    { code: "widget_target_mismatch", application: 2 },
    { code: "undeclared_shared_target", application: 2 },
  ]);
});

test("rejects malformed or unexpected inputs with redacted errors", async (t) => {
  const invalidCases = [
    ["{bad-redact-this", /valid JSON/],
    [{ version: 2, applications: [] }, /requires version 1/],
    [{ version: 1, applications: [app("https://redact-this@host", "host", 80)] }, /without embedded credentials/],
    [{ version: 1, applications: [app("https://example.test", "bad redact-this", 80)] }, /docker service must be a hostname/],
    [{ version: 1, applications: [app("https://example.test", "host", 0)] }, /docker port must be an integer/],
    [{ version: 1, applications: [app("https://example.test", "host", 80, { redactThis: "secret" })] }, /invalid shape/],
    [{ version: 1, applications: [app("https://example.test", "host", 80, { exceptions: [{ kind: "redact-this" }] })] }, /unknown or duplicate exception/],
    [{ version: 1, applications: [app("https://example.test", "host", 80, { exceptions: [{ kind: "alias", proxyName: "example.test" }] })] }, /requires a distinct alias/],
  ];

  for (const [value, pattern] of invalidCases) {
    const path = await makeInventory(t, value);
    await assert.rejects(runAudit([], path), (error) => {
      assert.match(error.message, pattern);
      assert.doesNotMatch(error.message, /redact-this|redactThis|secret/);
      return true;
    });
  }
  const path = await makeInventory(t, { version: 1, applications: [] });
  await assert.rejects(runAudit({}, path), /Expected an array/);
  await assert.rejects(runAudit([proxy(["example.test"], "redact-this test", 80)], path),
    { message: "NPM proxy host 1 forward host must be a hostname" });
  await assert.rejects(runAudit([], `${path}-missing`), { message: "Cannot read audit inventory" });
});
