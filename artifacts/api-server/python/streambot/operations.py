"""Passive health signals and optional jobs run by the existing leader."""

import json
import logging
import time

from .offers import issue_rewards, settings
from .store import digest

log = logging.getLogger(__name__)


def overview(service):
    clock = int(time.time())
    with service.store.connection() as db:
        issues = [
            {"id": r[0], "status": r[1], "at": r[2], "kind": r[3]}
            for r in db.execute(
                """
            SELECT id,status,created_at,kind FROM orders WHERE status IN ('review','failed','rejected')
            OR (status IN ('paid','provisioning') AND created_at<?)
            OR (status='pending' AND ((txid IS NOT NULL AND expires_at<?)
            OR (txid IS NULL AND last_check>0 AND message!=''))) ORDER BY created_at DESC LIMIT 50""",
                (clock - 900, clock),
            ).fetchall()
        ]
        if service.resellers.ready:
            issues.extend(
                {"id": r[0], "status": r[1], "at": r[2], "kind": "Reseller " + r[3]}
                for r in db.execute("""
                SELECT id,status,updated_at,operation_type FROM rs_operations WHERE status IN ('uncertain','failed')
                ORDER BY updated_at DESC LIMIT 30""").fetchall()
            )
    checks = [{"name": "Database", "state": "Connected", "at": clock}]
    for name in ("Telegram", "Panel", "Payments", "Exchange rates", "Payment worker", "Account worker"):
        state, at = service.health.get(name, ("Awaiting activity", 0))
        if name == "Telegram" and not service.config.get("telegram_enabled"):
            state = "Disabled"
        elif service.config["mode"] == "demo" and name in ("Panel", "Payments", "Exchange rates"):
            state = "Demo"
        elif at and clock - at > (
            {"Telegram": 180, "Panel": 900, "Payment worker": 300, "Account worker": 300}.get(name, 3600)
        ):
            state = "Stale" if name not in ("Payments", "Exchange rates") else "Idle"
        checks.append({"name": name, "state": state, "at": at})
    return {"checks": checks, "issues": issues, "backup": service.store.metadata("desk:backup")}


def monitor(service, stop):
    from .bot import TelegramBot

    bot = None
    last = {}
    while not stop.wait(60):
        try:
            config = settings(service.store)
            if config.get("reward"):
                issue_rewards(service.store)
            if not (
                config.get("alerts")
                and service.config.get("telegram_enabled")
                and service.config.get("bot_token")
                and service.config.get("support_admin_id")
            ):
                continue
            if not bot:
                bot = TelegramBot(service)
            data = overview(service)
            warnings = [
                c["name"] + " " + c["state"]
                for c in data["checks"]
                if c["state"] in ("Unavailable", "Stale")
            ]
            warnings.extend(
                r["kind"] + " " + r["id"] + " · " + r["status"]
                for r in data["issues"]
                if r["at"] >= max(config.get("alertsFrom", 0), time.time() - 86400)
            )
            fresh = [w for w in warnings if w not in last][:10]
            if fresh:
                bot.api(
                    "sendMessage",
                    {
                        "chat_id": service.config["support_admin_id"],
                        "text": "Service alerts\n"
                        + "\n".join(fresh)
                        + "\nOpen Operations in the owner dashboard.",
                    },
                )
                last.update(dict.fromkeys(fresh, True))
            last = {w: True for w in warnings if w in last}
        except Exception as exc:  # noqa: BLE001 - a transient job error must not stop the monitor
            log.warning("Operations check deferred (%s)", type(exc).__name__)


def enqueue(notifications, records, statuses, clock):
    """Only queue the newest expired service per retail contact, once per interval."""
    store = notifications.store
    config = settings(store)
    if not (config.get("follow") or config.get("days") or config.get("low")):
        return
    latest = {}
    for record in records:
        actual = statuses.get(record["provider_id"])
        if record["source"] != "retail" or not actual or actual["status"] == "disabled":
            continue
        expiry = actual["expires_at"]
        if (expiry, record["kind"] == "paid") > latest.get(record["uid"], (0, False))[:2]:
            latest[record["uid"]] = (expiry, record["kind"] == "paid", record["provider_id"])
    with store.connection() as db:

        def queue(uid, subject, key):
            db.execute(
                """INSERT INTO nt_deliveries(id,telegram_id,kind,subject,status,due_at,created_at,updated_at)
                SELECT ?,telegram_id,'followup',?,'pending',?,?,? FROM nt_contacts
                WHERE telegram_id=? AND blocked=0 AND alerts=1 AND (?=0 OR deals=1) ON CONFLICT(id) DO NOTHING""",
                (
                    digest(key),
                    json.dumps(subject),
                    clock,
                    clock,
                    clock,
                    uid,
                    int(subject.get("day", 0) > 1),
                ),
            )

        for uid, (expiry, is_paid, provider_id) in latest.items():
            kind = "paid" if is_paid else "trial"
            day = (clock - expiry) // 86400
            if (day == 1 and kind == "trial" and config.get("follow")) or day in config.get("days", []):
                queue(
                    uid,
                    {"day": day, "expiry": expiry, "kind": kind, "provider_id": provider_id},
                    f"follow:{uid}:{expiry}:{day}",
                )
        low = config.get("low", 0)
        if low:
            for r in db.execute(
                """SELECT r.telegram_id FROM rs_resellers r JOIN rs_accounts a ON a.reseller_id=r.id
                WHERE r.status='active' AND a.balance-a.reserved<=?""",
                (low,),
            ).fetchall():
                queue(r[0], {"low": True}, f"low:{r[0]}:{clock // 86400}")


def followup(n, uid, subject, statuses):
    config = settings(n.store)
    if subject.get("low"):
        member = n.service.resellers.finance.member(uid)
        if (
            not member
            or member["status"] != "active"
            or not config.get("low")
            or member["available"] > config["low"]
        ):
            return None
        return f"You have {member['available']} available reseller credits.", {
            "inline_keyboard": [[{"text": "Buy credits", "callback_data": "rs:packages"}]]
        }
    day = subject["day"]
    if not (
        day in config.get("days", []) or day == 1 and config.get("follow") and subject["kind"] == "trial"
    ):
        return None
    if (int(time.time()) - subject["expiry"]) // 86400 != day:
        return None
    actual = statuses.get(subject["provider_id"])
    if not actual or actual["status"] == "disabled" or actual["expires_at"] != subject["expiry"]:
        return None
    if n.service.resellers.finance.member(uid):
        return None
    if uid not in n.subscription_users("expired", uid):
        return None
    label = "trial" if subject["kind"] == "trial" else "membership"
    text = config.get("followText") if day == 1 else config.get("winText")
    return (text or f"Your {label} has expired. Choose a membership to keep watching."), {
        "inline_keyboard": [
            [{"text": "View membership plans", "callback_data": "menu:plans"}],
            [{"text": "Notification settings", "callback_data": "nt:settings"}],
        ]
    }
