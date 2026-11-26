"""Temporary loopback-only PDF source for browser upload acceptance."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

PDF = Path(__file__).resolve().parents[1] / "tmp-pdf-review" / "upload-e2e-giftset.pdf"
ORIGIN = "https://weisas-admin.baozun.com"


class Handler(BaseHTTPRequestHandler):
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()

    def do_GET(self):
        if self.path != "/giftset.pdf":
            self.send_error(404)
            return
        data = PDF.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/pdf")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", ORIGIN)
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 19113), Handler).serve_forever()
