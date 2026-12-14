"""Exercise the collector's source IP with native IPv4 and IPv6 sockets."""

from __future__ import annotations

import http.client
import json
import socket
from contextlib import closing
from ipaddress import ip_address
from threading import Thread
from uuid import uuid4
from wsgiref.simple_server import WSGIServer, make_server

import pytest

from bridge.telemetry_protocol import AGENT_VERSION_SCHEMA

from . import collector
from .__main__ import _QuietHandler
from .collector import EVENTS_PATH, create_app, database_connection
from .credentials import REGISTRY_ENV
from .report import report
from .test_collector import batch, event
from .test_ingestion_controls import TODAY


class _IPv6Server(WSGIServer):
    address_family = socket.AF_INET6


@pytest.mark.parametrize(("host", "server_class"), [
    pytest.param("127.0.0.1", WSGIServer, id="ipv4"),
    pytest.param("::1", _IPv6Server, id="ipv6"),
])
def test_collect_and_deduplicate_real_loopback_addresses(tmp_path, monkeypatch, host, server_class):
    monkeypatch.delenv(REGISTRY_ENV, raising=False)
    monkeypatch.setattr(collector, "utc_day", lambda: TODAY)
    database = tmp_path / "usage.sqlite3"
    app = create_app(database, address_key="19" * 32, store_addresses=True)

    with make_server(host, 0, app, server_class=server_class, handler_class=_QuietHandler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        try:
            for adapter, claimed_address in (("claude-code", "192.0.2.1"), ("pi", "192.0.2.2")):
                payload = batch(uuid4().hex, event(TODAY), adapter=adapter)
                payload["schema_version"] = AGENT_VERSION_SCHEMA
                with closing(http.client.HTTPConnection(host, server.server_port, timeout=5)) as connection:
                    connection.request("POST", EVENTS_PATH, json.dumps(payload), headers={
                        "Content-Type": "application/json",
                        "Forwarded": f"for={claimed_address}",
                        "X-Forwarded-For": claimed_address,
                    })
                    response = connection.getresponse()
                    assert response.status == 204
                    assert response.read() == b""
        finally:
            server.shutdown()
            thread.join(timeout=5)

    with database_connection(database, read_only=True) as connection:
        records = connection.execute("SELECT day, address FROM observed_network_addresses").fetchall()
        assert [tuple(row) for row in records] == [(TODAY.isoformat(), ip_address(host).packed)]

    activity = report(database, today=TODAY, days=1)["activity"]["today"]
    assert activity["distinct_addresses"] == 1
    assert activity["distinct_installations"] == activity["distinct_address_installation_pairs"] == 2
    assert activity["events_with_address"] == 2
