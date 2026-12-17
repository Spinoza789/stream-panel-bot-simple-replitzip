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
        result = self.confirm.confirm(ACTOR, oid, '  ' + TX + ' ')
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
            with self.assertRaisesRegex(CheckoutError, 'Nothing was changed'): self.confirm.confirm(ACTOR, oid, TX)
        for bad in ('https://etherscan.io/tx/' + TX, 'short', None):
            with self.assertRaises(CheckoutError): self.confirm.confirm(ACTOR, oid, bad)
        with self.assertRaises(CheckoutError): self.confirm.confirm('nobody', oid, TX)
        self.assertEqual((self.store.get(oid)['status'], self.finance.member(42)['balance']), ('pending', 0))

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
        self.assertEqual(self.confirm.confirm(ACTOR, order['id'], TX)['outcome'], 'confirmed')
        saved = self.store.get(order['id'])
        self.assertEqual((saved['status'], saved['txid']), ('paid', TX.lower()))
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT order_id FROM payments WHERE txid=?', (TX.lower(),)).fetchone()[0], order['id'])
        credits, _ = self.credits(43, 'after')
        with self.assertRaisesRegex(CheckoutError, 'already paid'): self.confirm.confirm(ACTOR, credits, TX)


if __name__ == '__main__':
    unittest.main()
