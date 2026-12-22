"""Align recorded A/B agent events while preserving each run's order."""

from __future__ import annotations

MAX_PAIRED_EVENTS = 240


def _identity(event: dict) -> tuple[str, str, str]:
    return (
        event.get("scope") or event["agent"],
        event["action"].strip().casefold(),
        event.get("target") or "",
    )


def _evidence(event: dict) -> tuple:
    # Two completed calls can have different test outcomes.
    return event["status"].strip().casefold(), event.get("detail"), event.get("observations") or []


def align_events(baseline: list[dict], variant: list[dict]) -> list[dict]:
    """Match by recorded action, scope and target, with ties broken by evidence.

    Step numbers can differ across runs. Phase labels describe the matched or
    unmatched actions and do not determine alignment.
    """
    n, m = len(baseline), len(variant)
    if max(n, m) > MAX_PAIRED_EVENTS:
        raise ValueError(f"Each A/B arm may contain at most {MAX_PAIRED_EVENTS} events.")

    baseline_keys, variant_keys = list(map(_identity, baseline)), list(map(_identity, variant))
    baseline_evidence, variant_evidence = list(map(_evidence, baseline)), list(map(_evidence, variant))
    scores = [[0] * (m + 1) for _ in range(n + 1)]
    matches = [[0] * m for _ in range(n)]
    # Each extra match outweighs all status/detail bonuses. Status agreement
    # then takes priority over identical detail when choosing among retries.
    status_weight = min(n, m) + 1
    match_weight = status_weight * status_weight
    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            score = max(scores[i + 1][j], scores[i][j + 1])
            if baseline_keys[i] == variant_keys[j]:
                a_status, a_detail, a_results = baseline_evidence[i]
                b_status, b_detail, b_results = variant_evidence[j]
                matches[i][j] = (
                    match_weight
                    + status_weight * bool(a_status and a_status == b_status)
                    + bool((a_detail or a_results) and a_detail == b_detail and a_results == b_results)
                )
                score = max(score, matches[i][j] + scores[i + 1][j + 1])
            scores[i][j] = score

    rows = []
    i = j = 0
    while i < n and j < m:
        if matches[i][j] and scores[i][j] == matches[i][j] + scores[i + 1][j + 1]:
            relation = "same" if baseline_evidence[i] == variant_evidence[j] else "changed"
            rows.append({"baseline": baseline[i], "variant": variant[j], "relation": relation})
            i += 1
            j += 1
        elif scores[i + 1][j] >= scores[i][j + 1]:
            rows.append({"baseline": baseline[i], "variant": None, "relation": "baseline_only"})
            i += 1
        else:
            rows.append({"baseline": None, "variant": variant[j], "relation": "variant_only"})
            j += 1

    rows.extend({"baseline": event, "variant": None, "relation": "baseline_only"} for event in baseline[i:])
    rows.extend({"baseline": None, "variant": event, "relation": "variant_only"} for event in variant[j:])
    return rows
