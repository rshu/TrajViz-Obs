"""Read assigned Windows LAN addresses using the local IP Helper API."""

from __future__ import annotations

import ctypes as ct
import re
import socket
from collections.abc import Iterator
from ipaddress import ip_address

# Prefixes of the Windows SDK IP_ADAPTER_ADDRESSES_LH and
# IP_ADAPTER_UNICAST_ADDRESS_LH structures. Use Next, never array strides.
# https://learn.microsoft.com/windows/win32/api/iphlpapi/nf-iphlpapi-getadaptersaddresses
_DWORD = ct.c_uint32
_PTR = ct.c_void_p


class _SocketAddress(ct.Structure):
    _fields_ = [("data", _PTR), ("size", ct.c_int)]


class _Unicast(ct.Structure):
    pass


_Unicast._fields_ = [
    ("header", ct.c_uint64), ("next", ct.POINTER(_Unicast)), ("address", _SocketAddress),
    ("prefix_origin", _DWORD), ("suffix_origin", _DWORD), ("dad_state", _DWORD),
]


class _Adapter(ct.Structure):
    pass


_Adapter._fields_ = [
    ("header", ct.c_uint64), ("next", ct.POINTER(_Adapter)), ("adapter_name", _PTR),
    ("unicast", ct.POINTER(_Unicast)), ("anycast", _PTR), ("multicast", _PTR),
    ("dns", _PTR), ("suffix", _PTR), ("description", ct.c_wchar_p), ("name", ct.c_wchar_p),
    ("physical_address", ct.c_ubyte * 8), ("physical_length", _DWORD), ("flags", _DWORD),
    ("mtu", _DWORD), ("kind", _DWORD), ("status", _DWORD), ("ipv6_index", _DWORD),
    ("zones", _DWORD * 16), ("prefix", _PTR), ("tx_speed", ct.c_uint64), ("rx_speed", ct.c_uint64),
    ("wins", _PTR), ("gateway", _PTR), ("ipv4_metric", _DWORD), ("ipv6_metric", _DWORD),
]


def _adapters() -> Iterator[_Adapter]:
    query = ct.WinDLL("iphlpapi.dll").GetAdaptersAddresses
    query.argtypes = [_DWORD, _DWORD, _PTR, _PTR, ct.POINTER(_DWORD)]
    query.restype = _DWORD
    size = _DWORD(15 * 1024)
    for _ in range(3):
        buffer = ct.create_string_buffer(size.value)
        # Include gateways and skip anycast, multicast and DNS server records.
        status = query(socket.AF_UNSPEC, 0x008E, None, buffer, ct.byref(size))
        if status == 111:  # ERROR_BUFFER_OVERFLOW, e.g. an interface just appeared
            continue
        if status:
            raise OSError(status, "Windows could not enumerate network interfaces")
        current = ct.cast(buffer, ct.POINTER(_Adapter))
        while current:
            yield current.contents
            current = current.contents.next
        return


def windows_addresses() -> Iterator[tuple[str, str]]:
    candidates = []
    for nic in _adapters():
        # IfOperStatusUp only, excluding PPP, loopback and tunnel interfaces.
        if nic.status != 1 or not nic.name or nic.kind in (23, 24, 131):
            continue
        if re.search("WireGuard|Tailscale|OpenVPN|TAP-Windows|Wintun", nic.description or "", re.IGNORECASE):
            continue
        current = nic.unicast
        while current:
            entry = current.contents
            current = entry.next
            address = entry.address
            if entry.dad_state != 4 or not address.data or address.size < 8:  # IpDadStatePreferred
                continue
            raw = ct.string_at(address.data, min(28, address.size))
            family = int.from_bytes(raw[:2], "little")
            if family == socket.AF_INET:
                value, metric = raw[4:8], nic.ipv4_metric
            elif family == socket.AF_INET6 and len(raw) >= 24:
                value, metric = raw[8:24], nic.ipv6_metric
            else:
                continue
            candidates.append((not nic.gateway, family == socket.AF_INET6, metric, nic.name, str(ip_address(value))))
    for _, _, _, name, ip in sorted(candidates):
        yield name, ip
