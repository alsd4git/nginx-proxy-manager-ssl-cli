const BEGIN = "# BEGIN npm-ssl-updater tinyauth v1 ";
const END = "# END npm-ssl-updater tinyauth v1";
const ROOT = `# npm-ssl-updater tinyauth v1
root /dev/null;
error_page 403 = @npm_ta_deny;
try_files /never @npm_ta_auth;`;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function domain(value) {
  return typeof value === "string" && value.length <= 253 &&
    value.split(".").length > 1 &&
    value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function validatePolicy({ portal, upstream, group, profile, appCookie }, name) {
  check(typeof portal === "string" && portal.startsWith("https://") &&
    domain(portal.slice(8)) && portal !== "https://" + name, "Expected a distinct HTTPS login origin.");
  const match = typeof upstream === "string" && /^([a-z][a-z0-9_-]{0,62}):([1-9][0-9]{0,4})$/.exec(upstream);
  check(match && Number(match[2]) <= 65535, "Expected a Docker service:port.");
  check(typeof group === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(group), "Invalid group.");
  check(["identity", "dashboard"].includes(profile), "Choose dashboard or identity.");
  check(appCookie === undefined || (profile === "identity" && typeof appCookie === "string" &&
    /^[a-z][a-z0-9_]{0,62}$/.test(appCookie) && !appCookie.includes("tinyauth")), "Invalid application cookie.");
  return { portal, upstream, group, profile, appCookie };
}

function render(host, settings) {
  const name = host.domain_names[0];
  const policy = validatePolicy(settings, name);
  const { portal, upstream, group, profile, appCookie } = policy;
  const forwarded = `proxy_set_header Host ${name};
  proxy_set_header X-Forwarded-Host ${name};
  proxy_set_header X-Forwarded-Proto https;
  proxy_set_header X-Forwarded-Scheme https;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Real-IP $remote_addr;`;
  const identity = profile === "identity" ? `
  proxy_set_header Remote-User $npm_ta_user;
  proxy_set_header Remote-Email $npm_ta_email;
  proxy_set_header Remote-Groups $npm_ta_groups;` : "";
  const websocket = host.allow_websocket_upgrade ? `
  proxy_set_header Upgrade $http_upgrade;
  set $npm_ta_connection close;
  if ($http_upgrade != "") { set $npm_ta_connection upgrade; }
  proxy_set_header Connection $npm_ta_connection;
  proxy_set_header Sec-WebSocket-Key $http_sec_websocket_key;
  proxy_set_header Sec-WebSocket-Version $http_sec_websocket_version;
  proxy_set_header Sec-WebSocket-Protocol $http_sec_websocket_protocol;
  proxy_set_header Sec-WebSocket-Extensions $http_sec_websocket_extensions;` : "";
  const cookie = appCookie ? `"${appCookie}=$cookie_${appCookie}"` : '""';
  return `${BEGIN}${JSON.stringify(policy)}
location = /_npm_tinyauth_check {
  internal;
  set $npm_ta_origin http://${upstream};
  proxy_pass $npm_ta_origin/api/auth/nginx;
  proxy_ignore_headers X-Accel-Redirect;
  proxy_pass_request_headers off;
  proxy_pass_request_body off;
  proxy_set_header Content-Length "";
  proxy_set_header Authorization "";
  proxy_set_header Cookie $http_cookie;
  proxy_set_header X-Forwarded-Uri $request_uri;
  proxy_set_header X-Forwarded-Method $request_method;
  ${forwarded}
  proxy_connect_timeout 5s;
  proxy_read_timeout 10s;
  proxy_cache off;
  proxy_next_upstream off;
}
location @npm_ta_auth {
  auth_request /_npm_tinyauth_check;
  auth_request_set $npm_ta_groups $upstream_http_remote_groups;
  auth_request_set $npm_ta_user $upstream_http_remote_user;
  auth_request_set $npm_ta_email $upstream_http_remote_email;
  error_page 401 = @npm_ta_login;
  error_page 403 = @npm_ta_deny;
  root /dev/null;
  try_files /never @npm_ta_backend;
}
location @npm_ta_login {
  return 302 ${portal}/login?redirect_uri=${encodeURIComponent("https://" + name + "/")};
}
location @npm_ta_deny {
  return 403;
}
location @npm_ta_backend {
  error_page 403 = @npm_ta_deny;
  if ($npm_ta_groups !~ "(^|,)[ ]*${group}[ ]*(,|$)") { return 403; }
  proxy_http_version 1.1;
  proxy_pass_request_headers off;
  proxy_set_header Authorization "";
  proxy_set_header Cookie ${cookie};
  proxy_set_header Accept $http_accept;
  proxy_set_header Accept-Encoding $http_accept_encoding;
  proxy_set_header Content-Type $http_content_type;
  proxy_set_header User-Agent $http_user_agent;
  proxy_set_header Origin $http_origin;
  proxy_set_header Referer $http_referer;
  ${forwarded}${identity}${websocket}
  proxy_ignore_headers X-Accel-Redirect;
  proxy_pass $forward_scheme://$server:$port$request_uri;
}
${END}`;
}

// Accept only independent server directives. Unknown syntax must be reviewed,
// never spliced into an authentication boundary.
function checkCustom(text) {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    check(/^(?:(?:proxy_(?:read|send|connect)_timeout|send_timeout)\s+\d+[smh]?|client_max_body_size\s+\d+[kKmMgG]?|proxy_(?:request_)?buffering\s+(?:on|off)|error_page\s+(?:[45]\d\d\s+)+\/[a-zA-Z0-9_.\/-]+);$/.test(line),
      "Unsupported server directive or conflicting location.");
  }
}

function rootLocation(host) {
  return { path: "/", forward_host: host.forward_host, forward_port: host.forward_port,
    forward_scheme: host.forward_scheme, forward_path: "", advanced_config: ROOT };
}

function inspect(host) {
  check(Array.isArray(host.domain_names) && host.domain_names.length === 1 &&
    domain(host.domain_names[0]), "A single explicit DNS name is required.");
  check(host.enabled && host.certificate_id > 0 && host.ssl_forced && host.access_list_id > 0 &&
    !host.caching_enabled && !host.trust_forwarded_proto, "Require enforced HTTPS, network ACL and no cache or trusted client scheme.");
  check(["http", "https"].includes(host.forward_scheme) &&
    typeof host.forward_host === "string" && /^[a-zA-Z0-9_.-]+$/.test(host.forward_host) &&
    Number.isInteger(host.forward_port) && host.forward_port > 0 && host.forward_port <= 65535,
    "Unsupported backend.");
  const text = host.advanced_config ?? "";
  const locations = host.locations ?? [];
  check(typeof text === "string" && Array.isArray(locations), "Invalid host configuration.");
  const index = text.indexOf(BEGIN);
  if (index < 0) {
    check(!locations.length && !text.includes("npm-ssl-updater tinyauth"), "Unmanaged locations or markers.");
    checkCustom(text);
    return { before: text, after: "", managed: false };
  }
  const end = text.indexOf(END, index);
  check(end > index && (!index || text[index - 1] === "\n") &&
    (!text[end + END.length] || text[end + END.length] === "\n"), "Invalid managed block.");
  const before = index ? text.slice(0, index - 1) : "";
  const after = text.slice(end + END.length);
  check(!(before + after).includes("npm-ssl-updater tinyauth"), "Multiple managed markers.");
  checkCustom(before + after);
  let policy;
  try {
    policy = JSON.parse(text.slice(index + BEGIN.length, text.indexOf("\n", index)));
  } catch {
    throw new Error("Invalid managed policy.");
  }
  check(policy && text.slice(index, end + END.length) === render(host, policy), "Managed block changed.");
  const expected = rootLocation(host);
  check(locations.length === 1 && !locations[0].access_list_id && Object.keys(expected).every(key =>
    (locations[0][key] ?? "") === expected[key]), "Managed root changed.");
  return { before, after, managed: true, policy };
}

function plan(host, settings) {
  const { before, after } = inspect(host);
  if (settings.remove) return { advanced_config: before + after, locations: [] };
  const block = render(host, settings);
  return {
    advanced_config: (before ? before + "\n" : "") + block + after,
    locations: [rootLocation(host)],
  };
}

module.exports = { plan, inspect };
