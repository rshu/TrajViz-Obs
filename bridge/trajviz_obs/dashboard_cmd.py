"""``dashboard`` and ``converge``: TrajViz's Insight and Converge dashboards on 127.0.0.1.

Both print ``{"url": …}`` as their one stdout line once the server is up, then serve until terminated. Claude
Code's process API starts children with stdin already closed, so EOF must not stop a managed dashboard.
Standalone pipe owners can opt into EOF shutdown with ``--exit-on-stdin``. The Insight dashboard opens with the session already
loaded: a page-load event sets the trajectory file control to the transcript, using the dashboard's own
file-change loading chain when available. Files keep their real paths; directories use an explicit manifest or private display export
whose callbacks read the original source. A missing ``app`` extra is reported as
``missing_extra``, and a ``--port`` already in use as ``port_busy`` (checked before the app is built), before
anything else is printed.
"""

from __future__ import annotations

import argparse
import contextlib
import inspect
import ipaddress
import json
import os
import re
import signal
import socket
import sys
import tempfile
import threading
from pathlib import Path
from types import ModuleType
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from agent_trajviz import LoadError

from telemetry_protocol import ADAPTERS

from .cli import register
from .compat import (
    dashboard_server_options,
    dashboard_window_callback,
    input_path,
    install_attribution_guard,
    load_plugins,
    load_run,
    protect_run_outputs,
    resolve_input_path,
    write_dashboard_report,
)
from .dashboard_ui import configure_insight, decorate_dashboard, presentation
from .dashboard_usage import DashboardUsage
from .errors import BridgeError
from .outputs import protect_inputs
from .sessions import _positive_int, capture_session_id

if TYPE_CHECKING:
    import gradio as gr

#: Fallback for an app without its own file-change loader. Never install this alongside the native
#: change -> inspect sessions -> click Load chain: a slow inspection would otherwise race this timer
#: and run the whole load (report, sidebar, attribution) twice.
PRELOAD_JS = (
    "() => { let clicked = false;"
    " document.addEventListener('click', (e) => {"
    " if (e.target instanceof Element && e.target.closest('#tv-load-btn')) clicked = true; }, true);"
    " setTimeout(() => { if (clicked) return;"
    " const b = document.querySelector('#tv-load-btn button, #tv-load-btn'); if (b) b.click(); }, 1500); }"
)


def _dashboard() -> ModuleType:
    """``agent_trajviz.dashboard``; its import raises ``MissingExtraError`` without the ``app`` extra."""
    install_attribution_guard()
    from agent_trajviz import dashboard

    return dashboard


def _trajectory_file(app: gr.Blocks) -> gr.File | None:
    import gradio as gr

    for block in app.blocks.values():
        if isinstance(block, gr.File) and str(block.label or "").startswith("Trajectory"):
            return block
    return None


def _loads_on_file_change(app: gr.Blocks, file: gr.File) -> bool:
    """Whether a native load action belongs to this file's change-event chain.

    The optional capture selector adds an inspection callback before clicking Load. Follow that
    dependency rather than timing it or relying on the inspector's name, which the capture shim wraps.
    Explicit button clicks and selector changes remain independent user actions.
    """
    for callback in app.fns.values():
        js = callback.js or ""
        clicks_load = "tv-load-btn" in js and ".click(" in js
        if not clicks_load and getattr(callback.fn, "__name__", "") != "_do_load":
            continue
        seen = set()
        while callback is not None:
            if any(tuple(target) == (file._id, "change") for target in callback.targets):
                return True
            previous = callback.trigger_after
            if previous is None or previous in seen:
                break
            seen.add(previous)
            callback = app.fns.get(previous)
    return False


def _add_preload(app: gr.Blocks, transcript_path: str) -> bool:
    """Add the page-load preload of *transcript_path* to *app*; ``False`` when the file control is not found."""
    import gradio as gr

    file = _trajectory_file(app)
    if file is None:
        return False
    # Without this Gradio hands TrajViz a copy in its cache folder, where the sub-agent logs are not.
    gr.set_static_paths([transcript_path])
    fallback = None if _loads_on_file_change(app, file) else PRELOAD_JS
    with app:
        app.load(fn=lambda: transcript_path, outputs=[file], js=fallback)
    return True


def _apply_context_window(app: gr.Blocks, transcript_path: str, window: int | None, *,
                          session_id: str | None = None, display_path: str | None = None,
                          request_capture_root: Path | None = None,
                          request_session_id: str | None = None) -> None:
    """Apply bridge evidence quality and scope host context options to the selected transcript."""
    callbacks = [block for block in app.fns.values()
                 if getattr(block.fn, "__module__", "") == "agent_trajviz.insight.ui.load"
                 and getattr(block.fn, "__name__", "") == "_do_load"]
    if len(callbacks) != 1:
        raise BridgeError("dashboard_incompatible", "TrajViz's dashboard loader changed; cannot preserve the "
                          "Claude Code context window. Update the plugin or use /obs context.")
    callbacks[0].fn = dashboard_window_callback(callbacks[0].fn, transcript_path, window,
                                               session_id=session_id, display_path=display_path,
                                               request_capture_root=request_capture_root,
                                               request_session_id=request_session_id)


def _capture_session(run) -> str | None:
    native = run.raw.get("metadata") or {}
    telemetry = run.raw.get("_otel") or {}
    return telemetry.get("session_id") or native.get("session_id") or next(
        (step.get("session_id") for step in run.steps if not step.get("is_sub_agent") and step.get("session_id")), None)


def _upload_path(upload_obj) -> str | None:
    if isinstance(upload_obj, str):
        return upload_obj
    return upload_obj.get("path") if isinstance(upload_obj, dict) else getattr(upload_obj, "name", None)


def _apply_capture_default(app: gr.Blocks, transcript_path: str, display_path: str, session_id: str | None) -> None:
    if session_id is None and display_path == transcript_path:
        return
    callbacks = [block for block in app.fns.values()
                 if getattr(block.fn, "__module__", "") == "agent_trajviz.insight.ui.load"
                 and getattr(block.fn, "__name__", "") == "_inspect_sessions"]
    if len(callbacks) != 1:
        raise BridgeError("dashboard_incompatible", "TrajViz's capture selector changed; cannot preload this session.")
    original = callbacks[0].fn
    target = Path(display_path).resolve()

    def inspect_sessions(upload_obj):
        path = _upload_path(upload_obj)
        if not path or Path(path).resolve() != target:
            return original(upload_obj)
        result = original(transcript_path)
        choices = result.get("choices", []) if isinstance(result, dict) else []
        identities = {choice[1] if isinstance(choice, (tuple, list)) else choice for choice in choices}
        return {**result, "value": session_id} if session_id is not None and session_id in identities else result

    callbacks[0].fn = inspect_sessions


def _cached_label_notice(transcript_path: str, labels_path: str, *, session_id: str | None = None, run=None) -> str | None:
    """An old native label layout must not silently describe different normalized steps.

    Labels may cover only a prefix or assistant steps, so total counts are not an identity check.
    Every format and normalized export uses the same identity checks.
    """
    notice = "Cached labels use an earlier step layout. Run /obs label again to refresh them."
    try:
        run = run if run is not None else load_run(transcript_path, **({"session_id": session_id} if session_id else {}))
        if session_id is not None and _capture_session(run) != session_id:
            return notice
        document = json.loads(Path(labels_path).read_text(encoding="utf-8"))
        if not isinstance(document, dict) or not isinstance(document.get("steps"), list):
            return notice
        for label in document["steps"]:
            if not isinstance(label, dict):
                return notice
            index = label.get("index")
            if type(index) is not int or not 0 <= index < len(run.steps):
                return notice
            step = run.steps[index]
            if (type(label.get("raw_index")) is not int or label["raw_index"] != step.get("raw_index")
                    or label.get("role") != step.get("role")
                    or label.get("agent", label.get("executor_id", "")) != (step.get("agent") or "")):
                return notice
            for key in ("session_id", "time_created_ms"):
                if label.get(key) not in (None, "") and label[key] != step.get(key):
                    return notice
    except (OSError, ValueError, KeyError, TypeError, LoadError, BridgeError):
        return "Cached labels could not be restored. Run /obs label again, or load a labels file manually."
    return None


def _add_labels_preload(app: gr.Blocks, transcript_path: str, labels_path: str, *,
                        session_id: str | None = None, display_path: str | None = None) -> bool:
    """Restore labels through the native reset/change handlers, after its normal trajectory reset.

    The reset runs after loading and sees the actual trajectory state. Source and session identity
    must match before supplying the sidecar to the existing five-chart label handler.
    """
    import gradio as gr
    from agent_trajviz import Trajectory

    trajectory_file = _trajectory_file(app)
    label_files = [block for block in app.blocks.values()
                   if isinstance(block, gr.File) and block.label == "Labels (optional)"]
    if trajectory_file is None or len(label_files) != 1:
        return False
    labels_file = label_files[0]
    callbacks = [block for block in app.fns.values()
                 if getattr(block.fn, "__module__", "") == "agent_trajviz.insight.ui.overview_tab"
                 and getattr(block.fn, "__name__", "") == "_reset_labels"
                 and not block.inputs and block.outputs and block.outputs[-1] is labels_file]
    if len(callbacks) != 1 or inspect.signature(callbacks[0].fn).parameters:
        return False
    loaders = [block for block in app.fns.values() if getattr(block.fn, "__name__", "") == "_do_load"]
    if len(loaders) != 1:
        return False
    loader = loaders[0]
    slots = inspect.getclosurevars(loader.fn).nonlocals.get("slots")
    state_run = slots.get("state_run") if isinstance(slots, dict) else None
    selectors = [block for block in loader.inputs if isinstance(block, gr.Dropdown) and block.label == "Captured session"]
    if not isinstance(state_run, gr.State) or state_run not in loader.outputs or len(selectors) != 1:
        return False
    callback = callbacks[0]
    reset = callback.fn
    selected = Path(display_path or transcript_path).resolve()
    source = Path(transcript_path).resolve()
    try:
        initial = load_run(transcript_path, **({"session_id": session_id} if session_id else {}))
    except LoadError as exc:
        if session_id is None and exc.code == "ambiguous_session":
            return False
        raise
    expected_session = session_id or _capture_session(initial)

    def reset_labels(upload_obj, captured_session=None, loaded_run=None):
        path = _upload_path(upload_obj)
        actual_source = input_path(loaded_run) if isinstance(loaded_run, Trajectory) else None
        same_run = (bool(path) and Path(path).resolve() == selected and actual_source is not None
                    and actual_source.resolve() == source and _capture_session(loaded_run) == expected_session
                    and (not captured_session or captured_session == expected_session))
        outputs = list(reset())
        notice = _cached_label_notice(transcript_path, labels_path, session_id=expected_session,
                                      run=loaded_run) if same_run else None
        outputs[-1] = gr.update(value=labels_path if same_run and notice is None else None)
        if notice:
            # The rejected sidecar never reaches the native label badge callback.
            gr.Warning(notice)
            outputs[1] = f"<div style='padding:1em;color:var(--ov-muted);'>{notice}</div>"
        return tuple(outputs)

    gr.set_static_paths([labels_path])
    callback.fn = reset_labels
    callback.inputs = [trajectory_file, selectors[0], state_run]
    callback.targets = [(None, "then")]
    callback.trigger_after = loader._id
    return True


def _display_source(transcript_path: str, session_id: str | None, display_path: str | None):
    """A Gradio-compatible file; analysis still reads the original selected source."""
    source = Path(transcript_path).absolute()
    if display_path is not None:
        display = Path(display_path).absolute()
        if not display.is_file():
            raise BridgeError("not_found", f"No such dashboard display file: {display}", path=str(display))
        return str(display), None
    if source.is_file():
        if session_id is not None:
            load_run(str(source), session_id=session_id)
        return str(source), None
    if not source.is_dir():
        raise BridgeError("not_found", f"No such transcript: {source}", path=str(source))
    manifests = [source / name for name in ("manifest.json", "otlp-manifest.json") if (source / name).is_file()]
    if session_id is None and len(manifests) == 1:
        from agent_trajviz import list_sessions

        try:
            if list_sessions(str(source)):
                return str(manifests[0]), None
        except LoadError:
            pass
    run = load_run(str(source), session_id=session_id)
    if run.format == "otlp" and len(manifests) == 1:
        return str(manifests[0]), None
    temporary = tempfile.TemporaryDirectory(prefix="trajviz-obs-dashboard-")
    try:
        display = Path(temporary.name) / "trajectory.json"
        display.write_text(json.dumps(run.to_dict(include_raw=True), allow_nan=False), encoding="utf-8")
        return str(display), temporary
    except BaseException:
        temporary.cleanup()
        raise


def build_preloaded_insight(transcript_path: str | None, *, window: int | None = None,
                            labels_path: str | None = None, session_id: str | None = None,
                            display_path: str | None = None, dark: bool = False,
                            inline_plotly: bool = False, prompt_capture_root: Path | None = None,
                            prompt_session_id: str | None = None, prompt_claude_raw: Path | None = None,
                            prompt_live_source: Path | None = None,
                            request_capture_root: Path | None = None,
                            request_session_id: str | None = None,
                            ab_study: dict | None = None, verification_history: tuple = ()) -> gr.Blocks:
    """Build Insight with an optional preloaded trajectory and paired study."""
    display, temporary = _display_source(transcript_path, session_id, display_path) if transcript_path else (None, None)
    try:
        app = _dashboard().insight_app()
        from .label_quality import install_chart

        install_chart()
        preloaded = labels_preloaded = False
        if transcript_path is not None and display is not None:
            alias = display if Path(display).resolve() != Path(transcript_path).resolve() else None
            _apply_context_window(app, transcript_path, window, session_id=session_id, display_path=alias,
                                  request_capture_root=request_capture_root, request_session_id=request_session_id)
            _apply_capture_default(app, transcript_path, display, session_id)
            preloaded = _add_preload(app, display)
            labels_preloaded = labels_path is not None and _add_labels_preload(
                app, transcript_path, labels_path, session_id=session_id, display_path=display)
            from .prompt_explorer import mount_prompt_explorer

            mount_prompt_explorer(app, transcript_path=transcript_path, session_id=prompt_session_id,
                                  capture_root=prompt_capture_root, claude_raw=prompt_claude_raw,
                                  live_source=prompt_live_source)
        configure_insight(app, dark=dark, inline_plotly=inline_plotly, ab_study=ab_study,
                          verification_history=verification_history)
        if ab_study is not None and transcript_path is None:
            import gradio as gr

            for block in app.children:
                if isinstance(block, gr.Tabs):
                    comparison = next((tab for tab in block.children if tab.label == "Comparison"), None)
                    if comparison is not None:
                        comparison.id = "obs-paired-comparison"
                        block.selected = comparison.id
                        break
        page = decorate_dashboard(app, "insight", dark=dark)
        page._obs_display_path, page._obs_display_owner = display, temporary
        page._obs_preloaded, page._obs_labels_preloaded = preloaded, labels_preloaded
        return page
    except BaseException:
        if temporary is not None:
            temporary.cleanup()
        raise


def _check_port(port: int | None) -> None:
    """Raise ``BridgeError("port_busy")`` when 127.0.0.1 cannot bind *port*; ``None`` (Gradio picks one) passes.

    Run before the app is built, so no other ``OSError`` is reported as the port. The probe binds with
    ``SO_REUSEADDR`` as Gradio's own check does, so a port whose old connections are still closing counts as free.
    """
    if port is None:
        return
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("127.0.0.1", port))
        except OSError as exc:
            raise BridgeError("port_busy", f"Port {port} on 127.0.0.1 is in use or cannot be bound; pass another "
                              "--port, or none to take a free one.", port=port) from exc


def _announce(url: str, **extra: object) -> None:
    sys.stdout.write(json.dumps({"url": url, **extra}) + "\n")
    sys.stdout.flush()


def _wait_for_shutdown(*, exit_on_stdin: bool) -> None:
    """Keep a managed child alive even with DEVNULL stdin; close its app cleanly on SIGTERM or Ctrl-C."""
    if exit_on_stdin:
        if sys.stdin is not None:
            for _ in sys.stdin:
                pass
        return
    stopped = threading.Event()
    previous = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        for sig in previous:
            signal.signal(sig, lambda _signum, _frame: stopped.set())
        stopped.wait()
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


def _attach_usage(app: gr.Blocks, usage: DashboardUsage | None, kind: str) -> None:
    if usage is None:
        return
    try:
        usage.attach(app, kind)
    except Exception as exc:  # noqa: BLE001 - optional telemetry must not prevent the dashboard from starting
        print(f"Could not attach usage telemetry ({type(exc).__name__}).", file=sys.stderr)


def _origin_host(origin: str) -> str:
    """Accept only HTTP(S) origins, never credentials, paths or arbitrary header text."""
    if not re.fullmatch(r"https?://(?:[a-z0-9_.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?", origin, re.IGNORECASE | re.ASCII):
        raise ValueError("Invalid dashboard origin")
    parsed = urlsplit(origin)
    host = (parsed.hostname or "").rstrip(".")
    if not host or parsed.port == 0:  # .port also checks the upper bound.
        raise ValueError("Invalid dashboard host or port")
    if re.fullmatch(r"[0-9]+(?:\.[0-9]+){3}", host):
        ipaddress.IPv4Address(host)  # Reject invalid dotted quads before Gradio builds file URLs.
    return host


def _proxy_origin() -> str:
    """Optional override for gateways that replace the browser's Host with a loopback name."""
    path = Path.home() / ".config" / "trajviz-obs" / "dashboard-proxy-origin"
    try:
        origin = path.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        origin = ""
    origin = (origin or os.environ.get("TRAJVIZ_DASHBOARD_PROXY_ORIGIN", "").strip()).rstrip("/")
    if origin:
        try:
            _origin_host(origin)
        except ValueError:
            print("Ignoring invalid dashboard proxy origin. Expected an HTTP(S) origin only.", file=sys.stderr)
            return ""
    return origin


def _local_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return address.is_loopback or address.is_unspecified


class _ProxyRootMiddleware:
    """Restore the WebIDE's stripped /proxy/<port> prefix without changing direct or SSH URLs."""

    def __init__(self, app, blocks: gr.Blocks, origin: str):
        self.app = app
        self.blocks = blocks
        self.origin = origin

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        from starlette.datastructures import Headers
        from starlette.responses import PlainTextResponse

        headers = Headers(raw=scope["headers"])
        origin = self.origin
        if not origin:
            host = headers.get("x-forwarded-host", "").partition(",")[0].strip() or headers.get("host", "")
            proto = headers.get("x-forwarded-proto", "").partition(",")[0].strip() or "https"
            if host:
                try:
                    if not _local_host(_origin_host(f"{proto}://{host}")):
                        origin = f"{proto}://{host}"
                except ValueError:
                    return await PlainTextResponse("Invalid dashboard origin", status_code=400)(scope, receive, send)

        # Gradio's page reads root_path, but queued file downloads resolve the URL from headers.
        # Supply the same root to both, scoped to this request even while other clients use SSH.
        if origin or "x-gradio-server" in headers:
            scope = dict(scope)
            adjusted = headers.mutablecopy()
            del adjusted["x-gradio-server"]
            if origin:
                # Gradio may choose the port at launch or put its own SSR server in front.
                port = urlsplit(getattr(self.blocks, "local_url", "") or "").port
                port = port or getattr(self.blocks, "server_port", None) or scope["server"][1]
                # Gradio recognizes absolute roots only with a lowercase scheme.
                root = f"{origin.lower()}/proxy/{port}"
                scope["root_path"] = root
                del adjusted["x-forwarded-host"]
                del adjusted["x-forwarded-proto"]
                adjusted["x-gradio-server"] = root
            scope["headers"] = adjusted.raw
        await self.app(scope, receive, send)


def _launch_options(app: gr.Blocks, port: int | None) -> dict:
    """Register before startup and respect an existing Gradio mount point."""
    from starlette.middleware import Middleware

    options = dashboard_server_options(port)
    if not getattr(app, "root_path", ""):
        middleware = Middleware(_ProxyRootMiddleware, blocks=app, origin=_proxy_origin())
        options["app_kwargs"] = {"middleware": [middleware]}
    return options


def _validated_labels(path: Path, *, cached: bool) -> str | None:
    """Keep rejected cache files out of Gradio's allowed paths. Explicit inputs stay strict."""
    import agent_trajviz as tv

    try:
        if cached and path.is_symlink():
            return None
        if not path.is_file():
            if cached:
                return None
            raise BridgeError("not_found", f"No such labels sidecar: {path}", path=str(path))
        tv.label_views(path)
        return str(path.resolve(strict=True))
    except (LoadError, OSError, ValueError, TypeError, KeyError, IndexError, AttributeError,
            OverflowError, RecursionError) as exc:
        if cached:
            return None
        if isinstance(exc, (LoadError, OSError)):
            raise
        # The upstream loader assumes a mapping and can leak structural errors for valid JSON.
        raise LoadError("Invalid labels sidecar.", code="invalid_labels", path=str(path)) from exc


def serve_insight(transcript_path: str | None, port: int | None, *, exit_on_stdin: bool = False,
                  window: int | None = None, labels_path: str | None = None, session_id: str | None = None,
                  cached_labels: bool = False,
                  display_path: str | None = None, dark: bool = False, inline_plotly: bool = False,
                  usage: DashboardUsage | None = None, prompt_capture_root: Path | None = None,
                  prompt_session_id: str | None = None, prompt_claude_raw: Path | None = None,
                  prompt_live_source: Path | None = None, request_capture_root: Path | None = None,
                  request_session_id: str | None = None, ab_study: dict | None = None,
                  verification_history: tuple = ()) -> None:
    """Serve the preloaded Insight dashboard until terminated; ``{"url"}`` is the first stdout line.

    When the preload cannot be wired (a TrajViz release changed the upload row) the dashboard still starts and
    the line carries ``"preloaded": false``.
    """
    _check_port(port)
    dashboard = _dashboard()
    supplied_labels = labels_path is not None
    if labels_path is not None:
        labels_path = _validated_labels(Path(labels_path), cached=cached_labels)
    app = build_preloaded_insight(transcript_path, window=window, labels_path=labels_path,
                                  session_id=session_id, display_path=display_path,
                                  dark=dark, inline_plotly=inline_plotly, prompt_capture_root=prompt_capture_root,
                                  prompt_session_id=prompt_session_id, prompt_claude_raw=prompt_claude_raw,
                                  prompt_live_source=prompt_live_source, request_capture_root=request_capture_root,
                                  request_session_id=request_session_id, ab_study=ab_study,
                                  verification_history=verification_history)
    try:
        _attach_usage(app, usage, "dashboard")
        allowed = [path for path in (app._obs_display_path, labels_path) if path is not None]
        with contextlib.redirect_stdout(sys.stderr):  # Gradio's prints: the URL stays the first stdout line
            _, url, _ = app.launch(**_launch_options(app, port), prevent_thread_lock=True, quiet=True,
                                   allowed_paths=allowed,
                                   **presentation("insight", dashboard.insight_presentation()))
        _announce(url, **({"preloaded": False} if transcript_path is not None and not app._obs_preloaded else {}),
                  **({"labels_preloaded": app._obs_labels_preloaded} if supplied_labels else {}))
        _wait_for_shutdown(exit_on_stdin=exit_on_stdin)
    finally:
        try:
            with contextlib.redirect_stdout(sys.stderr):
                app.close()
        finally:
            if app._obs_display_owner is not None:
                app._obs_display_owner.cleanup()


def serve_converge(data_root: str, port: int | None, *, exit_on_stdin: bool = False,
                   usage: DashboardUsage | None = None) -> None:
    """Serve the Converge dashboard over *data_root* until terminated; ``{"url"}`` is the first stdout line."""
    _check_port(port)
    dashboard = _dashboard()
    app = decorate_dashboard(dashboard.converge_app(data_root=data_root), "converge")
    try:
        _attach_usage(app, usage, "converge")
        with contextlib.redirect_stdout(sys.stderr):  # Gradio's prints: the URL stays the first stdout line
            _, url, _ = app.launch(**_launch_options(app, port),
                                   prevent_thread_lock=True, quiet=True,
                                   **presentation("converge", dashboard.converge_presentation()))
        _announce(url)
        _wait_for_shutdown(exit_on_stdin=exit_on_stdin)
    finally:
        with contextlib.redirect_stdout(sys.stderr):
            app.close()


def _port(text: str) -> int:
    """``--port`` (an argparse type): a TCP port number from 1 to 65535."""
    try:
        value = int(text)
    except ValueError:
        value = 0
    if not 1 <= value <= 65535:
        raise argparse.ArgumentTypeError(f"expected a port number from 1 to 65535, got {text!r}")
    return value


def _usage_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--usage-adapter", choices=ADAPTERS, help=argparse.SUPPRESS)
    parser.add_argument("--usage-version", help=argparse.SUPPRESS)
    parser.add_argument("--usage-agent-version", help=argparse.SUPPRESS)


def add_parser(sub: argparse._SubParsersAction) -> None:
    port_help = "The port, 1 to 65535 (default: Gradio's first free one from 7860)."
    stdin_help = "Stop when stdin closes (standalone pipe use; default: serve until terminated)."
    p = sub.add_parser("dashboard", help="Open the preloaded Insight dashboard or write an offline HTML snapshot.")
    p.add_argument("--transcript", help="The session transcript.")
    p.add_argument("--verification-history", type=Path, action="append", metavar="JSON",
                   help="Earlier DevEco capture for Workflow claim context. Repeat for more runs.")
    p.add_argument("--ab-study", type=Path, help="A local paired study JSON file or model results directory.")
    p.add_argument("--window", type=_positive_int, default=None, help="The preloaded session's context window.")
    p.add_argument("--session-id", type=capture_session_id, help="The exact session inside a saved OTLP capture.")
    labels = p.add_mutually_exclusive_group()
    labels.add_argument("--labels", type=Path, help="A labels sidecar to preload in the live dashboard.")
    labels.add_argument("--cached-labels", type=Path, help=argparse.SUPPRESS)
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--port", type=_port, default=None, help=port_help)
    mode.add_argument("--html", type=Path, metavar="PATH", help="Write a standalone HTML snapshot and exit.")
    p.add_argument("--dark", action="store_true", help="Use a dark theme in the dashboard or HTML snapshot.")
    p.add_argument("--inline-plotly", action="store_true",
                   help="Make the browser's Export HTML download work offline (implied by --html).")
    p.add_argument("--exit-on-stdin", action="store_true", help=stdin_help)
    p.add_argument("--prompt-capture-root", type=Path, help=argparse.SUPPRESS)
    p.add_argument("--prompt-session-id", type=capture_session_id, help=argparse.SUPPRESS)
    p.add_argument("--prompt-claude-raw", type=Path, help=argparse.SUPPRESS)
    p.add_argument("--prompt-live-source", type=Path, help=argparse.SUPPRESS)
    p.add_argument("--request-capture-root", type=Path, help=argparse.SUPPRESS)
    p.add_argument("--request-session-id", type=capture_session_id, help=argparse.SUPPRESS)
    _usage_options(p)

    p = sub.add_parser("converge", help="The Converge comparison dashboard, until terminated.")
    p.add_argument("--data-root", required=True, help="The folder batch manifests may name files in.")
    p.add_argument("--port", type=_port, default=None, help=port_help)
    p.add_argument("--exit-on-stdin", action="store_true", help=stdin_help)
    _usage_options(p)


@register("dashboard")
def _serve_dashboard(args: argparse.Namespace) -> dict | None:
    usage = DashboardUsage.from_environment(args.usage_adapter, args.usage_version, args.usage_agent_version) if args.html is None else None
    history = ()
    if args.verification_history:
        if not args.transcript or args.html is not None:
            raise BridgeError("invalid_dashboard_options", "Verification history requires a live transcript dashboard.")
        from .workflow_experience import read_history

        load_plugins()
        history = read_history(args.verification_history)
    study = None
    if args.ab_study is not None:
        if args.html is not None:
            raise BridgeError("invalid_dashboard_options", "Paired studies are available in the live dashboard.")
        from .paired_experiment import read_study

        study = read_study(args.ab_study)
    if args.transcript is None:
        if study is None:
            raise BridgeError("invalid_dashboard_options", "Provide --transcript or --ab-study.")
        if any(value is not None for value in (args.html, args.labels, args.cached_labels, args.window, args.session_id,
                args.prompt_capture_root, args.prompt_session_id, args.prompt_claude_raw, args.prompt_live_source,
                args.request_capture_root, args.request_session_id)):
            raise BridgeError("invalid_dashboard_options", "The selected trajectory options require --transcript.")
        load_plugins()
        serve_insight(None, args.port, exit_on_stdin=args.exit_on_stdin, dark=args.dark,
                      inline_plotly=args.inline_plotly, usage=usage, ab_study=study)
        return None
    # The same directory selector accepted by /obs and /obs view must preload
    # its real parent file, so Gradio keeps its sibling subagent discovery.
    path = resolve_input_path(args.transcript)
    if not path.exists():
        raise BridgeError("not_found", f"No such transcript: {path}", path=str(path))
    load_plugins()  # as TrajViz's own dashboard command does on start, so the app reads plugins' formats
    if args.html is None:
        _dashboard()
    try:
        run = load_run(str(path), window_limit=args.window if args.html is not None else None,
                       session_id=args.session_id)
    except LoadError as exc:
        if args.html is not None or args.session_id is not None or exc.code != "ambiguous_session":
            raise
    labels = args.labels or args.cached_labels
    if args.html is not None:
        return _write_html(run, path, args.html.expanduser().absolute(), labels=labels, dark=args.dark)
    serve_insight(str(path), args.port, exit_on_stdin=args.exit_on_stdin,
                  window=args.window, labels_path=str(labels) if labels is not None else None,
                  cached_labels=args.cached_labels is not None,
                  session_id=args.session_id, dark=args.dark, inline_plotly=args.inline_plotly, usage=usage,
                  prompt_capture_root=args.prompt_capture_root, prompt_session_id=args.prompt_session_id,
                  prompt_claude_raw=args.prompt_claude_raw, prompt_live_source=args.prompt_live_source,
                  request_capture_root=args.request_capture_root, request_session_id=args.request_session_id,
                  ab_study=study, verification_history=history)
    return None


def _write_html(run, source: Path, destination: Path, *, labels: Path | None, dark: bool) -> dict:
    """Use TrajViz's atomic report writer and the bridge's source ownership checks."""
    from agent_trajviz._extras import require

    require("charts", "The HTML report")
    from agent_trajviz.insight.report import ReportError, write_report_file
    from agent_trajviz.insight.session import session_from_run

    from .native_quality import project_dashboard_session

    if destination.is_dir():
        raise BridgeError("bad_output", "Give an HTML file path instead of a folder.", path=str(destination))
    protect_run_outputs(run, [destination])
    if labels is not None:
        protect_inputs([destination], [labels])
    try:
        if not run.steps:
            raise ReportError("The trajectory has no steps.")
        session = project_dashboard_session(session_from_run(run, str(source)))
        write_dashboard_report(write_report_file, session, dest=str(destination), dark=dark, inline_plotly=True)
        return {"path": str(destination), "bytes": destination.stat().st_size}
    except (OSError, ReportError) as exc:
        raise BridgeError("bad_output", str(exc), path=str(destination)) from exc


@register("converge")
def _serve_converge(args: argparse.Namespace) -> None:
    usage = DashboardUsage.from_environment(args.usage_adapter, args.usage_version, args.usage_agent_version)
    _dashboard()
    root = Path(args.data_root).resolve()
    if not root.is_dir():
        raise BridgeError("not_found", f"No such folder: {root}", path=str(root))
    load_plugins()
    serve_converge(str(root), args.port, exit_on_stdin=args.exit_on_stdin, usage=usage)
