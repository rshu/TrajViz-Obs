"""Run a loopback telemetry service or inspect its aggregates."""

from __future__ import annotations

import argparse
import re
import signal
import sqlite3
import sys
from datetime import date
from pathlib import Path
from socketserver import TCPServer, ThreadingMixIn
from threading import Lock
from wsgiref.simple_server import WSGIRequestHandler, WSGIServer
from wsgiref.types import WSGIApplication

from .address_report import address_report, format_address_report, private_snapshot
from .collector import (
    DEFAULT_GLOBAL_REQUESTS_PER_MINUTE,
    DEFAULT_REQUESTS_PER_MINUTE,
    DEFAULT_RETENTION_DAYS,
    EVENTS_PATH,
    create_app,
    ingestion_status,
    prune,
    utc_day,
)
from .credentials import issue_credential, list_credentials, revoke_credential
from .export import (
    ReportTooLarge,
    export_report,
    live_json_path,
    render_html,
    render_private_html,
    report_json,
    validate_live_outputs,
    write_private_html,
)
from .publish import publish_reports
from .report import report

_LOCAL_HOST = re.compile(r"(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?", re.IGNORECASE)


class _LocalServer(ThreadingMixIn, WSGIServer):
    allow_reuse_address = sys.platform != "win32"
    daemon_threads = True
    # Several agents can flush retries at once while a browser opens the report.
    request_queue_size = max(64, WSGIServer.request_queue_size)

    def server_bind(self) -> None:
        # HTTPServer looks up the host name via reverse DNS, which can stall
        # even on loopback. The numeric address is already the intended name.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]
        self.setup_environ()


class _QuietHandler(WSGIRequestHandler):
    timeout = 10

    def log_message(self, format, *args):
        """The development server does not write request metadata to its logs."""

    def handle(self) -> None:
        try:
            super().handle()
        except TimeoutError:
            pass


def _direct_loopback(environ: dict) -> bool:
    return (environ.get("REMOTE_ADDR") in {"127.0.0.1", "::1"}
            and "HTTP_FORWARDED" not in environ and "HTTP_X_REAL_IP" not in environ
            and not any(key.startswith("HTTP_X_FORWARDED_") for key in environ))


def _with_local_report(ingest: WSGIApplication, database: Path, retention_days: int,
                       credentials: Path | None, private_html: Path | None = None, *,
                       show_addresses: bool = False) -> WSGIApplication:
    destination = live_json_path(database)
    report_lock = Lock()

    def refresh(*, as_html: bool) -> bytes:
        with report_lock:
            network = None
            if private_html is not None or (as_html and show_addresses):
                snapshot, network = private_snapshot(database, today=utc_day(), retention_days=retention_days)
            else:
                snapshot = report(database, today=utc_day(), retention_days=retention_days)
            export_report(snapshot, destination, database=database, as_html=False, credentials=credentials)
            if network is not None:
                try:
                    private_page = render_private_html(snapshot, network)
                except ReportTooLarge as exc:
                    if as_html and show_addresses:
                        raise
                    print(f"telemetry: {exc}", file=sys.stderr)
                    return render_html(snapshot).encode("utf-8") if as_html else b""
                if private_html is not None:
                    try:
                        write_private_html(private_page, private_html, database=database, credentials=credentials)
                    except (OSError, ValueError):
                        if not as_html:
                            raise
                        print("telemetry: could not refresh the private HTML file.", file=sys.stderr)
                if as_html and show_addresses:
                    return private_page.encode("utf-8")
            if not as_html:
                return b""
            return render_html(snapshot).encode("utf-8")

    refresh(as_html=False)

    def app(environ, start_response):
        environ["wsgi.multithread"] = True
        if environ["PATH_INFO"] != "/":
            return ingest(environ, start_response)

        method = environ["REQUEST_METHOD"]
        headers = [("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff"), ("X-Frame-Options", "DENY")]
        content_type = "text/plain; charset=utf-8"
        if show_addresses:
            headers.append(("Cross-Origin-Resource-Policy", "same-origin"))
        if not _LOCAL_HOST.fullmatch(environ.get("HTTP_HOST", "")) or (show_addresses and not _direct_loopback(environ)):
            status, body = "403 Forbidden", b"Use a loopback address to view the usage report.\n"
        elif method not in {"GET", "HEAD"}:
            status, body = "405 Method Not Allowed", b"Use GET or HEAD to view the usage report.\n"
            headers.append(("Allow", "GET, HEAD"))
        else:
            try:
                body = refresh(as_html=True)
            except ReportTooLarge as exc:
                status, body = "503 Service Unavailable", f"{exc}\n".encode()
            except (OSError, sqlite3.Error, ValueError):
                status, body = "503 Service Unavailable", b"The usage report is temporarily unavailable.\n"
            else:
                status = "200 OK"
                content_type = "text/html; charset=utf-8"
        headers.extend([("Content-Type", content_type), ("Content-Length", str(len(body)))])
        start_response(status, headers)
        return [] if method == "HEAD" else [body]

    return app


def _day(value: str) -> date:
    try:
        day = date.fromisoformat(value)
    except ValueError:
        raise argparse.ArgumentTypeError("Expected a UTC date in YYYY-MM-DD format.") from None
    if value != day.isoformat():
        raise argparse.ArgumentTypeError("Expected a UTC date in YYYY-MM-DD format.")
    return day


def _port(value: str) -> int:
    port = int(value)
    if not 0 <= port <= 65535:
        raise argparse.ArgumentTypeError("Port must be between 0 and 65535.")
    return port


def _manage_credentials(args: argparse.Namespace) -> None:
    registry = args.file.expanduser().absolute()
    if args.credential_action == "issue":
        print(issue_credential(registry, args.name))
    elif args.credential_action == "revoke":
        if not revoke_credential(registry, args.name):
            raise ValueError("Credential name was not found.")
    else:
        for name in list_credentials(registry):
            print(name)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, help="Path to the receiver's SQLite database.")
    parser.add_argument("--retention-days", type=int, default=DEFAULT_RETENTION_DAYS,
                        help="Days of data retained, from 32 to 365 (default: %(default)s). Use the same value for all operations.")
    commands = parser.add_subparsers(dest="command", required=True)
    serve = commands.add_parser("serve", help="Run the local event receiver and browser report on loopback.")
    serve.add_argument("--port", type=_port, default=8765)
    serve.add_argument("--show-addresses", action="store_true",
                       help="Show the private IP table to anyone with direct access to the loopback dashboard.")
    serve.add_argument("--private-html", type=Path, metavar="PATH",
                       help="Refresh a separate local HTML file with LAN and peer addresses when viewing the report.")
    serve.add_argument("--credentials", type=Path, help="Path to the collector's credential registry.")
    serve.add_argument("--require-auth", action="store_true", help="Fail startup without a credential registry.")
    serve.add_argument("--requests-per-minute", type=int, default=DEFAULT_REQUESTS_PER_MINUTE,
                       help="Per-credential request limit (default: %(default)s).")
    serve.add_argument("--global-requests-per-minute", type=int, default=DEFAULT_GLOBAL_REQUESTS_PER_MINUTE,
                       help="Total authenticated request limit (default: %(default)s).")
    summary = commands.add_parser("report", help="Read aggregate usage statistics as JSON or offline HTML.")
    summary.add_argument("--days", type=int, default=30, help="Number of days in the report, inclusive of its end date.")
    summary.add_argument("--as-of", type=_day, help="Report end date in UTC. Defaults to today.")
    output = summary.add_mutually_exclusive_group()
    output.add_argument("--json", type=Path, metavar="PATH", help="Write a portable JSON report to a file.")
    output.add_argument("--html", type=Path, metavar="PATH", help="Write a self-contained HTML report and a JSON copy.")
    addresses = commands.add_parser("addresses", help="List privately recorded IP addresses on stdout.")
    addresses.add_argument("--days", type=int, default=30, help="Number of UTC days to include (default: %(default)s).")
    addresses.add_argument("--as-of", type=_day, help="Last UTC date to include. Defaults to today.")
    private = addresses.add_mutually_exclusive_group()
    private.add_argument("--json", action="store_true", help="Print the private address report as JSON.")
    private.add_argument("--html", type=Path, metavar="PATH", help="Save the usage report with a private IP table.")
    publish = commands.add_parser("publish", help="Refresh local HTML and JSON reports periodically.")
    publish.add_argument("--html", type=Path, required=True, metavar="PATH", help="HTML report destination, with a sibling JSON copy.")
    publish.add_argument("--days", type=int, default=30, help="Number of UTC days to include.")
    publish.add_argument("--interval-seconds", type=int, default=3600,
                         help="Time between refresh attempts (default: %(default)s).")
    status = commands.add_parser("status", help="Read private collector delivery counters as JSON.")
    status.add_argument("--days", type=int, default=7, help="Number of UTC days to include.")
    commands.add_parser("prune", help="Delete expired rows and checkpoint the SQLite journal.")
    credentials = commands.add_parser("credentials", help="Issue, list, or revoke ingestion credentials.")
    credentials.add_argument("--file", type=Path, required=True, help="Path to the collector's credential registry.")
    credential_actions = credentials.add_subparsers(dest="credential_action", required=True)
    issue = credential_actions.add_parser("issue", help="Create a credential and print its token once.")
    issue.add_argument("name", help="A non-personal label used to manage this credential.")
    revoke = credential_actions.add_parser("revoke", help="Revoke an issued credential.")
    revoke.add_argument("name", help="Label of the credential to revoke.")
    credential_actions.add_parser("list", help="List credential labels.")
    args = parser.parse_args(argv)

    try:
        if args.command == "credentials":
            _manage_credentials(args)
            return 0
        if args.database is None:
            parser.error(f"--database is required for {args.command}.")
        database = args.database.expanduser().resolve()
        today = utc_day()
        if args.command == "report":
            payload = report(database, today=args.as_of or today, days=args.days,
                             retention_days=args.retention_days, retained_on=today)
            if destination := args.html or args.json:
                written = export_report(payload, destination, database=database, as_html=args.html is not None)
                print(written)
            else:
                sys.stdout.write(report_json(payload))
        elif args.command == "addresses" and args.html:
            snapshot, network = private_snapshot(database, today=today, retention_days=args.retention_days,
                                                 days=args.days, as_of=args.as_of)
            write_private_html(render_private_html(snapshot, network), args.html, database=database)
            print(args.html.expanduser().absolute())
        elif args.command == "addresses":
            payload = address_report(database, today=today, days=args.days, retention_days=args.retention_days,
                                     as_of=args.as_of)
            sys.stdout.write(report_json(payload) if args.json else format_address_report(payload))
        elif args.command == "publish":
            previous = signal.signal(signal.SIGTERM, signal.default_int_handler)
            try:
                publish_reports(database, args.html, days=args.days, retention_days=args.retention_days,
                                interval_seconds=args.interval_seconds)
            except KeyboardInterrupt:
                pass
            finally:
                signal.signal(signal.SIGTERM, previous)
        elif args.command == "status":
            sys.stdout.write(report_json(ingestion_status(
                database, today=today, days=args.days, retention_days=args.retention_days,
            )))
        elif args.command == "prune":
            prune(database, today, args.retention_days)
        else:
            # A second process with a busy port must never apply its own retention policy.
            with _LocalServer(("127.0.0.1", args.port), _QuietHandler) as server:
                validate_live_outputs(database, args.credentials, args.private_html)
                ingest = create_app(database, retention_days=args.retention_days, credentials=args.credentials,
                                    require_auth=args.require_auth, requests_per_minute=args.requests_per_minute,
                                    global_requests_per_minute=args.global_requests_per_minute, prune_on_startup=False)
                server.set_app(_with_local_report(ingest, database, args.retention_days, args.credentials,
                                                  args.private_html, show_addresses=args.show_addresses))
                # Initial exports can still fail after preflight, e.g. on a full disk.
                prune(database, utc_day(), args.retention_days)
                address = f"http://127.0.0.1:{server.server_port}"
                print(f"{address}{EVENTS_PATH}", f"{address}/", f"JSON report: {live_json_path(database)}",
                      sep="\n", file=sys.stderr, flush=True)
                try:
                    server.serve_forever()
                except KeyboardInterrupt:
                    pass
    except (OSError, sqlite3.Error, ValueError) as exc:
        parser.exit(1, f"telemetry: {exc}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
