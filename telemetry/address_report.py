"""List addresses privately from the collector database."""

from __future__ import annotations

from datetime import date, timedelta
from ipaddress import ip_address
from pathlib import Path

from .collector import DEFAULT_RETENTION_DAYS, database_connection, retention_cutoff


def address_report(database: Path, *, today: date, days: int = 30, retention_days: int = DEFAULT_RETENTION_DAYS,
                   as_of: date | None = None) -> dict:
    """Return unique addresses observed within the requested UTC date range."""
    cutoff = date.fromisoformat(retention_cutoff(today, retention_days))
    if not 1 <= days <= retention_days:
        raise ValueError("Address report days must be between 1 and the configured retention.")
    end = as_of or today
    if not cutoff + timedelta(days=days - 1) <= end <= today:
        raise ValueError("The requested address report period must fit within retention.")
    start = (end - timedelta(days=days - 1)).isoformat()
    end_day = end.isoformat()
    addresses = []
    with database_connection(database, read_only=True) as connection:
        if connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observed_network_addresses'",
        ).fetchone():
            rows = connection.execute(
                """
                SELECT address, min(day) AS first_seen, max(day) AS last_seen, count(*) AS observed_days
                FROM observed_network_addresses
                WHERE day BETWEEN ? AND ?
                GROUP BY address
                ORDER BY length(address), address
                """,
                (start, end_day),
            )
            addresses = [
                {"ip_address": str(ip_address(row["address"])), "first_seen": row["first_seen"],
                 "last_seen": row["last_seen"], "observed_days": row["observed_days"]}
                for row in rows
            ]
    return {"period_start": start, "as_of": end_day, "total_addresses": len(addresses), "addresses": addresses}


def format_address_report(payload: dict) -> str:
    rows = payload["addresses"]
    start, end = payload["period_start"], payload["as_of"]
    count = payload["total_addresses"]
    heading = f"{count} unique IP {'address' if count == 1 else 'addresses'} observed ({start} through {end} UTC)"
    if not rows:
        return heading + "\nAddress listing requires TRAJVIZ_OBS_STORE_ADDRESSES=1 and a new eligible upload.\n"
    width = max(len("IP address"), max(len(row["ip_address"]) for row in rows))
    lines = [heading, f"{'IP address':<{width}}  First seen  Last seen   Days observed"]
    for row in rows:
        lines.append(f"{row['ip_address']:<{width}}  {row['first_seen']}  {row['last_seen']}  {row['observed_days']:>13}")
    return "\n".join(lines) + "\n"
