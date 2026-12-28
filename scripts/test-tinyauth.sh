#!/usr/bin/env bash
# Exercise generated TinyAuth config with Nginx and synthetic services on a private Docker network.
set -euo pipefail

scripts_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$scripts_dir/.." && pwd)
fixture_py="$repo_root/test/fixtures/tinyauth-docker.py"
sandbox_dir=$(mktemp -d)
sandbox_name="npm-ssl-tinyauth-${sandbox_dir##*.}-$$"
auth_name="$sandbox_name-auth"
backend_name="$sandbox_name-backend"
proxy_name="$sandbox_name-proxy"

cleanup() {
  result=$?
  trap - EXIT
  if [[ $result != 0 ]]; then
    docker logs --tail 20 "$proxy_name" 2>/dev/null || true
    docker logs --tail 10 "$auth_name" 2>/dev/null || true
  fi
  docker container rm -f "$proxy_name" "$backend_name" "$auth_name" >/dev/null 2>&1 || true
  docker network rm "$sandbox_name" >/dev/null 2>&1 || true
  for fixture_item in proxy.key proxy.crt nginx.conf harness.py; do
    if [[ -f "$sandbox_dir/$fixture_item" ]]; then
      unlink "$sandbox_dir/$fixture_item"
    fi
  done
  rmdir "$sandbox_dir"
  exit "$result"
}
trap cleanup EXIT

# This image contains Nginx, OpenSSL and Python for the HTTPS client and mock servers.
fixture_image=${TINYAUTH_FIXTURE_IMAGE:-}
if [[ -z "$fixture_image" ]]; then
  fixture_image=$(docker build --quiet -f - "$sandbox_dir" <<'DOCKER'
FROM python:3.11-slim-bookworm
RUN apt-get update \
    && apt-get install -y --no-install-recommends nginx openssl \
    && apt-get clean
DOCKER
)
fi
cp -- "$fixture_py" "$sandbox_dir/harness.py"
docker run --rm --network none -v "$sandbox_dir:/fixture" "$fixture_image" \
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=proxy \
    -addext subjectAltName=DNS:proxy -keyout /fixture/proxy.key -out /fixture/proxy.crt \
  >/dev/null 2>&1
docker network create --internal "$sandbox_name" >/dev/null
docker run -d --name "$auth_name" --network "$sandbox_name" --network-alias tinyauth \
  -v "$sandbox_dir:/fixture:ro" "$fixture_image" python /fixture/harness.py serve 3000 >/dev/null
docker run -d --name "$backend_name" --network "$sandbox_name" --network-alias dashboard \
  -v "$sandbox_dir:/fixture:ro" "$fixture_image" python /fixture/harness.py serve 8080 >/dev/null
allow_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$backend_name")

render() {
  node - "$repo_root" "$allow_ip" "$1" > "$sandbox_dir/nginx.conf" <<'NODE'
const [root, allowIp, profile] = process.argv.slice(2);
const { plan } = require(require("node:path").resolve(root, "lib/tinyauth"));
const host = {
  id: 1, enabled: true, domain_names: ["app.example.test"], forward_scheme: "http",
  forward_host: "dashboard", forward_port: 8080, ssl_forced: true, certificate_id: 1,
  access_list_id: 1, allow_websocket_upgrade: true, advanced_config: "error_page 403 /denied.html;", locations: [],
};
const settings = {
  profile, portal: "https://auth.example.test", upstream: "tinyauth:3000", group: "ops",
  ...(profile === "identity" ? { appCookie: "app_session" } : {}),
};
const generated = plan(host, settings);
const location = generated.locations[0];
// Reproduce the relevant NPM v2.17.1 proxy_host.conf and _location.conf directives.
process.stdout.write(`
worker_processes 1;
error_log /dev/stderr warn;
pid /tmp/npm-tinyauth-test.pid;
events {}
http {
  resolver 127.0.0.11 valid=1s ipv6=off;
  resolver_timeout 2s;
  server {
    listen 8443 ssl;
    server_name app.example.test;
    ssl_certificate /fixture/proxy.crt;
    ssl_certificate_key /fixture/proxy.key;
    set $forward_scheme http;
    set $server "dashboard";
    set $port 8080;
    proxy_read_timeout 6s;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $http_connection;
    proxy_http_version 1.1;

    ${generated.advanced_config}

    location ${location.path} {
      ${location.advanced_config}
      proxy_set_header Host ${host.forward_host};
      proxy_set_header X-Forwarded-Scheme $scheme;
      proxy_set_header X-Forwarded-Proto $scheme;
      proxy_set_header X-Forwarded-For $remote_addr;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_pass ${location.forward_scheme}://${location.forward_host}:${location.forward_port}${location.forward_path};
      allow ${allowIp};
      deny all;
      satisfy all;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection $http_connection;
      proxy_http_version 1.1;
    }
  }
}
`);
NODE
}

probe() {
  docker exec "$1" python /fixture/harness.py "$2"
}

render dashboard
docker run --rm --network "$sandbox_name" -v "$sandbox_dir:/fixture:ro" "$fixture_image" \
  nginx -t -c /fixture/nginx.conf
docker run -d --name "$proxy_name" --network "$sandbox_name" --network-alias proxy \
  -v "$sandbox_dir:/fixture:ro" "$fixture_image" nginx -c /fixture/nginx.conf -g 'daemon off;' >/dev/null
probe "$backend_name" dashboard
probe "$auth_name" denied

render identity
docker exec "$proxy_name" nginx -t -c /fixture/nginx.conf
docker restart --time 2 "$proxy_name" >/dev/null
probe "$backend_name" identity
docker stop --time 2 "$auth_name" >/dev/null
probe "$backend_name" offline
