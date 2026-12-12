"""Owner-only operations on the signed gateway. No customer credentials in responses."""

import json
import re
import time

from flask import jsonify, request

from . import insights, operations
from .offers import put, read, settings
from .service import CheckoutError


def number(value, low=0, high=1000000):
    if type(value) != int or not low <= value <= high:
        raise CheckoutError(f"Enter a whole number between {low} and {high}.")
    return value


def text(value, size):
    if not isinstance(value, str) or len(value) > size:
        raise CheckoutError(f"Use up to {size} characters.")
    return value.strip()


def register_desk(routes, service):
    store = service.store
    finance = service.resellers.finance

    @routes.post("/desk/<action>")
    def desk(action):
        actor = request.admin_actor
        finance.admin(actor)
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise CheckoutError("Invalid request.")
        clock = int(time.time())
        if action in ("login", "history"):
            with finance.transaction() as db:
                key = "desk:logins:" + actor.split(":")[1]
                row = db.execute("SELECT value FROM metadata WHERE key=?", (key,)).fetchone()
                events = store.unseal(row[0]) if row else []
                if action == "login":
                    events.insert(0, {"at": clock, "device": text(data.get("device"), 180)})
                    db.execute(
                        "INSERT OR REPLACE INTO metadata VALUES(?,?)", (key, store.seal(events[:50]))
                    )
                    return jsonify(ok=True)
                return jsonify(items=events)
        if action == "sales":
            return jsonify(insights.sales(store, number(data.get("days"), 1, 366)))
        if action == "customers":
            return jsonify(
                insights.directory(
                    store, text(data.get("q", ""), 100), number(data.get("page", 0), 0, 100000)
                )
            )
        if action in ("profile", "note", "partner", "terms"):
            raw = data.get("id")
            if not isinstance(raw, str) or not re.fullmatch("[1-9][0-9]{0,18}", raw):
                raise CheckoutError("Invalid customer.")
            uid = number(int(raw), 1, 2**63 - 1)
            if action == "profile":
                return jsonify(insights.directory(store, "", 0, uid))
            if action == "note":
                note = text(data.get("note"), 900)
                with finance.transaction() as db:
                    db.execute(
                        "INSERT OR REPLACE INTO metadata VALUES(?,?)",
                        ("desk_note:" + raw, store.seal(note)),
                    )
                    finance.audit(db, actor, "customer_note", raw, "Updated private note")
                return jsonify(ok=True)
            if not finance.member(uid):
                raise CheckoutError("Reseller not found.")
            packs = finance.packages()
            if action == "partner":
                return jsonify(
                    statement=insights.statement(store, uid, data.get("month")),
                    packs=packs,
                    terms=json.loads(store.metadata("terms:" + raw) or "{}"),
                )
            prices = data.get("prices", {})
            if not isinstance(prices, dict) or not set(prices).issubset({p["id"] for p in packs}):
                raise CheckoutError("Choose an existing pack.")
            terms = {
                "discount": number(data.get("discount"), 0, 90),
                "prices": {k: number(v, 100, 100000000) for k, v in prices.items()},
            }
            with finance.transaction() as db:
                put(db, "terms:" + raw, terms)
                finance.audit(db, actor, "pack_prices", raw, text(data.get("reason"), 300), terms)
            return jsonify(ok=True)
        if action == "health":
            return jsonify(operations.overview(service))
        if action == "deliveries":
            cid = text(data.get("campaign"), 32)
            page = number(data.get("page", 0), 0, 100000)
            with store.connection() as db:
                rows = db.execute(
                    """SELECT telegram_id,status,COUNT(*) AS parts FROM nt_deliveries
                    WHERE campaign_id=? GROUP BY telegram_id,status ORDER BY telegram_id,status LIMIT 51 OFFSET ?""",
                    (cid, page * 50),
                ).fetchall()
            return jsonify(
                items=[{"id": str(r[0]), "status": r[1], "parts": r[2]} for r in rows[:50]],
                more=len(rows) > 50,
            )
        if action == "config":
            with store.connection() as db:
                offers = [
                    dict(code=r[0][6:], **json.loads(r[1]))
                    for r in db.execute(
                        "SELECT key,value FROM metadata WHERE key LIKE ?", ("offer:%",)
                    ).fetchall()
                ]
                templates = [
                    {"name": r[0][9:], "body": store.unseal(r[1])}
                    for r in db.execute(
                        "SELECT key,value FROM metadata WHERE key LIKE ? ORDER BY key", ("template:%",)
                    ).fetchall()
                ]
                referrals = db.execute(
                    "SELECT COUNT(*) FROM metadata WHERE key LIKE ?", ("referred:%",)
                ).fetchone()[0]
            return jsonify(
                settings=settings(store),
                offers=[o for o in offers if "owner" not in o],
                templates=templates,
                referrals=referrals,
                ownerTest=bool(service.config.get("support_admin_id")),
            )
        if action == "settings":
            days = data.get("days")
            if not isinstance(days, list) or any(type(d) != int or d not in (7, 14, 30) for d in days):
                raise CheckoutError("Invalid interval.")
            values = {
                "days": sorted(set(days)),
                "low": number(data.get("low"), 0, 10000),
                "reward": number(data.get("reward"), 0, 90),
                "follow": data.get("follow") is True,
                "alerts": data.get("alerts") is True,
                "followText": text(data.get("followText", ""), 500),
                "winText": text(data.get("winText", ""), 500),
            }
            if values["alerts"] and not service.config.get("support_admin_id"):
                raise CheckoutError("Configure the support administrator first.")
            with finance.transaction() as db:
                old = read(db, "desk:settings", {})
                values["alertsFrom"] = old.get("alertsFrom", clock) if old.get("alerts") else clock
                put(db, "desk:settings", values)
                finance.audit(db, actor, "automation_settings", "desk", "Changed automation settings")
            return jsonify(ok=True)
        if action == "template":
            name = text(data.get("name"), 60)
            if not name:
                raise CheckoutError("Name your template.")
            body = text(data.get("body", ""), 20000)
            with finance.transaction() as db:
                if body:
                    db.execute(
                        "INSERT OR REPLACE INTO metadata VALUES(?,?)",
                        ("template:" + name, store.seal(body)),
                    )
                else:
                    db.execute("DELETE FROM metadata WHERE key=?", ("template:" + name,))
            return jsonify(ok=True)
        if action in ("offer", "disable"):
            code = text(data.get("code"), 32).upper()
            if not re.fullmatch("[A-Z0-9-]{3,32}", code) or code.startswith("REF-"):
                raise CheckoutError("Use 3–32 letters, digits or dashes. REF- is reserved.")
            with finance.transaction() as db:
                item = read(db, "offer:" + code)
                if action == "disable":
                    if not item:
                        raise CheckoutError("Offer not found.")
                    item["enabled"] = False
                else:
                    if item:
                        raise CheckoutError("That code has already been used.")
                    kind = data.get("kind")
                    if kind not in ("percent", "fixed"):
                        raise CheckoutError("Choose a discount type.")
                    item = {
                        "kind": kind,
                        "value": number(data.get("value"), 1, 90 if kind == "percent" else 100000),
                        "limit": number(data.get("limit"), 1, 100000),
                        "until": number(data.get("until"), clock + 1, clock + 366 * 86400),
                        "enabled": True,
                        "used": 0,
                    }
                put(db, "offer:" + code, item)
                finance.audit(db, actor, "discount_" + action, code, "Updated promotion", item)
            return jsonify(ok=True)
        raise CheckoutError("Unknown action.")
