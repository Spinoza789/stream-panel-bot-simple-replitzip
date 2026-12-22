"""Read models for the owner desk. Money is summed in integer pence."""

import json
import time
from collections import Counter, defaultdict
from datetime import UTC, datetime
from decimal import Decimal

from cryptography.fernet import InvalidToken

from .service import CheckoutError

DAY = 86400


def date(ts):
    return datetime.fromtimestamp(ts, UTC).date().isoformat()


def service_record(store, value):
    try:
        credentials = store.unseal(value) or {}
        return int(credentials.get("expires_at") or 0), credentials.get("panel_id")
    except (InvalidToken, ValueError, TypeError, AttributeError):
        return 0, None


def sales(store, days):
    clock = int(time.time())
    start = clock // DAY * DAY - (days - 1) * DAY
    previous = start - days * DAY
    daily = {
        date(start + i * DAY): {
            "day": date(start + i * DAY),
            "retail": 0,
            "packs": 0,
            "orders": 0,
            "newBuyers": 0,
        }
        for i in range(days)
    }
    products = defaultdict(Counter)
    channels = Counter()
    types = Counter()
    customers = Counter()
    active, trial, due, expired = set(), set(), set(), set()
    converted, trials, paid = set(), set(), set()
    renewed, returning = set(), set()
    history = {}
    services = {}
    prior = 0
    prior_buyers, seen = set(), set()
    with store.connection() as db:
        rows = db.execute("""SELECT o.id,o.kind,o.created_at,o.status,o.plan_json,o.credentials,
            COALESCE(o.telegram_id,a.telegram_id) AS uid,p.network,
            r.status AS pack_status,r.amount_pence
            FROM orders o LEFT JOIN account_links a ON a.order_id=o.id
            LEFT JOIN payments p ON p.order_id=o.id LEFT JOIN rs_purchases r ON r.id=o.id
            WHERE o.status='fulfilled' OR p.order_id IS NOT NULL OR r.status='granted'
            ORDER BY o.created_at,CASE WHEN o.kind='trial' THEN 0 ELSE 1 END,o.id""").fetchall()
        partners = db.execute(
            """SELECT r.telegram_id,r.username,
            SUM(CASE WHEN o.status='succeeded' AND o.operation_type!='trial' THEN 1 ELSE 0 END) AS sold,
            SUM(CASE WHEN o.status='succeeded' THEN o.credit_cost ELSE 0 END) AS used
            FROM rs_resellers r LEFT JOIN rs_operations o ON o.reseller_id=r.id AND o.updated_at>=? GROUP BY r.telegram_id,r.username ORDER BY sold DESC,r.telegram_id""",
            (start,),
        ).fetchall()
        credits = db.execute(
            """SELECT r.telegram_id,SUM(p.amount_pence) AS total FROM rs_purchases p
            JOIN rs_resellers r ON r.id=p.reseller_id WHERE p.status='granted' AND p.created_at>=?
            GROUP BY r.telegram_id""",
            (start,),
        ).fetchall()
    spend = {r["telegram_id"]: int(r["total"]) for r in credits}
    for r in rows:
        plan = json.loads(r["plan_json"])
        uid, ts = r["uid"], r["created_at"]
        if ts > clock:
            continue
        pack = bool(plan.get("reseller_purchase"))
        end, panel = (
            service_record(store, r["credentials"])
            if not pack and r["status"] == "fulfilled"
            else (0, None)
        )
        if uid and end:
            key = (uid, str(panel or r["id"]))
            old_end, old_kind = services.get(key, (0, None))
            if end > old_end or (end == old_end and old_kind == "trial"):
                services[key] = (end, r["kind"])
        if r["kind"] == "trial":
            if uid and r["status"] == "fulfilled" and ts >= start:
                trials.add(uid)
            continue
        if pack:
            if r["pack_status"] != "granted":
                continue
            amount = r["amount_pence"]
            category = "Credit packs"
        else:
            if not r["network"]:
                continue
            amount = int(Decimal(str(plan.get("gbp_price") or 0)) * 100)
            category = (
                "Trial upgrades"
                if plan.get("trial_upgrade")
                else "Renewals"
                if plan.get("renew_of")
                else "New memberships"
            )
            if uid:
                paid.add(uid)
                if ts >= start:
                    if uid in trials:
                        converted.add(uid)
                    if category == "Renewals":
                        renewed.add(uid)
                    if 0 < history.get(uid, 0) < ts:
                        returning.add(uid)
                history[uid] = max(history.get(uid, 0), end)
        if previous <= ts < start:
            prior += amount
            if uid:
                prior_buyers.add(uid)
        if uid and uid not in seen:
            seen.add(uid)
            if start <= ts <= clock:
                daily[date(ts)]["newBuyers"] += 1
        if ts < start or ts > clock:
            continue
        d = daily[date(ts)]
        d["packs" if pack else "retail"] += amount
        d["orders"] += 1
        types[category] += 1
        channels[r["network"] or "Manual pack grant"] += amount
        if uid:
            customers[uid] += 1
        name = plan.get("name") or plan.get("id") or "Membership"
        products[name]["count"] += 1
        products[name]["amount"] += amount
    for (uid, _), (end, kind) in services.items():
        if end > clock:
            (trial if kind == "trial" else active).add(uid)
            if end <= clock + 7 * DAY:
                due.add(uid)
        else:
            expired.add(uid)
    total = sum(channels.values())
    return {
        "days": days,
        "daily": list(daily.values()),
        "total": total,
        "previous": prior,
        "priorBuyers": len(prior_buyers),
        "retained": len(prior_buyers.intersection(customers)),
        "today": daily[date(clock)]["retail"] + daily[date(clock)]["packs"],
        "orders": sum(types.values()),
        "buyers": len(customers),
        "repeat": sum(n > 1 for n in customers.values()),
        "products": [
            dict(name=k, **v) for k, v in sorted(products.items(), key=lambda x: -x[1]["count"])
        ],
        "channels": dict(channels),
        "types": dict(types),
        "active": len(active),
        "trials": len(trial - active),
        "due": len(due),
        "lapsed": len((expired & paid) - active - trial),
        "converted": len(converted),
        "trialsStarted": len(trials),
        "renewed": len(renewed),
        "returning": len(returning),
        "partners": [
            {
                "id": str(r["telegram_id"]),
                "name": r["username"],
                "sold": r["sold"],
                "used": int(r["used"]),
                "spend": spend.get(r["telegram_id"], 0),
            }
            for r in partners
            if r["sold"] or spend.get(r["telegram_id"])
        ],
    }


def directory(store, query, page, uid=None):
    """Match identifiers across contacts, purchases, support and managed accounts."""
    key = query.strip().lower().lstrip("@")
    with store.connection() as db:
        people = {}
        params = (uid,) if uid is not None else ()

        def person(i):
            return people.setdefault(
                i,
                {
                    "id": str(i),
                    "name": "",
                    "role": "Customer",
                    "orders": 0,
                    "tickets": 0,
                    "paid": 0,
                    "last": 0,
                    "blocked": False,
                    "match": False,
                },
            )

        def add(i, ts, *terms):
            p = person(i)
            p["match"] |= not key or any(key in str(t or "").lower() for t in (i, *terms))
            p["last"] = max(p["last"], ts or 0)
            return p

        for r in db.execute(
            """SELECT c.telegram_id,c.updated_at,c.blocked,m.value FROM nt_contacts c
              LEFT JOIN metadata m ON m.key='tg_username:'||CAST(c.telegram_id AS TEXT)"""
            + (" WHERE c.telegram_id=?" if params else ""),
            params,
        ).fetchall():
            i, ts, blocked, name = (r[k] for k in ("telegram_id", "updated_at", "blocked", "value"))
            add(i, ts, name).update(name=name or "", blocked=bool(blocked))
        for r in db.execute(
            "SELECT telegram_id,username,updated_at,status FROM rs_resellers"
            + (" WHERE telegram_id=?" if params else ""),
            params,
        ).fetchall():
            p = add(r[0], r[2], r[1])
            p.update(role="Reseller · " + r[3], name=p["name"] or r[1])
        orders, tickets, messages, managed = [], [], [], []
        for r in db.execute(
            """SELECT o.id,o.created_at,o.kind,o.plan_json,o.status,o.txid,o.credentials,
              COALESCE(o.telegram_id,a.telegram_id) AS uid,p.network,r.status AS granted
              FROM orders o LEFT JOIN account_links a ON a.order_id=o.id
              LEFT JOIN payments p ON p.order_id=o.id LEFT JOIN rs_purchases r ON r.id=o.id
              """
            + (" WHERE COALESCE(o.telegram_id,a.telegram_id)=?" if params else "")
            + " ORDER BY o.created_at DESC",
            params,
        ).fetchall():
            i = r["uid"]
            if not i:
                continue
            plan = json.loads(r["plan_json"])
            p = add(i, r["created_at"], r["id"], r["txid"])
            p["orders"] += 1
            counted = r["granted"] == "granted" if plan.get("reseller_purchase") else bool(r["network"])
            amount = int(Decimal(str(plan.get("gbp_price") or 0)) * 100) if counted else 0
            p["paid"] += amount
            if uid == i:
                orders.append(
                    {
                        "id": r["id"],
                        "at": r["created_at"],
                        "plan": plan.get("name", r["kind"]),
                        "status": r["status"],
                        "amount": amount,
                        "network": r["network"],
                        "txid": r["txid"],
                        "expiry": service_record(store, r["credentials"])[0]
                        if r["status"] == "fulfilled"
                        else 0,
                    }
                )
        for r in db.execute(
            "SELECT id,telegram_id,username,topic,status,updated_at FROM tk_tickets"
            + (" WHERE telegram_id=?" if params else "")
            + " ORDER BY updated_at DESC",
            params,
        ).fetchall():
            p = add(r[1], r[5], r[0], r[2])
            p["tickets"] += 1
            p["name"] = p["name"] or r[2]
            if uid == r[1]:
                tickets.append({"id": r[0], "topic": r[3], "status": r[4], "at": r[5]})
        for r in db.execute(
            """SELECT r.telegram_id,s.customer_ref,s.id,s.kind,s.expires_at,s.created_at
            FROM rs_subscriptions s JOIN rs_resellers r ON r.id=s.reseller_id WHERE s.deleted_at IS NULL"""
            + (" AND r.telegram_id=?" if params else ""),
            params,
        ).fetchall():
            add(r[0], r[5], r[1], r[2])
            if uid == r[0]:
                managed.append({"reference": r[1], "id": r[2], "kind": r[3], "expiry": r[4]})
        names = db.execute(
            "SELECT key,value FROM metadata WHERE key LIKE ?",
            ("tg_username:" + (str(uid) if params else "%"),),
        ).fetchall()
        for row in names:
            raw = row[0].removeprefix("tg_username:")
            if raw.isdigit() and int(raw) in people and row[1]:
                add(int(raw), 0, row[1])["name"] = row[1]
        if uid is None:
            rows = sorted(
                (p for p in people.values() if p["match"]), key=lambda p: (-p["last"], p["id"])
            )
            rows.sort(key=lambda p: p["id"] != key and (p["name"] or "").lower() != key)
            return {"items": rows[page * 30 : page * 30 + 30], "total": len(rows)}
        if uid not in people:
            raise CheckoutError("Customer not found.")
        for r in db.execute(
            """SELECT t.id,m.sender,m.body,m.created_at FROM tk_messages m
             JOIN tk_tickets t ON t.id=m.ticket_id WHERE t.telegram_id=? ORDER BY m.created_at DESC LIMIT 100""",
            (uid,),
        ).fetchall():
            messages.append({"source": r[0] + " · " + r[1], "body": store.unseal(r[2]), "at": r[3]})
        for r in db.execute(
            """SELECT c.id,c.body,d.status,d.updated_at FROM nt_deliveries d
             JOIN nt_campaigns c ON c.id=d.campaign_id WHERE d.telegram_id=? ORDER BY d.updated_at DESC LIMIT 100""",
            (uid,),
        ).fetchall():
            messages.append({"source": "Broadcast · " + r[2], "body": r[1][:500], "at": r[3]})
    return {
        "person": people[uid],
        "orders": orders,
        "tickets": tickets,
        "managed": managed,
        "messages": sorted(messages, key=lambda m: -m["at"]),
        "note": store.unseal(store.metadata("desk_note:" + str(uid))) or "",
    }


def statement(store, uid, month):
    try:
        start = datetime.strptime(month, "%Y-%m").replace(tzinfo=UTC)
        end = start.replace(year=start.year + int(start.month == 12), month=start.month % 12 + 1)
    except (ValueError, TypeError):
        raise CheckoutError("Choose a month.") from None
    with store.connection() as db:
        row = db.execute("SELECT id FROM rs_resellers WHERE telegram_id=?", (uid,)).fetchone()
        if not row:
            raise CheckoutError("Reseller not found.")
        rid = row[0]
        opening = db.execute(
            "SELECT COALESCE(SUM(movement),0) FROM rs_ledger WHERE reseller_id=? AND created_at<?",
            (rid, int(start.timestamp())),
        ).fetchone()[0]
        items = [
            {"at": r[0], "movement": r[1], "reason": r[2], "reference": r[3]}
            for r in db.execute(
                "SELECT created_at,movement,reason,reference FROM rs_ledger WHERE reseller_id=? AND created_at>=? AND created_at<? ORDER BY created_at,id",
                (rid, int(start.timestamp()), int(end.timestamp())),
            ).fetchall()
        ]
        sales = db.execute(
            """SELECT COUNT(*),COALESCE(SUM(credit_cost),0) FROM rs_operations WHERE reseller_id=?
            AND status='succeeded' AND operation_type!='trial' AND updated_at>=? AND updated_at<?""",
            (rid, int(start.timestamp()), int(end.timestamp())),
        ).fetchone()
        packs = db.execute(
            """SELECT COALESCE(SUM(amount_pence),0) AS spend,COALESCE(SUM(credits),0) AS bought FROM rs_purchases
            WHERE reseller_id=? AND status='granted' AND updated_at>=? AND updated_at<?""",
            (rid, int(start.timestamp()), int(end.timestamp())),
        ).fetchone()
    return {
        "opening": int(opening),
        "closing": int(opening) + sum(i["movement"] for i in items),
        "items": items,
        "sales": sales[0],
        "used": int(sales[1]),
        "spend": int(packs[0]),
        "bought": int(packs[1]),
        "month": month,
    }
