# Protect one existing proxy host with TinyAuth

Use this command from a checkout containing the feature until a package with
these commands has been released. After `npm ci`, replace `npm-ssl-updater`
with `node bin/update.js`. Put the command before connection flags. Use the
normal NPM connection settings, preferably HTTPS, `NPM_EMAIL` and
`--password-stdin`. Treat NPM administrator credentials and backups as secrets.

## Before changing anything

- Use an enabled, online, single-name host with a certificate, forced HTTPS,
  a restrictive network-only NPM access list, no asset caching and no trust
  in client-supplied scheme headers. Check that the ACL actually matches your
  network. Basic Auth and multiple names are unsupported.
- Review global Nginx includes and trusted proxy settings yourself. The API
  cannot inspect them. A trusted ingress must overwrite client-supplied
  real IP headers before NPM evaluates its ACL. Check trusted Docker subnets
  and test from an untrusted source. Never expose the dashboard port outside the trusted
  Docker network. Direct widget access on that network bypasses the proxy.
- Use a separate HTTPS portal and a TinyAuth service on the private NPM
  network. Configure TinyAuth to trust the proxy, provide OAuth groups and
  issue a session cookie valid for the protected origin. NPM must have a
  Docker DNS resolver. Only a service name and TCP port are accepted, with
  plain HTTP between NPM and TinyAuth.
- The integration owns the only custom location, at `/`. It rejects existing
  locations, unrecognized markers, rewrites, includes and unreviewed server
  directives. Independent comments, simple timeout, buffering, body size
  and local error page directives can stay on separate lines. Review any
  rejections manually. Do not delete existing controls to force a match.

## Preview, apply and verify

```sh
npm-ssl-updater tinyauth --host-id 12 --portal https://auth.example.test \
  --upstream tinyauth:3000 --group ops --profile dashboard
```

The default is a redacted JSON preview. Review the selected numeric ID in
NPM. Add `--apply --backup "$HOME/secure/host12-before.json"` to the same
command to write. Use a new path in a private directory outside the
repository on a POSIX filesystem. The full original host is sensitive.
The file is created exclusively with mode 0600 and synced before PUT.
The CLI checks the ACL and host again immediately before writing, then
reads back the policy, settings and `meta.nginx_online`. NPM does not
provide an atomic compare-and-swap. Avoid concurrent editors. Repeat the
preview and expect `"changes":[]`. A timeout or failed readback leaves the
write outcome uncertain. Inspect NPM before taking further action.

The dashboard profile removes cookies, credentials and client identity
headers. For applications consuming trusted identity, use `--profile identity`.
It forwards only TinyAuth's Remote-User, Remote-Email and Remote-Groups
identity headers. Add `--app-cookie app_session` to forward one explicitly
selected application session cookie. Never select the TinyAuth cookie.
Applications needing multiple cookies, custom headers, bearer tokens or
other session protocols require a separately reviewed configuration.
Both profiles allow only selected HTTP and WebSocket request headers.
Review application compatibility in staging first.

The NPM root retains its access phase. A guaranteed missing file under
`/dev/null` transfers requests to a named location after the ACL. An
internal, bodyless auth request forwards the browser cookie to TinyAuth
and rebuilds proxy headers. A 401 redirects UI and API clients to the fixed
portal with the protected HTTPS **root** as destination. Never reflect a
client Host or query into the login URL. A 403 stays denied. A failed
auth service cannot authorize requests. A subsequent named location checks
a case-sensitive, comma-delimited group from the auth response before
proxying the original URI and query. Group names accept only ASCII letters,
digits, underscores and hyphens, up to 64 characters. After OAuth group
changes, log out and sign in again to refresh the TinyAuth session.

Run `nginx -t` inside the target NPM container when available, inspect its
generated configuration, and test the ACL from inside and outside the
allowed network. Check unauthorized, missing-group and authorized sessions,
WebSocket clients, backend headers and widget access. The CLI has no shell
access to NPM. For a disposable synthetic lab, run
`bash scripts/test-tinyauth.sh` from the checkout with Docker. It tests
the NPM 2.17.1 template layout with Nginx, simulated auth and dashboard
services, a restart and an auth outage. It does not authenticate with OAuth.

## Remove or roll back

```sh
npm-ssl-updater tinyauth --host-id 12 --remove
npm-ssl-updater tinyauth --host-id 12 --restore "$HOME/secure/host12-before.json"
```

Both commands preview by default. To proceed, add `--apply --backup` with
a **different** new path. Removing protection returns traffic to the NPM
ACL alone. Restore requires a trusted local backup, the same NPM origin,
host ID and names, and the expected currently managed policy. It rebuilds
only the prior policy from the backup, retaining independent settings.
If the managed root or block was edited or partially saved, inspect the
private backup and repair the conflict in NPM before retrying. Do not
blindly PUT the old host snapshot.
