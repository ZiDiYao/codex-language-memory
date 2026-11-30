"""Native sidebar entry and app-only transport for the existing dashboard."""

import base64
import hashlib
import json
import sqlite3
from pathlib import Path
from typing import Any, Literal

from mcp.types import Icon, ToolAnnotations
from pydantic import ValidationError

from dashboard_actions import dispatch
from cloud_audio import audio_response
from desktop_actions import connection_error
from exports import ExportError
from export_transport import ExportTransport

APP_URI = "ui://language-memory/sidebar-v1.html"
APP_FILE = Path(__file__).parent / "web" / "mcp-app.html"


def app_resource_uri(content: str) -> str:
    """Give each self-contained UI bundle its own host resource identity."""
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    return f"ui://language-memory/sidebar-{digest}.html"


ICON = "data:image/svg+xml;base64," + base64.b64encode(
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" '
    b'stroke="#808080" stroke-width="1.6"><path d="M4 4h5c3 0 3 1 3 3v14c0-2-1-3-3-3H4z'
    b'M20 4h-5c-3 0-3 1-3 3v14c0-2 1-3 3-3h5z"/></svg>'
).decode()


class AppTransport:
    """Reuse validated dashboard actions; never accept paths, URLs or arbitrary tools."""

    def __init__(self, store):
        self.store = store
        self.exports = ExportTransport(store)
        self.pending_exports = self.exports.pending

    def request(self, route, payload):
        try:
            if len(json.dumps(payload).encode()) > 524288:
                raise ValueError("Request too large")
            handlers = {
                "api": self._api,
                "export": self._export,
                "export_complete": self._complete_export,
                "audio": self._audio,
            }
            if not isinstance(payload, dict) or route not in handlers:
                raise ValueError("Invalid request")
            return handlers[route](payload)
        except ExportError as error:
            return {"status": 400, "data": {"error": str(error)}}
        except (ValueError, TypeError, KeyError, ValidationError) as error:
            failure = connection_error(error)
            return {"status": failure[0], "data": failure[1]} if failure else {"status": 400, "data": {"error": "invalid_request"}}
        except sqlite3.Error:
            return {"status": 503, "data": {"error": "database_unavailable"}}

    def _api(self, payload):
        return {"status": 200, "data": dispatch(self.store, payload)}

    def _export(self, payload):
        return self.exports.prepare(payload, lambda exported, token: {"status": 200, "file": {
            "blob": base64.b64encode(exported.data).decode(), "mime_type": exported.mime_type,
            "filename": exported.filename, "count": exported.count, "receipt": token,
        }})

    def _complete_export(self, payload):
        return {"status": 200, "data": self.exports.complete(payload)}

    def _audio(self, payload):
        status, body, mime = audio_response(self.store, payload)
        if status != 200:
            return {"status": status, "data": body}
        return {"status": 200, "audio": {"blob": base64.b64encode(body).decode("ascii"), "mime_type": mime}}


def register_app(server, store):
    transport = AppTransport(store)
    # Keep the advertised identity and returned bytes together for this server.
    # A host retaining a resource by URI must request a new one after a UI update.
    app_content = APP_FILE.read_text(encoding="utf-8")
    resource_uri = app_resource_uri(app_content)

    @server.resource(resource_uri, name="Sayrove", mime_type="text/html;profile=mcp-app", meta={
        # The HTMLAudio fallback consumes authenticated bytes as data: media.
        # Declare this source explicitly rather than depending on host defaults.
        "ui": {"prefersBorder": False, "csp": {"connectDomains": [], "resourceDomains": ["data:"]}},
        "openai/ui": {"preferredDisplayMode": "fullscreen", "availableDisplayModes": ["fullscreen"]},
    })
    def app_resource() -> str:
        return app_content

    # Existing callers may still read the original URI directly. New global
    # entries advertise only the content-specific URI above.
    server.resource(APP_URI, name="Sayrove legacy entry", mime_type="text/html;profile=mcp-app", meta={
        "ui": {"prefersBorder": False, "csp": {"connectDomains": [], "resourceDomains": ["data:"]}},
        "openai/ui": {"preferredDisplayMode": "fullscreen", "availableDisplayModes": ["fullscreen"]},
    })(app_resource)

    @server.tool(name="open_memory_app", title="Sayrove",
                 annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False),
                 icons=[Icon(src=ICON, mimeType="image/svg+xml", sizes=["any"])], meta={
                     "ui": {"resourceUri": resource_uri},
                     "openai/ui": {"entrypoints": [{"type": "global"}]},
                 })
    def open_memory_app() -> dict[str, Any]:
        """Open Sayrove inside the host: browse notes, edit and change settings.
        Uses the same signed-in account as conversational tools. Hosts without MCP Apps can
        use open_memory_page instead. Opening the app does not record a learning encounter.
        """
        return {"ready": True}

    @server.tool(name="memory_app_request", title="Sayrove page actions",
                 annotations=ToolAnnotations(destructiveHint=True, openWorldHint=getattr(store, "account", None) is not None),
                 meta={"ui": {"visibility": ["app"]}})
    def memory_app_request(route: Literal["api", "export", "export_complete", "audio"],
                           payload: dict[str, Any]) -> dict[str, Any]:
        """App-only bridge for validated dashboard actions and local export downloads."""
        return transport.request(route, payload)
