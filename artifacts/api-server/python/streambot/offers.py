"""Retail promotions. A use is reserved permanently when a quote is issued.
A quote may settle late, so an expired invoice never frees another use.
"""

import json
import re
import secrets
import time
from decimal import Decimal

from .service import CheckoutError
from .store import digest


def read(db, key, default=None):
    row = db.execute("SELECT value FROM metadata WHERE key=?", (key,)).fetchone()
    return json.loads(row[0]) if row else default


def put(db, key, value):
    db.execute("INSERT OR REPLACE INTO metadata VALUES(?,?)", (key, json.dumps(value)))


def settings(store):
    return json.loads(store.metadata("desk:settings") or "{}")


def apply(store, uid, plan):
    if not uid or plan.get("reseller_purchase") or "gbp_price" not in plan:
        return plan
    with store.connection() as db:
        code = read(db, "coupon:" + str(uid))
        if not code:
            return plan
        item = read(db, "offer:" + code)
        if not usable(item, uid):
            raise CheckoutError("Discount unavailable. Use /discount clear or enter a new code.")
    amount = int(Decimal(str(plan["gbp_price"])) * 100)
    saving = item["value"] if item["kind"] == "fixed" else amount * item["value"] // 100
    if saving <= 0 or amount - saving < 100:
        raise CheckoutError("Choose a higher priced plan or use /discount clear.")
    price = f"{(amount - saving) / 100:.2f}"
    return dict(
        plan,
        gbp_price=price,
        discount_code=code,
        discount_pence=saving,
        detail=f"£{price} after discount {code}",
    )


def usable(item, uid):
    return (
        item
        and item["enabled"]
        and item["until"] > time.time()
        and item["used"] < item["limit"]
        and item.get("owner", uid) == uid
    )


def reserve(db, uid, plan):
    code = plan.get("discount_code")
    if not code:
        return
    item = read(db, "offer:" + code)
    if not usable(item, uid) or read(db, "coupon:" + str(uid)) != code:
        raise ValueError("Discount changed. Request a new quote.")
    item["used"] += 1
    put(db, "offer:" + code, item)
    db.execute("DELETE FROM metadata WHERE key=?", ("coupon:" + str(uid),))


def command(bot, uid, cmd, arg):
    store = bot.store
    if cmd == "/discount":
        code = arg.strip().upper()
        with store.connection() as db:
            if code == "CLEAR":
                db.execute("DELETE FROM metadata WHERE key=?", ("coupon:" + str(uid),))
                message = "Discount removed."
            else:
                item = read(db, "offer:" + code) if re.fullmatch("[A-Z0-9-]{3,32}", code) else None
                if not usable(item, uid):
                    raise CheckoutError("Use /discount CODE with a valid, unexpired discount.")
                put(db, "coupon:" + str(uid), code)
                discount = (
                    f"£{item['value'] / 100:.2f}"
                    if item["kind"] == "fixed"
                    else str(item["value"]) + "%"
                )
                message = (
                    discount
                    + " off your next new membership invoice, including renewals. One use is taken when quoted. Use /discount clear to remove."
                )
        bot.send(
            uid,
            message,
            {"inline_keyboard": [[{"text": "Membership plans", "callback_data": "menu:plans"}]]},
        )
        return True
    if cmd != "/refer" and not (cmd == "/start" and arg.startswith("ref_")):
        return False
    reward = settings(store).get("reward", 0)
    if not reward:
        if cmd == "/refer":
            raise CheckoutError("Referrals are currently off.")
        return False
    if cmd == "/refer":
        name = store.metadata("bot_username") or bot.service.config.get("bot_username")
        if not name:
            raise CheckoutError("Referral links are unavailable.")
        token = digest("refer:" + str(uid))[:24]
        store.metadata("refer:" + token, uid)
        with store.connection() as db:
            rewards = [
                json.loads(r[0])
                for r in db.execute(
                    "SELECT value FROM metadata WHERE key LIKE ?", ("reward:" + str(uid) + ":%",)
                ).fetchall()
            ]
            codes = [r for r in rewards if usable(read(db, "offer:" + r), uid)]
        bot.send(
            uid,
            f"Share https://t.me/{name}?start=ref_{token}\nEarn {reward}% off a new invoice for each new paying customer. Rewards last 30 days. Check /refer for codes."
            + "".join("\n/discount " + c for c in codes[:30]),
            keep=True,
        )
        return True
    if re.fullmatch("ref_[a-f0-9]{24}", arg):
        with store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            other = read(db, "refer:" + arg[4:])
            if (
                other
                and other != uid
                and not read(db, "referred:" + str(uid))
                and not db.execute("SELECT 1 FROM account_links WHERE telegram_id=?", (uid,)).fetchone()
            ):
                db.execute(
                    "INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO NOTHING",
                    (
                        "invited:" + str(uid),
                        json.dumps({"other": other, "reward": reward, "invited": int(time.time())}),
                    ),
                )
    return False


def issue_rewards(store):
    with store.connection() as db:
        candidates = db.execute("""SELECT DISTINCT a.telegram_id,m.value FROM account_links a
           JOIN metadata m ON m.key='invited:'||CAST(a.telegram_id AS TEXT)
           JOIN orders o ON o.id=a.order_id JOIN payments p ON p.order_id=o.id
           LEFT JOIN rs_purchases r ON r.id=o.id
           WHERE o.kind='paid' AND o.status='fulfilled' AND r.id IS NULL LIMIT 100""").fetchall()
    for uid, raw in [(r[0], r[1]) for r in candidates]:
        with store.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            ref = json.loads(raw)
            owner = ref["other"]
            paid = db.execute(
                """SELECT 1 FROM account_links a
                JOIN orders o ON o.id=a.order_id JOIN payments p ON p.order_id=o.id
                LEFT JOIN rs_purchases r ON r.id=o.id
                WHERE a.telegram_id=? AND o.kind='paid' AND o.status='fulfilled' AND r.id IS NULL
                AND o.created_at>=?""",
                (uid, ref["invited"]),
            ).fetchone()
            if not paid:
                db.execute("DELETE FROM metadata WHERE key=?", ("invited:" + str(uid),))
                continue
            key = f"reward:{owner}:{uid}"
            if not read(db, key):
                code = "REF-" + secrets.token_hex(8).upper()
                put(
                    db,
                    "offer:" + code,
                    {
                        "owner": owner,
                        "kind": "percent",
                        "value": ref["reward"],
                        "enabled": True,
                        "used": 0,
                        "limit": 1,
                        "until": int(time.time()) + 30 * 86400,
                    },
                )
                put(db, key, code)
            db.execute("DELETE FROM metadata WHERE key=?", ("invited:" + str(uid),))
            put(db, "referred:" + str(uid), owner)
