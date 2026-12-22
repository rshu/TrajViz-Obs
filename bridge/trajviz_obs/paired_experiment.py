"""Read and validate local paired prompt experiment evidence."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from .cli import register
from .errors import BridgeError
from .outputs import protect_inputs, staged_path
from .paired_experiment_alignment import MAX_PAIRED_EVENTS

MAX_STUDY_BYTES = 16 * 1024 * 1024
MAX_PAIRS = 96
MAX_TEXT = 256 * 1024
OPERATIONS = frozenset({"remove", "rewrite", "compress", "replace", "reorder", "add", "model"})
LEVELS = frozenset({"request", "agent"})
PROMPT_SCOPES = frozenset({"request_messages", "submitted_prompt"})
DOWNSTREAM_STAGES = ("source", "behavior", "build", "launch", "interaction")
_DOWNSTREAM_STATUSES = frozenset({"observed", "pass", "fail", "blocked", "not_run"})
_STUDY_INPUTS = ("agent-results.json", "request-results.json", "private-trial-evidence.tar.gz")


def _invalid(field: str, expectation: str) -> None:
    raise BridgeError("invalid_ab_study", f"{field} {expectation}.")


def _object(value, field: str) -> dict:
    if not isinstance(value, dict):
        _invalid(field, "must be an object")
    return value


def _text(value, field: str, *, limit: int = 256, nullable: bool = False) -> str | None:
    if value is None and nullable:
        return None
    if not isinstance(value, str) or len(value) > limit or (not nullable and not value.strip()):
        _invalid(field, f"must be text of at most {limit:,} characters")
    try:
        value.encode("utf-8")
    except UnicodeError:
        _invalid(field, "contains invalid Unicode")
    return value


def _metric(value, field: str, *, integer: bool = True, nullable: bool = False):
    if value is None and nullable:
        return None
    types = (int,) if integer else (int, float)
    if type(value) not in types or not 0 <= value <= (2**53 - 1):
        _invalid(field, "must be a nonnegative " + ("integer" if integer else "number"))
    return value


def _checks(value, field: str) -> dict | None:
    if value is None:
        return None
    counts = _object(value, field)
    passed = _metric(counts.get("passed"), f"{field}.passed")
    total = _metric(counts.get("total"), f"{field}.total")
    if passed > total:
        _invalid(field, "has more passing checks than total checks")
    return {"passed": passed, "total": total}


def _observations(value, field: str) -> list[dict]:
    """Keep only bounded, structured tool observations, separate from final grades."""
    if not isinstance(value, list) or len(value) > 16:
        _invalid(field, "must contain at most 16 tool observations")
    results = []
    for item in value:
        item = _object(item, field)
        kind, status = item.get("kind"), item.get("status")
        if kind not in ("test", "build") or status not in ("passed", "failed", "unknown"):
            _invalid(field, "contains an unknown tool observation")
        passed = _metric(item.get("passed"), field, nullable=True)
        total = _metric(item.get("total"), field, nullable=True)
        if (passed is not None and total is not None and passed > total
                or kind == "test" and status == "passed" and (not total or passed != total)
                or kind == "build" and (passed is not None or total is not None)):
            _invalid(field, "contains inconsistent counts")
        results.append({"kind": kind, "status": status, "passed": passed, "total": total})
    return results


def _events(value, field: str) -> list[dict]:
    if not isinstance(value, list) or len(value) > MAX_PAIRED_EVENTS:
        _invalid(field, f"must be an array of at most {MAX_PAIRED_EVENTS} events")
    events = []
    previous = -1
    for position, item in enumerate(value):
        address = f"{field}[{position}]"
        event = _object(item, address)
        step = _metric(event.get("step"), f"{address}.step")
        if step < previous:
            _invalid(field, "must keep events in step order")
        previous = step
        row = {"step": step}
        for key in ("agent", "action", "status"):
            row[key] = _text(event.get(key), f"{address}.{key}")
        for key, limit in (("detail", 4096), ("phase", 256), ("scope", 1024), ("target", 1024)):
            row[key] = _text(event.get(key), f"{address}.{key}", limit=limit, nullable=True)
        if "observations" in event:
            row["observations"] = _observations(event["observations"], f"{address}.observations")
        events.append(row)
    return events


def _downstream(value, field: str) -> dict:
    stages = _object(value, field)
    if set(stages) - set(DOWNSTREAM_STAGES):
        _invalid(field, "contains an unknown stage")
    evidence = {}
    for stage in DOWNSTREAM_STAGES:
        if stage not in stages:
            continue
        address = f"{field}.{stage}"
        record = _object(stages[stage], address)
        status = _text(record.get("status"), f"{address}.status")
        if status not in _DOWNSTREAM_STATUSES:
            _invalid(f"{address}.status", "must be a supported evidence status")
        evidence[stage] = {
            "status": status,
            "detail": _text(record.get("detail"), f"{address}.detail", limit=1600, nullable=True),
            "detail_zh": _text(record.get("detail_zh"), f"{address}.detail_zh", limit=1600, nullable=True),
        }
    return evidence


def _arm(value, field: str) -> dict:
    row = _object(value, field)
    passed = row.get("passed")
    if passed is not None and type(passed) is not bool:
        _invalid(f"{field}.passed", "must be a boolean or null")
    arm = {
        "id": _text(row.get("id"), f"{field}.id"),
        "prompt": _text(row.get("prompt"), f"{field}.prompt", limit=MAX_TEXT, nullable=True),
        "response": _text(row.get("response"), f"{field}.response", limit=MAX_TEXT, nullable=True),
        "passed": passed,
        "outcome": _text(row.get("outcome"), f"{field}.outcome", limit=4096, nullable=True),
        "checks": _checks(row.get("checks"), f"{field}.checks"),
        "requests": _metric(row.get("requests"), f"{field}.requests", nullable=True),
        "tokens": _metric(row.get("tokens"), f"{field}.tokens", nullable=True),
        "elapsed_seconds": _metric(row.get("elapsed_seconds"), f"{field}.elapsed_seconds", integer=False, nullable=True),
        "cost_usd": _metric(row.get("cost_usd"), f"{field}.cost_usd", integer=False, nullable=True),
        "events": _events(row.get("events", []), f"{field}.events"),
    }
    if row.get("downstream") is not None:
        arm["downstream"] = _downstream(row["downstream"], f"{field}.downstream")
    return arm


def _pair(value, field: str) -> dict:
    row = _object(value, field)
    pair = {key: _text(row.get(key), f"{field}.{key}") for key in ("id", "task", "model", "level", "operation")}
    if pair["level"] not in LEVELS or pair["operation"] not in OPERATIONS:
        _invalid(field, "must specify a supported execution level and operation")
    prompt_scope = _text(row.get("prompt_scope"), f"{field}.prompt_scope", nullable=True)
    if prompt_scope is not None and prompt_scope not in PROMPT_SCOPES:
        _invalid(f"{field}.prompt_scope", "must describe the recorded prompt boundary")
    repeat = _metric(row.get("repeat"), f"{field}.repeat")
    if repeat < 1:
        _invalid(f"{field}.repeat", "must be at least one")
    controls = _object(row.get("controls", {}), f"{field}.controls")
    if len(controls) > 24 or any(value is not None and type(value) is not bool for value in controls.values()):
        _invalid(f"{field}.controls", "must have at most 24 boolean or null entries")
    controls = {_text(key, f"{field}.controls key", limit=120): value for key, value in controls.items()}
    baseline = _arm(row.get("baseline"), f"{field}.baseline")
    variant = _arm(row.get("variant"), f"{field}.variant")
    if baseline["id"] == variant["id"]:
        _invalid(field, "must identify distinct baseline and variant trials")
    if pair["level"] == "request" and (baseline["events"] or variant["events"]):
        _invalid(field, "cannot attach an agent trajectory to a request-only experiment")
    return {**pair, "repeat": repeat, "prompt_scope": prompt_scope,
            "controls": controls, "baseline": baseline, "variant": variant}


def validate_study(value) -> dict:
    document = _object(value, "Study")
    version = document.get("schema_version")
    if type(version) is not int or version != 1:
        _invalid("Study schema_version", "must be 1")
    rows = document.get("pairs")
    if not isinstance(rows, list) or not 1 <= len(rows) <= MAX_PAIRS:
        _invalid("Study pairs", f"must be an array of 1 to {MAX_PAIRS} recorded pairs")
    pairs = [_pair(value, f"Pair {index}") for index, value in enumerate(rows, 1)]
    if len({pair["id"] for pair in pairs}) != len(pairs):
        _invalid("Study", "contains duplicate pair IDs")
    return {"schema_version": 1, "pairs": pairs}


def _unique_keys(items):
    fields = dict(items)
    if len(fields) != len(items):
        raise ValueError("Duplicate JSON keys")
    return fields


def parse_study(data: bytes) -> dict:
    """Parse a bounded portable study supplied directly or through local upload."""
    if not isinstance(data, bytes) or len(data) > MAX_STUDY_BYTES:
        _invalid("Study file", "must be JSON of at most 16 MiB")
    try:
        document = json.loads(data, object_pairs_hook=_unique_keys)
    except (ValueError, RecursionError) as exc:
        raise BridgeError("invalid_ab_study", "Study file must contain valid JSON with unique keys.") from exc
    return validate_study(document)


def read_study(path: Path) -> dict:
    source = path.expanduser()
    if source.is_dir():
        from .paired_experiment_study import read_model_study

        study = validate_study(read_model_study(source))
        _study_bytes(study)
        return study
    if not source.is_file():
        raise BridgeError("not_found", "Provide a paired study JSON file or a model comparison results directory.")
    return read_study_file(source)


def read_study_file(source: Path) -> dict:
    """Read only enough of a portable file to validate the study's size limit."""
    try:
        with source.open("rb") as stream:
            return parse_study(stream.read(MAX_STUDY_BYTES + 1))
    except OSError as exc:
        raise BridgeError("invalid_ab_study", "Could not read the paired study file.") from exc


def _study_bytes(study: dict) -> bytes:
    payload = (json.dumps(study, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8")
    if len(payload) > MAX_STUDY_BYTES:
        _invalid("Study file", "must be at most 16 MiB")
    return payload


def add_parser(sub: argparse._SubParsersAction) -> None:
    command = sub.add_parser("ab-study", help="Export a local model comparison as a portable A/B study.")
    command.add_argument("--source", type=Path, required=True, help="The comparison results directory.")
    command.add_argument("--output", type=Path, required=True, help="The private study JSON file to create.")


@register("ab-study")
def _export(args: argparse.Namespace) -> dict:
    source = args.source.expanduser()
    output = args.output.expanduser().absolute()
    if not source.is_dir():
        raise BridgeError("not_found", "Provide a model comparison results directory.")
    if output.suffix.lower() != ".json" or output.is_dir():
        raise BridgeError("bad_output", "Give an output JSON filename.")
    protect_inputs([output], [source / name for name in _STUDY_INPUTS])
    study = read_study(source)
    payload = _study_bytes(study)
    try:
        with staged_path(output) as temporary:
            temporary.write_bytes(payload)
    except OSError as exc:
        raise BridgeError("bad_output", "Could not write the paired study JSON file.") from exc
    return {"path": str(output), "pairs": len(study["pairs"]), "bytes": len(payload)}
