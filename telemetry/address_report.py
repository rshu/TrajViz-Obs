"""List addresses privately from the collector database."""

from __future__ import annotations

import sqlite3
from bisect import bisect_left
from datetime import date, timedelta
from ipaddress import ip_address
from pathlib import Path

from .collector import DEFAULT_RETENTION_DAYS, report_snapshot, retention_cutoff
from .network import address_type, collector_lan
from .report import report


def address_report(database: Path | sqlite3.Connection, *, today: date, days: int = 30,
                   retention_days: int = DEFAULT_RETENTION_DAYS, as_of: date | None = None) -> dict:
    """Return unique addresses observed within the requested UTC date range."""
    return _observations(database, today, days, retention_days, as_of, collector_lan())


def private_snapshot(database: Path, *, today: date, retention_days: int, days: int = 30,
                     as_of: date | None = None) -> tuple[dict, dict]:
    # Detect the interface before opening the transaction. OS queries can take seconds.
    lan = collector_lan()
    with report_snapshot(database) as connection:
        snapshot = report(connection, today=as_of or today, days=days, retention_days=retention_days, retained_on=today)
        network = _observations(connection, today, days, retention_days, as_of, lan, include_joined=True)
        local = local_display_row(connection, network, retained_from=snapshot["retained_from"])
        network["local_row"] = local
        if local:
            # Insert the grouped row in the same numeric IPv4/IPv6 order as the SQL result.
            network["local_index"] = bisect_left(network["addresses"], _ip_key(local), key=_ip_key)
    return snapshot, network


def _ip_key(row: dict) -> tuple[int, bytes]:
    packed = ip_address(row["ip_address"]).packed
    return len(packed), packed


def _observations(database: Path | sqlite3.Connection, today: date, days: int, retention_days: int,
                  as_of: date | None, lan: dict | None, *, include_joined: bool = False) -> dict:
    cutoff = date.fromisoformat(retention_cutoff(today, retention_days))
    if not 1 <= days <= retention_days:
        raise ValueError("Address report days must be between 1 and the configured retention.")
    end = as_of or today
    if not cutoff + timedelta(days=days - 1) <= end <= today:
        raise ValueError("The requested address report period must fit within retention.")
    start = (end - timedelta(days=days - 1)).isoformat()
    end_day = end.isoformat()
    addresses = []
    with report_snapshot(database) as connection:
        if connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observed_network_addresses'",
        ).fetchone():
            rows = connection.execute(
                """
                SELECT address, min(day) AS joined,
                       min(day) FILTER (WHERE day >= :start) AS first_seen, max(day) AS last_seen,
                       count(*) FILTER (WHERE day >= :start) AS observed_days
                FROM observed_network_addresses
                WHERE day BETWEEN :earliest AND :end
                GROUP BY address
                HAVING max(day) >= :start
                ORDER BY length(address), address
                """,
                {"start": start, "earliest": cutoff.isoformat() if include_joined else start, "end": end_day},
            )
            for row in rows:
                value = str(ip_address(row["address"]))
                peer = {"ip_address": value, "type": address_type(value), "first_seen": row["first_seen"],
                        "last_seen": row["last_seen"], "observed_days": row["observed_days"]}
                if include_joined:
                    peer["joined"] = row["joined"]
                addresses.append(peer)
    return {"period_start": start, "as_of": end_day, "total_addresses": len(addresses), "addresses": addresses,
            "collector_lan": lan}


def local_display_row(connection: sqlite3.Connection, network: dict, *, retained_from: str | None = None) -> dict | None:
    """Combine loopback peers and an exact LAN match for the HTML view only."""
    lan = network["collector_lan"]
    if not lan or not any(row["type"] == "loopback" for row in network["addresses"]):
        return None
    # The same day can appear under both loopback families and the LAN address.
    # Match 127/8 only for four-byte addresses. Mapped IPv4 is normalized at ingest.
    joined, first, last, days = connection.execute(
        """
        SELECT min(day), min(day) FILTER (WHERE day >= :start), max(day),
               count(DISTINCT day) FILTER (WHERE day >= :start)
        FROM observed_network_addresses
        WHERE day BETWEEN :earliest AND :end
          AND (address IN (:lan, :loopback) OR (length(address) = 4 AND substr(address, 1, 1) = x'7F'))
        """,
        {"start": network["period_start"], "earliest": retained_from or network["period_start"],
         "end": network["as_of"], "lan": ip_address(lan["ip_address"]).packed, "loopback": ip_address("::1").packed},
    ).fetchone()
    return {"ip_address": lan["ip_address"], "type": "local", "joined": joined, "first_seen": first,
            "last_seen": last, "observed_days": days}


def format_address_report(payload: dict) -> str:
    rows = payload["addresses"]
    start, end = payload["period_start"], payload["as_of"]
    count = payload["total_addresses"]
    lan = payload["collector_lan"]
    current = f"{lan['ip_address']} ({lan['interface']}, {lan['type']})" if lan else "unavailable"
    heading = (f"Current collector LAN IP: {current}\n"
               f"{count} unique IP {'address' if count == 1 else 'addresses'} observed ({start} through {end} UTC)")
    if not rows:
        return heading + "\nAddress listing requires TRAJVIZ_OBS_STORE_ADDRESSES=1 and a new eligible upload.\n"
    width = max(len("IP address"), max(len(row["ip_address"]) for row in rows))
    lines = [heading, f"{'IP address':<{width}}  Type       First seen  Last seen   Days observed"]
    for row in rows:
        lines.append(f"{row['ip_address']:<{width}}  {row['type']:<9}  {row['first_seen']}  "
                     f"{row['last_seen']}  {row['observed_days']:>13}")
    return "\n".join(lines) + "\n"
