"""Write portable usage reports without exposing or replacing the source database."""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path
from shutil import copy2
from tempfile import TemporaryDirectory

from bridge.trajviz_obs.errors import BridgeError
from bridge.trajviz_obs.outputs import protect_inputs, staged_path

from .credentials import registry_path
from .locking import lock_path, writer_lock

_VIEWER = Path(__file__).with_name("viewer.html")
_PLACEHOLDER = "__TRAJVIZ_EMBEDDED_REPORT__"
_DATA_BLOCK = f'<script id="embedded-report" type="application/json">{_PLACEHOLDER}</script>'
_MAX_VIEWER_DATA = 5 * 1024 * 1024
_PRIVATE_BLOCK = '<script id="private-network" type="application/json">'


class ReportTooLarge(ValueError):
    """A data block exceeds the HTML viewer's capacity."""


def report_json(payload: dict, *, compact: bool = False) -> str:
    if compact:
        return json.dumps(payload, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    return json.dumps(payload, ensure_ascii=True, allow_nan=False, indent=2) + "\n"


def render_html(payload: dict) -> str:
    template = _VIEWER.read_text(encoding="utf-8")
    if template.count(_DATA_BLOCK) != 1:
        raise ValueError("The usage viewer is missing its report data block.")
    # A literal '<' in script raw text can close the element before JSON.parse runs.
    data = report_json(payload, compact=True).replace("<", r"\u003c")
    if len(data) > _MAX_VIEWER_DATA:
        raise ReportTooLarge("The report exceeds the 5 MiB viewer limit. Use --json or shorten the reporting window.")
    return template.replace(_DATA_BLOCK, _DATA_BLOCK.replace(_PLACEHOLDER, data), 1)


def live_json_path(database: Path) -> Path:
    return database.with_name(f"{database.name}.report.json")


def _html_json_path(html: Path) -> Path:
    if html.suffix.lower() in {".html", ".htm"}:
        return html.with_suffix(".json")
    return html.with_name(f"{html.name}.json")


def _installed(path: Path, staged: os.stat_result | None) -> bool:
    try:
        return staged is not None and os.path.samestat(staged, path.stat())
    except FileNotFoundError:
        return False


def _write_html_pair(destination: Path, html: str, json_path: Path, contents: str) -> None:
    # Both files are staged before either is replaced. Commit JSON first so new HTML has its copy.
    # Roll back a failed HTML replacement. A crash between the two renames can still split the pair.
    with TemporaryDirectory(prefix=".trajviz-obs-rollback-", dir=destination.parent) as directory:
        backup = Path(directory) / "previous.json"
        staged_html = staged_json = None
        try:
            with staged_path(destination) as html_file, staged_path(json_path) as json_file:
                html_file.write_text(html, encoding="utf-8")
                json_file.write_text(contents, encoding="utf-8")
                with suppress(FileNotFoundError):
                    copy2(json_path, backup, follow_symlinks=False)
                staged_html, staged_json = html_file.stat(), json_file.stat()
        except (OSError, KeyboardInterrupt):
            # A stop signal may arrive just after either rename succeeds.
            if _installed(json_path, staged_json) and not _installed(destination, staged_html):
                if backup.exists() or backup.is_symlink():
                    backup.replace(json_path)
                else:
                    json_path.unlink(missing_ok=True)
            raise


def _protect_outputs(database: Path, credentials: Path | None, destination: Path, json_path: Path | None) -> None:
    database = database.resolve()
    sidecars = [database.with_name(database.name + suffix) for suffix in ("-wal", "-shm", "-journal")]
    protected = [database, *sidecars, _VIEWER, _VIEWER.with_name("report.schema.json")]
    if (registry := registry_path(credentials, required=False)) is not None:
        protected.append(registry)
    try:
        outputs = [destination]
        if json_path != destination:
            outputs.append(lock_path(destination))
            protected.append(live_json_path(database))
            if json_path is not None:
                protect_inputs(outputs, [json_path])
                outputs.append(json_path)
        protect_inputs(outputs, protected)
    except BridgeError as exc:
        raise ValueError(
            "Report output would replace the source database, a SQLite sidecar, a credential or format file, "
            "or another report output."
        ) from exc
    for path in outputs:
        if path.is_dir():
            raise IsADirectoryError(f"Report output is a directory: {path}")


def render_private_html(payload: dict, network: dict) -> str:
    """Keep the extra data separate from the portable usage report."""
    private = {**network, "generated_at": datetime.now(UTC).isoformat(timespec="seconds")}
    data = report_json(private, compact=True).replace("<", r"\u003c")
    if len(data) > _MAX_VIEWER_DATA:
        raise ReportTooLarge("The IP list exceeds the 5 MiB viewer limit. Use addresses --json or shorten the window.")
    marker = "<!-- private-network -->"
    html = render_html(payload)
    if html.count(marker) != 1:
        raise ValueError("Invalid private report template.")
    block = f"{_PRIVATE_BLOCK}{data}</script>"
    return html.replace(marker, block, 1)


@contextmanager
def _private_writer(destination: Path, database: Path, credentials: Path | None) -> Iterator[Path]:
    destination = destination.expanduser().absolute()
    if destination.suffix.lower() not in {".htm", ".html"}:
        raise ValueError("Use a dedicated .html file for the private address report.")
    _protect_outputs(database, credentials, destination, None)
    with writer_lock(destination):
        # Never turn an existing shared report or unrelated HTML file into an IP listing.
        if destination.exists():
            if not destination.is_file():
                raise ValueError("Use a regular file for the private address report.")
            with destination.open("rb") as existing:
                header = existing.read(65536)
            if header and _PRIVATE_BLOCK.encode() not in header:
                raise ValueError("Use a dedicated file for the private address report. The existing file is not private.")
        yield destination


def validate_live_outputs(database: Path, credentials: Path | None, private_html: Path | None) -> None:
    """Check the report destinations before opening or pruning the event database."""
    destination = live_json_path(database)
    _protect_outputs(database, credentials, destination, destination)
    if private_html is not None:
        with _private_writer(private_html, database, credentials):
            pass


def write_private_html(html: str, destination: Path, *, database: Path, credentials: Path | None = None) -> None:
    with _private_writer(destination, database, credentials) as target, staged_path(target) as staged:
        staged.write_text(html, encoding="utf-8")


def export_report(payload: dict, destination: Path, *, database: Path, as_html: bool,
                  credentials: Path | None = None) -> Path:
    destination = destination.expanduser().absolute()
    json_path = _html_json_path(destination) if as_html else destination
    _protect_outputs(database, credentials, destination, json_path)
    html = render_html(payload) if as_html else None
    contents = report_json(payload)
    destination.parent.mkdir(parents=True, exist_ok=True)
    if html is None:
        with staged_path(json_path) as staged:
            staged.write_text(contents, encoding="utf-8")
    else:
        with writer_lock(destination):
            _write_html_pair(destination, html, json_path, contents)
    return destination
