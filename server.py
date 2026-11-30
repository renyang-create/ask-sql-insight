"""Local-only HTTP entry point for the SQL Insight demonstration."""

from __future__ import annotations

import argparse
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import BoundedSemaphore
from urllib.parse import unquote, urlsplit

from support import chat
from workbench import CATALOG, QuestionError, _generate, answer, checks, create_demo

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
DEFAULT_DB = ROOT / "data" / "retail.db"
ASSETS = {"/": "index.html", **{"/" + name: name for name in ("index.html", "app.js", "styles.css", "echarts.min.js", "support.html", "support.js")}}


class LocalServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port: int, database: Path):
        self.slots = BoundedSemaphore(24)
        self.db_path = database
        super().__init__(("127.0.0.1", port), Handler)

    def process_request(self, request, address):
        request.settimeout(10)
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()


class Handler(BaseHTTPRequestHandler):
    def parse_request(self):
        if not super().parse_request():
            return False
        suffix = ':' + str(self.server.server_port)
        hosts = {name + suffix for name in ('localhost', '127.0.0.1')}
        if self.server.server_port == 80:
            hosts.update({'localhost', '127.0.0.1'})
        if self.headers.get('Host') not in hosts:
            self.send_json({'error': '只接受本机地址的请求。'}, 403)
            return False
        return True

    def send_bytes(self, payload: bytes, content_type: str, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def send_json(self, body: dict, status: int = 200) -> None:
        self.send_bytes(json.dumps(body, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", status)

    def do_GET(self) -> None:
        path = urlsplit(self.path).path
        if path == "/health":
            self.send_json({"status": "ok", "database": CATALOG["dialect"]})
        elif path == "/api/catalog":
            self.send_json(CATALOG)
        elif path == "/api/checks":
            self.send_json(checks(self.server.db_path))
        elif path in ASSETS:
            target = WEB / ASSETS[path]
            types = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8"}
            self.send_bytes(target.read_bytes(), types.get(target.suffix, "application/octet-stream"))
        else:
            self.send_json({"error": "未找到此页面。"}, 404)

    def do_POST(self) -> None:
        route = urlsplit(self.path).path
        if route not in {"/api/query", "/api/chat", "/api/preview"}:
            self.send_json({"error": "未找到此接口。"}, 404)
            return
        origin = self.headers.get("Origin")
        if origin is not None and origin != "http://" + self.headers.get("Host", ""):
            self.send_json({"error": "不接受跨站请求。"}, 403)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_json({"error": "请发送 application/json。"}, 415)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        maximum = 256_000 if route == "/api/chat" else 16_384
        if length <= 0:
            self.send_json({"error": "请求必须含有 JSON 内容长度。"}, 400)
            return
        if length > maximum:
            self.send_json({"error": "请求过大，请缩短问题或会话。"}, 413)
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict):
                raise QuestionError("请求必须是 JSON 对象。")
            if route == "/api/chat":
                self.send_json(chat(payload))
                return
            question = payload.get("question", "")
            if route == "/api/preview":
                report = _generate(question)
                self.send_json({"sql": report.sql, "params": list(report.params), "assumptions": list(report.assumptions)})
                return
            self.send_json(answer(self.server.db_path, question))
        except (UnicodeDecodeError, json.JSONDecodeError, RecursionError):
            self.send_json({"error": "请求不是有效的 UTF-8 JSON。"}, 400)
        except TimeoutError:
            self.send_json({"error": "读取请求超时。"}, 408)
        except RuntimeError as exc:
            self.send_json({"error": str(exc)}, 502)
        except ValueError as exc:
            self.send_json({"error": str(exc)}, 422)
        except Exception:
            self.send_json({"error": "本地处理失败，请检查演示数据库后重试。"}, 500)

    def log_message(self, format: str, *args: object) -> None:
        pass


def main() -> None:
    parser = argparse.ArgumentParser(description="Start the local-only AskSQL demonstration server.")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")), help="TCP port (or set PORT).")
    parser.add_argument("--db", type=Path, default=Path(os.environ.get("DB_PATH", DEFAULT_DB)), help="Local demo SQLite path (or set DB_PATH).")
    args = parser.parse_args()
    db_path = args.db.resolve()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    if not db_path.exists():
        create_demo(db_path)
    httpd = LocalServer(args.port, db_path)
    print(f"SQL Insight: http://127.0.0.1:{httpd.server_port}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping AskSQL.", flush=True)
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
