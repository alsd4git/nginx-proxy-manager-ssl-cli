const { open, readFile } = require("node:fs/promises");
const { isDeepStrictEqual: same } = require("node:util");
const { plan, inspect } = require("./tinyauth");

function requireState(ok, message) {
  if (!ok) throw new Error(message);
}

async function backup(file, data) {
  requireState(file && process.platform !== "win32", "Apply requires --backup on a POSIX filesystem.");
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.chmod(0o600);
    requireState(((await handle.stat()).mode & 0o777) === 0o600, "Cannot secure backup.");
    await handle.writeFile(JSON.stringify(data) + "\n");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function policy(host) {
  return inspect(host).policy ?? null;
}

async function rollback(file, host, origin) {
  let saved;
  try {
    saved = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error("Cannot read rollback file.");
  }
  requireState(saved?.version === 1 && saved.origin === origin && saved.host?.id === host.id &&
    same(saved.host.domain_names, host.domain_names) && same(saved.applied, policy(host)),
    "Backup does not match this host and current policy.");
  return policy(saved.host) ?? { remove: true };
}

async function changePolicy(options, api) {
  const { hostId, apply, remove, restore, dryRun } = options;
  requireState(/^[1-9]\d*$/.test(hostId) && Number.isSafeInteger(Number(hostId)), "Invalid host ID.");
  requireState(!(apply && dryRun), "Choose either --apply or --dry-run.");
  requireState(!(remove && restore) && !((remove || restore) &&
    ["portal", "group", "upstream", "appCookie", "profile"].some(k => options[k] !== undefined)),
    "Remove and restore cannot be combined with policy settings.");
  const id = Number(hostId);
  const host = await api.getHost(id);
  requireState(host?.id === id && Number.isSafeInteger(host.access_list_id), "Invalid host response.");
  const settings = restore ? await rollback(restore, host, options.host) : options;
  const desired = plan(host, settings);
  const acl = await api.getAcl(host.access_list_id);
  requireState(acl?.id === host.access_list_id && Array.isArray(acl.clients) &&
    acl.clients.some(rule => rule.directive === "allow" && rule.address !== "all") &&
    !acl.clients.some(rule => rule.directive === "allow" && ["all", "0.0.0.0/0", "::/0"].includes(rule.address)) &&
    Array.isArray(acl.items) && !acl.items.length, "A restrictive, network-only ACL is required.");
  const current = policy(host);
  const next = policy({ ...host, ...desired });
  const changes = [];
  if ((host.advanced_config ?? "") !== desired.advanced_config) changes.push("advanced_config (redacted)");
  if (!same(current, next) && (!current || !next)) changes.push("locations /");
  const action = !changes.length ? "none" : !next ? "remove" : current ? "replace" : "protect";
  const result = { hostId: id, action, changes, applied: false };
  if (!changes.length || !apply) {
    requireState(restore || host.meta?.nginx_online === true, "NPM does not report this host online.");
    return result;
  }
  requireState(restore || host.meta?.nginx_online === true, "Host offline. Inspect NPM or use targeted restore.");
  const payload = api.buildUpdatePayload(host, { advanced_config: desired.advanced_config });
  // buildUpdatePayload always reconstructs locations from the original host.
  payload.locations = desired.locations.map(api.sanitizeLocation);
  await backup(options.backup, { version: 1, origin: options.host, host, applied: next });
  requireState(same(acl, await api.getAcl(host.access_list_id)) && same(host, await api.getHost(id)),
    "Host or ACL changed during planning. No PUT sent.");
  await api.put(id, payload);
  const saved = await api.getHost(id);
  requireState(saved?.id === id && saved.meta?.nginx_online === true &&
    Object.keys(payload).every(k => k === "meta" || k === "locations" || same(saved[k], payload[k])) &&
    same(policy(saved), next), "NPM verification failed. Inspect the host and use the backup before retrying.");
  return { ...result, applied: true };
}

module.exports = { changePolicy };
