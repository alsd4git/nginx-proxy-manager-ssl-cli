"""Services and client assertions for the isolated TinyAuth Docker test."""

import http.client
import json
import ssl
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

AUTH_PORT = 3000
BACKEND_PORT = 8080
HOST = "app.example.test"
REQUEST_URI = "/api/widgets?next=%2Foverview&tag=one&tag=two"
LOGIN = "https://auth.example.test/login?redirect_uri=https%3A%2F%2Fapp.example.test%2F"
CLIENT_HEADERS = {
    "Host": HOST,
    "Authorization": "Bearer synthetic-client",
    "Cookie": "tinyauth=allowed; app_session=synthetic-app; omitted=extra",
    "Remote-User": "forged",
    "Remote-Email": "forged@example.test",
    "Remote-Groups": "forged,ops",
    "X-Forwarded-Host": "forged.example.test",
    "X-Forwarded-For": "192.0.2.9",
    "X-Forwarded-Proto": "http",
}
GROUPS = {
    "allowed": "operators, ops ,engineering",
    "wrong": "engineering",
    "prefix": "ops-admin",
    "suffix": "admin-ops",
}
REQUEST_BODY = b'{"value":"synthetic"}'


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        if self.server.server_port == AUTH_PORT:
            self.authorize()
        else:
            self.backend()

    def do_POST(self):
        self.do_GET()

    def reply(self, status, headers=(), body=b""):
        self.send_response(status)
        for key, value in headers:
            self.send_header(key, value)
        if status != 101:
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def authorize(self):
        if self.path != "/api/auth/nginx":
            self.reply(403)
            return
        expected = {
            "Host": HOST,
            "X-Forwarded-Host": HOST,
            "X-Forwarded-Proto": "https",
            "X-Forwarded-Scheme": "https",
        }
        if any(self.headers.get(key) != value for key, value in expected.items()):
            self.reply(400)
            return
        if (
            "Authorization" in self.headers
            or "Content-Length" in self.headers
            or "Transfer-Encoding" in self.headers
            or "Remote-Groups" in self.headers
            or self.headers.get("X-Forwarded-For") == "192.0.2.9"
        ):
            self.reply(400)
            return
        forwarded_uri = self.headers.get("X-Forwarded-Uri", "")
        if forwarded_uri.startswith("/api/widgets?") and (
            self.headers.get("X-Forwarded-Method") != "POST" or forwarded_uri != REQUEST_URI
        ):
            self.reply(400)
            return
        cookies = dict(
            pair.strip().split("=", 1)
            for pair in self.headers.get("Cookie", "").split(";")
            if "=" in pair
        )
        session = cookies.get("tinyauth")
        if session is None:
            self.reply(401)
        elif session == "denied":
            self.reply(403)
        else:
            groups = GROUPS.get(session)
            labels = [("Remote-User", "synthetic"), ("Remote-Email", "synthetic@example.test")]
            if groups:
                labels.append(("Remote-Groups", groups))
            self.reply(204, labels)

    def backend(self):
        if self.headers.get("Upgrade") == "websocket":
            if self.headers.get("Connection", "").lower() != "upgrade" or not self.headers.get(
                "Sec-WebSocket-Key"
            ):
                self.reply(400)
                return
            self.reply(101, [("Connection", "upgrade"), ("Upgrade", "websocket")])
            self.close_connection = True
            return
        body = self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode()
        payload = json.dumps({
            "uri": self.path,
            "method": self.command,
            "body": body,
            "headers": dict(self.headers),
        }).encode()
        self.reply(200, [("Content-Type", "application/json"), ("X-Backend-Fixture", "1")], payload)


def request(path="/", headers=None, method="GET", body=None, direct=False):
    if direct:
        connection = http.client.HTTPConnection("dashboard", BACKEND_PORT, timeout=7)
    else:
        context = ssl.create_default_context(cafile="/fixture/proxy.crt")
        connection = http.client.HTTPSConnection("proxy", 8443, timeout=7, context=context)
    try:
        connection.request(method, path, body=body, headers=headers or {"Host": HOST})
        response = connection.getresponse()
        return response.status, {key.lower(): value for key, value in response.getheaders()}, response.read()
    finally:
        connection.close()


def expect(status, *args, **kwargs):
    result = request(*args, **kwargs)
    assert result[0] == status, (result[0], status, args, len(result[2]))
    if status != 200:
        assert "x-backend-fixture" not in result[1]
    return result


def wait():
    for _ in range(40):
        try:
            expect(302)
            return
        except OSError:
            time.sleep(0.25)
    raise RuntimeError("Proxy did not become ready")


def protected(profile):
    wait()
    for path in ("/", "/api/widgets"):
        _, headers, _ = expect(302, path)
        assert headers.get("location") == LOGIN, headers
    for cookie in ("wrong", "prefix", "suffix", "missing", "denied"):
        expect(403, "/", {**CLIENT_HEADERS, "Cookie": f"tinyauth={cookie}"})
    expect(404, "/_npm_tinyauth_check", CLIENT_HEADERS)
    _, _, body = expect(200, REQUEST_URI, CLIENT_HEADERS, "POST", REQUEST_BODY)
    payload = json.loads(body)
    assert payload["uri"] == REQUEST_URI
    assert payload["method"] == "POST"
    assert payload["body"] == REQUEST_BODY.decode()
    headers = {key.lower(): value for key, value in payload["headers"].items()}
    assert headers["x-forwarded-host"] == HOST
    assert headers["x-forwarded-proto"] == "https"
    assert headers["x-forwarded-for"] != CLIENT_HEADERS["X-Forwarded-For"]
    assert "authorization" not in headers
    if profile == "identity":
        assert headers["cookie"] == "app_session=synthetic-app"
        assert headers["remote-user"] == "synthetic"
        assert headers["remote-email"] == "synthetic@example.test"
        assert headers["remote-groups"] == GROUPS["allowed"]
    else:
        for header in ("cookie", "remote-user", "remote-email", "remote-groups"):
            assert header not in headers
    expect(
        101, "/ws", {
            **CLIENT_HEADERS, "Connection": "Upgrade", "Upgrade": "websocket",
            "Sec-WebSocket-Key": "c3ludGhldGljLWtleQ==", "Sec-WebSocket-Version": "13",
        },
    )
    print(f"{profile}: ACL client authorized with group, login, POST body, URI/query, WebSocket and headers verified")


if __name__ == "__main__":
    action = sys.argv[1]
    if action == "serve":
        ThreadingHTTPServer(("0.0.0.0", int(sys.argv[2])), Handler).serve_forever()
    elif action == "denied":
        expect(403, "/", CLIENT_HEADERS)
        expect(403, "/api/widgets", CLIENT_HEADERS)
        expect(200, "/widgets", direct=True)
        print("Network ACL denied proxied UI/API and Docker widget access remained available")
    elif action == "offline":
        status, headers, _ = request("/", CLIENT_HEADERS)
        assert status == 500, status
        assert "x-backend-fixture" not in headers
        print("Unreachable TinyAuth failed closed")
    else:
        protected(action)
