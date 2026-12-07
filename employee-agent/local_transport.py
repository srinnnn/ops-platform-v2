"""HTTP transports for mock tasks and approved device credentials."""
import json
import re
import ssl
import urllib.error
import urllib.parse
import urllib.request


class _JsonAutomationTransport:
    def post(self, path, body):
        if not path.startswith("/api/core/v1/automation/") or "?" in path or "#" in path or ".." in path:
            raise ValueError("unsupported automation path")
        data = json.dumps(body, separators=(",", ":")).encode("utf-8")
        if len(data) > 65536:
            raise ValueError("automation request too large")
        req = urllib.request.Request(self.origin + path, data=data, method="POST",
                                     headers={"Content-Type": "application/json", **self.headers})
        with self.opener.open(req, timeout=self.timeout) as response:
            result = response.read(65537)
            if len(result) > 65536:
                raise ValueError("automation response too large")
            return json.loads(result)


class LocalMockTransport(_JsonAutomationTransport):
    def __init__(self, origin, timeout=3):
        parsed = urllib.parse.urlsplit(origin)
        if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or
                parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment or not parsed.port):
            raise ValueError("mock transport requires a loopback HTTP origin")
        self.origin = origin.rstrip("/")
        self.timeout = timeout
        self.headers = {}
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


class CoreDeviceTransport(_JsonAutomationTransport):
    """Send an already issued device bearer to one explicitly configured Core HTTPS origin."""

    def __init__(self, origin, device_bearer, resource_id, timeout=3, *, ca_file=None):
        if not isinstance(origin, str) or any(ord(ch) <= 32 or ord(ch) >= 127 for ch in origin):
            raise ValueError("invalid Core origin")
        parsed = urllib.parse.urlsplit(origin)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or
                parsed.password is not None or parsed.path or parsed.query or parsed.fragment or
                "\\" in origin or "%" in parsed.netloc or parsed.port == 0):
            raise ValueError("Core transport requires an HTTPS origin")
        if not isinstance(device_bearer, str) or not re.fullmatch(r"[A-Za-z0-9._~+/=-]{1,8192}", device_bearer):
            raise ValueError("invalid device credential")
        if not isinstance(resource_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", resource_id):
            raise ValueError("invalid resource identifier")
        context = ssl.create_default_context(cafile=ca_file)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        self.origin = origin
        self.timeout = timeout
        self.headers = {"Authorization": "Bearer " + device_bearer}
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect(),
                                                 urllib.request.HTTPSHandler(context=context))
        self.resource_prefix = "/api/core/v1/automation/resources/" + resource_id

    def post(self, path, body):
        if path not in (self.resource_prefix + "/heartbeats", self.resource_prefix + "/claims") and not re.fullmatch(
                r"/api/core/v1/automation/executions/[A-Za-z0-9_-]{1,128}/(?:lease-renewals|events)", path):
            raise ValueError("unsupported device operation")
        return super().post(path, body)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "redirect refused", headers, fp)
