const { readFile } = require("node:fs/promises");
const { isIP } = require("node:net");

const EXCEPTION_KINDS = new Set(["alias", "mtls", "host-network", "shared", "private"]);
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SERVICE_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

function requireShape(value, allowedKeys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowedKeys.includes(key))) {
    throw new Error(`${label} has an invalid shape`);
  }
}

function normalizeName(value, pattern, label) {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a hostname`);
  }
  const normalized = value.toLowerCase().replace(/\.$/, "");
  if (normalized.length > 253 || !normalized.split(".").every((part) => pattern.test(part))) {
    throw new Error(`${label} must be a hostname`);
  }
  return normalized;
}

function readUrl(value, label) {
  let url;
  try {
    if (typeof value !== "string" || value !== value.trim() ||
        !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) {
      throw new Error();
    }
    url = new URL(value);
    if (url.username || url.password) {
      throw new Error();
    }
  } catch {
    throw new Error(`${label} must be an HTTP(S) URL without embedded credentials`);
  }
  if (url.port === "0") {
    throw new Error(`${label} must have a port between 1 and 65535`);
  }
  return {
    service: url.hostname.toLowerCase().replace(/\.$/, ""),
    port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
  };
}

function requirePort(port, label) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} must be an integer between 1 and 65535`);
  }
  return port;
}

function readExceptions(value, label) {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  const exceptions = new Map();
  for (const [index, exception] of value.entries()) {
    const item = `${label} entry ${index + 1}`;
    const kind = exception?.kind;
    requireShape(exception, kind === "alias" ? ["kind", "proxyName"] : ["kind"], item);
    if (!EXCEPTION_KINDS.has(kind) || exceptions.has(kind)) {
      throw new Error(`${item} has an unknown or duplicate exception kind`);
    }
    exceptions.set(kind, kind === "alias"
      ? normalizeName(exception.proxyName, DNS_LABEL, `${item} proxyName`)
      : true);
  }
  return exceptions;
}

function normalizeApplication(application, index) {
  const label = `Inventory application ${index + 1}`;
  requireShape(application, ["href", "docker", "widgetUrl", "exceptions"], label);
  const exceptions = readExceptions(application.exceptions === undefined ? [] : application.exceptions,
    `${label} exceptions`);
  const href = application.href === undefined ? undefined : readUrl(application.href, `${label} href`);
  if (!href && !exceptions.has("private")) {
    throw new Error(`${label} requires an href or a private exception`);
  }
  const alias = exceptions.get("alias");
  if (alias && (!href || alias === href.service || exceptions.has("private") || exceptions.has("mtls"))) {
    throw new Error(`${label} requires a distinct alias on a proxied application`);
  }

  requireShape(application.docker, ["service", "port"], `${label} docker`);
  const service = normalizeName(application.docker.service, SERVICE_LABEL, `${label} docker service`);
  const port = requirePort(application.docker.port, `${label} docker port`);
  const widget = application.widgetUrl === undefined
    ? undefined
    : readUrl(application.widgetUrl, `${label} widgetUrl`);
  return {
    row: index + 1,
    hostname: alias || href?.service,
    docker: { service, port },
    widget,
    exceptions,
  };
}

function normalizeProxyHost(host, index) {
  const label = `NPM proxy host ${index + 1}`;
  if (!Array.isArray(host?.domain_names) || host.domain_names.length === 0) {
    throw new Error(`${label} must include domain names`);
  }
  const names = new Set(host.domain_names.map((name) => {
    const wildcard = typeof name === "string" && name.startsWith("*.");
    const normalized = normalizeName(wildcard ? name.slice(2) : name, DNS_LABEL, `${label} domain`);
    return wildcard ? `*.${normalized}` : normalized;
  }));
  const upstream = host.forward_host;
  const ip = typeof upstream === "string" && upstream.replace(/^\[(.*)\]$/, "$1");
  const service = isIP(ip || "") === 6
    ? `[${ip.toLowerCase()}]`
    : normalizeName(upstream, SERVICE_LABEL, `${label} forward host`);
  const rawPort = host.forward_port;
  const port = requirePort(typeof rawPort === "string" && /^\d+$/.test(rawPort)
    ? Number(rawPort)
    : rawPort, `${label} forward port`);
  return { row: index + 1, names, upstream: { service, port } };
}

function lookupProxies(hostname, proxies, exactNames) {
  if (!hostname) {
    return [];
  }
  if (exactNames.has(hostname)) {
    return exactNames.get(hostname);
  }

  const wildcards = proxies.flatMap((proxy) => [...proxy.names]
    .filter((name) => name.startsWith("*.") && hostname.endsWith(name.slice(1)))
    .map((name) => ({ proxy, name })));
  const longestMatch = Math.max(0, ...wildcards.map(({ name }) => name.length));
  return [...new Set(wildcards.filter(({ name }) => name.length === longestMatch)
    .map(({ proxy }) => proxy))];
}

function endpointsDiffer(actual, expected, allowHostNetworking) {
  return actual.port !== expected.port ||
    (!allowHostNetworking && actual.service !== expected.service);
}

async function runAudit(hosts, inventoryPath) {
  let file;
  try {
    if (typeof inventoryPath !== "string" || inventoryPath.trim() === "") {
      throw new Error();
    }
    file = await readFile(inventoryPath, "utf8");
  } catch {
    throw new Error("Cannot read audit inventory");
  }
  let inventory;
  try {
    inventory = JSON.parse(file);
  } catch {
    throw new Error("Audit inventory must be valid JSON");
  }
  requireShape(inventory, ["version", "applications"], "Audit inventory");
  if (inventory.version !== 1 || !Array.isArray(inventory.applications)) {
    throw new Error("Audit inventory requires version 1 and an applications array");
  }
  if (!Array.isArray(hosts)) {
    throw new Error("Expected an array of NPM proxy hosts");
  }
  const applications = inventory.applications.map(normalizeApplication);
  const proxies = hosts.map(normalizeProxyHost);

  const exactNames = new Map();
  for (const proxy of proxies) {
    for (const name of proxy.names) {
      const existing = exactNames.get(name);
      if (existing) {
        existing.push(proxy);
      } else {
        exactNames.set(name, [proxy]);
      }
    }
  }

  const findings = [];
  const referenced = new Set();
  const byEndpoint = new Map();
  for (const { row, hostname, docker, widget, exceptions } of applications) {
    const matches = lookupProxies(hostname, proxies, exactNames);
    const privateRoute = exceptions.has("private") || exceptions.has("mtls");
    const allowHostNetworking = exceptions.has("host-network");
    if (matches.length === 0 && !privateRoute) {
      findings.push({ code: "missing_proxy", application: row });
    }
    if (matches.length > 1) {
      findings.push({ code: "ambiguous_proxy", application: row });
    }
    for (const proxy of matches) {
      referenced.add(proxy);
      if (matches.length === 1 && endpointsDiffer(proxy.upstream, docker, allowHostNetworking)) {
        findings.push({ code: "proxy_target_mismatch", application: row, proxyHost: proxy.row });
      }
    }
    if (widget && endpointsDiffer(widget, docker, allowHostNetworking)) {
      findings.push({ code: "widget_target_mismatch", application: row });
    }

    const endpoint = `${docker.service}:${docker.port}`;
    const existing = byEndpoint.get(endpoint);
    const entry = { row, shared: exceptions.has("shared") };
    if (existing) {
      existing.push(entry);
    } else {
      byEndpoint.set(endpoint, [entry]);
    }
  }

  for (const entries of byEndpoint.values()) {
    if (entries.length > 1) {
      for (const { row, shared } of entries) {
        if (!shared) {
          findings.push({ code: "undeclared_shared_target", application: row });
        }
      }
    }
  }
  for (const proxy of proxies) {
    if (!referenced.has(proxy)) {
      findings.push({ code: "unlisted_proxy", proxyHost: proxy.row });
    }
  }

  return {
    counts: {
      applications: applications.length,
      proxyHosts: proxies.length,
      proxyNames: exactNames.size,
      declaredExceptions: applications.reduce((sum, app) => sum + app.exceptions.size, 0),
      findings: findings.length,
    },
    findings,
  };
}

module.exports = { runAudit };
