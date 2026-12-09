"""The LLM evidence packet carries a bounded subset of the exact local diff."""
from __future__ import annotations

import json

import pytest

from trajviz_obs.deveco_prompt_components import compare_component_inventory
from trajviz_obs.prompt_diff_summary_evidence import (
    MAX_CHANGED_ROWS,
    MAX_EVIDENCE_BYTES,
    MAX_EXCERPT_BYTES,
    summary_evidence,
)

PAIR = {"before_step": 3, "after_step": 5, "basis": "previous_verified_native_assistant_request",
        "before_request_id": "do-not-send", "after_request_id": "do-not-send"}


def _summary(before, after):
    def snapshot(body, identity):
        return {"request_body": body, "session_id": "private-session", "id": identity, "coverage": {"complete": True}}

    older = snapshot(before, "private-before-request")
    newer = snapshot(after, "private-after-request")
    newer["component_delta"] = compare_component_inventory(newer, older, basis=PAIR["basis"])
    return summary_evidence(newer, PAIR)


def _wire(evidence):
    return json.dumps(evidence, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def test_four_operations_with_verified_counts_and_no_unchanged_content():
    before = {"system": "Use the slow path", "max_tokens": 40, "seed": 7, "messages": [
        {"id": "private-first-message", "role": "user", "content": "UNCHANGED SECRET CONTEXT"},
        {"id": "private-second-message", "role": "user", "content": "MOVED CONTEXT"}]}
    after = {"system": "Use the fast path", "temperature": 0.1, "seed": 7,
             "messages": list(reversed(before["messages"]))}
    packet = _summary(before, after)
    changes = {row["status"]: row for row in packet["changes"]}
    assert set(changes) == {"added", "removed", "updated", "moved"}
    assert changes["removed"]["setting"] == "max_tokens"
    assert changes["removed"]["before_excerpt"] == "40"
    assert changes["added"]["after_excerpt"] == "0.1"
    assert changes["updated"]["category"] == "system"
    assert changes["updated"]["before_excerpt"] == "Use the slow path"
    assert changes["updated"]["after_excerpt"] == "Use the fast path"
    assert changes["moved"]["before_index"] != changes["moved"]["after_index"]
    assert changes["moved"]["role"] == "user"
    assert not any(key.endswith("_excerpt") for key in changes["moved"])
    assert packet["counts"] == {"added": 1, "removed": 1, "updated": 1, "moved": 1, "unchanged": 3}
    assert (packet["before_step"], packet["after_step"], packet["basis"]) == (3, 5, PAIR["basis"])
    assert packet["omitted_rows"] == 0
    wire = _wire(packet)
    for excluded in (b"UNCHANGED SECRET CONTEXT", b"MOVED CONTEXT", b"private-", b"do-not-send",
                     b"request_body", b"body_sha256", b"match_key", b"json_pointer"):
        assert excluded not in wire


def test_late_edits_in_long_repeated_context_and_single_line_are_visible():
    large_prefix = "\n".join(f"line {index}" for index in range(500))
    large_suffix = "z" * 20_000
    packet = _summary(
        {"system": large_prefix + "\nold decision " + large_suffix},
        {"system": large_prefix + "\nnew decision " + large_suffix},
    )
    (change,) = packet["changes"]
    assert "old decision" in change["before_excerpt"]
    assert "new decision" in change["after_excerpt"]
    assert "line 499" not in change["before_excerpt"]
    assert not change["excerpt_limited"]

    packet = _summary({"system": "x" * 20_000 + "old" + large_suffix},
                      {"system": "x" * 20_000 + "new" + large_suffix})
    (change,) = packet["changes"]
    assert "old" in change["before_excerpt"]
    assert "new" in change["after_excerpt"]


def test_projects_redaction_before_excerpt_and_omits_structural_credentials():
    secret = "sk-proj-" + "Ab3defghij" * 6
    older = {"messages": []}
    newer = {
        "messages": [{
            "role": "assistant",
            "id": "capture-native-assistant-id",
            "content": "Observed " + secret + " in /Users/example/private-repo/file.ts",
            "tool_calls": [{"function": {
                "name": "read",
                "arguments": json.dumps({"ApiKey": "short-secret", "nested": {"authorization": "private-auth"},
                                         "repositoryPath": "relative-private-repo", "limit": 2}),
            }}],
        }],
        "X-Api-Key": "top-private-field",
    }
    packet = _summary(older, newer)
    wire = _wire(packet)
    for excluded in (b"Ab3defghij", b"capture-native", b"private-repo", b"short-secret", b"private-auth",
                     b"top-private-field", b"X-Api-Key", b"ApiKey", b"authorization"):
        assert excluded not in wire
    assert b"[REDACTED]" in wire
    assert b"[local path omitted]" in wire
    assert b'"limit": 2' in wire.replace(b'\\"', b'"')
    assert packet["excerpts_limited"]


def test_multibyte_excerpt_rows_and_compact_wire_have_hard_limits():
    before = {"messages": []}
    after = {"messages": [{"role": "tool", "content": "低" * 1500 + str(index)} for index in range(40)]}
    packet = _summary(before, after)
    assert packet["counts"]["added"] == 40
    assert len(packet["changes"]) <= MAX_CHANGED_ROWS
    assert packet["omitted_rows"] == packet["counts"]["added"] + packet["counts"]["removed"] - len(packet["changes"])
    assert packet["excerpts_limited"]
    assert len(_wire(packet)) <= MAX_EVIDENCE_BYTES
    for change in packet["changes"]:
        assert len(change.get("after_excerpt", "").encode("utf-8")) <= MAX_EXCERPT_BYTES
        assert change["excerpt_limited"]
    assert any("低" in change.get("after_excerpt", "") for change in packet["changes"])


def test_no_delta_cannot_be_summarized():
    with pytest.raises(ValueError, match="unavailable"):
        summary_evidence({"component_delta": {"available": False}}, PAIR)


def test_embedded_json_media_and_credentials_are_hidden_before_clipping():
    key = "sk-proj-" + "Ab7CdEF" * 12
    after = {"messages": [
        {"role": "tool", "content": "x" * (MAX_EXCERPT_BYTES - 60) + " " + key},
        {"role": "tool", "content": '{"visible": true, "nested": {"X-Access-Token": "short credential"}}'},
        {"role": "user", "content": [
            {"type": "image", "source": {"type": "base64", "data": "opaque-image-payload"}},
            {"type": "text", "text": "Inspect the attachment"},
        ]},
    ]}
    evidence = _summary({}, after)
    wire = _wire(evidence)
    assert b"sk-proj" not in wire and b"Ab7CdEF" not in wire
    assert b"short credential" not in wire and b"X-Access-Token" not in wire
    assert b"opaque-image-payload" not in wire
    assert b"Inspect the attachment" in wire
    assert evidence["excerpts_limited"]


def test_known_model_setting_includes_its_bounded_change():
    (change,) = _summary({"model": "demo-fast"}, {"model": "demo-reasoning"})["changes"]
    assert change["setting"] == "model"
    assert (change["before_excerpt"], change["after_excerpt"]) == ("demo-fast", "demo-reasoning")


def test_insight_evidence_prioritizes_user_and_tool_signals_with_exact_reported_counts():
    packet = _summary({"messages": []}, {"messages": [
        {"role": "assistant", "reasoning_content": "PRIVATE_REASONING",
         "content": "Run the recorded check."},
        {"role": "tool", "content": 'EXIT=0\n<task id="ses_SensitiveField0001">\n' + "verbose result\n" * 500 +
         "ℹ tests 14\nℹ pass 14\nℹ fail 0\n"},
        {"role": "user", "content": "Pause after the deadline must finish the timer."},
    ]})
    first, tool, assistant = (row for row in packet["changes"] if row.get("role") in {"user", "tool", "assistant"})
    assert first["role"] == "user" and "deadline" in first["after_excerpt"]
    assert tool["after_reported_checks"] == {"exit_code": 0, "tests": 14, "passed": 14, "failed": 0}
    assert assistant["role"] == "assistant" and "PRIVATE_REASONING" not in _wire(packet).decode()
    assert b"SensitiveField0001" not in _wire(packet)
    focus = packet["analysis_focus"]
    assert (focus["role"], focus["status"]) == ("user", "added")
    assert focus["excerpt"].endswith("Pause after the deadline must finish the timer.")


@pytest.mark.parametrize("kind", ["reasoning", "reasoning_text", "thinking", "redacted_thinking", " ReAsOnInG "])
def test_typed_reasoning_and_opaque_metadata_stay_local_with_visible_text_retained(kind):
    after = {"messages": [{"role": "assistant", "content": [
        {"type": kind, "text": "PRIVATE_TYPED_REASONING", "thinking": "PRIVATE_THINKING",
         "signature": "PRIVATE_REASONING_SIGNATURE", "encrypted_content": "PRIVATE_REASONING_CIPHERTEXT"},
        {"type": "text", "text": "Visible decision for the user"},
    ]}]}
    original = json.dumps(after, sort_keys=True)
    packet = _summary({}, after)
    wire = _wire(packet)
    assert b"PRIVATE_" not in wire
    assert b"Visible decision for the user" in wire
    assert b"[reasoning omitted]" in wire
    assert packet["excerpts_limited"]
    assert json.dumps(after, sort_keys=True) == original


def test_nested_and_embedded_reasoning_values_are_omitted_without_hiding_generation_settings():
    after = {"messages": [{"role": "tool", "content": json.dumps({
        "result": {"blocks": [{"type": "reasoning", "summary": [
            {"type": "summary_text", "text": "PRIVATE_REASONING_SUMMARY"}],
            "encrypted_content": "PRIVATE_REASONING_CIPHERTEXT"}]},
        "visible": "A bounded public tool result",
        "signature": "PRIVATE_SIGNATURE",
    })}], "reasoning": {"effort": "high"}}
    packet = _summary({}, after)
    wire = _wire(packet)
    assert b"PRIVATE_" not in wire
    assert b"A bounded public tool result" in wire
    settings = next(row for row in packet["changes"] if row.get("setting") == "reasoning")
    assert '"effort": "high"' in settings["after_excerpt"]
    assert packet["excerpts_limited"]


@pytest.mark.parametrize("kind", [None, 7, [], {}, True])
def test_malformed_block_types_cannot_bypass_opaque_reasoning_metadata_omission(kind):
    after = {"messages": [{"role": "assistant", "content": [{
        "type": kind, "text": "Visible text",
        "signature": {"value": "PRIVATE_SIGNATURE"},
        "encrypted_content": ["PRIVATE_CIPHERTEXT"],
    }]}]}
    packet = _summary({}, after)
    assert b"PRIVATE_" not in _wire(packet)
    assert b"Visible text" in _wire(packet)
    assert packet["excerpts_limited"]


def test_oversized_embedded_json_does_not_fall_through_to_unprojected_reasoning():
    structured = json.dumps({"text": "PRIVATE_REASONING_PREFIX" + "x" * 65_000, "type": "reasoning"})
    packet = _summary({}, {"messages": [{"role": "tool", "content": structured}]})
    assert b"PRIVATE_REASONING_PREFIX" not in _wire(packet)
    assert b"[oversized structured text omitted]" in _wire(packet)
    assert packet["excerpts_limited"]


def test_deep_embedded_json_does_not_fall_through_to_unprojected_reasoning():
    structured = '{"type":"reasoning","text":"PRIVATE_REASONING_PREFIX","extra":' + '[' * 1100 + '0' + ']' * 1100 + '}'
    packet = _summary({}, {"messages": [{"role": "tool", "content": structured}]})
    assert b"PRIVATE_REASONING_PREFIX" not in _wire(packet)
    # Decoder depth limits vary across supported Python versions. Both a
    # parser-budget omission and a decoded reasoning omission are safe.
    assert any("omitted]" in change.get("after_excerpt", "") for change in packet["changes"])
    assert packet["excerpts_limited"]


def test_embedded_json_recursion_failure_is_omitted_deterministically(monkeypatch):
    from trajviz_obs import prompt_diff_summary_evidence as evidence

    structured = '{"type":"reasoning","text":"PRIVATE_REASONING_PREFIX"}'
    native_loads = evidence.json.loads

    def limited_loads(value, *args, **kwargs):
        if value == structured:
            raise RecursionError("Controlled embedded JSON parser limit")
        return native_loads(value, *args, **kwargs)

    monkeypatch.setattr(evidence.json, "loads", limited_loads)
    packet = _summary({}, {"messages": [{"role": "tool", "content": structured}]})
    assert b"PRIVATE_REASONING_PREFIX" not in _wire(packet)
    assert b"[nested structured text omitted]" in _wire(packet)
    assert packet["excerpts_limited"]


@pytest.mark.parametrize("role", ["assistant", "tool", "function"])
@pytest.mark.parametrize("embedded", [False, True])
def test_structural_reasoning_and_google_thoughts_stay_local_across_message_nesting(role, embedded):
    nested = {
        "reasoning": "PRIVATE_REASONING_VALUE",
        "content": [
            {"thought": True, "text": "PRIVATE_THOUGHT_VALUE", "thoughtSignature": "PRIVATE_THOUGHT_SIGNATURE"},
            {"text": "Visible sibling answer"},
        ],
        "tool_calls": [{"function": {"name": "inspect", "arguments": json.dumps({
            "reasoning": "PRIVATE_ARGUMENT_REASONING", "public": "Visible function argument",
            "part": {"thought": True, "text": "PRIVATE_ARGUMENT_THOUGHT"},
            "thought_signature": "PRIVATE_ARGUMENT_SIGNATURE",
        })}}],
    }
    content = json.dumps(nested) if embedded else nested
    after = {"messages": [{"role": role, "content": content}],
             "reasoning": {"effort": "high", "summary": "auto"}}
    original = json.dumps(after, sort_keys=True)
    packet = _summary({}, after)
    wire = _wire(packet)
    assert b"PRIVATE_" not in wire
    assert b"Visible sibling answer" in wire and b"Visible function argument" in wire
    settings = next(row for row in packet["changes"] if row.get("setting") == "reasoning")
    assert '"effort": "high"' in settings["after_excerpt"]
    assert '"summary": "auto"' in settings["after_excerpt"]
    assert packet["excerpts_limited"]
    assert json.dumps(after, sort_keys=True) == original


@pytest.mark.parametrize("name", ["thoughtSignature", "thought_signature", "Thought-Signature"])
def test_standalone_google_signature_is_omitted_without_discarding_visible_part(name):
    after = {"messages": [{"role": "assistant", "content": [
        {"text": "Visible answer without a thought marker", name: "PRIVATE_STANDALONE_SIGNATURE"},
        {"functionCall": {"name": "inspect", "args": {"limit": 2}}, name: "PRIVATE_FUNCTION_SIGNATURE"},
    ]}]}
    packet = _summary({}, after)
    wire = _wire(packet)
    assert b"PRIVATE_" not in wire
    assert b"Visible answer without a thought marker" in wire
    assert b"functionCall" in wire and b"inspect" in wire
    assert packet["excerpts_limited"]


def test_standard_reasoning_content_wrappers_are_omitted_with_visible_answer_retained():
    after = {"messages": [{"role": "assistant", "content": "Visible answer",
        "reasoning": "PRIVATE_OPENROUTER_REASONING",
        "reasoning_content": "PRIVATE_DEEPSEEK_REASONING",
        "reasoning_details": [{"text": "PRIVATE_OPENROUTER_DETAILS"}],
    }, {"role": "assistant", "content": [
        {"reasoningContent": {"reasoningText": {"text": "PRIVATE_BEDROCK_REASONING",
          "signature": "PRIVATE_BEDROCK_SIGNATURE"}, "redactedContent": "PRIVATE_BEDROCK_CIPHERTEXT"}},
        {"text": "Visible Bedrock answer"},
    ]}]}
    packet = _summary({}, after)
    wire = _wire(packet)
    assert b"PRIVATE_" not in wire
    assert b"Visible answer" in wire and b"Visible Bedrock answer" in wire
    assert packet["excerpts_limited"]
