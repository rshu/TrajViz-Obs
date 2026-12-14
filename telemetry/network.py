"""Identify the collector's LAN interface without DNS or an external IP service."""

from __future__ import annotations

import os
import re
import socket
import subprocess
import sys
from collections.abc import Iterator
from contextlib import suppress
from ipaddress import ip_address, ip_network
from pathlib import Path

_PRIVATE = tuple(map(ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")))
_SHARED = ip_network("100.64.0.0/10")
_LINUX_NON_LAN = re.compile(r"^(?:lo$|ppp|tun|tap|wg|tailscale|docker|veth|virbr|br-)")


def address_type(value: str) -> str:
    address = ip_address(value)
    if address.is_loopback:
        return "loopback"
    if address.is_link_local:
        return "linkLocal"
    if address in _SHARED:
        return "shared"
    if any(address in network for network in _PRIVATE):
        return "private"
    return "public" if address.is_global else "other"


def _output(*command: str) -> str:
    return subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          check=True, timeout=5, encoding="utf-8", errors="replace").stdout


def _mac_addresses() -> Iterator[tuple[str, str]]:
    # A VPN may route even a documentation-only destination through utun.
    # Look up the LAN default routes directly, ignoring tunnel interfaces.
    routes = _output("/usr/sbin/netstat", "-rn")
    priority = {}
    for line in routes.splitlines():
        fields = line.split()
        if len(fields) < 4 or "U" not in fields[2] or not re.fullmatch(r"(?:en|vlan|bond)\d+", fields[3]):
            continue
        name = fields[3]
        # Prefer the system default over interface-scoped defaults (I flag).
        rank = 2
        if fields[0] == "default":
            rank = 1 if "I" in fields[2] else 0
        priority[name] = min(rank, priority.get(name, rank))
    for name in sorted(priority, key=priority.get):
        try:
            config = _output("/sbin/ifconfig", name)
        except (OSError, subprocess.CalledProcessError):
            continue
        if "status: inactive" in config:
            continue
        for family in ("inet", "inet6"):
            for line in config.splitlines():
                fields = line.split()
                if len(fields) < 2 or fields[0] != family:
                    continue
                if {"tentative", "duplicated", "deprecated", "detached"}.isdisjoint(fields):
                    yield name, fields[1]


def _linux_ipv4_addresses() -> Iterator[tuple[str, str]]:
    import fcntl

    # /proc also works in slim containers without iproute2.
    routes = {}
    for line in Path("/proc/net/route").read_text().splitlines()[1:]:
        fields = line.split()
        if len(fields) < 8 or not int(fields[3], 16) & 1:
            continue
        name = fields[0]
        if _LINUX_NON_LAN.match(name):
            continue
        default = fields[1] == fields[7] == "00000000"
        if not default and fields[2] != "00000000":
            continue
        rank = (not default, int(fields[6]))
        routes[name] = min(rank, routes.get(name, rank))
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        for name in sorted(routes, key=routes.get):
            try:
                # Linux SIOCGIFADDR returns sockaddr_in after the 16-byte interface name.
                result = fcntl.ioctl(sock, 0x8915, os.fsencode(name).ljust(256, b"\0"))
            except OSError:
                continue
            yield name, socket.inet_ntoa(result[20:24])


def _linux_addresses() -> Iterator[tuple[str, str]]:
    # IPv6-only hosts may not expose a usable IPv4 routing table or socket.
    with suppress(OSError):
        yield from _linux_ipv4_addresses()
    for line in Path("/proc/net/if_inet6").read_text().splitlines():
        value, _, _, _, flags, name = line.split()
        if not int(flags, 16) & 0x68 and not _LINUX_NON_LAN.match(name):
            yield name, str(ip_address(bytes.fromhex(value)))


# Query the local .NET interface list, including Ethernet adapters in VMs.
# PowerShell's Get-NetIPConfiguration can omit virtual NICs by default.
_WINDOWS_ADDRESSES = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$interfaces = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()
$candidates = foreach ($nic in $interfaces) {
    if ($nic.OperationalStatus -ne 'Up' -or $nic.NetworkInterfaceType -in 'Loopback','Tunnel','Ppp') { continue }
    if ($nic.Description -match 'WireGuard|Tailscale|OpenVPN|TAP-Windows|Wintun') { continue }
    $properties = $nic.GetIPProperties()
    foreach ($entry in $properties.UnicastAddresses) {
        if ($entry.DuplicateAddressDetectionState -ne 'Preferred') { continue }
        [pscustomobject]@{
            NoGateway = $properties.GatewayAddresses.Count -eq 0
            IPv6 = $entry.Address.AddressFamily -eq 'InterNetworkV6'
            Line = "$($entry.Address) $($nic.Name)"
        }
    }
}
$candidates | Sort-Object NoGateway,IPv6 | ForEach-Object { $_.Line }
"""


def _windows_addresses() -> Iterator[tuple[str, str]]:
    shell = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    result = _output(str(shell), "-NoProfile", "-NonInteractive", "-Command", _WINDOWS_ADDRESSES)
    for line in result.splitlines():
        value, _, name = line.partition(" ")
        if name:
            yield name, value


def collector_lan() -> dict[str, str] | None:
    """Return the current local interface, never a substitute for a remote peer."""
    source = {"darwin": _mac_addresses, "win32": _windows_addresses, "linux": _linux_addresses}.get(sys.platform)
    if source is None:
        return None
    try:
        for name, raw in source():
            try:
                value = str(ip_address(raw.partition("%")[0]))
            except ValueError:
                continue
            kind = address_type(value)
            if kind in ("private", "shared"):
                return {"ip_address": value, "interface": name, "type": kind}
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return None
