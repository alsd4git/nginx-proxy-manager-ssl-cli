# Proxy and Homepage inventory audit

Run the audit with your normal Nginx Proxy Manager connection settings and
a local JSON inventory.

```sh
npm-ssl-updater audit --inventory ./proxy-inventory.json
```

The audit reads the NPM proxy host list and compares it with the HTTPS or HTTP
links shown by Homepage, the expected Docker service and port, and optional
widget URLs. The inventory is maintained locally. The command does not query
DNS, connect to the Docker daemon or make requests to widget URLs.

```json
{
  "version": 1,
  "applications": [
    {
      "href": "https://status.example.test",
      "docker": { "service": "status", "port": 8080 },
      "widgetUrl": "http://status:8080/api"
    },
    {
      "href": "https://short.example.test",
      "docker": { "service": "dashboard", "port": 9090 },
      "exceptions": [{ "kind": "alias", "proxyName": "dashboard.example.test" }]
    },
    {
      "docker": { "service": "local-metrics", "port": 9000 },
      "widgetUrl": "http://local-metrics:9000",
      "exceptions": [{ "kind": "private" }]
    }
  ]
}
```

Use the service name or Docker network alias that NPM and Homepage should
resolve, with its numeric upstream port. Omit `widgetUrl` for cards without a
widget. Use a disposable or redacted inventory when sharing an example. The
audit uses only the URL hostname and port. It discards paths, queries and
fragments, and rejects embedded user info.

NPM's configured proxy names are compared exactly first, followed by the
longest matching leading wildcard. The audit compares the proxy host's main
upstream and the widget's endpoint to the declared Docker service and port.
This is a configuration comparison. If a widget points to the public proxy,
it will usually report a mismatch. Test live access and identity controls
separately before relying on the routing.

## Exceptions

Declare exceptions per application.

| Kind | Effect |
| --- | --- |
| `alias` | Compare the NPM proxy identified by `proxyName` instead of the Homepage hostname. Confirm the DNS alias independently. |
| `mtls` | Accept an app routed through a separate mTLS gateway with no corresponding NPM host. If there is a matching host, its upstream is still checked. |
| `host-network` | Permit a host address in place of the Docker service name on the proxy or widget. Compare the configured port in both places. |
| `shared` | Accept multiple cards using the same Docker service and port. Put the exception on each participating card. |
| `private` | Accept an app with no NPM proxy and permit omitting `href`. If there is a matching host, its upstream is still checked. |

## Results

The JSON contains counts and finding codes. `application` is the 1-based
index in the inventory array. `proxyHost` is the 1-based index in the
NPM response for the current audit. The output includes no hostnames, raw NPM
fields, application URLs or credentials.

| Finding | Meaning |
| --- | --- |
| `missing_proxy` | The Homepage name or declared alias does not select a proxy. |
| `ambiguous_proxy` | More than one proxy matches at the same specificity. |
| `proxy_target_mismatch` | The proxy host points to a different service or port. |
| `widget_target_mismatch` | The widget address differs from the declared direct Docker target. |
| `undeclared_shared_target` | Multiple inventory entries share a target and this entry lacks a `shared` exception. |
| `unlisted_proxy` | No inventory application maps to this NPM proxy host. |

The audit suggests where to review configuration. It never creates or deletes
a proxy host.
