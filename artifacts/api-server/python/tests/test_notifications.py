"""No Telegram sends, provider writes or production database access."""
import contextlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock,patch
from cryptography.fernet import Fernet
from streambot.bot import TelegramBot,TelegramError
from streambot.config import load_config
from streambot.rates import Rates
from streambot.service import CheckoutService
from streambot.store import Store
from streambot.postgres_store import PostgresStore,_Connection


class NotificationScenarios:
    def setup_notifications(self):
        self.clock=1800000000;self.actual={};self.sent=[];self.error=None
        self.config=load_config(env={'APP_MODE':'demo','SUPPORT_ADMIN_ID':'9001'})
        self.config['mode']='live'
        self.service=CheckoutService(self.config,self.store,Mock(),Mock(),Rates(demo=True))
        self.service.resellers.ops.provider=Mock()
        self.service.resellers.ops.provider.summary.side_effect=lambda:self.actual
        self.bot=TelegramBot(self.service,api=self.api);self.n=self.bot.notifications
        for name in ('streambot.notifications.now','streambot.notification_bot.now'):
            p=patch(name,side_effect=lambda:self.clock);p.start();self.addCleanup(p.stop)

    def api(self,method,payload):
        if method=='sendMessage':
            if self.error:raise self.error
            self.sent.append(payload)
        return {}

    def subscription(self,uid=42,kind='paid',days=6,pid='101'):
        f=self.service.resellers.finance
        f.account_status(9001,uid,'active','Notification test fixture')
        member=f.member(uid);expiry=self.clock+int(days*86400)
        with self.store.connection() as db:
            db.execute('INSERT INTO rs_subscriptions(id,reseller_id,provider_id,customer_ref,kind,connections,adult,starts_at,expires_at,status,credentials,confirmed_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
                       ('sub-'+pid,member['id'],pid,'Test reference',kind,1,0,self.clock-86400,expiry,
                        'active',self.store.seal({'username':'test','password':'not-real'}),self.clock,self.clock))
        self.actual[pid]={'expires_at':expiry,'status':'active' if days>0 else 'expired'}
        return expiry

    def deliveries(self):
        with self.store.connection() as db:return [dict(r) for r in db.execute('SELECT * FROM nt_deliveries ORDER BY created_at,id').fetchall()]

    def campaign(self,uid=42,cid='campaign-one'):
        self.n.preference(uid,'deals',1)
        return self.n.queue_campaign(9001,dict(id=cid,body='Test offer',audience='all',recipients=[uid],expires=self.clock+900))

    def test_expiry_windows_and_durable_deduplication(self):
        expiry=self.subscription()
        for clock in (self.clock,expiry-2*86400,expiry-12*3600,expiry+1):
            self.clock=clock;self.n.next_scan=0;self.n.tick();self.n.next_scan=0;self.n.tick()
        self.assertEqual(len(self.sent),4)
        self.assertTrue(all('not-real' not in m['text'] for m in self.sent))
        self.assertIn('has expired',self.sent[-1]['text'])
        self.n.recover();self.n.next_scan=0;self.n.tick()
        self.assertEqual(len(self.sent),4)

    def test_expired_trials_not_old_trials_or_long_subscriptions(self):
        self.subscription(kind='trial',days=-0.1)
        self.subscription(uid=43,kind='trial',days=-2,pid='102')
        self.subscription(uid=44,days=15,pid='103')
        self.n.tick()
        self.assertEqual([m['chat_id'] for m in self.sent],[42])
        self.assertIn('trial has expired',self.sent[0]['text'])

    def test_renewal_and_removed_ownership_cancel_stale_reminders(self):
        self.subscription()
        records=self.n.sources();self.n.enqueue_expiries(records,self.actual)
        self.actual['101']['expires_at']+=30*86400
        self.n.tick();self.assertEqual(self.sent,[])
        self.actual['101']['expires_at']=self.clock+86400
        self.n.enqueue_expiries(self.n.sources(),self.actual)
        with self.store.connection() as db:db.execute("DELETE FROM rs_subscriptions WHERE provider_id='101'")
        self.n.tick();self.assertEqual(self.sent,[])

    def test_unreachable_provider_never_sends_cached_expiry(self):
        self.subscription();self.n.enqueue_expiries(self.n.sources(),self.actual)
        self.service.resellers.ops.provider.summary.side_effect=RuntimeError('Test outage')
        self.n.tick()
        self.assertEqual(self.sent,[])
        self.assertEqual(self.deliveries()[0]['status'],'pending')

    def test_expiry_opt_out_and_disabled_accounts(self):
        self.subscription()
        self.n.preference(42,'alerts',0);self.n.tick()
        self.assertEqual(self.sent,[])
        self.n.preference(42,'alerts',1);self.actual['101']['status']='disabled'
        self.n.next_scan=0;self.n.tick();self.assertEqual(self.sent,[])

    def test_retail_trial_and_linked_membership_sources(self):
        for uid,kind,pid in ((71,'trial','201'),(72,'paid','202')):
            with self.store.connection() as db:
                db.execute("INSERT INTO orders(id,token_hash,kind,telegram_id,plan_json,asset_json,amount_units,created_at,expires_at,status,credentials) "
                           "VALUES(?,?,?,?,?,?,'1',?,?,'fulfilled',?)",
                           ('order-'+pid,'token-'+pid,kind,uid if kind=='trial' else None,'{}','{}',self.clock-1,self.clock+1,
                            self.store.seal({'panel_id':pid,'username':'test','password':'not-real'})))
                if kind=='paid':db.execute('INSERT INTO account_links(telegram_id,order_id) VALUES(?,?)',(uid,'order-'+pid))
            self.actual[pid]={'expires_at':self.clock+(-1 if kind=='trial' else 86400),'status':'active'}
        self.n.tick()
        self.assertEqual({m['chat_id'] for m in self.sent},{71,72})

    def test_reminders_carry_extend_and_renew_buttons(self):
        self.subscription()
        with self.store.connection() as db:
            db.execute("INSERT INTO orders(id,token_hash,kind,telegram_id,plan_json,asset_json,amount_units,created_at,expires_at,status,credentials) "
                       "VALUES(?,?,?,?,?,?,'1',?,?,'fulfilled',?)",
                       ('order-202','token-202','paid',None,'{}','{}',self.clock-1,self.clock+1,self.store.seal({'panel_id':'202','username':'test','password':'not-real'})))
            db.execute('INSERT INTO account_links(telegram_id,order_id) VALUES(?,?)',(72,'order-202'))
        self.actual['202']={'expires_at':self.clock+86400,'status':'active'}
        self.n.tick()
        by_chat={m['chat_id']:m for m in self.sent}
        reseller=[b['callback_data'] for row in by_chat[42]['reply_markup']['inline_keyboard'] for b in row]
        self.assertIn('rs:extendnow:sub-101:1',reseller)
        self.assertIn('rs:detail:sub-101',reseller)
        retail=[b['callback_data'] for row in by_chat[72]['reply_markup']['inline_keyboard'] for b in row]
        self.assertIn('pay:renew:order-202',retail)
        self.assertIn('Nothing has been renewed or charged yet.',by_chat[72]['text'])

    def test_marketing_requires_opt_in_and_administrator(self):
        self.n.contact(42)
        self.assertEqual(self.n.eligible('all'),[])
        with self.assertRaises(Exception):
            self.n.queue_campaign(42,dict(id='bad',body='x',audience='all',recipients=[42],expires=self.clock+900))
        self.n.message(42,'/announce','Unauthorised offer')
        self.assertIsNone(self.n.draft(42))
        self.assertEqual(self.deliveries(),[])

    def test_preview_confirm_snapshot_and_repeated_confirm(self):
        self.n.preference(42,'deals',1)
        self.n.message(9001,'/announce','A test deal')
        draft=self.n.draft(9001);cid=draft['id']
        self.n.callback(9001,'nt:audience:'+cid+':all')
        preview=self.n.draft(9001)['preview_id']
        self.n.preference(43,'deals',1)
        self.assertEqual(self.deliveries(),[])
        self.n.callback(9001,'nt:send:'+cid+':'+preview)
        self.n.callback(9001,'nt:send:'+cid+':'+preview)
        self.sent.clear();self.n.tick();self.n.tick()
        self.assertEqual([m['chat_id'] for m in self.sent],[42])
        self.assertEqual(self.n.campaigns(9001)[0]['counts'],{'sent':1})

    def test_opt_out_after_confirmation_and_campaign_cancellation(self):
        cid=self.campaign();self.n.preference(42,'deals',0);self.n.tick()
        self.assertEqual(self.sent,[])
        cid=self.campaign(cid='second');self.n.cancel(9001,cid);self.n.tick()
        self.assertEqual(self.sent,[])

    def test_old_audience_confirmation_cannot_send_to_a_new_audience(self):
        self.n.preference(42,'deals',1)
        self.n.message(9001,'/announce','Audience safety test')
        cid=self.n.draft(9001)['id']
        self.n.callback(9001,'nt:audience:'+cid+':retail')
        old=self.n.draft(9001)['preview_id']
        self.n.callback(9001,'nt:audience:'+cid+':all')
        self.n.callback(9001,'nt:send:'+cid+':'+old)
        self.assertEqual(self.deliveries(),[])

    def test_batch_limit_and_same_chat_delivery_spacing(self):
        for uid in range(42,48):self.n.preference(uid,'deals',1)
        self.n.queue_campaign(9001,dict(id='bulk',body='Bulk test',audience='all',recipients=list(range(42,48)),expires=self.clock+900))
        self.n.tick();self.assertEqual(len(self.sent),5);self.assertTrue(self.n.backlog)
        self.n.tick();self.assertEqual(len(self.sent),6)
        self.campaign(cid='second');self.n.tick()
        self.assertEqual(len(self.sent),6)
        self.clock+=2;self.n.tick();self.assertEqual(len(self.sent),7)
    def test_blocked_chats_stop_future_attempts_until_private_contact(self):
        self.campaign();self.error=TelegramError(403);self.n.tick()
        self.assertEqual(self.n.preferences(42)['blocked'],1)
        self.error=None;self.campaign(cid='second');self.n.tick()
        self.assertEqual(self.sent,[])
        self.n.contact(42,incoming=True);self.campaign(cid='third');self.n.tick()
        self.assertEqual(len(self.sent),1)

    def test_telegram_rate_limit_is_persisted_and_retried(self):
        self.campaign();self.error=TelegramError(429,retry_after=31);self.n.tick()
        self.assertEqual(self.deliveries()[0]['status'],'retry')
        self.error=None;self.n.tick();self.assertEqual(self.sent,[])
        self.clock+=32;self.n.tick();self.assertEqual(len(self.sent),1)

    def test_network_uncertainty_and_crash_are_not_blindly_replayed(self):
        self.campaign();self.error=TelegramError();self.n.tick()
        self.assertEqual(self.deliveries()[0]['status'],'uncertain')
        self.error=None;self.n.tick();self.assertEqual(self.sent,[])
        self.campaign(cid='second')
        with self.store.connection() as db:db.execute("UPDATE nt_deliveries SET status='sending' WHERE status='pending'")
        self.n.recover();self.n.tick();self.assertEqual(self.sent,[])

    def test_stop_persists_and_group_callbacks_cannot_change_preferences(self):
        self.n.preference(42,'deals',1);self.n.message(42,'/stop','')
        self.n.contact(42,incoming=True)
        self.assertEqual((self.n.preferences(42)['alerts'],self.n.preferences(42)['deals']),(0,0))
        self.bot.handle({'callback_query':{'id':'group','from':{'id':42},'data':'nt:deals:1',
                                         'message':{'chat':{'type':'group','id':-100}}}})
        self.assertEqual(self.n.preferences(42)['deals'],0)

    def test_recipient_filters_exclude_suspended_resellers(self):
        self.subscription();self.n.preference(42,'deals',1);self.n.preference(43,'deals',1)
        self.assertEqual(self.n.eligible('retail'),[43])
        self.assertEqual(self.n.eligible('resellers'),[42])
        self.service.resellers.finance.account_status(9001,42,'suspended','Test suspension')
        self.assertEqual(self.n.eligible('all'),[43])

    def test_long_emoji_campaign_parts_are_ordered_and_not_replayed(self):
        from streambot.admin_notifications import split_text
        text = 'A message with emoji \U0001f389\n' * 400
        chunks = split_text(text)
        self.assertEqual(''.join(chunks), text)
        self.assertTrue(all(len(c.encode('utf-16-le')) // 2 <= 3500 for c in chunks))
        self.n.preference(42,'deals',1)
        draft=dict(id='a'*32,body=text,audience='all',recipients=[42],expires=self.clock+900,
                   parts=[dict(text=c) for c in chunks])
        actor='local:notification_test:'+'1'*64
        self.n.queue_campaign(actor,draft)
        self.n.queue_campaign(actor,draft)
        self.assertEqual(len(self.deliveries()),len(chunks))
        for _ in chunks:
            self.n.tick(); self.clock+=4
        self.assertEqual(''.join(m['text'] for m in self.sent),text)
        self.n.recover();self.n.tick()
        self.assertEqual(len(self.sent),len(chunks))
        self.assertTrue(all(d['status']=='sent' for d in self.deliveries()))

    def test_uncertain_first_part_stops_the_remaining_parts(self):
        self.n.preference(42,'deals',1)
        self.n.queue_campaign(9001,dict(id='b'*32,body='one two',audience='all',
            recipients=[42],expires=self.clock+900,parts=[dict(text='one'),dict(text='two')]))
        self.error=TelegramError();self.n.tick()
        self.error=None;self.clock+=4;self.n.tick()
        self.assertEqual(self.sent,[])
        self.assertEqual({d['status'] for d in self.deliveries()},{'uncertain','cancelled'})

    def test_campaign_photo_uses_send_photo_before_text(self):
        calls=[]
        self.bot.api=lambda method,payload: calls.append((method,payload)) or {}
        self.n.preference(42,'deals',1)
        self.n.queue_campaign(9001,dict(id='c'*32,body='Photo caption text',audience='all',
            recipients=[42],expires=self.clock+900,
            parts=[dict(photo='https://example.test/image.png'),dict(text='Photo caption text')]))
        self.n.tick();self.clock+=4;self.n.tick()
        self.assertEqual([m for m,p in calls],['sendPhoto','sendMessage'])
        self.assertEqual(calls[0][1]['photo'],'https://example.test/image.png')
        self.assertEqual(calls[1][1]['text'],'Photo caption text')

    def test_specific_campaign_never_expands_to_unselected_contacts(self):
        for uid in (42,43,44):self.n.preference(uid,'deals',1)
        with self.assertRaises(ValueError):self.n.eligible('specific')
        self.assertEqual(self.n.eligible('specific',[]),[])
        self.assertEqual(self.n.eligible('specific',[42,44]),[42,44])
        self.n.queue_campaign(9001,dict(id='d'*32,body='Selected users only',audience='specific',
            recipients=[42,44],expires=self.clock+900,parts=[dict(text='Selected users only')]))
        self.n.preference(44,'deals',0)  # opt-out after confirmation still wins
        self.n.tick()
        self.assertEqual([m['chat_id'] for m in self.sent],[42])
        self.assertEqual({d['telegram_id'] for d in self.deliveries()},{42,44})
        self.assertNotIn(43,{d['telegram_id'] for d in self.deliveries()})

    def test_admin_notices_do_not_require_opt_in_but_keep_delivery_safeguards(self):
        for uid in (42,43,44,45,46):
            self.n.preference(uid,'deals',0)
        self.service.resellers.finance.account_status(9001,46,'active','Admin notification fixture')
        with self.store.connection() as db:
            db.execute('UPDATE nt_contacts SET blocked=1 WHERE telegram_id=44')
            db.execute("UPDATE rs_resellers SET status='suspended' WHERE telegram_id=46")
        self.assertEqual(self.n.eligible('all'),[])
        self.assertEqual(self.n.eligible('all',require_opt_in=False),[42,43,45])
        self.assertEqual(self.n.eligible('specific',[42,44,46],require_opt_in=False),[42])
        draft=dict(id='admin-notice',body='Admin message',audience='specific',
                   recipients=[42,43,44,46],expires=self.clock+900,admin_notice=True,
                   parts=[dict(text='Admin message')])
        self.n.queue_campaign(9001,draft)
        # New contacts cannot expand the confirmed audience; a later block still wins.
        self.n.contact(47)
        with self.store.connection() as db:
            db.execute('UPDATE nt_contacts SET blocked=1 WHERE telegram_id=43')
        self.n.tick()
        self.assertEqual([m['chat_id'] for m in self.sent],[42])
        self.assertEqual(self.sent[0]['text'],'Admin message')
        self.assertEqual({d['telegram_id'] for d in self.deliveries()},{42,43})
        self.assertEqual(self.n.preferences(42)['deals'],0)
        # Campaign cancellation and owner authorization still apply.
        self.n.queue_campaign(9001,dict(draft,id='cancelled-notice',recipients=[45]))
        self.n.cancel(9001,'cancelled-notice')
        self.clock+=4;self.n.tick()
        self.assertEqual([m['chat_id'] for m in self.sent],[42])
        with self.assertRaises(Exception):
            self.n.queue_campaign(42,dict(draft,id='not-an-admin'))

    def retail_subscription(self,uid,kind,expiry,*,linked=False,status='fulfilled'):
        oid=f'filter-{uid}-{kind}-{expiry}'
        with self.store.connection() as db:
            db.execute("INSERT INTO orders(id,token_hash,kind,telegram_id,plan_json,asset_json,amount_units,created_at,expires_at,status,credentials) "
                       "VALUES(?,?,?,?,?,?,'1',?,?,?,?)",
                       (oid,'token-'+oid,kind,None if linked else uid,'{}','{}',self.clock-1,
                        self.clock+30,status,self.store.seal(dict(panel_id=oid,expires_at=expiry))))
            if linked:db.execute('INSERT INTO account_links(telegram_id,order_id) VALUES(?,?)',(uid,oid))
        return oid

    def test_subscription_filters_cover_retail_linked_accounts_and_resellers(self):
        self.retail_subscription(71,'paid',self.clock+3600,linked=True)
        self.retail_subscription(72,'trial',self.clock+3600)
        self.retail_subscription(73,'paid',self.clock-3600)
        self.retail_subscription(74,'trial',self.clock-3600)
        self.retail_subscription(75,'trial',self.clock-3600)
        self.retail_subscription(75,'paid',self.clock+3600,linked=True)
        self.retail_subscription(76,'paid',0)
        self.retail_subscription(77,'paid',self.clock-3600,status='pending')
        self.retail_subscription(78,'paid','unknown')
        bad=self.retail_subscription(79,'paid',self.clock+3600)
        with self.store.connection() as db:
            db.execute('UPDATE orders SET credentials=? WHERE id=?',('broken ciphertext',bad))
        self.subscription(42,kind='paid',days=2,pid='filter-rs-paid')
        self.subscription(43,kind='trial',days=1,pid='filter-rs-trial')
        self.subscription(44,kind='paid',days=-2,pid='filter-rs-expired')
        self.subscription(45,kind='paid',days=-2,pid='filter-rs-old')
        self.subscription(45,kind='trial',days=1,pid='filter-rs-current')
        for uid in list(range(71,80))+[42,43,44,45,80]:
            self.n.contact(uid)
        self.assertEqual(self.n.subscription_users('paid'),{71,75,42})
        self.assertEqual(self.n.subscription_users('trial'),{72,43,45})
        self.assertEqual(self.n.subscription_users('expired'),{73,74,44})
        self.assertEqual(self.n.subscription_users(['expired_paid']),{73,44})
        self.assertEqual(self.n.subscription_users(['expired_trial']),{74})
        self.assertEqual(self.n.subscription_users(['paid','expired_trial']),{71,75,42,74})
        self.assertEqual(self.n.subscription_users(['paid','trial','expired_paid','expired_trial']),
                         {71,72,73,74,75,42,43,44,45})
        self.assertEqual(self.n.eligible('retail',require_opt_in=False,subscription_groups=['trial','expired_trial']),[72,74])
        self.assertEqual(self.n.eligible('resellers',require_opt_in=False,subscription_groups=['paid','expired_paid']),[42,44])
        self.assertEqual(self.n.eligible('retail',require_opt_in=False,subscription_filter='paid'),[71,75])
        self.assertEqual(self.n.eligible('resellers',require_opt_in=False,subscription_filter='trial'),[43,45])
        self.assertEqual(self.n.eligible('specific',[71,72,73],require_opt_in=False,subscription_filter='expired'),[73])
        self.assertIn(80,self.n.eligible('all',require_opt_in=False))
        with self.assertRaises(ValueError):
            self.n.eligible('all',require_opt_in=False,subscription_filter='invalid')
        # A payment deadline passing must not make a service appear expired.
        self.clock+=31
        self.assertIn(71,self.n.subscription_users('paid'))
        self.assertNotIn(71,self.n.subscription_users('expired'))

    def test_subscription_filter_is_rechecked_at_confirmation_and_delivery(self):
        for uid in (71,72,73):
            self.n.contact(uid)
            self.retail_subscription(uid,'paid',self.clock-3600)
        draft=dict(id='expired-filter',body='Renewal notice',audience='all',
                   recipients=[71,72],expires=self.clock+900,admin_notice=True,
                   subscriptionFilter='expired',parts=[dict(text='Renewal notice')])
        self.retail_subscription(71,'paid',self.clock+3600,linked=True)  # renewed before confirmation
        self.n.queue_campaign(9001,draft)
        self.assertEqual({d['telegram_id'] for d in self.deliveries()},{72})
        self.retail_subscription(72,'paid',self.clock+3600,linked=True)  # renewed after confirmation
        self.n.tick()
        self.assertEqual(self.sent,[])
        self.assertEqual(self.deliveries()[0]['status'],'cancelled')
        self.assertNotIn(73,{d['telegram_id'] for d in self.deliveries()})

    def test_subscription_groups_are_rechecked_without_expanding_the_preview(self):
        for uid,kind in ((71,'trial'),(72,'paid'),(73,'trial'),(74,'paid')):
            self.n.contact(uid)
            self.retail_subscription(uid,kind,self.clock-3600)
        # A renewal after preview removes this customer before queuing.
        self.retail_subscription(71,'paid',self.clock+3600,linked=True)
        draft=dict(id='expired-groups',body='Renewal notice',audience='all',
                   recipients=[71,72,73],expires=self.clock+900,admin_notice=True,
                   subscriptionGroups=['expired_paid','expired_trial'],parts=[dict(text='Renewal notice')])
        self.n.queue_campaign(9001,draft)
        self.assertEqual({d['telegram_id'] for d in self.deliveries()},{72,73})
        self.assertEqual(json.loads(self.store.metadata('nt_subscription_groups:expired-groups')),
                         ['expired_paid','expired_trial'])
        # A later renewal removes this customer at delivery, too. The eligible
        # customer 74 was absent from the preview and must never be added.
        self.retail_subscription(72,'paid',self.clock+3600,linked=True)
        self.n.tick()
        self.assertEqual([message['chat_id'] for message in self.sent],[73])
        self.assertEqual({d['telegram_id']:d['status'] for d in self.deliveries()},
                         {72:'cancelled',73:'sent'})


class SQLiteNotificationTests(NotificationScenarios,unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.store=Store(Path(temp.name)/'notifications.db',Fernet.generate_key())
        self.setup_notifications()


@unittest.skipUnless(os.getenv('STREAMBOT_TEST_POSTGRES')=='true' and not os.getenv('REPLIT_DEPLOYMENT'),'Development PostgreSQL opt-in only')
class PostgreSQLNotificationTests(NotificationScenarios,unittest.TestCase):
    def setUp(self):
        self.store=PostgresStore(os.environ['DATABASE_URL'],Fernet.generate_key())
        db=self.store._connect();db.execute('SELECT 1')
        self.addCleanup(db.close);self.addCleanup(db.rollback)
        @contextlib.contextmanager
        def connection():
            with db.transaction():yield _Connection(db,self.store._transaction_lock)
        self.store.connection=connection
        self.setup_notifications()
