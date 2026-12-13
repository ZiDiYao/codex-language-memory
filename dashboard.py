"""Loopback-only page, served on demand inside the MCP process."""

import argparse
import json
import os
import secrets
import sqlite3
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock, Thread
from urllib.parse import urlsplit

from pydantic import ValidationError

from dashboard_actions import dispatch
from cloud_audio import audio_response
from desktop_actions import connection_error
from exports import ExportError
from export_transport import ExportTransport
from store import Store


ASSETS = {
    "": ("index.html", "text/html; charset=utf-8"),
    "app.js": ("app.js", "text/javascript; charset=utf-8"),
    "activity.js": ("activity.js", "text/javascript; charset=utf-8"),
    "activity-view.js": ("activity-view.js", "text/javascript; charset=utf-8"),
    "activity-scale.js": ("activity-scale.js", "text/javascript; charset=utf-8"),
    "saved-counts.js": ("saved-counts.js", "text/javascript; charset=utf-8"),
    "count-format.js": ("count-format.js", "text/javascript; charset=utf-8"),
    "transport.js": ("transport.js", "text/javascript; charset=utf-8"),
    "motion.js": ("motion.js", "text/javascript; charset=utf-8"),
    "entry-editor.js": ("entry-editor.js", "text/javascript; charset=utf-8"),
    "entry-metadata.js": ("entry-metadata.js", "text/javascript; charset=utf-8"),
    "entry-views.js": ("entry-views.js", "text/javascript; charset=utf-8"),
    "advanced-filters.js": ("advanced-filters.js", "text/javascript; charset=utf-8"),
    "advanced-filter-model.js": ("advanced-filter-model.js", "text/javascript; charset=utf-8"),
    "learning-instructions.js": ("learning-instructions.js", "text/javascript; charset=utf-8"),
    "record-feed.js": ("record-feed.js", "text/javascript; charset=utf-8"),
    "history-model.js": ("history-model.js", "text/javascript; charset=utf-8"),
    "history-position.js": ("history-position.js", "text/javascript; charset=utf-8"),
    "scene-model.js": ("scene-model.js", "text/javascript; charset=utf-8"),
    "export-dialog.js": ("export-dialog.js", "text/javascript; charset=utf-8"),
    "quiz-dialog.js": ("quiz-dialog.js", "text/javascript; charset=utf-8"),
    "quiz-model.js": ("quiz-model.js", "text/javascript; charset=utf-8"),
    "quiz-sound.js": ("quiz-sound.js", "text/javascript; charset=utf-8"),
    "quiz-progress.js": ("quiz-progress.js", "text/javascript; charset=utf-8"),
    "feedback-contact.js": ("feedback-contact.js", "text/javascript; charset=utf-8"),
    "export-model.js": ("export-model.js", "text/javascript; charset=utf-8"),
    "date-range.js": ("date-range.js", "text/javascript; charset=utf-8"),
    "picker.js": ("picker.js", "text/javascript; charset=utf-8"),
    "popup.js": ("popup.js", "text/javascript; charset=utf-8"),
    "delete-dialog.js": ("delete-dialog.js", "text/javascript; charset=utf-8"),
    "i18n.js": ("i18n.js", "text/javascript; charset=utf-8"),
    "style.css": ("style.css", "text/css; charset=utf-8"),
    "local-profile.js": ("local-profile.js", "text/javascript; charset=utf-8"),
    "pronunciation.js": ("pronunciation.js", "text/javascript; charset=utf-8"),
    "speech-capabilities.js": ("speech-capabilities.js", "text/javascript; charset=utf-8"),
    "word-images.js": ("word-images.js", "text/javascript; charset=utf-8"),
}


class DashboardHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        # URLs contain a local access token and must stay out of logs.
        pass

    def respond(self, status, body, content_type="application/json; charset=utf-8", filename=None, count=None, receipt=None):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
            self.send_header("X-Record-Count", str(count))
        if receipt:
            self.send_header("X-Export-Receipt", receipt)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'none'; script-src 'self'; style-src 'self'; "
                         "connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(data)

    def route(self):
        host = f"127.0.0.1:{self.server.server_port}"
        if self.headers.get("Host") != host:
            return None
        path = urlsplit(self.path).path
        if not path.startswith(self.server.prefix):
            return None
        return path[len(self.server.prefix):]

    def do_GET(self):
        route = self.route()
        if route not in ASSETS:
            self.respond(404, {"error": "not_found"})
            return
        name, mime_type = ASSETS[route]
        self.respond(200, (Path(__file__).parent / "web" / name).read_bytes(), mime_type)

    def do_POST(self):
        route = self.route()
        if route not in {"api", "export", "export_complete", "audio"}:
            self.respond(404, {"error": "not_found"})
            return
        origin = f"http://127.0.0.1:{self.server.server_port}"
        if (self.headers.get("Origin") not in (None, origin)
                or self.headers.get("X-Language-Memory") != "1"
                or self.headers.get("Content-Type") != "application/json"):
            self.respond(403, {"error": "forbidden"})
            return
        try:
            request = self.read_request()
            if route == "export":
                self.export(request)
            elif route == "export_complete":
                self.respond(200, self.server.exports.complete(request))
            elif route == "audio":
                self.respond(*audio_response(self.server.store, request))
            else:
                self.respond(200, dispatch(self.server.store, request))
        except ExportError as error:
            self.respond(400, {"error": str(error)})
            return
        except (ValueError, TypeError, KeyError, ValidationError) as error:
            failure = connection_error(error)
            self.respond(*failure) if failure else self.respond(400, {"error": "invalid_request"})
            return
        except sqlite3.Error:
            self.respond(503, {"error": "database_unavailable"})
            return

    def read_request(self):
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= 524288:
            raise ValueError("Invalid body size")
        return json.loads(self.rfile.read(length))

    def export(self, request):
        exported, receipt = self.server.exports.prepare(request)
        self.respond(200, exported.data, exported.mime_type, exported.filename, exported.count, receipt)


class DashboardServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, store, prefix):
        self.store = store
        self.exports = ExportTransport(store)
        self.prefix = prefix
        super().__init__(("127.0.0.1", 0), DashboardHandler)


class Dashboard:
    def __init__(self, store: Store):
        self.store = store
        self.lock = Lock()
        self.httpd = None
        self.url = None

    def start(self):
        with self.lock:
            if self.httpd is not None:
                return self.url
            prefix = "/" + secrets.token_urlsafe(32) + "/"
            self.httpd = DashboardServer(self.store, prefix)
            self.url = f"http://127.0.0.1:{self.httpd.server_port}{prefix}"
            Thread(target=self.httpd.serve_forever, daemon=True).start()
            return self.url

    def close(self):
        with self.lock:
            if self.httpd:
                self.httpd.shutdown()
                self.httpd.server_close()
                self.httpd = None
                self.url = None


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Open the local language memory page.")
    default = Path.home() / ".local" / "share" / "codex-language-memory" / "memory.sqlite3"
    parser.add_argument("--db", type=Path, default=Path(os.getenv("LANGUAGE_MEMORY_DB", str(default))))
    args = parser.parse_args()
    dashboard = Dashboard(Store(args.db.expanduser().resolve()))
    print(dashboard.start(), flush=True)
    try:
        # The main process keeps the on-demand server alive for standalone use.
        from threading import Event
        Event().wait()
    except KeyboardInterrupt:
        pass
    finally:
        dashboard.close()
