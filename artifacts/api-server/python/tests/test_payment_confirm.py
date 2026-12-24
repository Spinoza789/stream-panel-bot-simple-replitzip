"""Owner confirmation of a payment the bot refused: the chain is still read and a transaction pays only once."""
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock
from cryptography.fernet import Fernet
from streambot.chains import ChainUnavailable, PaymentPending, PaymentRejected
from streambot.config import load_config
from streambot.payment_confirm import PaymentConfirm
from streambot.service import CheckoutError, CheckoutService
from streambot.store import Store

ACTOR = 'replit:test_owner:' + '1' * 64
TX = '0x' + 'AB' * 32


class PaymentConfirmTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / 'db.sqlite3', Fernet.generate_key())
        config = load_config(env={'APP_MODE': 'demo'})
        self.service = CheckoutService(config, self.store, Mock(), Mock())
        self.confirm = PaymentConfirm(self.service)
        self.finance = self.service.resellers.finance

    def credits(self, uid=42, key='pack'):
        self.finance.register(uid)
        order = self.finance.quote_purchase(uid, '100', 'usdc-ethereum', key)
        return order['id'], int(self.store.get(order['id'])['amount_units'])

    def paid_on_chain(self, units, when=None):
        self.service.verifier.verify.side_effect = None
        self.service.verifier.verify.return_value = dict(network='ethereum', txid=TX.lower(), amount_units=units,
                                                         block_time=when or int(time.time()) - 7200, confirmations=40)

    def test_late_payment_for_credits_is_confirmed_and_credited_once(self):
        oid, quoted = self.credits()
        self.paid_on_chain(quoted + 1_000_000)  # paid slightly over, two hours before now: outside any quote window
        shown = self.confirm.confirm(ACTOR, oid, '  ' + TX + ' ')  # the amount is always shown first
        self.assertEqual((shown['outcome'], shown['verdict'], shown['receivedUnits']), ('confirm', 'match', str(quoted + 1_000_000)))
        self.assertEqual(self.store.get(oid)['status'], 'pending')
        result = self.confirm.confirm(ACTOR, oid, 'https://etherscan.io/tx/' + TX[2:], accept_units=shown['receivedUnits'])
        self.assertEqual(result['outcome'], 'confirmed')
        self.assertIn('34 credits', result['message'])
        order = self.store.get(oid)
        self.assertEqual((order['status'], order['txid']), ('fulfilled', TX.lower()))
        self.assertEqual(self.finance.member(42)['balance'], 34)
        self.assertEqual(self.service.verifier.verify.call_args[0][2], 0)  # the quote's time window is waived
        with self.assertRaises(CheckoutError): self.confirm.confirm(ACTOR, oid, TX)  # no longer awaiting payment
        other, _ = self.credits(43, 'second')
        with self.assertRaisesRegex(CheckoutError, 'already paid for order ' + oid): self.confirm.confirm(ACTOR, other, TX)
        self.assertEqual(self.finance.member(43)['balance'], 0)

    def test_chain_must_agree_before_anything_changes(self):
        oid, _ = self.credits()
        for failure in (PaymentRejected('No positive payment to the configured recipient'), PaymentPending(), ChainUnavailable()):
            self.service.verifier.verify.side_effect = failure
            offer = self.confirm.confirm(ACTOR, oid, TX)  # shown, never applied on the first step
            self.assertEqual((offer['outcome'], offer['verdict'], offer['receivedUnits']), ('confirm', 'unverified', 'unverified'))
        for bad in ('', 'ab', None):
            with self.assertRaises(CheckoutError): self.confirm.confirm(ACTOR, oid, bad)
        with self.assertRaises(CheckoutError): self.confirm.confirm('nobody', oid, TX)
        self.assertEqual((self.store.get(oid)['status'], self.finance.member(42)['balance']), ('pending', 0))

    def test_owner_may_confirm_without_a_chain_match_but_never_twice(self):
        oid, _ = self.credits()
        self.service.verifier.verify.side_effect = PaymentRejected('No positive payment to the configured recipient')
        self.assertEqual(self.confirm.confirm(ACTOR, oid, TX, accept_units='unverified')['outcome'], 'confirmed')
        self.assertEqual(self.finance.member(42)['balance'], 34)
        other, _ = self.credits(43, 'second')
        with self.assertRaisesRegex(CheckoutError, 'already paid'): self.confirm.confirm(ACTOR, other, TX, accept_units='unverified')

    def only_eth(self, asset, txid, *window):
        if asset['symbol'] != 'ETH': raise PaymentRejected('No positive payment to the configured recipient')
        return dict(network='ethereum', txid=txid, amount_units=8 * 10 ** 16, block_time=int(time.time()), confirmations=40)

    def test_wrong_coin_alerts_the_owner_once_and_can_be_confirmed(self):
        oid, _ = self.credits()
        self.service.verifier.verify.side_effect = self.only_eth
        self.service.config['support_admin_id'] = 7
        self.service.admin_bot = bot = Mock()
        for _ in range(2):
            self.store.submit_tx(oid, TX.lower())
            self.service.verify_order(order_id=oid)
        order = self.store.get(oid)
        self.assertEqual((order['status'], order['txid']), ('pending', None))
        self.assertIn('sent in ETH', order['message'])
        bot.send.assert_called_once()
        self.assertIn('0.08 ETH', bot.send.call_args[0][0])
        bot.failed_txid.assert_not_called()
        offer = self.confirm.confirm(ACTOR, oid, TX)
        self.assertEqual((offer['verdict'], offer['received']), ('other', '0.08 ETH'))
        self.assertEqual(self.confirm.confirm(ACTOR, oid, TX, accept_units=offer['receivedUnits'])['outcome'], 'confirmed')
        # The same transaction on another order raises no alert.
        other, _ = self.credits(43, 'second')
        self.store.submit_tx(other, TX.lower())
        self.service.verify_order(order_id=other)
        bot.send.assert_called_once()
        self.assertEqual(self.store.get(other)['status'], 'pending')

    def test_short_payment_needs_an_explicit_second_yes(self):
        oid, quoted = self.credits()
        self.paid_on_chain(quoted // 2)
        offer = self.confirm.confirm(ACTOR, oid, TX)
        self.assertEqual((offer['outcome'], offer['receivedUnits']), ('confirm', str(quoted // 2)))
        self.assertIn('short', offer['message'])
        self.assertEqual(self.store.get(oid)['status'], 'pending')
        self.assertEqual(self.confirm.confirm(ACTOR, oid, TX, accept_units='1')['outcome'], 'confirm')  # a stale figure is not consent
        self.assertEqual(self.confirm.confirm(ACTOR, oid, TX, accept_units=str(quoted // 2))['outcome'], 'confirmed')
        self.assertEqual(self.finance.member(42)['balance'], 34)

    def test_membership_order_is_queued_for_delivery(self):
        plan = next(p for p in self.service.config['plans'] if p.get('active', True))
        order = self.service.create_order(plan['id'], 'usdc-ethereum', owner_telegram_id=42, request_key='membership')['order']
        self.paid_on_chain(int(order['amount_units']))
        self.assertEqual(self.confirm.confirm(ACTOR, order['id'], TX)['outcome'], 'confirm')
        self.assertEqual(self.confirm.confirm(ACTOR, order['id'], TX, accept_units=order['amount_units'])['outcome'], 'confirmed')
        saved = self.store.get(order['id'])
        self.assertEqual((saved['status'], saved['txid']), ('paid', TX.lower()))
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT order_id FROM payments WHERE txid=?', (TX.lower(),)).fetchone()[0], order['id'])
        credits, _ = self.credits(43, 'after')
        with self.assertRaisesRegex(CheckoutError, 'already paid'): self.confirm.confirm(ACTOR, credits, TX)

    def test_order_is_moved_to_the_plan_that_was_actually_paid_for(self):
        # Ordered 12 months with one connection, paid the price of two connections.
        from streambot.order_plan import OrderPlan
        plans = OrderPlan(self.service)
        order = self.service.create_order('month-12', 'usdc-ethereum', owner_telegram_id=42, request_key='twelve')['order']
        with self.store.connection() as db:
            row = db.execute('SELECT * FROM orders WHERE id=?', (order['id'],)).fetchone()
        options = {o['planId']: o for o in plans.options(row)}
        self.assertTrue(options['month-12']['current'])
        self.assertEqual(options['month-12']['amount'], order['amount'])
        bigger = plans.priced(row, next(p for p in self.service.config['plans'] if p['id'] == 'month-12-2'))[1]
        self.assertGreater(bigger, int(order['amount_units']))
        self.paid_on_chain(bigger)
        shown = self.confirm.confirm(ACTOR, order['id'], TX)
        self.assertEqual((shown['outcome'], shown['verdict']), ('confirm', 'over'))
        self.assertIn('matches 12 months · 2 connections', shown['message'])
        with self.assertRaises(CheckoutError): plans.change('nobody', order['id'], 'month-12-2')
        with self.assertRaises(CheckoutError): plans.change(ACTOR, order['id'], 'no-such-plan')
        with self.assertRaises(CheckoutError): plans.change(ACTOR, order['id'], 'month-12')  # already that plan
        changed = plans.change(ACTOR, order['id'], 'month-12-2')
        self.assertIn('2 connections', changed['message'])
        saved = self.store.get(order['id'])
        wanted = next(p for p in self.service.config['plans'] if p['id'] == 'month-12-2')
        self.assertEqual((saved['plan']['id'], saved['plan']['connections'], saved['plan']['package_id'], int(saved['amount_units'])),
                         ('month-12-2', 2, wanted['package_id'], bigger))
        self.assertEqual(saved['plan']['changed_from']['id'], 'month-12')
        shown = self.confirm.confirm(ACTOR, order['id'], TX)
        self.assertEqual(shown['verdict'], 'match')
        self.assertEqual(self.confirm.confirm(ACTOR, order['id'], TX, accept_units=shown['receivedUnits'])['outcome'], 'confirmed')
        self.assertEqual(self.store.get(order['id'])['status'], 'paid')
        with self.assertRaisesRegex(CheckoutError, 'awaiting payment'): plans.change(ACTOR, order['id'], 'month-12-3')
        with self.store.connection() as db:
            row = db.execute('SELECT * FROM orders WHERE id=?', (order['id'],)).fetchone()
        self.assertEqual(plans.options(row), [])


if __name__ == '__main__':
    unittest.main()
