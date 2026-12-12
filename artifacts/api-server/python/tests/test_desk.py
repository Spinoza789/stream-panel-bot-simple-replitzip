import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from cryptography.fernet import Fernet, InvalidToken
from streambot import offers, operations, verified_backup
from streambot.notifications import Notifications
from streambot.service import CheckoutError
from streambot.store import digest
from tests import test_admin_web as web


class DeskTests(unittest.TestCase):
    setUp = web.AdminWebTests.setUp
    headers = web.AdminWebTests.headers
    call = web.AdminWebTests.call

    def request(self, action, **data):
        response = self.call("/desk/" + action, data)
        self.assertEqual(response.status_code, 200, response.json)
        return response.json

    def invoice(self, uid, plan):
        return self.store.create(plan, {"id": "coin"}, 123456, owner_telegram_id=uid)[1]

    def settle(self, order, age=0):
        with self.store.connection() as db:
            db.execute("INSERT INTO payments VALUES('demo', ?, ?, '{}')", (order["id"], order["id"]))
            db.execute(
                "UPDATE orders SET status='fulfilled', txid=?, created_at=created_at-? WHERE id=?",
                (order["id"], age, order["id"]),
            )

    def test_revenue_and_repeat_buyers(self):
        plan = {"id": "monthly", "name": "Monthly", "gbp_price": "12.50"}
        self.settle(self.invoice(42, plan), 9 * 86400)
        self.settle(self.invoice(42, dict(plan, renew_of="old")))
        self.settle(self.invoice(43, plan))
        self.invoice(44, plan)
        report = self.request("sales", days=7)
        self.assertEqual((report["total"], report["previous"]), (2500, 1250))
        self.assertEqual(report["buyers"], 2)
        self.assertEqual(report["retained"], 1)
        self.assertEqual(report["renewed"], 1)
        self.assertEqual(sum(r["newBuyers"] for r in report["daily"]), 1)
        self.assertEqual(self.request("profile", id="42")["person"]["paid"], 2500)
        self.assertEqual(self.request("customers", q="43")["items"][0]["id"], "43")

    def test_discount_limit_and_reward(self):
        bot = SimpleNamespace(service=self.service, store=self.store, send=Mock())
        self.request(
            "offer", code="TEST10", kind="percent", value=10, limit=1, until=int(time.time()) + 500
        )
        plan = {"id": "yearly", "name": "Yearly", "gbp_price": "50.00"}
        for uid in (42, 43):
            offers.command(bot, uid, "/discount", "test10")
        quote = offers.apply(self.store, 42, plan)
        other = offers.apply(self.store, 43, plan)
        self.assertEqual(quote["gbp_price"], "45.00")
        self.invoice(42, quote)
        with self.assertRaises(ValueError):
            self.invoice(43, other)
        self.assertEqual(self.request("config")["offers"][0]["used"], 1)
        self.request("settings", days=[], reward=15, low=0)
        self.store.metadata("bot_username", "test")
        offers.command(bot, 42, "/refer", "")
        arg = bot.send.call_args.args[1].split("start=")[1].split()[0]
        offers.command(bot, 45, "/start", arg)
        self.settle(self.invoice(45, plan))
        offers.issue_rewards(self.store)
        offers.issue_rewards(self.store)
        self.assertEqual(self.request("config")["referrals"], 1)
        with self.store.connection() as db:
            code = offers.read(db, "reward:42:45")
            self.assertTrue(offers.usable(offers.read(db, "offer:" + code), 42))
            self.assertFalse(offers.usable(offers.read(db, "offer:" + code), 43))

    def test_reminders_are_optional_and_deduplicated(self):
        n = Notifications(SimpleNamespace(service=self.service, store=self.store))
        n.preference(42, "alerts", 1)
        now = int(time.time())
        expiry = now - 86500
        self.store.update(
            self.order["id"], status="fulfilled", credentials={"expires_at": expiry, "panel_id": "1"}
        )
        statuses = {"1": {"expires_at": expiry, "status": "expired"}}
        operations.enqueue(n, n.sources(), statuses, now)
        with self.store.connection() as db:
            self.assertFalse(db.execute("SELECT 1 FROM nt_deliveries").fetchone())
        self.request("settings", days=[7], reward=0, low=0, follow=True)
        for _ in range(2):
            operations.enqueue(n, n.sources(), statuses, now)
        with self.store.connection() as db:
            rows = db.execute("SELECT * FROM nt_deliveries").fetchall()
        self.assertEqual(len(rows), 1)
        self.assertTrue(n._message(rows[0], statuses))
        renewed = {"1": {"expires_at": now + 86400, "status": "active"}}
        self.assertIsNone(n._message(rows[0], renewed))
        operations.enqueue(n, n.sources(), statuses, expiry + 7 * 86400)
        with self.store.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM nt_deliveries").fetchone()[0], 1)
        n.preference(42, "deals", 1)
        operations.enqueue(n, n.sources(), statuses, expiry + 7 * 86400)
        with self.store.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM nt_deliveries").fetchone()[0], 2)
        n.preference(42, "alerts", 0)
        self.assertIsNone(n._message(rows[0], {}))

    def test_backup_integrity(self):
        key = Fernet.generate_key()
        backup_key = Fernet.generate_key()
        self.store.cipher = Fernet(key)
        self.store.update(self.order["id"], credentials={"sample": True})
        self.store.metadata("key_id", digest(key))
        folder = Path(self.temp.name)
        archive = folder / "test.enc"
        verified_backup.run(archive, folder / "db.sqlite3", key, backup_key)
        self.assertTrue(self.store.metadata("desk:backup"))
        with self.assertRaises(FileExistsError):
            verified_backup.run(archive, folder / "db.sqlite3", key, backup_key)
        archive.write_bytes(archive.read_bytes()[:-4])
        with self.assertRaises(InvalidToken):
            verified_backup.run(archive, None, key, backup_key, True)

    def test_fixed_discount_expiry_and_disabled_offer(self):
        bot = SimpleNamespace(store=self.store, send=Mock())
        deadline = int(time.time()) + 600
        self.request("offer", code="SAVE5", kind="fixed", value=500, limit=1, until=deadline)
        offers.command(bot, 77, "/discount", "SAVE5")
        result = offers.apply(self.store, 77, {"gbp_price": "18"})
        self.assertEqual(result["gbp_price"], "13.00")
        with self.assertRaises(CheckoutError):
            offers.apply(self.store, 77, {"gbp_price": "5.00"})
        with (
            patch("streambot.offers.time.time", return_value=deadline),
            self.assertRaises(CheckoutError),
        ):
            offers.apply(self.store, 77, {"gbp_price": "18"})
        self.request("disable", code="SAVE5")
        with self.assertRaises(CheckoutError):
            offers.apply(self.store, 77, {"gbp_price": "18"})

    def test_credit_sale_counted_once_and_excluded_from_never_purchased(self):
        finance = self.service.resellers.finance
        member = finance.account_status(self.actor, 44, "active", "Fixture")
        n = Notifications(SimpleNamespace(service=self.service, store=self.store))
        n.contact(44)
        purchase = {"reseller_id": member["id"], "package": finance.packages(44)[0]}
        plan = {"id": "pack", "name": "Credits", "gbp_price": "10.00", "reseller_purchase": purchase}
        order = self.invoice(44, plan)
        self.settle(order)
        self.assertEqual(self.request("sales", days=7)["total"], 0)
        with self.store.connection() as db:
            db.execute("UPDATE rs_purchases SET status='granted' WHERE id=?", (order["id"],))
        result = self.request("sales", days=7)
        self.assertEqual(result["orders"], 1)
        self.assertEqual(result["total"], purchase["package"]["price_pence"])
        self.assertEqual(result["partners"][0]["spend"], result["total"])
        self.assertNotIn(44, n.subscription_users(["never"]))

    def test_owner_views(self):
        self.assertEqual(self.request("sales", days=7)["total"], 0)
        self.assertTrue(self.request("health")["checks"])
        self.request("login", device="test")
        self.assertEqual(self.request("history")["items"][0]["device"], "test")
        self.request("template", name="Greeting", body="Hello")
        self.assertEqual(self.request("config")["templates"][0]["body"], "Hello")
        with patch.object(self.service.tickets, "_notify_admin"):
            self.service.tickets.open(42, "payment", "Private support fixture")
        self.assertEqual(
            self.request("profile", id="42")["messages"][0]["body"], "Private support fixture"
        )
        self.request("note", id="42", note="private")
        self.assertNotIn("private", self.store.metadata("desk_note:42"))
        self.assertEqual(self.request("profile", id="42")["note"], "private")
        self.assertEqual(self.request("customers", q=self.order["id"])["total"], 1)
        self.assertNotEqual(
            self.client.post("/api/_admin/desk/sales", json={"days": 7}).status_code, 200
        )

    def test_partner(self):
        finance = self.service.resellers.finance
        finance.account_status(self.actor, 44, "active", "Test reseller")
        month = time.strftime("%Y-%m", time.gmtime())
        result = self.request("partner", id="44", month=month)
        self.assertEqual(result["statement"]["closing"], 0)
        key = result["packs"][0]["id"]
        self.request("terms", id="44", prices={key: 1200}, discount=10, reason="Partner offer")
        self.assertEqual(finance.packages(44)[0]["price_pence"], 1080)
        self.assertEqual(finance.packages(45)[0], result["packs"][0])

    def test_test_send_only_goes_to_configured_admin(self):
        self.service.config.update(telegram_enabled=True, bot_token="fixture", support_admin_id=789)
        draft = self.call("/notifications/preview", {"body": "Preview", "audience": "retail"}).json
        with patch("streambot.bot.TelegramBot") as bot:
            result = self.call("/notifications/test", {"previewId": draft["previewId"], "chat_id": 42})
            self.assertEqual(result.status_code, 200)
            bot.return_value.api.assert_called_once_with(
                "sendMessage", {"chat_id": 789, "text": "Preview"}
            )
        self.assertEqual(self.call("/notifications").json["items"], [])

    def test_scheduled_announcement(self):
        n = Notifications(SimpleNamespace(service=self.service, store=self.store))
        n.preference(42, "deals", 0)
        future = int(time.time()) + 3600
        data = {
            "body": "Hello",
            "audience": "retail",
            "subscriptionGroups": ["never"],
            "buttonUrl": "https://example.com",
            "buttonLabel": "Visit",
            "sendAt": future,
        }
        draft = self.call("/notifications/preview", data).json
        self.assertEqual(draft["recipients"], 1)
        sent = self.call("/notifications/send", {"previewId": draft["previewId"]}).json
        self.assertEqual(
            self.request("deliveries", campaign=sent["campaignId"])["items"][0]["status"], "pending"
        )
        with self.store.connection() as db:
            row = db.execute("SELECT * FROM nt_deliveries").fetchone()
            self.assertEqual(row["due_at"], future)
        self.assertEqual(n._message(row, {})[1]["inline_keyboard"][0][0]["text"], "Visit")
        self.assertEqual(
            self.call("/notifications/preview", dict(data, buttonUrl="http://example.com")).status_code,
            400,
        )
        self.assertEqual(self.call("/notifications/preview", dict(data, sendAt=1)).status_code, 400)
