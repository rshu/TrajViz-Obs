"""Exercise the collector's source IP with native IPv4 and IPv6 sockets."""

from __future__ import annotations

import ctypes as ct
import http.client
import json
import os
import socket
import subprocess
import sys
from contextlib import closing
from ipaddress import ip_address
from threading import Thread
from types import SimpleNamespace
from uuid import uuid4
from wsgiref.simple_server import make_server

import pytest

from bridge.telemetry_protocol import ADAPTERS, AGENT_VERSION_SCHEMA, SCHEMA_VERSION

from . import collector, network, windows_network
from .__main__ import _LocalServer, _QuietHandler
from .collector import EVENTS_PATH, create_app, database_connection
from .credentials import REGISTRY_ENV
from .report import report
from .test_collector import batch, event
from .test_ingestion_controls import TODAY


class _IPv6Server(_LocalServer):
    address_family = socket.AF_INET6


@pytest.mark.parametrize(("address", "kind"), [
    ("127.0.0.1", "loopback"), ("::1", "loopback"), ("169.254.1.2", "linkLocal"),
    ("fe80::1", "linkLocal"), ("10.1.2.3", "private"), ("172.31.255.1", "private"),
    ("192.168.1.3", "private"), ("fd42::1", "private"), ("100.64.0.0", "shared"),
    ("100.127.255.255", "shared"), ("100.128.0.1", "public"), ("192.0.2.1", "other"),
])
def test_network_type(address, kind):
    assert network.address_type(address) == kind


def test_macos_ignores_vpn_and_disconnected_routes(monkeypatch):
    def output(*args):
        if args[0] == "/usr/sbin/netstat":
            return "default 10.0.0.1 UGSc utun5\ndefault link#8 UGSc en2\ndefault 100.70.1.1 UGSc en0"
        assert args[0] == "/sbin/ifconfig"
        return {"en2": "inet 10.0.0.7\nstatus: inactive", "en0": "    inet 100.70.1.10 netmask 0xffff0000"}[args[1]]

    monkeypatch.setattr(network, "_output", output)
    monkeypatch.setattr(sys, "platform", "darwin")
    assert network.collector_lan() == {"interface": "en0", "ip_address": "100.70.1.10", "type": "shared"}


def test_macos_prefers_unscoped_default_and_assigned_addresses(monkeypatch):
    def output(*args):
        if args[0] == "/usr/sbin/netstat":
            return "default 10.0.0.1 UGScIg en2\ndefault fe80::1%en0 UGcg en0"
        return {
            "en2": "inet 10.0.0.1 netmask 0xffffff00",
            "en0": "inet6 fd01::1 prefixlen 64 tentative\ninet6 fd01::2 prefixlen 64 deprecated\n"
                   "inet6 fd01::3 prefixlen 64 secured\nstatus: active",
        }[args[1]]

    monkeypatch.setattr(network, "_output", output)
    monkeypatch.setattr(sys, "platform", "darwin")
    assert network.collector_lan() == {"interface": "en0", "ip_address": "fd01::3", "type": "private"}


def _windows_entry(value, *, state=4, following=None):
    address = ip_address(value)
    family, padding = (socket.AF_INET, 2) if address.version == 4 else (socket.AF_INET6, 6)
    raw = ct.create_string_buffer(int(family).to_bytes(2, "little") + bytes(padding) + address.packed)
    entry = windows_network._Unicast(dad_state=state)
    entry.address = windows_network._SocketAddress(ct.cast(raw, ct.c_void_p), ct.sizeof(raw))
    if following is not None:
        entry.next = ct.pointer(following)
    return entry


def test_windows_adapter_names_and_unusable_sources(monkeypatch):
    addresses = _windows_entry("fd11::1")
    for value, state in (("10.5.6.7", 1), ("127.0.0.1", 4), ("169.254.1.2", 4), ("198.51.100.1", 4)):
        addresses = _windows_entry(value, state=state, following=addresses)
    adapter = windows_network._Adapter(status=1, name="以太网 2", kind=6, unicast=ct.pointer(addresses))
    monkeypatch.setattr(windows_network, "_adapters", lambda: [adapter])
    monkeypatch.setattr(sys, "platform", "win32")
    assert network.collector_lan() == {"interface": "以太网 2", "ip_address": "fd11::1", "type": "private"}


def test_windows_prefers_an_active_low_metric_lan_gateway(monkeypatch):
    def nic(name, metric, *, gateway=1, status=1, kind=6, description="Ethernet"):
        return windows_network._Adapter(name=name, kind=kind, status=status, description=description,
                                        gateway=gateway, ipv4_metric=metric,
                                        unicast=ct.pointer(_windows_entry(f"10.0.0.{metric}")))

    interfaces = [nic("Tunnel", 1, kind=131), nic("Offline", 2, status=2), nic("VPN", 3, description="Tailscale"),
                  nic("Local only", 4, gateway=None), nic("Wi-Fi", 30, kind=71), nic("Ethernet 2", 10)]
    monkeypatch.setattr(windows_network, "_adapters", lambda: interfaces)
    assert list(windows_network.windows_addresses()) == [
        ("Ethernet 2", "10.0.0.10"), ("Wi-Fi", "10.0.0.30"), ("Local only", "10.0.0.4"),
    ]


def test_windows_refreshes_native_buffer_after_interface_change(monkeypatch):
    adapter = windows_network._Adapter(name="LAN", status=1, kind=6, unicast=ct.pointer(_windows_entry("10.2.3.4")))
    sizes = []

    def query(family, flags, reserved, buffer, size):
        assert family == socket.AF_UNSPEC and flags & 0x80 and reserved is None
        sizes.append(ct.sizeof(buffer))
        if len(sizes) == 1:
            ct.cast(size, ct.POINTER(ct.c_uint32))[0] = 32000
            return 111
        ct.memmove(buffer, ct.byref(adapter), ct.sizeof(adapter))
        return 0

    monkeypatch.setattr(ct, "WinDLL", lambda dll: SimpleNamespace(GetAdaptersAddresses=query), raising=False)
    assert list(windows_network.windows_addresses()) == [("LAN", "10.2.3.4")]
    assert sizes == [15 * 1024, 32000]


@pytest.mark.skipif(sys.platform != "linux", reason="Linux interface ioctl")
def test_linux_uses_lowest_metric_up_lan_default(monkeypatch):
    import fcntl
    from pathlib import Path

    routes = """Iface Destination Gateway Flags RefCnt Use Metric Mask
tun0 00000000 00000000 0001 0 0 1 00000000
eth3 0001A8C0 00000000 0001 0 0 0 00FFFFFF
eth2 00000000 00000000 0000 0 0 5 00000000
eth0 00000000 00000000 0003 0 0 200 00000000
eth1 00000000 00000000 0003 0 0 10 00000000
"""

    def ioctl(sock, code, data):
        assert data.startswith(b"eth1\0") and code == 0x8915
        return bytes(20) + socket.inet_aton("172.25.2.3")

    monkeypatch.setattr(Path, "read_text", lambda path: routes)
    monkeypatch.setattr(fcntl, "ioctl", ioctl)
    assert network.collector_lan() == {"interface": "eth1", "ip_address": "172.25.2.3", "type": "private"}
    routes = "Iface Destination Gateway Flags RefCnt Use Metric Mask\neth1 000119AC 00000000 0001 0 0 0 00FFFFFF"
    assert network.collector_lan()["interface"] == "eth1"


@pytest.mark.skipif(sys.platform != "linux", reason="Linux routing tables")
def test_linux_ipv6_lan_without_an_ipv4_route_table(monkeypatch):
    from pathlib import Path

    def read_table(path):
        if path.name == "route":
            raise FileNotFoundError
        assert path.name == "if_inet6"
        return ("fd420000000000000000000000000001 03 40 00 80 ppp0\n"
                "fd420000000000000000000000000002 04 40 00 40 eth0\n"
                "fd420000000000000000000000000003 04 40 00 80 eth0\n")

    monkeypatch.setattr(Path, "read_text", read_table)
    assert network.collector_lan() == {"interface": "eth0", "ip_address": "fd42::3", "type": "private"}


@pytest.mark.parametrize("error", [FileNotFoundError(), subprocess.TimeoutExpired("query", 5), PermissionError()])
def test_unavailable_interfaces_do_not_break_reports(monkeypatch, error):
    def unavailable():
        raise error

    monkeypatch.setattr(network, "_windows_addresses", unavailable)
    monkeypatch.setattr(sys, "platform", "win32")
    assert network.collector_lan() is None


def test_native_collector_address_is_locally_assigned():
    lan = network.collector_lan()
    if lan is None:
        # Hosted CI runners have a LAN. A developer may also run the tests offline.
        assert not os.environ.get("GITHUB_ACTIONS")
        return
    assert lan["interface"] and lan["type"] in {"private", "shared"}
    address = ip_address(lan["ip_address"])
    family = socket.AF_INET if address.version == 4 else socket.AF_INET6
    with socket.socket(family, socket.SOCK_DGRAM) as local:
        local.bind((str(address), 0))
        assert local.getsockname()[0] == str(address)


@pytest.mark.parametrize("schema", [SCHEMA_VERSION, AGENT_VERSION_SCHEMA])
@pytest.mark.parametrize(("host", "server_class"), [
    pytest.param("127.0.0.1", _LocalServer, id="ipv4"),
    pytest.param("::1", _IPv6Server, id="ipv6"),
])
def test_collect_and_deduplicate_real_loopback_addresses(tmp_path, monkeypatch, host, server_class, schema):
    monkeypatch.delenv(REGISTRY_ENV, raising=False)
    monkeypatch.setattr(collector, "utc_day", lambda: TODAY)
    database = tmp_path / "usage.sqlite3"
    app = create_app(database, address_key="19" * 32, store_addresses=True)

    with make_server(host, 0, app, server_class=server_class, handler_class=_QuietHandler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        try:
            for index, adapter in enumerate(ADAPTERS, start=1):
                claimed_address = f"192.0.2.{index}"
                payload = batch(uuid4().hex, event(TODAY), adapter=adapter)
                payload["schema_version"] = schema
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
    assert activity["distinct_installations"] == activity["distinct_address_installation_pairs"] == len(ADAPTERS)
    assert activity["events_with_address"] == len(ADAPTERS)
