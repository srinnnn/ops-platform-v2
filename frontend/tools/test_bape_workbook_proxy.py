"""Run against an installed nginx binary, e.g. NGINX_BIN=/usr/sbin/nginx."""
import http.client
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


ROUTE = Path(__file__).resolve().parents[1] / "deploy" / "core-sit.location"
MIB = 1024 * 1024
NGINX = os.environ.get("NGINX_BIN") or shutil.which("nginx")


@unittest.skipUnless(NGINX, "nginx executable required")
class WorkbookUpload(unittest.TestCase):
    def test_size_and_route_scope(self):
        received = []

        class Upstream(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                received.append((self.path, len(body)))
                self.send_response(204)
                self.end_headers()

            def log_message(self, *args):
                pass

        with ExitStack() as cleanup:
            server = cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Upstream))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            cleanup.callback(server.shutdown)
            target = f"http://127.0.0.1:{server.server_port}"
            with socket.socket() as port_socket:
                port_socket.bind(("127.0.0.1", 0))
                port = port_socket.getsockname()[1]
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / "logs").mkdir()
                (root / "temp").mkdir()
                config = root / "nginx.conf"
                config.write_text(
                    "worker_processes 1; events {} http { access_log off; server { "
                    f"listen 127.0.0.1:{port}; "
                    + "".join(f"set {v} {target}; " for v in
                              ("$pilot_origin", "$functions_origin", "$core_origin"))
                    + f'include "{ROUTE.as_posix()}"; }} }}', encoding="utf-8")
                args = [NGINX, "-p", root.as_posix() + "/", "-c", "nginx.conf"]
                proc = subprocess.Popen([*args, "-g", "daemon off;"], cwd=root)
                try:
                    for _ in range(100):
                        if proc.poll() is not None:
                            self.fail("nginx failed to start")
                        try:
                            with socket.create_connection(("127.0.0.1", port), .1):
                                break
                        except OSError:
                            time.sleep(.05)
                    base = "/api/p4/v1/bape/price-verifications"
                    prefix = b'--upload\r\nContent-Disposition: form-data; name="file"; filename="target.xlsx"\r\n\r\n'
                    core = "/api/core/v1/bape/price-verifications"
                    anf = "/api/p4/v1/anf/"
                    paths = {url + suffix: 20 * MIB for url in (base, core) for suffix in ("", "/inspection")}
                    paths.update({anf + op: 10 * MIB for op in ("workbook-sheets", "filter-values", "filter-preview")})
                    sort = "/api/p3/v1/brands/e4df136a99874a164cf5910e8f8921c9/anf-hco-sort-"
                    files = "/api/core/v1/bape/verification-workspaces/22/files"
                    paths.update({sort+"source":50*MIB, sort+"image-reviews":50*MIB, files:20*MIB})
                    for path, size in paths.items():
                        upload = prefix + bytes(size) + b"\r\n--upload--\r\n"
                        with self.subTest(path=path):
                            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                            try:
                                conn.request("POST", path, upload,
                                             {"Content-Type": "multipart/form-data; boundary=upload"})
                                self.assertEqual(conn.getresponse().status, 204)
                                self.assertEqual(received[-1], (path, len(upload)))
                            finally:
                                conn.close()
                    for path, size in ((sort+"source", 53*MIB+1), (sort+"other", 2*MIB+1), (files, 21*MIB+1), (base, 21 * MIB + 1), (core, 21 * MIB + 1), (core + "/other", 11 * MIB + 1), (anf + "filter-preview", 11 * MIB + 1), (base + "/other", 10 * MIB + 1)):
                        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                        try:
                            conn.request("POST", path, headers={"Content-Length": str(size)})
                            self.assertEqual(conn.getresponse().status, 413)
                        finally:
                            conn.close()
                    self.assertEqual(len(received), len(paths))
                finally:
                    if proc.poll() is None:
                        subprocess.run([*args, "-s", "quit"], cwd=root, check=True)
                        proc.wait(10)


if __name__ == "__main__":
    unittest.main()
