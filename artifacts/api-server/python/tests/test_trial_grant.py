"""Owner permission for another free trial: nothing changes until the customer starts it in the bot."""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from cryptography.fernet import Fernet
from streambot.config import load_config
from streambot.menu import Menus
from streambot.service import CheckoutError, CheckoutService
from streambot.store import Store

ACTOR = 'replit:test_owner:' + '1' * 64


class TrialGrantTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / 'db.sqlite3', Fernet.generate_key())
        config = load_config(env={'APP_MODE': 'demo'})
        config.update(mode='live', panel_writes=True)
        self.service = CheckoutService(config, self.store, Mock(), Mock())
        self.grants = self.service.trial_grants

    def used_trial(self, uid=42, status='fulfilled'):
        trial = self.service.create_trial(uid)
        self.store.update(trial['id'], status=status, credentials=dict(username='old', password='p', panel_id='7'))
        return trial['id']

    def test_permission_is_only_offered_after_a_finished_trial(self):
        self.assertEqual(self.grants.state(42)[0], 'none')  # can still request the ordinary trial
        with self.assertRaises(CheckoutError): self.grants.allow(ACTOR, 42)
        queued = self.service.create_trial(42)
        self.assertEqual(self.grants.state(42)[0], 'none')  # still being prepared
        self.store.update(queued['id'], status='fulfilled')
        self.assertEqual(self.grants.state(42)[0], 'available')
        self.assertEqual(self.grants.state(None)[0], 'none')
        with self.assertRaises(CheckoutError): self.grants.allow('nobody', 42)

    def test_nothing_changes_until_the_customer_starts_it(self):
        old = self.used_trial()
        with self.assertRaises(CheckoutError): self.service.create_trial(42, another=True)  # not allowed yet
        self.grants.allow(ACTOR, 42)
        self.assertEqual(self.grants.state(42)[0], 'granted')
        self.assertEqual(self.service.create_trial(42)['id'], old)  # /trial still shows the existing one
        self.assertEqual(self.store.trial(42)['id'], old)

    def test_customer_starts_one_new_trial_and_the_old_one_stays_in_their_history(self):
        old = self.used_trial()
        self.grants.allow(ACTOR, 42)
        new = self.service.create_trial(42, another=True)
        self.assertNotEqual(new['id'], old)
        self.assertEqual(new['status'], 'paid')  # queued for the provisioning worker
        self.assertEqual(self.store.trial(42)['id'], new['id'])
        self.assertEqual(self.store.get(new['id'])['plan']['repeat_of'], old)
        kept = self.store.get(old)
        self.assertIsNone(kept['telegram_id']); self.assertEqual(kept['credentials']['username'], 'old')
        self.assertEqual(self.store.owned_order(42, old)['id'], old)
        self.assertEqual(self.grants.state(42)[0], 'none')  # used once; new trial is being prepared
        self.assertEqual(self.service.create_trial(42, another=True)['id'], new['id'])  # a second tap shows the one being prepared
        self.store.update(new['id'], status='fulfilled')
        with self.assertRaises(CheckoutError): self.service.create_trial(42, another=True)  # the permission was used once

    def test_extra_trial_ignores_the_public_daily_allowance(self):
        self.service.config['trial_daily_limit'] = 1
        self.used_trial()
        self.grants.allow(ACTOR, 42)
        self.assertEqual(self.service.create_trial(42, another=True)['status'], 'paid')

    def test_new_trial_can_be_upgraded_even_if_the_old_one_was(self):
        old = self.used_trial()
        plan = dict(self.service.trial_upgrade_plans()[0], renew_of=old, renew_panel_id='7', trial_upgrade=True)
        asset = next(iter(self.service.config['assets'].values()))
        _, upgrade = self.store.create(plan, {k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}, 1000, 1,
                                       lifetime=900, owner_telegram_id=42, request_key='upgrade-old')
        self.store.update(upgrade['id'], status='fulfilled')
        self.assertIsNone(self.service.trial_upgrade_target(42))
        self.grants.allow(ACTOR, 42)
        new = self.service.create_trial(42, another=True)
        self.store.update(new['id'], status='fulfilled', credentials=dict(username='new', password='p', panel_id='9'))
        self.assertEqual(self.service.trial_upgrade_target(42)['id'], new['id'])

    def test_bot_menu_shows_the_button_only_while_allowed(self):
        self.used_trial()
        menus = Menus(SimpleNamespace(service=self.service, store=self.store, gbp=lambda v: '£' + str(v), is_admin=lambda uid: False))
        actions = lambda: [b['callback_data'] for row in menus.build(42)[1]['inline_keyboard'] for b in row]
        self.assertNotIn('menu:newtrial', actions())
        self.grants.allow(ACTOR, 42)
        self.assertEqual(actions()[0], 'menu:newtrial')
        self.service.create_trial(42, another=True)
        self.assertNotIn('menu:newtrial', actions())

    def paid_order(self, uid=42, key='paid', status='fulfilled', **extra):
        plan = dict(next(p for p in self.service.config['plans'] if p.get('active', True)))
        asset = next(iter(self.service.config['assets'].values()))
        _, order = self.store.create(plan, {k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}, 1000, 1,
                                     lifetime=900, owner_telegram_id=uid, request_key=key)
        self.store.update(order['id'], status=status)
        if extra:
            import json
            with self.store.connection() as db:
                db.execute('UPDATE orders SET plan_json=? WHERE id=?', (json.dumps(dict(plan, **extra)), order['id']))
        return order['id']

    def finish(self, order):
        self.store.update(order['id'], status='fulfilled', credentials=dict(username='t', password='p', panel_id='8'))

    def test_each_paid_order_earns_three_trials(self):
        self.used_trial()
        self.assertEqual(self.grants.allowance(42), (0, 0, 0))
        with self.assertRaises(CheckoutError): self.service.create_trial(42, another=True)  # not a paying customer
        self.paid_order(key='unpaid', status='pending')
        self.paid_order(key='credits', reseller_purchase=dict(package=dict(credits=5)))
        self.paid_order(key='offline', off_platform=dict(at=1))
        self.assertEqual(self.grants.allowance(42), (0, 0, 0))  # only delivered subscriptions count
        self.paid_order()
        self.assertEqual(self.grants.allowance(42), (3, 0, 3))
        self.assertEqual(self.grants.allowance(43), (0, 0, 0))  # someone else's order earns them nothing
        state, why = self.grants.state(42)
        self.assertEqual(state, 'granted'); self.assertIn('3 more', why)
        seen = set()
        for left in (2, 1, 0):
            trial = self.service.create_trial(42, another=True)
            self.assertEqual(trial['status'], 'paid'); seen.add(trial['id'])
            self.finish(trial)
            self.assertEqual(self.grants.allowance(42)[2], left)
        self.assertEqual(len(seen), 3)
        with self.assertRaisesRegex(CheckoutError, 'no free trials left'): self.service.create_trial(42, another=True)
        self.paid_order(key='second')  # ordering again adds three more
        self.assertEqual(self.grants.allowance(42), (6, 3, 3))
        self.assertEqual(self.service.create_trial(42, another=True)['status'], 'paid')

    def test_owner_permission_is_spent_before_the_paid_allowance(self):
        self.used_trial(); self.paid_order()
        with self.store.connection() as db:
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', ('trial_grant:42', '1'))
        self.finish(self.service.create_trial(42, another=True))
        self.assertEqual(self.grants.allowance(42), (3, 0, 3))
        self.service.config['paid_trials_per_order'] = 0  # switched off
        self.assertEqual(self.grants.allowance(42), (0, 0, 0))
        with self.assertRaises(CheckoutError): self.service.create_trial(42, another=True)

    def test_paying_customer_sees_how_many_trials_are_left(self):
        menus = Menus(SimpleNamespace(service=self.service, store=self.store, gbp=lambda v: '£' + str(v), is_admin=lambda uid: False))
        labels = lambda: [b['text'] for row in menus.build(42)[1]['inline_keyboard'] for b in row if b['callback_data'] == 'menu:newtrial']
        self.paid_order()
        self.assertEqual(labels(), [])  # never had a trial: the ordinary trial button is theirs first
        first = self.service.create_trial(42, another=True)  # and it does not use up the allowance
        self.assertEqual(self.grants.allowance(42), (3, 0, 3))
        self.assertEqual(labels(), [])  # still being prepared
        self.finish(first)
        self.assertEqual(labels(), ['🎁 Start a 24-hour trial (3 left)'])
        self.finish(self.service.create_trial(42, another=True))
        self.assertEqual(labels(), ['🎁 Start a 24-hour trial (2 left)'])


if __name__ == '__main__':
    unittest.main()
