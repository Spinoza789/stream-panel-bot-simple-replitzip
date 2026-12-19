"""Private operations use signed gateway identities, never browser-supplied roles."""
import hashlib
import hmac
import json
import os
import secrets
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import Mock, patch
from cryptography.fernet import Fernet
from streambot.config import load_config
from streambot.service import CheckoutService, CheckoutError
from streambot.store import Store
from streambot.web import create_app
from streambot.admin_web import WebTrialRecovery


class AdminWebTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / 'db.sqlite3', Fernet.generate_key())
        config = load_config(env={'APP_MODE': 'demo'})
        config.update(mode='live', panel_writes=True)
        self.panel = Mock()
        self.service = CheckoutService(config, self.store, Mock(), self.panel)
        self.order = self.service.create_trial(42)
        self.store.update(self.order['id'], status='review', credentials=None)
        self.key = 'a' * 64
        self.env = patch.dict(os.environ, STREAMBOT_ADMIN_BRIDGE_KEY=self.key)
        self.env.start(); self.addCleanup(self.env.stop)
        self.app = create_app(self.service)
        self.client = self.app.test_client()
        self.actor = 'replit:test_owner:' + '1' * 64
        self.recovery = WebTrialRecovery(self.service)

    def headers(self, method, target, raw='', actor=None, timestamp=None, nonce=None):
        actor = actor or self.actor
        timestamp = str(timestamp or int(time.time()))
        nonce = nonce or secrets.token_hex(16)
        parts = [method, target, actor, timestamp, nonce, hashlib.sha256(raw.encode()).hexdigest()]
        signature = hmac.new(self.key.encode(), '\n'.join(parts).encode(), hashlib.sha256).hexdigest()
        return {'Content-Type': 'application/json', 'X-Streamline-Actor': actor,
                'X-Streamline-Time': timestamp, 'X-Streamline-Nonce': nonce,
                'X-Streamline-Signature': signature}

    def call(self, path, data=None, **kwargs):
        method = 'GET' if data is None else 'POST'
        target = '/api/_admin' + path
        raw = '' if data is None else json.dumps(data)
        return self.client.open(target, method=method, data=raw,
                                headers=self.headers(method, target, raw, **kwargs))

    def test_owner_allows_another_trial_over_http(self):
        path = '/customers/42/trial-grant'
        self.assertEqual(self.call('/orders/' + self.order['id']).json['trialGrant'], 'available')
        self.assertEqual(self.call(path, {'x': 1}).status_code, 400)
        self.assertEqual(self.call('/customers/43/trial-grant', {}).status_code, 400)  # never had a trial
        result = self.call(path, {})
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['telegramId'], '42')
        self.assertEqual(self.call('/orders/' + self.order['id']).json['trialGrant'], 'granted')
        new = self.service.create_trial(42, another=True)
        self.assertNotEqual(new['id'], self.order['id'])
        old = self.call('/orders/' + self.order['id']).json
        self.assertEqual(old['order']['customer'], '42')  # the earlier trial still shows its customer

    def test_orders_sharing_a_transaction_id_are_flagged(self):
        plan = dict(next(p for p in self.service.config['plans'] if p.get('active', True)))
        asset = next(iter(self.service.config['assets'].values()))
        snapshot = {k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}
        ids = [self.store.create(plan, snapshot, 1000, 1, lifetime=900, owner_telegram_id=uid, request_key='dup-%d' % uid)[1]['id']
               for uid in (51, 52, 53)]
        self.store.update(ids[0], txid='0x' + 'AB' * 32)
        self.store.update(ids[1], txid='0x' + 'ab' * 32)  # same transaction, different letter case
        self.store.update(ids[2], txid='0x' + 'cd' * 32)
        listed = {o['id']: o['txidSharedWith'] for o in self.call('/orders').json['items']}
        self.assertEqual((listed[ids[0]], listed[ids[1]], listed[ids[2]]), ([ids[1]], [ids[0]], []))
        self.assertEqual(listed[self.order['id']], [])
        self.assertEqual(self.call('/orders/' + ids[0]).json['order']['txidSharedWith'], [ids[1]])

    def test_rejected_transaction_ids_stay_visible_on_the_order(self):
        from streambot.chains import PaymentRejected
        plan = dict(next(p for p in self.service.config['plans'] if p.get('active', True)))
        asset = next(iter(self.service.config['assets'].values()))
        snapshot = {k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}
        first, second = [self.store.create(plan, snapshot, 1000, 1, lifetime=900, owner_telegram_id=uid, request_key='rej-%d' % uid)[1]['id']
                         for uid in (61, 62)]
        txid = '0x' + 'EF' * 32
        self.service.verifier.verify.side_effect = PaymentRejected('The payment was made outside this quote\u2019s time window. Contact support.')
        for _ in range(2):  # the same rejected TXID submitted twice is listed once
            self.store.submit_tx(first, txid)
            self.service.verify_order(order_id=first)
        self.assertIsNone(self.store.get(first)['txid'])  # cleared so the customer can submit another
        detail = self.call('/orders/' + first).json
        self.assertEqual([(f['txid'], f['usedBy']) for f in detail['failedTxids']], [(txid, [])])
        self.assertIn('time window', detail['failedTxids'][0]['reason'])
        self.assertIn('time window', detail['message'])
        self.assertEqual([(s['key'], s['state']) for s in detail['flow']['steps']],
                         [('requested', 'done'), ('txid', 'problem'), ('verified', 'waiting'), ('delivered', 'waiting')])
        self.assertEqual(detail['flow']['steps'][1]['txid'], txid)
        self.assertEqual((detail['connections'], self.call('/orders/' + self.order['id']).json['connections']), (int(plan['connections']), 1))
        self.assertEqual([e['kind'] for e in detail['flow']['events']], ['created', 'txid_rejected'])
        self.store.update(second, txid=txid.lower())
        self.assertEqual(self.call('/orders/' + first).json['failedTxids'][0]['usedBy'], [second])
        self.assertEqual(self.call('/orders/' + second).json['failedTxids'], [])

    def test_owner_changes_the_telegram_admin_from_settings(self):
        from types import SimpleNamespace
        self.service.config['support_admin_id'] = 9001
        self.assertEqual(self.call('/telegram-admin').json['source'], 'environment')
        sent = []; refuse = set()
        def send(uid, text, markup=None, **kwargs):
            if uid in refuse: raise RuntimeError('never started the bot')
            sent.append(uid)
        self.service.tickets.telegram = SimpleNamespace(bot=SimpleNamespace(send=send))
        for bad in ({'telegramId': 'abc'}, {'telegramId': 77}, {}, {'telegramId': '9001'}):
            self.assertEqual(self.call('/telegram-admin', bad).status_code, 400)
        refuse.add(555)
        blocked = self.call('/telegram-admin', {'telegramId': '555'})  # mistyped ID or Start never pressed
        self.assertEqual(blocked.status_code, 400)
        self.assertEqual(self.service.config['support_admin_id'], 9001)
        changed = self.call('/telegram-admin', {'telegramId': '777'})
        self.assertEqual(changed.status_code, 200, changed.json)
        self.assertEqual((changed.json['telegramId'], changed.json['source']), ('777', 'dashboard'))
        self.assertEqual(sent, [777, 9001])  # confirmation to the new account, notice to the old one
        self.assertEqual(self.service.config['support_admin_id'], 777)
        self.service.resellers.finance.admin(777)  # admin commands follow the new account...
        with self.assertRaises(CheckoutError): self.service.resellers.finance.admin(9001)  # ...and leave the old one
        config = load_config(env={'APP_MODE': 'demo', 'SUPPORT_ADMIN_ID': '9001'})
        restarted = CheckoutService(config, self.store, Mock(), Mock())
        self.assertEqual(restarted.config['support_admin_id'], 777)  # survives a restart and overrides the environment

    def test_pending_order_offers_confirm_payment_over_http(self):
        plan = dict(next(p for p in self.service.config['plans'] if p.get('active', True)))
        asset = self.service.config['assets']['usdc-ethereum']
        _, order = self.store.create(plan, dict({k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}, id='usdc-ethereum'), 1000, 1,
                                     lifetime=900, owner_telegram_id=42, request_key='confirm-http')
        self.assertTrue(self.call('/orders/' + order['id']).json['canConfirmPayment'])
        self.assertFalse(self.call('/orders/' + self.order['id']).json['canConfirmPayment'])  # a trial has no payment
        path = '/orders/' + order['id'] + '/confirm-payment'
        self.assertEqual(self.call(path, {}).status_code, 400)
        self.service.verifier.verify.return_value = dict(network='ethereum', txid='0x' + 'ab' * 32, amount_units=int(order['amount_units']),
                                                         block_time=int(time.time()) - 9000, confirmations=30)
        shown = self.call(path, {'txid': '0x' + 'ab' * 32})
        self.assertEqual((shown.json['outcome'], shown.json['verdict']), ('confirm', 'match'))
        self.assertEqual(self.call('/orders/' + order['id'] + '/plan', {}).status_code, 400)
        result = self.call(path, {'txid': '0x' + 'ab' * 32, 'acceptUnits': shown.json['receivedUnits']})
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['outcome'], 'confirmed')
        self.assertEqual(self.store.get(order['id'])['status'], 'paid')
        self.assertFalse(self.call('/orders/' + order['id']).json['canConfirmPayment'])

    def test_ticket_shows_the_customers_orders_and_the_txids_they_wrote(self):
        from streambot.chains import PaymentRejected
        plan = dict(next(p for p in self.service.config['plans'] if p.get('active', True)))
        asset = next(iter(self.service.config['assets'].values()))
        snapshot = {k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}
        mine = [self.store.create(dict(plan, id=plan['id'] + str(n)), snapshot, 1000, 1, lifetime=900, owner_telegram_id=42, request_key='tk-%d' % n)[1]['id'] for n in (1, 2)]
        theirs = self.store.create(plan, snapshot, 1000, 1, lifetime=900, owner_telegram_id=77, request_key='tk-other')[1]['id']
        paid, rejected = '0x' + 'ab' * 32, '0x' + 'cd' * 32
        self.store.update(mine[0], status='fulfilled', txid=paid)
        self.service.verifier.verify.side_effect = PaymentRejected('Transaction is outside the invoice time window')
        self.store.submit_tx(mine[1], rejected); self.service.verify_order(order_id=mine[1])
        ticket = self.service.tickets.open(42, 'payment', 'Paid twice.\n' + paid.upper().replace('0X', '0x') + '\nand ' + rejected + ' please check', username='buyer')
        detail = self.call('/tickets/' + ticket['id']).json
        orders = {o['id']: o for o in detail['orders']}
        self.assertEqual(set(orders), {self.order['id'], *mine})  # trial, delivered and still-pending orders; nobody else's
        self.assertNotIn(theirs, orders)
        self.assertEqual(orders[mine[0]]['txid'], paid)
        self.assertEqual((orders[mine[1]]['status'], orders[mine[1]]['txid'], orders[mine[1]]['rejectedTxid']), ('pending', '', rejected))
        mentioned = {m['txid'].lower(): m['orders'] for m in detail['mentionedTxids']}
        self.assertEqual(mentioned, {paid: [mine[0]], rejected: []})

    def test_paid_review_order_gets_go_ahead_over_http(self):
        plan = dict(next(p for p in self.service.config['plans'] if p.get('active', True)))
        asset = next(iter(self.service.config['assets'].values()))
        _, order = self.store.create(plan, {k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}, 1000, 1,
                                     lifetime=900, owner_telegram_id=42, request_key='go-ahead')
        with self.store.connection() as db:
            db.execute('INSERT INTO payments VALUES(?,?,?,?)', ('solana', 'tx-go-ahead', order['id'], '{}'))
        self.store.update(order['id'], status='review')
        detail = self.call('/orders/' + order['id']).json
        self.assertTrue(detail['canResolve'])
        self.assertIn('payment is verified', detail['message'])
        self.assertFalse(self.call('/orders/' + self.order['id']).json['canResolve'])  # the trial keeps its own recovery
        self.assertEqual(self.call('/orders/' + order['id'] + '/resolve', {'attachPanelId': 7}).status_code, 400)
        result = self.call('/orders/' + order['id'] + '/resolve', {})
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['outcome'], 'queued')
        self.assertEqual(self.store.get(order['id'])['status'], 'paid')
        self.assertEqual(self.call('/orders/' + order['id'] + '/resolve', {}).status_code, 400)

    def test_sorted_off_platform_over_http(self):
        plan = dict(next(p for p in self.service.config['plans'] if p.get('active', True)))
        asset = next(iter(self.service.config['assets'].values()))
        _, order = self.store.create(plan, {k: v for k, v in asset.items() if k not in ('rpc_url', 'rpc_env')}, 1000, 1,
                                     lifetime=900, owner_telegram_id=42, request_key='off-platform')
        self.store.update(order['id'], status='review')
        self.assertTrue(self.call('/orders/' + order['id']).json['canClose'])
        self.assertFalse(self.call('/orders/' + self.order['id']).json['canClose'])
        self.assertEqual(self.call('/orders/' + order['id'] + '/close', {'x': 1}).status_code, 400)
        result = self.call('/orders/' + order['id'] + '/close', {})
        self.assertEqual(result.status_code, 200, result.json)
        detail = self.call('/orders/' + order['id']).json
        self.assertEqual((detail['order']['status'], detail['canClose'], detail['canResolve']), ('fulfilled', False, False))
        self.assertIn('off platform', detail['message'])
        self.assertEqual(self.call('/overview').json['review'], 1)  # only the fixture trial is still in review

    def preview(self):
        result = self.call('/orders/' + self.order['id'] + '/recovery', {})
        self.assertEqual(result.status_code, 200)
        return result.json['nonce']

    def test_announcement_preview_confirmation_and_actor_isolation(self):
        from streambot.notifications import Notifications
        from types import SimpleNamespace
        n=Notifications(SimpleNamespace(service=self.service,store=self.store))
        n.preference(42,'deals',1)
        n.preference(43,'deals',0)
        self.service.resellers.finance.account_status(self.actor,44,'active','Notification fixture')
        n.preference(44,'deals',1)
        text='Long announcement \U0001f389\n'*500
        preview=self.call('/notifications/preview',{'body':text,'audience':'retail'})
        self.assertEqual(preview.status_code,200,preview.json)
        draft=preview.json
        self.assertEqual(draft['recipients'],2)
        self.assertGreater(draft['partsPerRecipient'],1)
        self.assertEqual(self.call('/notifications').json['items'],[])
        bad=self.call('/notifications/send',{'previewId':'0'*32})
        self.assertEqual(bad.status_code,400)
        other='local:another_owner:'+'2'*64
        self.assertEqual(self.call('/notifications/send',{'previewId':draft['previewId']},actor=other).status_code,400)
        sent=self.call('/notifications/send',{'previewId':draft['previewId']})
        self.assertEqual(sent.status_code,200,sent.json)
        self.assertEqual(sent.json['campaignId'],draft['previewId'])
        self.assertEqual(self.call('/notifications/send',{'previewId':draft['previewId']}).status_code,200)
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM nt_campaigns').fetchone()[0],1)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM nt_deliveries').fetchone()[0],draft['partsPerRecipient']*2)
        cancelled=self.call('/notifications/'+draft['previewId']+'/cancel',{})
        self.assertEqual(cancelled.status_code,200)
        self.assertEqual(cancelled.json['items'][0]['status'],'cancelled')
        self.assertEqual(cancelled.json['items'][0]['counts'],{'cancelled':draft['partsPerRecipient']*2})
        resellers=self.call('/notifications/preview',{'body':'For resellers','audience':'resellers'}).json
        self.assertEqual(resellers['recipients'],1)
        both=self.call('/notifications/preview',{'body':'For both','audience':'all'}).json
        self.assertEqual(both['recipients'],3)

    def test_announcement_invalid_preview_and_expiry(self):
        for payload in ({'body':'','audience':'all'},{'body':'x'*20001,'audience':'all'},
                        {'body':'hello','audience':'invalid'},{'body':'hello','audience':'all','imageId':'bad'}):
            self.assertEqual(self.call('/notifications/preview',payload).status_code,400)
        draft=self.call('/notifications/preview',{'body':'hello','audience':'all'}).json
        self.assertEqual(self.call('/notifications/send',{'previewId':draft['previewId']}).status_code,400)

    def test_specific_announcement_search_preview_and_selection(self):
        from streambot.notifications import Notifications
        from types import SimpleNamespace
        n=Notifications(SimpleNamespace(service=self.service,store=self.store))
        for uid in (42,43,44): n.preference(uid,'deals',1)
        n.preference(45,'deals',0)
        self.store.metadata('tg_username:42','retail_user')
        self.store.metadata('tg_username:45','opted_out')
        self.service.resellers.finance.account_status(self.actor,44,'active','Selected recipient fixture')
        with self.store.connection() as db:
            db.execute("UPDATE rs_resellers SET username='reseller_user' WHERE telegram_id=44")
        search=self.call('/notifications/recipients?q=%40RETAIL_USER')
        self.assertEqual(search.status_code,200,search.json)
        self.assertEqual([u['telegramId'] for u in search.json['items']],['42'])
        by_id=self.call('/notifications/recipients?q=44').json
        self.assertEqual(by_id['items'][0]['kind'],'reseller')
        self.assertTrue(by_id['items'][0]['eligible'])
        self.assertEqual(self.call('/notifications/recipients?q=%25').json['items'],[])
        without_opt_in=self.call('/notifications/recipients?q=opted_out').json['items'][0]
        self.assertTrue(without_opt_in['eligible'])
        self.assertEqual(without_opt_in['reason'],'')
        draft=self.call('/notifications/preview',dict(body='Only these users',audience='specific',
            recipientIds=['42','44','42','45','99999'])).json
        self.assertEqual(draft['recipients'],3)
        self.assertEqual(draft['skippedRecipients'],1)
        self.assertEqual({u['telegramId'] for u in draft['selectedUsers']},{'42','44','45'})
        sent=self.call('/notifications/send',{'previewId':draft['previewId']})
        self.assertEqual(sent.status_code,200,sent.json)
        with self.store.connection() as db:
            ids={r[0] for r in db.execute('SELECT telegram_id FROM nt_deliveries').fetchall()}
        self.assertEqual(ids,{42,44,45})
        for ids in ([],['0'],['9223372036854775808'],[42],['42']*101):
            self.assertEqual(self.call('/notifications/preview',dict(body='No',audience='specific',recipientIds=ids)).status_code,400)

    def test_announcement_subscription_filter_search_preview_and_confirm(self):
        from streambot.notifications import Notifications,now
        from types import SimpleNamespace
        n=Notifications(SimpleNamespace(service=self.service,store=self.store))
        for uid,kind,expiry in ((71,'paid',now()+3600),(72,'trial',now()+3600),(73,'paid',now()-3600)):
            n.contact(uid)
            oid='filter-'+str(uid)
            with self.store.connection() as db:
                db.execute("INSERT INTO orders(id,token_hash,kind,telegram_id,plan_json,asset_json,amount_units,created_at,expires_at,status,credentials) "
                           "VALUES(?,?,?,?,?,?,'1',?,?,'fulfilled',?)",
                           (oid,oid,kind,uid,'{}','{}',now(),now()+10,
                            self.store.seal(dict(panel_id=oid,expires_at=expiry))))
        for segment,uid in (('paid','71'),('trial','72'),('expired','73')):
            found=self.call('/notifications/recipients?subscriptionFilter='+segment)
            self.assertEqual(found.status_code,200,found.json)
            self.assertEqual([u['telegramId'] for u in found.json['items']],[uid])
            draft=self.call('/notifications/preview',dict(body='Status-specific message',
                audience='specific',recipientIds=['71','72','73'],subscriptionFilter=segment)).json
            self.assertEqual(draft['subscriptionFilter'],segment)
            self.assertEqual(draft['recipients'],1)
            self.assertEqual(draft['skippedRecipients'],2)
            self.assertEqual([u['telegramId'] for u in draft['selectedUsers'] if u['eligible']],[uid])
        result=self.call('/notifications/send',{'previewId':draft['previewId']})
        self.assertEqual(result.status_code,200,result.json)
        self.assertEqual(self.store.metadata('nt_subscription_filter:'+draft['previewId']),'expired')
        with self.store.connection() as db:
            self.assertEqual({r[0] for r in db.execute('SELECT telegram_id FROM nt_deliveries').fetchall()},{73})
        self.assertEqual(self.call('/notifications/recipients?subscriptionFilter=invalid').status_code,400)
        self.assertEqual(self.call('/notifications/preview',dict(body='No',audience='all',subscriptionFilter='invalid')).status_code,400)

    def test_subscription_group_combinations_search_preview_and_validation(self):
        from streambot.notifications import Notifications,now
        from types import SimpleNamespace
        from itertools import combinations
        n=Notifications(SimpleNamespace(service=self.service,store=self.store))
        records=[(71,'paid',3600),(72,'trial',3600),(73,'paid',-3600),(74,'trial',-3600),
                 (75,'trial',-3600),(75,'paid',3600),(76,'paid',-3600),(76,'trial',-3600),
                 (77,'trial',-3600)]
        for index,(uid,kind,offset) in enumerate(records):
            n.contact(uid)
            oid='group-'+str(index)
            with self.store.connection() as db:
                db.execute("INSERT INTO orders(id,token_hash,kind,telegram_id,plan_json,asset_json,amount_units,created_at,expires_at,status,credentials) "
                           "VALUES(?,?,?,?,?,?,'1',?,?,'fulfilled',?)",
                           (oid,oid,kind,None,'{}','{}',now(),now()+10,
                            self.store.seal(dict(panel_id=oid,expires_at=now()+offset))))
                db.execute('INSERT INTO account_links(telegram_id,order_id) VALUES(?,?)',(uid,oid))
        n.contact(78)  # No subscription: outside the four named groups.
        with self.store.connection() as db:db.execute('UPDATE nt_contacts SET blocked=1 WHERE telegram_id=77')
        groups={'paid':{71,75},'trial':{72},'expired_paid':{73,76},'expired_trial':{74,76}}
        for size in range(1,5):
            for selected in combinations(groups,size):
                with self.subTest(groups=selected):
                    expected=set().union(*(groups[group] for group in selected))
                    found=self.call('/notifications/recipients?subscriptionGroups='+','.join(selected))
                    self.assertEqual(found.status_code,200,found.json)
                    # The picker shows blocked users as unavailable; preview excludes them.
                    self.assertEqual({int(u['telegramId']) for u in found.json['items'] if u['eligible']},expected)
                    preview=self.call('/notifications/preview',dict(body='Group announcement',audience='all',
                                                                   subscriptionGroups=list(selected)))
                    self.assertEqual(preview.status_code,200,preview.json)
                    self.assertEqual(preview.json['recipients'],len(expected))
                    self.assertEqual(preview.json['subscriptionGroups'],list(selected))
        specific=self.call('/notifications/preview',dict(body='Specific expired users',audience='specific',
            recipientIds=['71','73','74','76'],subscriptionGroups=['expired_paid','expired_trial'])).json
        self.assertEqual(specific['recipients'],3)
        self.assertEqual(specific['skippedRecipients'],1)
        for value in ([],['unknown'],['paid']*5,'paid',{},[None]):
            self.assertEqual(self.call('/notifications/preview',dict(body='Invalid',audience='all',
                subscriptionGroups=value)).status_code,400)
        for query in ('','unknown','paid,unknown','paid,trial,expired_paid,expired_trial,paid'):
            self.assertEqual(self.call('/notifications/recipients?subscriptionGroups='+query).status_code,400)

    def test_owner_manages_resellers_reports_and_rate_card_through_the_bridge(self):
        finance = self.service.resellers.finance
        finance.register(777, 'shop_one'); finance.account_status(self.actor, 777, 'active', 'Approved from the website')
        finance.register(778, 'shop_two')
        page = self.call('/resellers?q=shop').json
        self.assertEqual({r['telegramId'] for r in page['items']}, {777, 778})
        one = [r for r in page['items'] if r['telegramId'] == 777][0]
        self.assertEqual((one['status'], one['available'], one['customers']), ('active', 0, 0))
        credited = self.call('/resellers/777/credits', {'movement': 25, 'reason': 'bank:TEST-REF-1', 'requestKey': 'web-adjust-0001'}).json
        self.assertEqual(credited['reseller']['available'], 25)
        self.assertEqual(credited['history'][0]['movement'], 25)
        # the same request key is idempotent; a bad one is refused
        self.assertEqual(self.call('/resellers/777/credits', {'movement': 25, 'reason': 'bank:TEST-REF-1', 'requestKey': 'web-adjust-0001'}).json['reseller']['available'], 25)
        self.assertEqual(self.call('/resellers/777/credits', {'movement': 5, 'reason': 'x', 'requestKey': 'bad'}).status_code, 400)
        suspended = self.call('/resellers/777/status', {'status': 'suspended', 'reason': 'Chargeback dispute'}).json
        self.assertEqual(suspended['reseller']['status'], 'suspended')
        self.assertEqual(self.call('/resellers/777/status', {'status': 'deleted', 'reason': 'nope'}).status_code, 400)
        self.assertIn(self.call('/resellers/1').status_code, (400, 404))
        with self.store.connection() as db:
            audit = db.execute("SELECT administrator,details FROM rs_audit WHERE action='suspended'").fetchone()
        self.assertEqual(audit['administrator'], 0)
        self.assertIn(self.actor, audit['details'])
        reports = self.call('/reports?months=6').json
        self.assertIn('months', reports)
        self.assertEqual(len(reports['resellers']), 2)
        card = self.call('/ratecard').json
        self.assertEqual([p['id'] for p in card['packages']][:2], ['10', '100'])
        updated = self.call('/ratecard', {'category': 'package', 'values': ['100', 12000, 40, True], 'reason': 'Price test'}).json
        self.assertEqual((updated['packages'][1]['pricePence'], updated['packages'][1]['credits']), (12000, 40))
        updated = self.call('/ratecard', {'category': 'cost', 'values': [1, 1, 2], 'reason': 'Cost test'}).json
        self.assertEqual([c for c in updated['costs'] if c['months'] == 1 and c['connections'] == 1][0]['credits'], 2)
        self.assertEqual(self.call('/ratecard', {'category': 'cost', 'values': [2, 1, 2], 'reason': 'bad months'}).status_code, 400)
        # retail plan prices and on-sale flags, credit pack add/remove
        plans = card['plans']; self.assertEqual(plans[0]['id'], 'month-1'); self.assertEqual(plans[0]['gbpPrice'], '10.00')
        updated = self.call('/ratecard', {'category': 'plan', 'values': ['month-1', '11.50', True], 'reason': 'Price test'}).json
        self.assertEqual([p['gbpPrice'] for p in updated['plans'] if p['id'] == 'month-1'], ['11.50'])
        self.assertEqual(next(p for p in self.service.config['plans'] if p['id'] == 'month-1')['gbp_price'], '11.50')
        self.assertEqual(self.call('/ratecard', {'category': 'plan', 'values': ['month-1', '0.50', True], 'reason': 'too cheap'}).status_code, 400)
        hidden = self.call('/ratecard', {'category': 'plan', 'values': ['month-1-2', '12.00', False], 'reason': 'Hide test'}).json
        self.assertFalse(next(p for p in hidden['plans'] if p['id'] == 'month-1-2')['active'])
        with self.assertRaises(CheckoutError): self.service.create_order('month-1-2', 'usdc-ethereum')
        self.assertIsNotNone(self.service.create_order('month-1', 'usdc-ethereum'))
        # survives a restart: overrides are stored, not just in memory
        from streambot.service import CheckoutService
        fresh = CheckoutService(load_config(env={'APP_MODE': 'demo'}), self.store, Mock(), Mock())
        self.assertEqual(next(p for p in fresh.config['plans'] if p['id'] == 'month-1')['gbp_price'], '11.50')
        self.assertFalse(next(p for p in fresh.config['plans'] if p['id'] == 'month-1-2').get('active', True))
        added = self.call('/ratecard', {'category': 'package_add', 'values': [5000, 15], 'reason': 'New pack'}).json
        new_pack = next(p for p in added['packages'] if p['pricePence'] == 5000)
        self.assertEqual((new_pack['id'], new_pack['credits'], new_pack['active']), ('50', 15, True))
        removed = self.call('/ratecard', {'category': 'package_delete', 'values': ['50'], 'reason': 'Remove pack'}).json
        self.assertNotIn('50', [p['id'] for p in removed['packages']])
        self.assertIn(self.call('/ratecard', {'category': 'package_delete', 'values': ['nope'], 'reason': 'missing'}).status_code, (400, 404))
        with self.store.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM rs_audit WHERE action='plan_price'").fetchone()[0], 2)
        overview = self.call('/overview').json
        self.assertEqual(overview['activeResellers'], 0)  # 777 is suspended, 778 pending
        self.assertIn('revenueMonthGbp', overview)
        qr = self.call('/auth/qr', {'uri': 'otpauth://totp/Streamline%20Admin:owner%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Streamline%20Admin'}).json
        self.assertTrue(qr['qr'].startswith('data:image/png;base64,'))
        self.assertEqual(self.call('/auth/qr', {'uri': 'https://evil.example'}).status_code, 400)

    def test_reseller_pagination_filters_and_exact_detail(self):
        finance = self.service.resellers.finance
        for i in range(60):
            finance.register(7000 + i, 'Shop_%02d' % i)
        with self.store.connection() as db:
            db.execute('UPDATE rs_resellers SET created_at=telegram_id')
        first = self.call('/resellers').json
        second = self.call('/resellers?page=2').json
        last = self.call('/resellers?page=3').json
        self.assertEqual([len(p['items']) for p in (first, second, last)], [25, 25, 10])
        self.assertEqual([p['more'] for p in (first, second, last)], [True, True, False])
        ids = [r['telegramId'] for p in (first, second, last) for r in p['items']]
        self.assertEqual(ids, list(range(7059, 6999, -1)))
        self.assertEqual(self.call('/resellers?q=@SHOP_59').json['items'][0]['telegramId'], 7059)
        self.assertEqual(self.call('/resellers?q=%25').json['items'], [])
        self.assertEqual(len(self.call('/resellers?q=pending').json['items']), 25)
        self.assertEqual(self.call('/resellers?page=4').json['items'], [])
        # Exact lookup must not disappear behind 26 newer substring matches.
        finance.register(7, 'target')
        self.assertEqual(self.call('/resellers/7').json['reseller']['telegramId'], 7)

    def test_summary_aggregates_do_not_multiply_joined_rows(self):
        finance = self.service.resellers.finance
        member = finance.register(777, 'totals')
        finance.adjust(self.actor, 777, 20, 'Initial balance', 'summary-initial')
        finance.adjust(self.actor, 777, -3, 'Balance correction', 'summary-correction')
        clock = int(time.time())
        with self.store.connection() as db:
            for i, kind, expires in [(0, 'paid', clock + 500), (1, 'paid', clock - 500), (2, 'trial', clock + 500)]:
                db.execute(
                    'INSERT INTO rs_subscriptions '
                    '(id,reseller_id,provider_id,customer_ref,kind,connections,adult,starts_at,expires_at,status,credentials,confirmed_at,created_at) '
                    'VALUES(?,?,?,?,?,1,0,?,?,?,?,?,?)',
                    ('summary-' + str(i), member['id'], 'provider-' + str(i), '', kind,
                     clock, expires, 'active', '{}', clock, clock + i))
        row = finance.summary(self.actor)[0]
        self.assertEqual((row['customers'], row['active_customers'], row['credits_bought']), (3, 1, 20))
        self.assertEqual(row['available'], 17)
        self.assertEqual(row['last_activity'], clock + 2)
        self.assertIsInstance(row['credits_bought'], int)

    def test_all_routes_reject_browser_identity_headers(self):
        for method, path in [('GET', '/overview'), ('GET', '/orders'), ('GET', '/status'),
                             ('GET', '/orders/' + self.order['id']),
                             ('POST', '/orders/' + self.order['id'] + '/recovery'),
                             ('POST', '/recovery/confirm')]:
            result = self.client.open('/api/_admin' + path, method=method, json={},
                                      headers={'X-Streamline-Actor': self.actor})
            self.assertEqual(result.status_code, 401)
        self.panel.create_account.assert_not_called()

    def test_signed_read_is_real_and_sanitized(self):
        with patch.object(self.store, 'connection', wraps=self.store.connection) as connections:
            overview = self.call('/overview').json
        # A single overview connection, including ticket metrics, reseller metrics and recent-order
        # owners. Bridge authentication and replay protection no longer touch the database.
        self.assertEqual(connections.call_count, 1)
        self.assertEqual((overview['total'], overview['review'], overview['trials']), (1, 1, 1))
        page = self.call('/orders?kind=trial&page=1').json
        self.assertEqual(page['total'], 1)
        self.assertEqual(self.call('/orders?q=missing').json['total'], 0)
        detail = self.call('/orders/' + self.order['id']).json
        self.assertTrue(detail['recoveryEligible'])
        serialized = json.dumps(detail)
        self.assertNotIn('token_hash', serialized)
        self.assertNotIn('credentials":', serialized)
        self.assertEqual(self.call('/status').status_code, 200)

    def test_invalid_filters_and_unknown_order(self):
        for query in ['page=0', 'page=bad', 'kind=admin', 'status=hack', 'q=' + 'a' * 81]:
            self.assertEqual(self.call('/orders?' + query).status_code, 400)
        self.assertEqual(self.call('/orders/' + 'a' * 24).status_code, 404)

    def test_signature_binds_method_path_body_actor_and_time(self):
        path = '/api/_admin/recovery/confirm'
        headers = self.headers('POST', path, '{}')
        self.assertEqual(self.client.post(path, data='{"cancel":true}', headers=headers).status_code, 401)
        self.assertEqual(self.call('/overview', timestamp=int(time.time()) - 90).status_code, 401)
        self.assertEqual(self.call('/overview', actor='telegram:900').status_code, 401)

    def test_replayed_bridge_request_denied(self):
        path = '/api/_admin/overview'
        headers = self.headers('GET', path)
        self.assertEqual(self.client.get(path, headers=headers).status_code, 200)
        self.assertEqual(self.client.get(path, headers=headers).status_code, 409)

    def test_preview_then_explicit_confirm_reuses_trial(self):
        nonce = self.preview()
        self.assertEqual(self.store.get(self.order['id'])['status'], 'review')
        self.panel.create_account.assert_not_called()
        bad = self.call('/recovery/confirm', dict(nonce=nonce, attestation=False, cancel=False))
        self.assertEqual(bad.status_code, 400)
        good = self.call('/recovery/confirm', dict(nonce=nonce, attestation=True, cancel=False))
        self.assertTrue(good.json['queued'])
        self.assertEqual(self.store.get(self.order['id'])['status'], 'paid')
        audit = self.store.unseal(self.store.metadata('trial_admin_recovery:' + nonce))
        self.assertEqual(audit['administrator'], self.actor)
        self.assertEqual(self.service.create_trial(42)['id'], self.order['id'])
        self.assertEqual(self.call('/recovery/confirm', dict(nonce=nonce, attestation=True, cancel=False)).status_code, 400)
        self.panel.create_account.assert_not_called()

    def test_session_bound_cancel_and_expiry(self):
        nonce = self.preview()
        self.assertEqual(self.call('/recovery/confirm', dict(nonce=nonce, attestation=True, cancel=False),
                                   actor='replit:test_owner:' + '2' * 64).status_code, 400)
        self.assertFalse(self.call('/recovery/confirm', dict(nonce=nonce, attestation=False, cancel=True)).json['queued'])
        self.assertEqual(self.store.get(self.order['id'])['status'], 'review')
        nonce = self.preview()
        saved = self.store.unseal(self.store.metadata(self.recovery.key(self.actor)))
        saved['expires'] = int(time.time()) - 1
        self.store.metadata(self.recovery.key(self.actor), self.store.seal(saved))
        self.assertEqual(self.call('/recovery/confirm', dict(nonce=nonce, attestation=True, cancel=False)).status_code, 400)

    def test_changed_order_uncertain_generation_and_disabled_writes(self):
        nonce = self.preview()
        self.store.update(self.order['id'], status='fulfilled')
        self.assertEqual(self.call('/recovery/confirm', dict(nonce=nonce, attestation=True, cancel=False)).status_code, 400)
        self.store.update(self.order['id'], status='review', credentials={
            'generation_mode': 'panel', 'post_attempted': True})
        self.assertFalse(self.call('/orders/' + self.order['id']).json['recoveryEligible'])
        self.assertEqual(self.call('/orders/' + self.order['id'] + '/recovery', {}).status_code, 400)
        self.store.update(self.order['id'], credentials=None)
        self.service.config['panel_writes'] = False
        self.assertFalse(self.call('/orders/' + self.order['id']).json['recoveryEligible'])

    def test_concurrent_confirmation_claims_once(self):
        nonce = self.preview()
        def confirm():
            try: self.recovery.confirm(self.actor, nonce); return True
            except CheckoutError: return False
        with ThreadPoolExecutor(max_workers=2) as executor:
            self.assertEqual(sum(executor.map(lambda _: confirm(), range(2))), 1)

    def test_missing_optional_schema_does_not_block_recovery(self):
        with self.store.connection() as db:
            db.execute('DROP TABLE nt_contacts')
        self.assertFalse(self.call('/status').json['notificationSchema'])
        nonce = self.preview()
        self.assertTrue(self.call('/recovery/confirm', dict(nonce=nonce, attestation=True, cancel=False)).json['queued'])

    def test_owner_claim_binds_immutable_subject_once(self):
        self.assertFalse(self.call('/owner/status').json['claimed'])
        self.assertTrue(self.call('/owner/claim', {}).json['matches'])
        self.assertTrue(self.call('/owner/status', actor='replit:test_owner:' + '2' * 64).json['matches'])
        self.assertFalse(self.call('/owner/status', actor='replit:other_user:' + '1' * 64).json['matches'])
        self.assertEqual(self.call('/owner/claim', {}, actor='replit:other_user:' + '1' * 64).status_code, 409)

    def password_profile(self, **changes):
        return dict(id='a' * 32, username='test_owner', email='owner@example.test',
                    passwordHash='scrypt-v1$' + 'a' * 32 + '$' + 'b' * 128,
                    version=1, **changes)

    def test_password_setup_is_atomic_encrypted_and_never_overwrites_an_owner(self):
        profile = self.password_profile()
        actor = 'local:' + profile['id'] + ':' + '1' * 64
        self.assertFalse(self.call('/auth/status').json['configured'])
        self.assertEqual(self.call('/auth/setup', profile).status_code, 403)
        self.store.metadata('web_admin_owner', 'replit:previous_owner')
        result = self.call('/auth/setup', profile, actor=actor)
        self.assertEqual(result.status_code, 200)
        self.assertTrue(self.call('/auth/status').json['configured'])
        self.assertEqual(self.store.metadata('web_admin_owner'), 'local:' + profile['id'])
        self.assertNotIn('test_owner', self.store.metadata('web_local_owner'))
        self.assertNotIn('scrypt', self.store.metadata('web_local_owner'))
        self.assertEqual(self.call('/auth/credentials').json['profile'], profile)
        self.assertEqual(self.call('/auth/setup', profile, actor=actor).status_code, 409)
        self.assertEqual(self.call('/owner/claim', {}).status_code, 409)
        with self.store.connection() as db:
            audits = db.execute("SELECT value FROM metadata WHERE key LIKE 'web_owner_password_setup:%'").fetchall()
        self.assertEqual(len(audits), 1)
        self.assertEqual(self.store.unseal(audits[0][0])['previous_owner'], 'replit:previous_owner')

    def test_password_settings_require_owner_and_exact_credential_version(self):
        profile = self.password_profile()
        actor = 'local:' + profile['id'] + ':' + '1' * 64
        self.call('/auth/setup', profile, actor=actor)
        updated = dict(profile, username='updated_owner', version=2)
        body = dict(profile=updated, expectedVersion=1)
        self.assertEqual(self.call('/auth/update', body).status_code, 403)
        self.assertEqual(self.call('/auth/update', body, actor=actor).status_code, 200)
        self.assertEqual(self.call('/auth/update', body, actor=actor).status_code, 409)
        self.assertEqual(self.call('/auth/credentials').json['profile'], updated)

    def test_local_password_sessions_can_preview_and_cancel_recovery(self):
        actor = 'local:' + 'a' * 32 + ':' + '1' * 64
        result = self.call('/orders/' + self.order['id'] + '/recovery', {}, actor=actor)
        self.assertEqual(result.status_code, 200)
        response = self.call('/recovery/confirm', dict(nonce=result.json['nonce'],
                                                     attestation=False, cancel=True), actor=actor)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.store.get(self.order['id'])['status'], 'review')

    def test_password_brute_force_limits_are_persistent_and_namespaced(self):
        buckets = ['a' * 64, 'b' * 64]
        for _ in range(5):
            self.assertTrue(self.call('/auth/attempt', dict(kind='setup', buckets=buckets)).json['allowed'])
        self.assertFalse(self.call('/auth/attempt', dict(kind='setup', buckets=buckets)).json['allowed'])
        self.assertTrue(self.call('/auth/attempt', dict(kind='login', buckets=buckets)).json['allowed'])
        self.assertEqual(self.call('/auth/attempt', dict(kind='setup', buckets=['bad'])).status_code, 400)

    def test_owner_writes_the_bot_faq(self):
        self.assertEqual(self.call('/faq').json, {'items': []})
        saved = self.call('/faq', {'items': [{'question': '  How long   does payment take? ', 'answer': 'About 3 minutes.\n'}]})
        self.assertEqual(saved.json, {'items': [{'question': 'How long does payment take?', 'answer': 'About 3 minutes.'}]})
        self.assertEqual(self.call('/faq').json, saved.json)
        self.assertEqual(self.call('/faq', {'items': [{'question': 'q', 'answer': ''}]}).status_code, 400)
        self.assertEqual(self.call('/faq', {'items': 'nope'}).status_code, 400)
        self.assertEqual(self.call('/faq').json, saved.json)  # a rejected save changes nothing
        self.assertEqual(self.call('/faq', {'items': []}).json, {'items': []})


class PostgresShapedRowsTests(unittest.TestCase):
    """PostgreSQL rows are dict-like and SUM() comes back as Decimal; the admin API must cope with both."""

    def test_ticket_counts_read_rows_positionally(self):
        from decimal import Decimal
        from unittest.mock import MagicMock
        from streambot.postgres_store import _Row
        from streambot.tickets import Tickets
        tickets = Tickets.__new__(Tickets)
        tickets.ready = True
        db = MagicMock()
        db.execute.return_value.fetchall.return_value = [_Row([('status', 'open'), ('count', Decimal('2'))]), _Row([('status', 'closed'), ('count', 5)])]
        store = MagicMock(); store.connection.return_value.__enter__.return_value = db
        tickets.store = store
        self.assertEqual(tickets.admin_counts(), {'open': 2, 'answered': 0, 'closed': 5})
