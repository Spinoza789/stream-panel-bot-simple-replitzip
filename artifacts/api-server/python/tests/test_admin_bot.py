"""The owner's private alert bot: tickets, orders and failed transactions, each announced once."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock
from cryptography.fernet import Fernet
from streambot.admin_bot import AdminBot
from streambot.bot import TelegramBot, TelegramError
from streambot.chains import PaymentRejected
from streambot.config import load_config
from streambot.service import CheckoutService
from streambot.store import Store

ADMIN = 9001
from streambot.tickets import TOPICS
TOPIC = next(iter(TOPICS))


class AdminBotTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / 'db.sqlite3', Fernet.generate_key())
        config = load_config(env={'APP_MODE': 'demo'})
        config.update(support_admin_id=ADMIN, admin_bot_token='admin-token')
        self.service = CheckoutService(config, self.store, Mock(), Mock())
        self.sent = []       # owner's bot
        self.customer = []   # customer bot
        self.fail = None
        def api(method, payload):
            if method == 'sendMessage':
                if self.fail: raise self.fail
                self.sent.append(payload); return {'message_id': 100 + len(self.sent)}
            return []
        def customer_api(method, payload):
            if method == 'sendMessage': self.customer.append(payload); return {'message_id': 500 + len(self.customer)}
            return {}
        self.main = TelegramBot(self.service, api=customer_api)
        self.bot = AdminBot(self.service, api=api)

    def paid_order(self, uid=42):
        plan = dict(next(p for p in self.service.config['plans'] if p.get('active', True)))
        asset = next(iter(self.service.config['assets'].values()))
        return self.store.create(plan, {k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}, 1000, 1,
                                 lifetime=900, owner_telegram_id=uid, request_key='k%d' % uid)[1]['id']

    def texts(self): return [m['text'] for m in self.sent]

    def test_existing_orders_are_not_announced_on_first_run(self):
        old = self.paid_order()
        self.store.update(old, status='fulfilled')
        self.assertEqual(self.bot.scan(), 0)
        self.store.update(old, status='review')  # a later change is still announced
        self.assertEqual(self.bot.scan(), 1)
        self.assertIn('needs review', self.texts()[0])

    def test_each_order_stage_is_announced_once_and_only_to_the_owner(self):
        self.bot.scan()
        oid = self.paid_order()
        self.assertEqual(self.bot.scan(), 0)  # awaiting payment is not an event
        self.store.update(oid, status='paid', txid='0x' + 'ab' * 32)
        self.assertEqual(self.bot.scan(), 1)
        self.store.update(oid, status='provisioning')
        self.assertEqual(self.bot.scan(), 0)  # same stage
        self.store.update(oid, status='fulfilled', credentials=dict(username='line1', password='secret'))
        self.assertEqual((self.bot.scan(), self.bot.scan()), (1, 0))
        paid, delivered = self.texts()
        self.assertIn('Payment received', paid); self.assertIn(oid, paid); self.assertIn('ID 42', paid)
        self.assertIn('Order delivered', delivered); self.assertIn('line1', delivered)
        self.assertNotIn('secret', delivered)
        self.assertEqual({m['chat_id'] for m in self.sent}, {ADMIN})

    def test_trials_are_announced_when_delivered_not_when_requested(self):
        self.bot.scan()
        trial = self.service.create_trial(42)
        self.assertEqual(self.bot.scan(), 0)
        self.store.update(trial['id'], status='fulfilled', credentials=dict(username='t1', password='p'))
        self.assertEqual(self.bot.scan(), 1)
        self.assertIn('Trial delivered', self.texts()[0])

    def test_undelivered_alert_is_retried_instead_of_lost(self):
        self.bot.scan()
        oid = self.paid_order()
        self.store.update(oid, status='paid')
        self.fail = TelegramError(403, 'sendMessage')  # the owner has not pressed Start yet
        self.assertEqual(self.bot.scan(), 0)
        self.fail = None; self.bot.quiet_until = 0
        self.assertEqual(self.bot.scan(), 1)

    def test_rejected_transaction_is_reported_with_its_reason(self):
        oid = self.paid_order()
        txid = '0x' + 'ef' * 32
        self.store.submit_tx(oid, txid)
        self.service.verifier.verify.side_effect = PaymentRejected('Wrong payment network.')
        self.service.verify_order(order_id=oid)
        self.assertEqual(len(self.sent), 1)
        for part in ('Transaction rejected', txid, 'Wrong payment network.', oid): self.assertIn(part, self.texts()[0])

    def test_ticket_goes_to_the_owner_bot_and_a_reply_reaches_the_customer(self):
        ticket = self.service.tickets.open(42, TOPIC, 'My payment is stuck', username='buyer')
        self.assertEqual(len(self.sent), 1)
        self.assertIn('My payment is stuck', self.texts()[0])
        self.assertFalse([m for m in self.customer if m['chat_id'] == ADMIN])  # not duplicated through the customer bot
        alert = 100 + len(self.sent)
        update = lambda text, reply=None, sender=ADMIN: {'update_id': 1, 'message': dict(
            message_id=7, text=text, chat={'id': sender}, **({'reply_to_message': {'message_id': reply}} if reply else {}), **{'from': {'id': sender}})}
        self.bot.handle(update('We found it, credits added.', reply=alert))
        self.assertTrue([m for m in self.customer if m['chat_id'] == 42 and 'We found it' in m['text']])
        self.assertIn('Reply saved', self.texts()[-1])
        self.bot.handle(update('We found it, credits added.', reply=alert))  # the same Telegram message delivered twice
        self.assertEqual(len([m for m in self.customer if m['chat_id'] == 42 and 'We found it' in m['text']]), 1)
        before = len(self.customer)
        self.bot.handle(update('let me in', reply=alert, sender=666))  # strangers cannot use the bot
        self.assertEqual(len(self.customer), before)
        self.assertEqual(self.sent[-1], {'chat_id': 666, 'text': 'This bot is private.'})
        self.bot.handle(update('/start'))
        self.assertIn('Admin alerts are on', self.texts()[-1])

    def test_ticket_falls_back_to_the_customer_bot_when_the_owner_bot_cannot_send(self):
        self.fail = TelegramError(403, 'sendMessage')
        self.service.tickets.open(42, TOPIC, 'Hello?', username='buyer')
        self.assertTrue([m for m in self.customer if m['chat_id'] == ADMIN and 'Hello?' in m['text']])


if __name__ == '__main__':
    unittest.main()
