"""Owner go-ahead for paid orders in review: the panel is read first, nothing is delivered twice."""
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock
from cryptography.fernet import Fernet
from streambot.config import load_config
from streambot.order_review import DAY, OrderReview
from streambot.panel import PanelError, ProvisioningUncertain
from streambot.service import CheckoutError, CheckoutService
from streambot.store import Store

ACTOR = 'replit:test_owner:' + '1' * 64


class OrderReviewTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / 'db.sqlite3', Fernet.generate_key())
        config = load_config(env={'APP_MODE': 'demo'})
        config.update(mode='live', panel_writes=True)
        self.panel = Mock()
        self.service = CheckoutService(config, self.store, Mock(), self.panel)
        self.provider = Mock()
        self.service.resellers.ops.provider = self.provider
        self.review = OrderReview(self.service)
        self.now = int(time.time())

    def trial(self, expires_at):
        trial = self.service.create_trial(42)
        self.store.update(trial['id'], status='fulfilled',
                          credentials=dict(username='u1', password='p1', panel_id='77', expires_at=expires_at))
        return trial['id']

    def paid(self, plan_extra=None, credentials=None, status='review', payment=True):
        plan = dict(next(p for p in self.service.config['plans'] if p.get('active', True) and int(p.get('connections', 0)) == 1))
        plan.update(plan_extra or {})
        asset = next(iter(self.service.config['assets'].values()))
        _, order = self.store.create(plan, {k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}, 1000, 1,
                                     lifetime=900, owner_telegram_id=42, request_key='k' + str(time.time_ns()))
        if payment:
            with self.store.connection() as db:
                db.execute('INSERT INTO payments VALUES(?,?,?,?)', ('solana', 'tx' + order['id'], order['id'], '{}'))
        self.store.update(order['id'], status=status, credentials=credentials)
        return order['id'], plan

    def upgrade(self, trial_expiry):
        trial = self.trial(trial_expiry)
        oid, plan = self.paid(dict(renew_of=trial, renew_panel_id='77', trial_upgrade=True))
        return oid, int(plan['months'])

    def line(self, expires_at, status='active'):
        self.provider.read.return_value = dict(provider_id='77', expires_at=expires_at, status=status)

    def test_upgrade_not_applied_is_requeued_once(self):
        oid, _ = self.upgrade(self.now - 3600)
        self.line(self.now - 3600, status='expired')
        result = self.review.resolve(ACTOR, oid)
        self.assertEqual(result['outcome'], 'queued')
        order = self.store.get(oid)
        self.assertEqual(order['status'], 'paid'); self.assertIsNone(order['credentials'])
        with self.assertRaises(CheckoutError): self.review.resolve(ACTOR, oid)  # no longer in review

    def test_upgrade_already_applied_is_marked_delivered_without_extending(self):
        oid, months = self.upgrade(self.now - 3600)
        expiry = self.now + months * 30 * DAY
        self.line(expiry)
        result = self.review.resolve(ACTOR, oid)
        self.assertEqual(result['outcome'], 'fulfilled')
        order = self.store.get(oid)
        self.assertEqual(order['status'], 'fulfilled')
        self.assertEqual((order['credentials']['username'], order['credentials']['expires_at']), ('u1', expiry))
        self.provider.prepare.assert_not_called(); self.provider.execute.assert_not_called()

    def test_ambiguous_expiry_disabled_line_and_panel_failure_change_nothing(self):
        oid, _ = self.upgrade(self.now - 3600)
        for setup in (lambda: self.line(self.now + 20 * DAY), lambda: self.line(self.now, status='disabled')):
            setup()
            with self.assertRaises(CheckoutError): self.review.resolve(ACTOR, oid)
        self.provider.read.side_effect = PanelError('Provider account was not found')
        with self.assertRaisesRegex(CheckoutError, 'nothing was changed'): self.review.resolve(ACTOR, oid)
        self.assertEqual(self.store.get(oid)['status'], 'review')

    def test_second_renewal_uses_latest_recorded_expiry(self):
        trial = self.trial(self.now - 100 * DAY)
        first, plan = self.paid(dict(renew_of=trial, renew_panel_id='77'), status='fulfilled',
                                credentials=dict(username='u1', password='p1', panel_id='77', expires_at=self.now + 5 * DAY))
        oid, _ = self.paid(dict(renew_of=trial, renew_panel_id='77'))
        self.line(self.now + 5 * DAY)  # far past the trial's own expiry, but equal to the last renewal
        self.assertEqual(self.review.resolve(ACTOR, oid)['outcome'], 'queued')

    def test_only_verified_paid_review_orders_are_eligible(self):
        with self.assertRaises(CheckoutError): self.review.resolve(ACTOR, self.paid(payment=False)[0])
        with self.assertRaises(CheckoutError): self.review.resolve('nobody', self.paid()[0])
        self.service.config['panel_writes'] = False
        with self.assertRaises(CheckoutError): self.review.resolve(ACTOR, self.paid()[0])
        self.service.config['panel_writes'] = True
        with self.assertRaises(CheckoutError): self.review.resolve(ACTOR, self.paid(status='pending')[0])

    def test_new_membership_never_submitted_is_requeued(self):
        for credentials in (None, dict(generation_mode='panel', package_id='1', post_attempted=False, failure_stage='generation_preflight')):
            oid, _ = self.paid(credentials=credentials)
            self.assertEqual(self.review.resolve(ACTOR, oid)['outcome'], 'queued')
            self.assertIsNone(self.store.get(oid)['credentials'])
        self.panel.account_snapshot.assert_not_called()

    def test_uncertain_creation_requeues_only_when_no_new_line_exists(self):
        generation = dict(generation_mode='panel', package_id='1', before_ids=['1', '2'], prepared_at=self.now, post_attempted=True)
        oid, _ = self.paid(credentials=generation)
        self.panel.account_snapshot.return_value = {'1': {}, '2': {}}
        self.assertEqual(self.review.resolve(ACTOR, oid)['outcome'], 'queued')

    def test_uncertain_creation_offers_then_attaches_the_single_unclaimed_line(self):
        generation = dict(generation_mode='panel', package_id='1', before_ids=['1', '2'], prepared_at=self.now, post_attempted=True)
        other, _ = self.paid(status='fulfilled', credentials=dict(username='x', password='y', panel_id='3'))
        oid, _ = self.paid(credentials=generation)
        self.panel.account_snapshot.return_value = {'1': {}, '2': {}, '3': {}, '4': dict(panel_id='4')}
        self.panel.verify_account.return_value = dict(panel_id='4', username='new', password='pw')
        offer = self.review.resolve(ACTOR, oid)
        self.assertEqual((offer['outcome'], offer['panelId']), ('confirm', '4'))
        self.assertEqual(self.store.get(oid)['status'], 'review')
        with self.assertRaises(CheckoutError): self.review.resolve(ACTOR, oid, '3')
        done = self.review.resolve(ACTOR, oid, '4')
        self.assertEqual(done['outcome'], 'fulfilled')
        self.assertEqual(self.store.get(oid)['credentials']['username'], 'new')

    def test_several_unclaimed_lines_are_left_for_a_manual_check(self):
        generation = dict(generation_mode='panel', package_id='1', before_ids=['1'], prepared_at=self.now, post_attempted=True)
        oid, _ = self.paid(credentials=generation)
        self.panel.account_snapshot.return_value = {'1': {}, '5': {}, '6': {}}
        with self.assertRaisesRegex(CheckoutError, '2 unclaimed lines'): self.review.resolve(ACTOR, oid)

    def test_sorted_off_platform_leaves_review_without_touching_the_panel_or_the_customer(self):
        oid, _ = self.upgrade(self.now - 3600)
        result = self.review.close_off_platform(ACTOR, oid)
        self.assertEqual(result['outcome'], 'closed')
        order = self.store.get(oid)
        self.assertEqual((order['status'], order['credentials']), ('fulfilled', None))
        self.assertIn('off_platform', order['plan'])
        self.provider.read.assert_not_called(); self.panel.account_snapshot.assert_not_called()
        self.assertEqual(self.store.telegram_orders(), [])  # no pending customer notification
        from streambot.menu import Menus
        from types import SimpleNamespace
        menus = Menus(SimpleNamespace(service=self.service, store=self.store, gbp=str, is_admin=lambda uid: False))
        self.assertIsNone(menus.subscription(42))  # never shown as a membership
        self.assertIsNotNone(self.service.trial_upgrade_target(42))  # the trial can still be upgraded properly later
        with self.assertRaises(CheckoutError): self.review.close_off_platform(ACTOR, oid)  # no longer in review
        with self.assertRaises(CheckoutError): self.review.resolve(ACTOR, oid)
        trial = self.service.create_trial(43)
        self.store.update(trial['id'], status='review')
        with self.assertRaises(CheckoutError): self.review.close_off_platform(ACTOR, trial['id'])  # trials keep their own recovery
        with self.assertRaises(CheckoutError): self.review.close_off_platform('nobody', self.paid(dict(id='x'))[0])

    def test_failure_reason_is_kept_and_cleared_by_the_go_ahead(self):
        trial = self.trial(self.now - 3600)
        oid, _ = self.paid(dict(renew_of=trial, renew_panel_id='77', trial_upgrade=True), status='paid')
        self.provider.read.side_effect = PanelError('Provider account form is unavailable')
        self.service.provision_pending()
        self.assertEqual(self.store.get(oid)['status'], 'review')
        self.assertEqual(self.review.reason(oid), 'Provider account form is unavailable')
        self.provider.read.side_effect = None
        self.line(self.now - 3600, status='expired')
        self.review.resolve(ACTOR, oid)
        self.assertEqual(self.review.reason(oid), '')


if __name__ == '__main__':
    unittest.main()
