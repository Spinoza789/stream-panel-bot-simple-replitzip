"""Private, owner-scoped Telegram reseller and administrator screens."""
import json
import logging
import secrets
from datetime import datetime
from zoneinfo import ZoneInfo

from .reseller_ledger import now
from .service import CheckoutError
from html import escape
from .trial_message import APP_DOWNLOAD_GUIDE

log=logging.getLogger(__name__)


def pounds(pence):
    return f"{pence/100:.2f}".rstrip('0').rstrip('.')


def date(value):
    return datetime.fromtimestamp(int(value),ZoneInfo('Europe/London')).strftime('%d %b %Y %H:%M %Z')

def short_date(value):
    return datetime.fromtimestamp(int(value),ZoneInfo('Europe/London')).strftime('%d %b %Y')

def record_label(r):
    # List button: paid subscriptions show when they expire; tests keep the panel id.
    name=(r['customer_ref'] or r['username'])[:35]
    if r['kind']=='trial':return name+' · '+r['provider_id']
    return name+' · '+('expired' if r['status']=='expired' else 'expires')+' '+short_date(r['expires_at'])


def button(text,action):
    return {'text':text,'callback_data':'rs:'+action}


def keyboard(rows,back=True):
    return {'inline_keyboard':rows+([[button('Back to reseller menu','home')]] if back else [])}


class ResellerBot:
    def __init__(self,bot):
        self.bot=bot;self.r=bot.service.resellers;self.store=bot.store

    def state(self,uid,value=None,clear=False):
        key='rs_ui:'+str(uid)
        if clear:self.store.metadata(key,'');return None
        if value is not None:
            value=dict(value,expires=now()+900)
            self.store.metadata(key,self.store.seal(value));return value
        value=self.store.unseal(self.store.metadata(key))
        return value if value and value.get('expires',0)>now() else None

    def send(self,uid,text,rows=None,keep=False,parse_mode=None):
        if self.bot.service.config['mode']=='demo' and self.bot.service.config.get('demo_banner',True):text='DEMO — simulated accounts and payments only.\n\n'+text
        self.bot.send(uid,text,keyboard(rows or []),parse_mode=parse_mode,keep=keep)

    def credit_guide(self,uid=None):
        """What credits buy and what packs cost, as Telegram HTML built from the live price tables."""
        packages=[p for p in self.r.finance.packages(uid) if p['active']]
        by_month={}
        for c in self.r.web.costs():by_month.setdefault(c['months'],{})[c['connections']]=c['credits']
        devices=sorted({n for row in by_month.values() for n in row})
        table=['Months '+' '.join(f'{n} dev'.rjust(6) for n in devices)]
        for months in sorted(by_month):
            table.append(f'{months:>2} mo  '+' '.join(str(by_month[months].get(n,'–')).rjust(6) for n in devices))
        lines=['<b>💡 WHAT CREDITS BUY</b>',
               '1 credit = 1 month of TV on 1 device.',
               'More devices or months → cheaper per month.',
               '🏠 Extra devices must be in the same household.','',
               '<pre>'+'\n'.join(table)+'</pre>',
               '🎁 24-hour customer trials are free (limits apply).']
        if packages:
            width=max(len(str(p['credits'])) for p in packages)
            rows=[f"£{pounds(p['price_pence'])} → {str(p['credits']).rjust(width)} credits  (£{p['price_pence']/p['credits']/100:.2f} each)" for p in packages]
            lines+=['','<b>💰 CREDIT PACKS</b>','<pre>'+'\n'.join(rows)+'</pre>']
            year=by_month.get(12,{}).get(1)
            example=min((p for p in packages if year and p['credits']>=year),key=lambda p:p['price_pence'],default=None)  # smallest pack worth a full year
            if example:
                lines.append('<i>Example: £'+pounds(example['price_pence'])+' = '+str(example['credits'])+' credits = '
                             +str(example['credits']//year)+' full-year subscriptions + '+str(example['credits']%year)+' months spare.</i>')
        return '\n'.join(lines)

    def home(self,uid):
        self.r.require_ready()
        member=self.r.member(uid)
        if not member or member['status']=='pending':
            text=('<b>🏪 BECOME A RESELLER</b>\n\n'
                  'Sell '+self.bot.service.config['brand']+' subscriptions to your own customers and keep the margin. '
                  'No application, no waiting: <b>buy a credit pack and your reseller account is live.</b>\n\n'
                  +self.credit_guide(uid)+
                  '\n\nCreate trials and subscriptions in seconds here or on the web dashboard, and track every customer, expiry and credit.')
            rows=[[button('💳 Buy credits & start reselling','packages')],
                  [{'text':'💬 Questions? Contact support','callback_data':'menu:contact'}],
                  [{'text':'⬅️ Main menu','callback_data':'menu'}]]
        else:
            counts=self.r.ops.counts(uid)
            text=('🏪 RESELLER DASHBOARD\n\n'
                  '💳 Credits: '+str(member['available'])+' available'
                  +(' · '+str(member['reserved'])+' reserved' if member['reserved'] else '')+'\n'
                  '📺 Subscriptions: '+str(counts['active'])+' active · '+str(counts['expiring'])+' expiring in 7 days · '
                  +str(counts['trials'])+' trial'+('' if counts['trials']==1 else 's')+' running')
            if member['status']=='suspended':
                text+='\n\n⛔ Your account is suspended. You can view records, but not buy, create or extend. '+self.bot.service.config['support']
            rows=[[button('➕ Create subscription','create'),button('🎁 Create trial','trial')],
                  [button('💳 Buy credits','packages'),button('📊 My balance','balance')],
                  [button('📺 My subscriptions','list:active:0'),button('🧾 History','history:0')],
                  [button('🌐 Open web dashboard','web')],
                  [button('💡 What credits buy','guide'),button('📲 Setup guide','apps')],
                  [button('❓ Help','help'),{'text':'🚩 Report an issue','callback_data':'tk:issue'}],
                  [{'text':'🔔 Notifications','callback_data':'nt:settings'}]]
            if uid==self.bot.service.config.get('support_admin_id'):rows.append([button('🛠 Administration','admin')])
            rows.append([{'text':'⬅️ Main menu','callback_data':'menu'}])
        self.bot.send(uid,text,keyboard(rows,False),parse_mode='HTML' if not member or member['status']=='pending' else None)

    def announce_status(self,target,status):
        """Tell a reseller their account was approved or suspended. Delivery problems never block the admin action."""
        if status=='active':
            text=('🎉 You are approved as a '+self.bot.service.config['brand']+' reseller!\n\n'
                  'Buy credits, then create trials and subscriptions for your customers from your dashboard.')
        else:
            text='⛔ Your reseller account has been suspended. '+self.bot.service.config['support']
        try:self.bot.send(target,text,keyboard([[button('Open reseller dashboard','home')]],False),keep=True)
        except Exception as exc:
            if getattr(exc,'code',None)!=403:raise

    def _confirmation(self,uid,state):
        preview=self.r.ops.preview(uid,state['kind'],state.get('months',0),state.get('connections',1),
                                   state.get('adult',False),state.get('customer_ref',''),state.get('target'))
        state=self.state(uid,dict(state,preview=preview))
        text=('Confirm '+('24-hour trial' if preview['kind']=='trial' else preview['kind']+' subscription')+
              '\nDuration: '+('24 hours' if preview['kind']=='trial' else str(preview['months'])+(' month' if preview['months']==1 else ' months'))+
              '\nDevices: '+str(preview['connections'])+('' if preview['kind']=='trial' else '\nContent: '+('With adult' if preview['adult'] else 'No adult'))+
              '\nCustomer: '+(preview['customer_ref'] or 'Not provided')+
              '\nCredit cost: '+str(preview['cost'])+'\nAvailable: '+str(preview['available'])+
              '\nRemaining after purchase: '+str(preview['remaining']))
        if preview['provider_preview']:
            text+='\nCurrent provider-confirmed expiry: '+date(preview['provider_preview']['previous_expiry'])+'\nThe provider-confirmed new expiry is returned after completion.'
        text+='\n\nConfirmation reserves credits. A permanent deduction happens only after the provider confirms success.'
        rows=[[button('Confirm','confirm:'+state['nonce'])]] if preview['remaining']>=0 else [[button('Insufficient credits — Buy Credits','packages')]]
        self.send(uid,text,rows)

    def install_url(self):
        config=self.bot.service.config
        return config['public_url']+config.get('base_path','')+'/install'

    def apps_text(self):
        return ('<b>📲 CUSTOMER SETUP GUIDE</b>\nSend customers this page together with their login:\n'+escape(self.install_url())+
                '\n\nOr forward the codes below.\n\n'+APP_DOWNLOAD_GUIDE)

    def onboard_if_due(self,uid):
        """Three-step walkthrough, once, after the first credit pack activates the account."""
        member=self.r.finance.member(uid)
        if not member:return
        key='rs_onboard:'+member['id']
        if self.store.metadata(key)!='due':return
        text=('<b>🎉 You are a reseller. Here is how it works:</b>\n\n'
              '1️⃣ <b>Create a free 24-hour test</b> for a customer. It costs nothing and the login appears here.\n'
              '2️⃣ <b>Send them the login and the setup guide</b> (Fire Stick, Apple, Android).\n'
              '3️⃣ <b>When they like it, create a subscription.</b> 1 credit = 1 month on 1 device.\n\n'
              'The web panel does all of this with a few clicks and keeps your customer list, expiry dates and credit history in one place.')
        self.send(uid,text,[[button('🧪 Create your first test','trial')],[button('🌐 Open the web panel','web')],
                            [button('📲 Customer setup guide','apps')]],keep=True,parse_mode='HTML')  # send() appends the dashboard button
        self.store.metadata(key,'sent')

    def _progress(self,state):
        """One-line summary of the choices so far, shown above every wizard step."""
        kind={'create':'New subscription','trial':'New 24-hour test','extend':'Extend subscription'}.get(state.get('kind'),'New request')
        parts=[kind]
        if state.get('months'):parts.append(('1 month' if state['months']==1 else str(state['months'])+' months'))
        if state.get('connections') and state.get('kind')!='trial':parts.append(str(state['connections'])+' device'+('s' if state['connections']>1 else ''))
        if 'adult' in state and state.get('kind')=='create':parts.append('with adult' if state['adult'] else 'no adult')
        return ' · '.join(parts)

    def _durations(self,uid):
        state=self.state(uid) or {}
        self.send(uid,self._progress(state)+'\n\nStep 1 of 4 · How long should the subscription run?',
                  [[button('1 month' if months==1 else str(months)+' months','duration:'+str(months))] for months in (1,3,6,9,12)])

    def _content(self,uid):
        state=self.state(uid) or {}
        self.send(uid,self._progress(state)+'\n\nStep 3 of 4 · Content:',[[button('With adult','adult:1'),button('No adult','adult:0')]])

    def _reference(self,uid,state):
        state['input']='reference';self.state(uid,state)
        step='Step 2 of 2' if state.get('kind')=='trial' else 'Step 4 of 4'
        self.send(uid,self._progress(state)+'\n\n'+step+' · Type the customer\'s name or a note (up to 100 characters), or skip it.',[[button('Skip','skip')]])

    def _details(self,uid,sid):
        record,warning,extensions=self.r.ops.refresh(uid,sid)
        member=self.r.finance.member(uid)
        e=escape
        text=('<u>24 Hour Trial</u>' if record['kind']=='trial' else '<u>Membership</u>')+'\n\n'+e(
              'Customer: '+(record['customer_ref'] or 'Not provided')+'\nSubscription ID: '+record['provider_id']+
              '\nDevices: '+str(record['connections'])+('' if record['kind']=='trial' else '\nContent: '+('With adult' if record['adult'] else 'No adult'))+
              '\nStatus: '+record['status']+'\nRecorded start: '+date(record['starts_at'])+
              '\nProvider-confirmed expiry: '+date(record['expires_at'])+
              '\nLast confirmed: '+date(record['confirmed_at'])+
              '\nAvailable credits: '+str(member['available']))+(
              '\n\n<b>Username: '+e(record['credentials']['username'])+'</b>\n<b>Password: '+e(record['credentials']['password'])+'</b>')
        if record['credentials'].get('server_url'):text+='\nServer: '+e(record['credentials']['server_url'])
        if warning:text+='\n\n'+e(warning)
        text+='\n\n'+APP_DOWNLOAD_GUIDE
        if extensions:
            text+=e('\n\nRecent extensions:\n'+'\n'.join(date(x['created_at'])+' · '+str(x['months'])+' months · '+str(x['credits'])+' credits' for x in extensions[:5]))
            text+='\nAll extension dates, durations and charges are in Transaction History.'
        rows=[]
        if not warning and member['status']=='active' and record['status'] in ('active','expired'):
            rows.append([button('Convert trial / Extend Subscription' if record['kind']=='trial' else 'Extend Subscription','extend:'+sid)])
        if self.r.ops.deletable(record):
            rows.append([button('🗑 Delete from my list','delete:'+sid)])
        rows.append([button('Refresh details','detail:'+sid),button('My Subscriptions','filters')])
        self.send(uid,text,rows,keep=True,parse_mode='HTML')  # customer login details stay in the chat

    def _operation(self,uid,oid):
        op=self.r.ops.operation(uid,oid)
        if op['status']=='succeeded':return self._details(uid,op['result_id'])
        member=self.r.finance.member(uid)
        self.send(uid,'Request: '+oid+'\nStatus: '+op['status']+'\nCredit cost: '+str(op['credit_cost'])+
                  '\nReserved credits: '+str(member['reserved'])+'\nAvailable: '+str(member['available'])+
                  ('\n'+op['error'] if op['error'] else '\nYour request is queued. Details will be sent here after confirmation.'),
                  [[button('Check request','op:'+oid)]])

    def _history(self,uid,page,viewer=None):
        viewer=uid if viewer is None else viewer
        if viewer!=uid:self.r.finance.admin(viewer)
        rows=self.r.finance.history(uid,page)
        text='Transaction History\n\n'+('\n\n'.join(date(r['created_at'])+' · '+f"{r['movement']:+d}"+' credits\n'+r['reason'][:120]+'\nReference: '+r['reference'] for r in rows[:10]) or 'No credit transactions yet.')
        navigation=[]
        prefix='history:' if viewer==uid else 'adminhistory:'+str(uid)+':'
        if page:navigation.append(button('Previous',prefix+str(page-1)))
        if len(rows)>10:navigation.append(button('Next',prefix+str(page+1)))
        self.send(viewer,text,[navigation] if navigation else [])

    def _records(self,uid,filter_name,page):
        warning=self.r.ops.refresh_listing(uid)
        search=self.store.unseal(self.store.metadata('rs_search:'+str(uid))) or ''
        rows=self.r.ops.records(uid,filter_name,page,search)
        text='My Subscriptions — '+filter_name+('\nSearch: '+search if search else '')+'\n\n'
        if warning:text+=warning+'\n\n'
        text+='\n'.join(('TRIAL' if r['kind']=='trial' else 'PAID')+' · '+(r['customer_ref'] or r['username'])+' · '+r['status']+' · '+date(r['expires_at']) for r in rows[:10]) or 'No matching records.'
        actions=[[button(record_label(r),'detail:'+r['id'])] for r in rows[:10]]
        nav=[]
        if page:nav.append(button('Previous','list:'+filter_name+':'+str(page-1)))
        if len(rows)>10:nav.append(button('Next','list:'+filter_name+':'+str(page+1)))
        if nav:actions.append(nav)
        actions.append([button('Search','search'),button('Clear search','clearsearch')])
        actions.append([button('Change filter','filters')])
        if filter_name in ('expired','trials','all'):
            expired=self.r.ops.counts(uid)['expired']
            if expired:actions.append([button('🗑 Delete all expired ('+str(expired)+')','deleteexpired')])
        self.send(uid,text,actions)

    def callback(self,uid,action,sender):
        if not action.startswith('rs:'):return False
        try:
            self.r.require_ready()
            parts=action.split(':');name=parts[1]
            if name in ('home','apply'):
                self.state(uid,clear=True);self.home(uid)
            elif name=='guide':
                self.send(uid,self.credit_guide(uid),[[button('💳 Buy credits','packages')]],parse_mode='HTML')
            elif name=='weblogin':
                member=self.r.web.approve_login(parts[2],uid)
                self.bot.send(uid,'✅ Logged in as @'+(member.get('username') or 'you')+'. Go back to your browser; the panel opens by itself.' if member.get('username') else '✅ Logged in. Go back to your browser; the panel opens by itself.',keyboard([],False),keep=True)
            elif name=='weblogindeny':
                self.bot.send(uid,'Nothing was done. If you did not try to log in, no one got in: the request only completes when you confirm.',keyboard([],False),keep=True)
            elif name=='web':
                if not self.store.limit('rs_web_link:'+str(uid),5,600):raise CheckoutError('Please wait a few minutes before requesting another sign-in link.')
                url=self.r.web.login_url(self.r.web.issue_code(uid))
                portal=self.bot.service.config['public_url']+self.bot.service.config.get('base_path','')+'/'
                self.bot.send(uid,'🌐 Your web dashboard sign-in link (valid for 10 minutes, one use):\n'+url+
                              '\n\nBookmark the dashboard: '+portal+
                              '\nOnce signed in, open Account to add a recovery email and password so you can sign in there without Telegram.',
                              keyboard([],False),keep=True)
            elif name=='extendnow':
                # From an expiry reminder: straight to the confirmation for the chosen length (credits still need a Confirm tap).
                self.r.finance.member(uid,active=True)
                sid,months=parts[2],int(parts[3])
                if months not in (1,3,6,9,12):raise CheckoutError('Invalid duration.')
                record,warning,_=self.r.ops.refresh(uid,sid)
                if warning:raise CheckoutError(warning)
                state={'kind':'extend','nonce':secrets.token_hex(12),'target':record['id'],'connections':record['connections'],
                       'adult':bool(record['adult']),'months':months,'customer_ref':record['customer_ref']}
                self.state(uid,state);self._confirmation(uid,state)
            elif name=='apps':
                self.send(uid,self.apps_text(),[[button('⬅️ Reseller dashboard','home')]],keep=True,parse_mode='HTML')
            elif name=='balance':
                member=self.r.finance.member(uid)
                if not member:raise CheckoutError('Request reseller approval first.')
                self.send(uid,'My Balance\n\nTotal credits: '+str(member['balance'])+'\nReserved: '+str(member['reserved'])+'\nAvailable: '+str(member['available']),[[button('Requests / reserved credits','requests:0')]])
            elif name=='packages':
                self.state(uid,clear=True)
                member=self.r.member(uid)
                if not member:self.r.finance.register(uid,sender.get('username',''));member=self.r.member(uid)
                if member['status']=='suspended':raise CheckoutError('Your reseller account is suspended and cannot buy credits.')
                packages=self.r.finance.packages(uid)
                self.send(uid,('💳 BUY CREDITS\n\nPick a pack. Pay in crypto on the next screen; credits land in your account as soon as the payment is verified'
                               +(' and your reseller account goes live.' if member['status']=='pending' else '.')),
                          [[button(f"£{pounds(p['price_pence'])} → {p['credits']} credits",'package:'+p['id'])] for p in packages if p['active']]
                          +[[button('💡 What credits buy','guide')]])
            elif name=='package':
                if (self.r.member(uid) or {}).get('status','suspended')=='suspended':raise CheckoutError('Your reseller account is suspended and cannot buy credits.')
                self.send(uid,'Choose the crypto and network:',[[button(a['symbol']+' · '+a['network'],'buy:'+parts[2]+':'+aid)] for aid,a in self.bot.service.config['assets'].items() if a.get('enabled',True)])
            elif name=='buy':
                self.state(uid,clear=True)
                order=self.r.finance.quote_purchase(uid,parts[2],parts[3],secrets.token_hex(12))
                self.bot.checkout.show_order(uid,order)
            elif name in ('create','trial','extend'):
                self.r.finance.member(uid,active=True)
                self.bot.checkout.clear_session(uid)
                state={'kind':name,'nonce':secrets.token_hex(12)}
                if name=='extend':
                    record,warning,_=self.r.ops.refresh(uid,parts[2])
                    if warning:raise CheckoutError(warning)
                    state.update(target=record['id'],connections=record['connections'],adult=bool(record['adult']))
                self.state(uid,state)
                if name=='trial':state['adult']=False;self._reference(uid,state)  # tests never ask about content
                else:self._durations(uid)
            elif name in ('duration','connections','adult','skip'):
                state=self.state(uid)
                if not state:raise CheckoutError('This form expired. Start again from the reseller menu.')
                if name=='duration':
                    state['months']=int(parts[2]);self.state(uid,state)
                    if state['kind']=='extend':self._confirmation(uid,state)
                    else:self.send(uid,self._progress(state)+'\n\nStep 2 of 4 · How many devices will watch at the same time?\n🏠 All devices must be in the same household.',[[button(str(n)+' device'+('s' if n>1 else ''),'connections:'+str(n)) for n in (1,2,3)]])
                elif name=='connections':
                    state['connections']=int(parts[2]);self.state(uid,state);self._content(uid)
                elif name=='adult':
                    if parts[2] not in ('0','1'):raise CheckoutError('Invalid content option.')
                    state['adult']=parts[2]=='1';self._reference(uid,state)
                else:
                    state['customer_ref']='';state.pop('input',None);self._confirmation(uid,state)
            elif name=='confirm':
                nonce=parts[2]
                receipt=self.store.metadata('rs_confirm:'+str(uid)+':'+nonce)
                if receipt:self._operation(uid,receipt);return True
                state=self.state(uid)
                if not state or state.get('nonce')!=nonce or not state.get('preview'):
                    raise CheckoutError('This confirmation expired. Review a new request.')
                op=self.r.ops.reserve(uid,nonce,state['preview'])
                self.store.metadata('rs_confirm:'+str(uid)+':'+nonce,op['id'])
                self.state(uid,clear=True);self._operation(uid,op['id'])
            elif name=='op':self._operation(uid,parts[2])
            elif name=='requests':
                page=int(parts[2]);rows=self.r.ops.requests(uid,page)
                text='Your requests\n\n'+('\n\n'.join(r['id']+'\n'+r['operation_type']+' · '+r['status']+' · '+str(r['credit_cost'])+' credits · '+r['reservation'] for r in rows[:10]) or 'No requests yet.')
                actions=[[button(r['operation_type']+' · '+r['status']+' · '+r['id'][:8],'op:'+r['id'])] for r in rows[:10]]
                nav=[]
                if page:nav.append(button('Previous','requests:'+str(page-1)))
                if len(rows)>10:nav.append(button('Next','requests:'+str(page+1)))
                if nav:actions.append(nav)
                self.send(uid,text,actions)
            elif name=='detail':self._details(uid,parts[2])
            elif name=='delete':
                record=self.r.ops.owned(uid,parts[2])
                if not self.r.ops.deletable(record):raise CheckoutError('Only expired subscriptions and tests can be deleted.')
                self.send(uid,'Delete '+('this test' if record['kind']=='trial' else 'this subscription')+' for '+(record['customer_ref'] or record['provider_id'])+
                          ' from your list?\n\nIt is already expired. Deleting only removes it from My Subscriptions; your credit history and reports keep it.',
                          [[button('Yes, delete it','deleteyes:'+parts[2]),button('Keep it','detail:'+parts[2])]])
            elif name=='deleteyes':
                record=self.r.ops.delete(uid,parts[2])
                self.bot.send(uid,'🗑 Deleted '+(record['customer_ref'] or record['provider_id'])+' from your list.',keyboard([],False),keep=True)
                self._records(uid,'all',0)
            elif name=='deleteexpired':
                expired=self.r.ops.counts(uid)['expired']
                if not expired:raise CheckoutError('There is nothing expired to delete.')
                self.send(uid,'Delete all '+str(expired)+' expired subscriptions and tests from your list?\n\nThis only tidies My Subscriptions; credit history and reports are not affected.',
                          [[button('Yes, delete '+str(expired),'deleteexpiredyes'),button('Keep them','filters')]])
            elif name=='deleteexpiredyes':
                removed=self.r.ops.delete_expired(uid)
                self.bot.send(uid,'🗑 Deleted '+str(removed)+' expired record'+('' if removed==1 else 's')+' from your list.',keyboard([],False),keep=True)
                self._records(uid,'all',0)
            elif name=='history':self._history(uid,int(parts[2]))
            elif name=='adminhistory':
                self.r.finance.admin(uid);self._history(int(parts[2]),int(parts[3]),uid)
            elif name=='filters':
                self.send(uid,'Choose a filter:',[[button(label,'list:'+value+':0')] for label,value in
                          (('Active subscriptions','active'),('Expiring within 7 days','expiring'),('Expired subscriptions','expired'),('Trials','trials'),('All records','all'))]+[[button('Search','search')]])
            elif name=='list':self._records(uid,parts[2],int(parts[3]))
            elif name=='search':
                self.r.finance.member(uid)
                self.state(uid,{'input':'search'})
                self.send(uid,'Send a customer reference, username or subscription ID to search your own records.')
            elif name=='clearsearch':
                self.store.metadata('rs_search:'+str(uid),'');self._records(uid,'all',0)
            elif name=='help':
                self.send(uid,'Reseller help\n\nAnyone can become a reseller by buying a credit pack. Pay with the crypto checkout and submit the TXID; credits are added once the payment is verified. “I’ve paid” never adds credits by itself.\n\nConfirmed subscription requests reserve credits. Uncertain provider results remain reserved for support review; do not create another request for the same customer.\n\nTrial limits are separate from retail trials. Expiry times are shown in Europe/London.\n\nContact: '+self.bot.service.config['support'])
            elif name=='admin':
                self.r.finance.admin(uid)
                self.send(uid,self.admin_help(),[[button('Reseller accounts','adminlist:accounts:0')],[button('Credit purchases','adminlist:purchases:0')],[button('Pending / failed operations','adminlist:operations:0')],[button('Configuration','config')],[button('Audit log','adminlist:audit:0')]])
            elif name=='adminlist':
                rows=self.r.finance.admin_list(uid,parts[2],int(parts[3]))
                text=parts[2].title()+'\n\n'+'\n\n'.join(' · '.join(str(v)[:120] for v in r.values()) for r in rows[:10])
                buttons=[]
                if parts[2]=='accounts':
                    buttons=[[button('Approve '+str(r['telegram_id']),'approve:'+str(r['telegram_id']))] for r in rows[:10] if r['status']=='pending']
                if parts[2]=='operations':
                    buttons=[[button('Reconcile '+r['id'][:10],'reconcile:'+r['id'])] for r in rows[:10] if r['status']=='uncertain']
                page=int(parts[3]);nav=[]
                if page:nav.append(button('Previous','adminlist:'+parts[2]+':'+str(page-1)))
                if len(rows)>10:nav.append(button('Next','adminlist:'+parts[2]+':'+str(page+1)))
                if nav:buttons.append(nav)
                buttons.append([button('Administration','admin')]);self.send(uid,text,buttons)
            elif name=='approve':
                self.r.finance.account_status(uid,int(parts[2]),'active','Approved from reseller administration')
                self.send(uid,'Reseller approved.')
                self.announce_status(int(parts[2]),'active')
            elif name=='reconcile':
                self.r.ops.reconcile(uid,parts[2]);self.send(uid,'Provider result reconciled. Credits charged once; details are available to the reseller.')
            elif name=='config':
                config=self.r.finance.configuration(uid)
                text='Credit packages (ID / pence / credits / active)\n'+'\n'.join(f"{p['id']} / {p['price_pence']} / {p['credits']} / {p['active']}" for p in config['packages'])
                text+='\n\nCosts (months / connections / credits)\n'+'\n'.join(f"{p['months']} / {p['connections']} / {p['credits']}" for p in config['costs'])
                text+='\n\nTrial settings: '+json.dumps(config['settings'])+'\n\n'+self.admin_help()
                self.send(uid,text)
            else:raise CheckoutError('Unknown reseller option.')
        except CheckoutError as exc:self.send(uid,str(exc))
        except (ValueError,KeyError,IndexError,TypeError):self.send(uid,'This reseller option is invalid or expired. Start again.')
        return True

    @staticmethod
    def admin_help():
        return ('Administration\n\nAll changes are audited. Credit adjustments and payment confirmations require a reason.\n'
                '/rsapprove TELEGRAM_ID reason\n/rssuspend TELEGRAM_ID reason\n'
                '/rsbalance TELEGRAM_ID\n/rshistory TELEGRAM_ID [page]\n'
                '/rscredits TELEGRAM_ID signed_credits reason\n'
                '/rspayment ORDER_ID network:TXID_or_bank:reference reason\n'
                '/rspackage PACKAGE_ID PRICE_PENCE CREDITS ACTIVE_0_OR_1 reason\n'
                '/rscost MONTHS CONNECTIONS CREDITS reason\n/rstrials DAILY_LIMIT ACTIVE_LIMIT reason\n'
                '/rsreconcile OPERATION_ID [PROVIDER_ID]\n\n'
                'Suspension blocks new spending and trial requests. Already-submitted operations remain subject to safe reconciliation.')

    def message(self,message,command,argument):
        uid=message['from']['id']
        member=self.r.member(uid)
        try:
            if command=='/reseller':
                self.home(uid);return True
            if command=='/start' and argument.startswith('login_'):
                code=argument[6:].strip()
                self.r.web.login_request(code)
                self.bot.send(uid,'🌐 Log in to the reseller web panel?\n\nA browser just tapped "Log in with Telegram". Confirm only if that was you.',
                              keyboard([[button('✅ Yes, log me in','weblogin:'+code)],[button('❌ No, that was not me','weblogindeny')]],False),keep=True)
                return True
            if command.startswith('/rs'):
                self.r.require_ready();self.r.finance.admin(uid)
                if command in ('/rsapprove','/rssuspend'):
                    target,reason=argument.split(maxsplit=1)
                    status='active' if command=='/rsapprove' else 'suspended'
                    self.r.finance.account_status(uid,int(target),status,reason)
                    self.announce_status(int(target),status)
                elif command=='/rscredits':
                    target,amount,reason=argument.split(maxsplit=2)
                    self.r.finance.adjust(uid,int(target),int(amount),reason,str(message['message_id']))
                elif command=='/rspayment':
                    oid,reference,reason=argument.split(maxsplit=2)
                    self.r.finance.grant(oid,actor=uid,reference=reference,reason=reason)
                elif command=='/rspackage':
                    pid,pence,credits,active,reason=argument.split(maxsplit=4)
                    self.r.finance.configure(uid,'package',(pid,int(pence),int(credits),int(active)),reason)
                elif command=='/rscost':
                    months,connections,cost,reason=argument.split(maxsplit=3)
                    self.r.finance.configure(uid,'cost',(int(months),int(connections),int(cost)),reason)
                elif command=='/rstrials':
                    daily,active,reason=argument.split(maxsplit=2)
                    self.r.finance.configure(uid,'trials',(int(daily),int(active)),reason)
                elif command=='/rsreconcile':
                    values=argument.split()
                    self.r.ops.reconcile(uid,values[0],values[1] if len(values)>1 else None)
                elif command=='/rsbalance':
                    target=self.r.finance.member(int(argument))
                    if not target:raise CheckoutError('Reseller not found.')
                    self.send(uid,'Balance: '+str(target['balance'])+'\nReserved: '+str(target['reserved'])+'\nAvailable: '+str(target['available']));return True
                elif command=='/rshistory':
                    values=argument.split();self._history(int(values[0]),int(values[1]) if len(values)>1 else 0,uid)
                    return True
                else:raise CheckoutError(self.admin_help())
                self.send(uid,'Administrator action completed and audited.');return True
            if member and member['status']=='suspended' and command in ('/trial','/retrytrial','/txid'):
                raise CheckoutError('Your reseller account is suspended. Contact support for help.')
            state=self.state(uid)
            if command.startswith('/') or not state or not state.get('input'):return False
            text=message.get('text','').strip()
            if len(text)>100:raise CheckoutError('Use at most 100 characters.')
            if state['input']=='search':
                self.store.metadata('rs_search:'+str(uid),self.store.seal(text));self.state(uid,clear=True)
                self._records(uid,'all',0)
            else:
                state['customer_ref']=text;state.pop('input',None);self._confirmation(uid,state)
            return True
        except CheckoutError as exc:self.send(uid,str(exc));return True
        except (ValueError,KeyError,IndexError,TypeError):self.send(uid,'Invalid input. Use /reseller and open Administration for command formats.');return True

    def notify(self):
        if not self.r.ready:return
        with self.store.connection() as db:
            rows=db.execute("SELECT o.id,o.status,r.telegram_id FROM rs_operations o JOIN rs_resellers r ON r.id=o.reseller_id "
                            "WHERE o.status IN ('succeeded','failed','uncertain') "
                            "AND NOT EXISTS(SELECT 1 FROM metadata WHERE key='rs_notice:'||o.id||':'||o.status) "
                            "AND NOT EXISTS(SELECT 1 FROM metadata WHERE key='rs_notice:'||o.id||':'||o.status||':retry' AND CAST(value AS INTEGER)>?) "
                            "ORDER BY o.updated_at,o.id LIMIT 5",(now(),)).fetchall()
        sent=0
        for row in rows:
            key='rs_notice:'+row['id']+':'+row['status']
            if self.store.metadata(key) or int(self.store.metadata(key+':retry') or 0)>now():continue
            try:
                self._operation(row['telegram_id'],row['id'])
                self.store.metadata(key,'1')
            except Exception as exc:
                if getattr(exc,'code',None)==403:self.store.metadata(key,'blocked')
                else:
                    self.store.metadata(key+':retry',now()+300)
                    log.warning('Reseller delivery deferred (%s).',type(exc).__name__)
            sent+=1
            if sent>=5:break
