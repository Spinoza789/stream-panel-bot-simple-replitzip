"""Durable, consent-aware Telegram delivery. No provider writes or financial changes."""
import json
import logging
import time
from datetime import datetime
from zoneinfo import ZoneInfo
from .store import digest

log=logging.getLogger(__name__)
SUBSCRIPTION_GROUPS=('paid','trial','expired_paid','expired_trial','never')


def normalize_subscription_groups(value):
    if value is None:return None
    if (not isinstance(value,list) or not 1<=len(value)<=len(SUBSCRIPTION_GROUPS)
            or len(set(map(str,value)))!=len(value)
            or any(not isinstance(group,str) or group not in SUBSCRIPTION_GROUPS for group in value)):
        raise ValueError('Choose at least one valid subscription group.')
    return [group for group in SUBSCRIPTION_GROUPS if group in value]


def now():return int(time.time())
def london(value):return datetime.fromtimestamp(value,ZoneInfo('Europe/London')).strftime('%d %b %Y, %H:%M %Z')


class Notifications:
    def __init__(self,bot):
        self.bot=bot;self.store=bot.store;self.service=bot.service
        self.next_scan=0;self.backlog=False
        try:
            with self.store.connection() as db:db.execute('SELECT telegram_id FROM nt_contacts WHERE 1=0')
            self.ready=True
        except Exception:self.ready=False

    def contact(self,uid,incoming=False):
        if not self.ready:return
        with self.store.connection() as db:
            db.execute('INSERT INTO nt_contacts(telegram_id,updated_at) VALUES(?,?) ON CONFLICT(telegram_id) DO NOTHING',(uid,now()))
            if incoming:db.execute('UPDATE nt_contacts SET blocked=0,updated_at=? WHERE telegram_id=?',(now(),uid))

    def preferences(self,uid):
        self.contact(uid)
        with self.store.connection() as db:return dict(db.execute('SELECT * FROM nt_contacts WHERE telegram_id=?',(uid,)).fetchone())

    def preference(self,uid,field,value):
        if field not in ('alerts','deals') or value not in (0,1):raise ValueError('Invalid preference')
        self.contact(uid)
        with self.store.connection() as db:
            db.execute('UPDATE nt_contacts SET '+field+'=?,updated_at=? WHERE telegram_id=?',(value,now(),uid))

    def recover(self):
        if self.ready:
            with self.store.connection() as db:
                # Telegram has no sendMessage idempotency key. A crash after
                # acceptance cannot safely be replayed without risking duplicates.
                db.execute("UPDATE nt_deliveries SET status='uncertain',updated_at=? WHERE status='sending'",(now(),))

    def sources(self):
        with self.store.connection() as db:
            rows=db.execute("SELECT o.id,o.kind,o.credentials,COALESCE(o.telegram_id,a.telegram_id) AS uid "
                            "FROM orders o LEFT JOIN account_links a ON a.order_id=o.id "
                            "WHERE o.status='fulfilled' AND o.credentials IS NOT NULL "
                            "AND (o.telegram_id IS NOT NULL OR a.telegram_id IS NOT NULL)").fetchall()
            rs=[]
            if self.service.resellers.ready:
                rs=db.execute("SELECT s.*,r.telegram_id AS uid FROM rs_subscriptions s JOIN rs_resellers r ON r.id=s.reseller_id WHERE s.deleted_at IS NULL").fetchall()
        records=[]
        for row in rows:
            try:credentials=self.store.unseal(row['credentials'])
            except Exception:continue
            pid=credentials.get('panel_id') if isinstance(credentials,dict) else None
            if pid:records.append(dict(uid=row['uid'],provider_id=str(pid),kind=row['kind'],source='retail',reference='',order_id=row['id']))
        for row in rs:
            records.append(dict(uid=row['uid'],provider_id=row['provider_id'],kind=row['kind'],source='reseller',reference=row['customer_ref'],subscription_id=row['id']))
        return records

    def provider_status(self,records):
        provider=self.service.resellers.ops.provider
        if self.service.config['mode']=='live':return provider.summary()
        results={}
        for record in records:
            try:results[record['provider_id']]=provider.read(record['provider_id'])
            except Exception:continue
        return results

    @staticmethod
    def bucket(kind,expiry,clock):
        remaining=expiry-clock
        if -86400<remaining<=0:return 'expired'
        if kind=='trial' or remaining<=0:return None
        for days in (1,3,7):
            if remaining<=days*86400:return str(days)+'day'
        return None

    def enqueue_expiries(self,records,statuses):
        for record in records:
            actual=statuses.get(record['provider_id'])
            if not actual or actual['status']=='disabled':continue
            expiry=actual['expires_at'];bucket=self.bucket(record['kind'],expiry,now())
            if not bucket:continue
            uid=record['uid'];self.contact(uid)
            preference=self.preferences(uid)
            if not preference['alerts'] or preference['blocked']:continue
            subject=dict(record,expiry=expiry,bucket=bucket)
            key=digest('expiry:'+str(uid)+':'+record['provider_id']+':'+str(expiry)+':'+bucket)
            with self.store.connection() as db:
                db.execute("INSERT INTO nt_deliveries(id,telegram_id,kind,subject,status,due_at,created_at,updated_at) "
                           "VALUES(?,?,'expiry',?,'pending',?,?,?) ON CONFLICT(id) DO NOTHING",
                           (key,uid,json.dumps(subject),now(),now(),now()))

    def subscription_users(self,subscription_filter,uid=None):
        """Classify stored service expiry, never the order's payment deadline.

        Expired means at least one expired service and no active service. For
        resellers these are the subscriptions they manage for their customers.
        A single-chat lookup keeps delivery-time rechecks bounded.
        """
        if isinstance(subscription_filter,list):
            groups=normalize_subscription_groups(subscription_filter)
        elif subscription_filter in (*SUBSCRIPTION_GROUPS,'expired'):
            groups=[subscription_filter]
        else:raise ValueError('Invalid subscription filter')
        with self.store.connection() as db:
            orders=db.execute("SELECT o.kind,o.credentials,COALESCE(o.telegram_id,a.telegram_id) AS uid "
                              "FROM orders o LEFT JOIN account_links a ON a.order_id=o.id "
                              "WHERE o.status='fulfilled' AND o.credentials IS NOT NULL "
                              "AND COALESCE(o.telegram_id,a.telegram_id) IS NOT NULL"+
                              (" AND COALESCE(o.telegram_id,a.telegram_id)=?" if uid is not None else ''),
                              (uid,) if uid is not None else ()).fetchall()
            subscriptions=db.execute("SELECT r.telegram_id AS uid,s.kind,s.expires_at,s.status "
                                     "FROM rs_subscriptions s JOIN rs_resellers r ON r.id=s.reseller_id "
                                     "WHERE s.deleted_at IS NULL AND s.status IN ('active','expired')"+
                                     (" AND r.telegram_id=?" if uid is not None else ''),
                                     (uid,) if uid is not None else ()).fetchall() if self.service.resellers.ready else []
        records=[]
        for row in orders:
            try:credentials=self.store.unseal(row['credentials'])
            except Exception:continue
            try:
                expiry=int(credentials.get('expires_at',0))
            except (ValueError,TypeError,AttributeError):
                continue
            records.append((row['uid'],row['kind'],expiry,True))
        records.extend((r['uid'],r['kind'],r['expires_at'],r['status']=='active') for r in subscriptions)
        active=set()
        matched={group:set() for group in (*SUBSCRIPTION_GROUPS,'expired')}
        clock=now()
        for contact,kind,expiry,enabled in records:
            if not expiry or expiry<=0:continue
            if expiry>clock and enabled:
                active.add(contact)
                if kind in ('paid','trial'):matched[kind].add(contact)
            elif expiry<=clock or not enabled:
                matched['expired'].add(contact)
                if kind in ('paid','trial'):matched['expired_'+kind].add(contact)
        for group in ('expired','expired_paid','expired_trial'):matched[group]-=active
        if 'never' in groups:
            with self.store.connection() as db:
                rows=db.execute("""SELECT c.telegram_id FROM nt_contacts c WHERE NOT EXISTS(
                    SELECT 1 FROM account_links a JOIN payments p ON p.order_id=a.order_id WHERE a.telegram_id=c.telegram_id)
                    AND NOT EXISTS(SELECT 1 FROM rs_resellers r JOIN rs_purchases p ON p.reseller_id=r.id
                        WHERE r.telegram_id=c.telegram_id AND p.status='granted')"""+
                    (' AND c.telegram_id=?' if uid is not None else ''),(uid,) if uid is not None else ()).fetchall()
                matched['never']={r[0] for r in rows}
        return set().union(*(matched[group] for group in groups))

    def eligible(self,audience,selected=None,*,require_opt_in=True,subscription_filter='all',subscription_groups=None):
        if audience not in ('all','retail','resellers','specific'):raise ValueError('Invalid audience')
        if subscription_filter not in ('all','paid','trial','expired'):raise ValueError('Invalid subscription filter')
        if audience=='specific' and selected is None:raise ValueError('Choose specific recipients')
        with self.store.connection() as db:
            rows=db.execute('SELECT c.telegram_id,r.status FROM nt_contacts c LEFT JOIN rs_resellers r ON r.telegram_id=c.telegram_id '
                            "WHERE c.blocked=0 AND (?=0 OR c.deals=1) AND (r.status IS NULL OR r.status='active') ORDER BY c.telegram_id",
                            (int(require_opt_in),)).fetchall()
        selection=set(selected or [])
        groups=normalize_subscription_groups(subscription_groups)
        matching=self.subscription_users(groups) if groups is not None else (
            self.subscription_users(subscription_filter) if subscription_filter!='all' else None)
        return [r['telegram_id'] for r in rows if (matching is None or r['telegram_id'] in matching)
                and (
                (audience=='specific' and r['telegram_id'] in selection)
                or audience=='all' or (audience in ('retail','resellers') and (audience=='retail')==(r['status'] is None)))]

    def queue_campaign(self,actor,draft):
        self.service.resellers.finance.admin(actor)
        if draft['expires']<=now():raise ValueError('Preview expired')
        admin_notice=draft.get('admin_notice') is True
        subscription_filter=draft.get('subscriptionFilter','all')
        groups=normalize_subscription_groups(draft.get('subscriptionGroups'))
        if groups is not None:subscription_filter='all'
        eligible=set(self.eligible(draft['audience'],draft['recipients'] if draft['audience']=='specific' else None,
                                   require_opt_in=not admin_notice,subscription_filter=subscription_filter,subscription_groups=groups))
        recipients=[uid for uid in draft['recipients'] if uid in eligible]
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            existing=db.execute('SELECT id FROM nt_campaigns WHERE id=?',(draft['id'],)).fetchone()
            if existing:return draft['id']
            db.execute("INSERT INTO nt_campaigns VALUES(?,?,?,?,'queued',?)",(draft['id'],0 if isinstance(actor,str) else actor,draft['body'],draft['audience'],now()))
            if admin_notice:
                db.execute('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                           ('nt_admin_notice:'+draft['id'],'1'))
            if subscription_filter!='all':
                db.execute('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                           ('nt_subscription_filter:'+draft['id'],subscription_filter))
            if groups is not None:
                db.execute('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                           ('nt_subscription_groups:'+draft['id'],json.dumps(groups)))
            scheduled=draft.get('sendAt') or 0
            if scheduled:
                db.execute('INSERT INTO metadata VALUES(?,?)',('nt_schedule:'+draft['id'],str(scheduled)))
            parts = draft.get('parts', [None])
            if draft.get('parts'):
                db.execute('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                           ('nt_payload:'+draft['id'],json.dumps(parts)))
            if isinstance(actor,str):
                self.service.resellers.finance.audit(db,actor,'announcement_send',draft['id'],
                                                     'Confirmed announcement',dict(audience=draft['audience'],recipients=len(recipients)))
            for uid in recipients:
                for index, _ in enumerate(parts):
                    db.execute("INSERT INTO nt_deliveries(id,telegram_id,kind,subject,campaign_id,status,due_at,created_at,updated_at) "
                               "VALUES(?,?,'deal',?,?,'pending',?,?,?)",
                               (digest('deal:'+draft['id']+':'+str(uid)+(':'+str(index) if draft.get('parts') else '')),
                                uid,json.dumps(dict(part=index)),draft['id'],max(now(),scheduled)+index*3,now(),now()))
            db.execute('DELETE FROM metadata WHERE key=?',('nt_draft:'+str(actor),))
        return draft['id']

    def campaigns(self,actor):
        self.service.resellers.finance.admin(actor)
        with self.store.connection() as db:
            rows=db.execute('SELECT * FROM nt_campaigns ORDER BY created_at DESC,id DESC LIMIT 20').fetchall()
            result=[]
            for row in rows:
                counts={r['status']:r['n'] for r in db.execute('SELECT status,COUNT(*) AS n FROM nt_deliveries WHERE campaign_id=? GROUP BY status',(row['id'],)).fetchall()}
                result.append(dict(row,counts=counts))
        return result

    def cancel(self,actor,cid):
        self.service.resellers.finance.admin(actor)
        with self.store.connection() as db:
            db.execute("UPDATE nt_campaigns SET status='cancelled' WHERE id=?",(cid,))
            db.execute("UPDATE nt_deliveries SET status='cancelled',updated_at=? WHERE campaign_id=? AND status IN ('pending','retry')",(now(),cid))

    def _message(self,row,statuses):
        uid=row['telegram_id'];prefs=self.preferences(uid)
        if prefs['blocked']:return None
        settings={'text':'Notification settings','callback_data':'nt:settings'}
        if row['kind']=='deal':
            admin_notice=self.store.metadata('nt_admin_notice:'+row['campaign_id'])=='1'
            if not admin_notice and not prefs['deals']:return None
            with self.store.connection() as db:campaign=db.execute('SELECT * FROM nt_campaigns WHERE id=?',(row['campaign_id'],)).fetchone()
            if not campaign or campaign['status']=='cancelled' or uid not in self.eligible(campaign['audience'],[uid] if campaign['audience']=='specific' else None,require_opt_in=not admin_notice):return None
            subscription_filter=self.store.metadata('nt_subscription_filter:'+campaign['id']) or 'all'
            if subscription_filter!='all' and uid not in self.subscription_users(subscription_filter,uid):return None
            groups=self.store.metadata('nt_subscription_groups:'+campaign['id'])
            if groups and uid not in self.subscription_users(json.loads(groups),uid):return None
            raw=self.store.metadata('nt_payload:'+campaign['id'])
            if raw:
                part=json.loads(raw)[json.loads(row['subject']).get('part',0)]
                part=dict(part)
                link=part.pop('button',None)
                return part,{'inline_keyboard':([[link]] if link else [])+[[settings]]}
            return campaign['body']+('' if admin_notice else '\n\nYou opted in to deals. Use /stopdeals to unsubscribe.'),{'inline_keyboard':[[settings]]}
        if not prefs['alerts']:return None
        if row['kind']=='followup':
            from .operations import followup
            subject=json.loads(row['subject'])
            if subject.get('day',0)>1 and not prefs['deals']:return None
            return followup(self,uid,subject,statuses)
        subject=json.loads(row['subject']);actual=statuses.get(subject['provider_id'])
        owner=next((r for r in self.sources() if r['uid']==uid and r['provider_id']==subject['provider_id'] and r['kind']==subject['kind']),None)
        if not owner:return None
        subject.update(source=owner['source'],reference=owner['reference'])
        if (not actual or actual['status']=='disabled' or actual['expires_at']!=subject['expiry']
                or self.bucket(subject['kind'],actual['expires_at'],now())!=subject['bucket']):return None
        label='24-hour trial' if subject['kind']=='trial' else 'subscription'
        prefix='Your '+label+(' has expired.' if subject['bucket']=='expired' else ' expires soon.')
        if subject['source']=='reseller':
            prefix='Customer '+label+(' has expired.' if subject['bucket']=='expired' else ' expires soon.')
        text=prefix+'\nExpiry: '+london(subject['expiry'])
        if subject['reference']:text+='\nCustomer reference: '+subject['reference']
        text+='\nAccount ID: '+subject['provider_id']
        text+='\n\nNothing has been renewed or charged yet.'
        if subject['source']=='reseller':
            sid=owner.get('subscription_id')
            rows=[[{'text':'➕ Extend 1 month','callback_data':'rs:extendnow:'+sid+':1'},{'text':'Other lengths','callback_data':'rs:extend:'+sid}],
                  [{'text':'Open this customer','callback_data':'rs:detail:'+sid}]] if sid else [[{'text':'Reseller area','callback_data':'rs:home'}]]
        elif subject['kind']=='trial':
            rows=[[{'text':'Membership plans','callback_data':'menu:plans'}]]
        else:
            oid=owner.get('order_id')
            rows=[[{'text':'🔁 Renew this subscription','callback_data':'pay:renew:'+oid}],[{'text':'Membership plans','callback_data':'menu:plans'}]] if oid else [[{'text':'Membership plans','callback_data':'menu:plans'}]]
        return text,{'inline_keyboard':rows+[[settings]]}

    def tick(self):
        if not self.ready:return
        statuses=None
        if now()>=self.next_scan:
            try:
                records=self.sources()
                statuses=self.provider_status(records) if records else {}
                if records:self.service.health['Panel']=('Connected',now())
                self.enqueue_expiries(records,statuses)
                from .operations import enqueue
                enqueue(self,records,statuses,now())
                self.next_scan=now()+300
            except Exception:
                self.next_scan=now()+300
                if statuses is None:self.service.health['Panel']=('Unavailable',now())
                log.warning('Expiry reminder scan deferred; provider status could not be verified.')
        pause=self.store.metadata('nt_pause_until')
        if pause and int(pause)>now():
            self.backlog=False;return
        with self.store.connection() as db:
            rows=[dict(r) for r in db.execute("SELECT * FROM nt_deliveries WHERE status IN ('pending','retry') AND due_at<=? ORDER BY due_at,id LIMIT 5",(now(),)).fetchall()]
        def needs_status(row):
            return row['kind']=='expiry' or (row['kind']=='followup' and not json.loads(row['subject']).get('low'))
        if statuses is None and any(needs_status(r) for r in rows):
            try:statuses=self.provider_status([json.loads(r['subject']) for r in rows if needs_status(r)])
            except Exception:statuses=None
        for row in rows:
            if row['kind']=='deal':
                index=json.loads(row['subject']).get('part',0)
                if index:
                    previous=digest('deal:'+row['campaign_id']+':'+str(row['telegram_id'])+':'+str(index-1))
                    with self.store.connection() as db:
                        prior=db.execute('SELECT status FROM nt_deliveries WHERE id=?',(previous,)).fetchone()
                        if prior and prior['status']!='sent':
                            if prior['status'] in ('failed','uncertain','blocked','cancelled'):
                                db.execute("UPDATE nt_deliveries SET status='cancelled',updated_at=? WHERE id=?",(now(),row['id']))
                            continue
            last=int(self.store.metadata('nt_last_send:'+str(row['telegram_id'])) or 0)
            if last and now()-last<2:
                with self.store.connection() as db:db.execute('UPDATE nt_deliveries SET due_at=? WHERE id=?',(last+2,row['id']))
                continue
            if needs_status(row) and statuses is None:
                with self.store.connection() as db:db.execute('UPDATE nt_deliveries SET due_at=? WHERE id=?',(now()+300,row['id']))
                continue
            with self.store.connection() as db:
                changed=db.execute("UPDATE nt_deliveries SET status='sending',attempts=attempts+1,updated_at=? WHERE id=? AND status IN ('pending','retry')",(now(),row['id'])).rowcount
            if not changed:continue
            status='sent';due=now()
            try:
                message=self._message(row,statuses or {})
                if message:
                    content,markup=message
                    if isinstance(content,dict):
                        method='sendPhoto' if 'photo' in content else 'sendMessage'
                        self.bot.api(method,dict(chat_id=row['telegram_id'],reply_markup=markup,**content))
                    else:
                        self.bot.send(row['telegram_id'],*message,keep=True)
                    self.store.metadata('nt_last_send:'+str(row['telegram_id']),now())
                else:status='cancelled'
            except Exception as exc:
                code=getattr(exc,'code',0)
                if code==403:
                    status='blocked'
                    with self.store.connection() as db:db.execute('UPDATE nt_contacts SET blocked=1 WHERE telegram_id=?',(row['telegram_id'],))
                elif code==429:
                    status='retry';due=now()+max(30,getattr(exc,'retry_after',300))
                    self.store.metadata('nt_pause_until',due)
                elif 400<=code<500:status='failed'
                else:status='uncertain'
            with self.store.connection() as db:
                db.execute('UPDATE nt_deliveries SET status=?,due_at=?,updated_at=? WHERE id=?',(status,due,now(),row['id']))
            if status=='retry':break
        with self.store.connection() as db:
            db.execute("UPDATE nt_campaigns SET status='completed' WHERE status='queued' "
                       "AND NOT EXISTS(SELECT 1 FROM nt_deliveries d WHERE d.campaign_id=nt_campaigns.id AND d.status IN ('pending','retry','sending'))")
            self.backlog=bool(db.execute("SELECT id FROM nt_deliveries WHERE status IN ('pending','retry') AND due_at<=? LIMIT 1",(now(),)).fetchone())
