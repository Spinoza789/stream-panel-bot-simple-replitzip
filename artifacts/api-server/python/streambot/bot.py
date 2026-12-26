"""Private membership, support, and custom blockchain-payment assistant."""
import logging
import re
import threading
import time
import requests
from .service import CheckoutError
from .store import digest
from .dispatch import ChatDispatcher
from .trial_message import trial_ready_text, membership_ready_text, watch_menu_text, watch_text, WATCH_DEVICES

log=logging.getLogger(__name__)


class TelegramError(RuntimeError):
    def __init__(self,code=0,method='',retry_after=300,description=''):
        super().__init__('Telegram request failed')
        self.code=code if type(code) is int else 0
        self.method=method
        self.retry_after=retry_after if type(retry_after) is int and 1<=retry_after<=3600 else 300
        self.description=description if isinstance(description,str) else ''


class TelegramBot:
    def __init__(self,service,api=None):
        self.service=service;self.store=service.store
        self.http=requests.Session();self.api=api or self.call
        from .menu import Menus
        self.menus=Menus(self)
        from .ticket_bot import TicketBot
        self.tickets=TicketBot(self)
        from .support import SupportRelay
        self.support=SupportRelay(self)
        from .telegram_payments import TelegramCheckout
        self.checkout=TelegramCheckout(self)
        from .reseller_bot import ResellerBot
        self.reseller=ResellerBot(self)
        from .notification_bot import NotificationBot
        self.notifications=NotificationBot(self)
        from .trial_recovery import TrialRecovery
        self.trial_recovery=TrialRecovery(self)
        from .payment_approval import PaymentApproval
        self.payment_approval=PaymentApproval(self)
        # (chat_id, message_id) of the menu message a callback may edit in place; set per callback only,
        # and per thread: chats are handled on several threads at once.
        self._local=threading.local()
        self._usernames={}  # Telegram ID -> last @username written, so each customer costs one write, not one per message

    def remember(self,sender):
        """Keep the sender's @username for the owner's dashboard. Numeric IDs stay the identity."""
        from .admin_subscriptions import remember_username
        remember_username(self.store,self._usernames,sender)

    USERNAME_BACKFILL_EVERY=30   # seconds between rounds
    USERNAME_BACKFILL_BATCH=20   # customers asked about per round
    USERNAME_RECHECK=7*86400     # ask again after this long when Telegram had no username to give

    def backfill_usernames(self):
        """Look up @usernames for customers who have not messaged since usernames started being recorded.

        Telegram answers getChat for anyone who has started the bot. A few customers are checked per
        round so the dashboard fills in within minutes of a deploy without bursting the API. Failures
        are recorded and never interrupt the polling loop.
        """
        now=int(time.time())
        if now<getattr(self,'_username_backfill_at',0):return 0
        self._username_backfill_at=now+self.USERNAME_BACKFILL_EVERY
        found=0
        try:
            with self.store.connection() as db:
                ids={int(r[0]) for r in db.execute('SELECT telegram_id FROM orders WHERE telegram_id IS NOT NULL').fetchall()}
                ids|={int(r[0]) for r in db.execute('SELECT telegram_id FROM account_links').fetchall()}
                known={r[0] for r in db.execute('SELECT key FROM metadata WHERE key LIKE ?',('tg_username:%',)).fetchall()}
                checked={r[0]:r[1] for r in db.execute('SELECT key,value FROM metadata WHERE key LIKE ?',('tg_username_checked:%',)).fetchall()}
            due=[uid for uid in sorted(ids) if 'tg_username:'+str(uid) not in known
                 and int(checked.get('tg_username_checked:'+str(uid)) or 0)+self.USERNAME_RECHECK<=now]
            for uid in due[:self.USERNAME_BACKFILL_BATCH]:
                try:chat=self.api('getChat',{'chat_id':uid})
                except TelegramError as exc:
                    if exc.code==429:break       # rate limited: try again next round
                    chat=None                    # never started the bot, blocked it, or deleted their account
                self.store.metadata('tg_username_checked:'+str(uid),now)
                if isinstance(chat,dict) and isinstance(chat.get('username'),str):
                    self.remember({'id':uid,'username':chat['username']})
                    found+=1 if self._usernames.get(uid)==chat['username'] else 0
        except Exception as exc:
            log.warning('Username lookup skipped (%s).',type(exc).__name__)
        return found

    @property
    def editing(self):return getattr(self._local,'editing',None)

    @editing.setter
    def editing(self,value):self._local.editing=value

    HANDLER_THREADS=6

    @staticmethod
    def chat_key(update):
        """Updates from one chat run in order; different chats run side by side."""
        query=update.get('callback_query') or {}
        sender=query.get('from') or (update.get('message') or {}).get('chat') or {}
        return sender.get('id') if isinstance(sender.get('id'),int) else 'update:'+str(update.get('update_id'))

    def handler_failed(self,exc):
        """A failing tap is logged (never its text) and skipped, so it cannot hold up the chat or the loop."""
        if isinstance(exc,TelegramError):
            if exc.code==403:return
            log.warning('Telegram handler failed (stage=handle_update, %s, Telegram API code %s); update skipped.',exc.method or 'request',exc.code)
            return
        log.warning('Telegram handler failed (stage=handle_update, error=%s); update skipped.',type(exc).__name__)

    def call(self,method,payload):
        # What goes out is in the owner's own wording where they have set any. Should Telegram refuse a reworded
        # message as badly formed, it is sent as the code wrote it: wording must never stop a login being delivered.
        wording=getattr(self.service,'wording',None)
        own=wording.rewrite(payload) if wording else payload
        try:
            return self.post(method,own)
        except TelegramError as exc:
            if own==payload or exc.code!=400 or 'parse' not in exc.description.lower(): raise
            return self.post(method,payload)

    def post(self,method,payload):
        # Do not log URLs: Telegram's bot token is part of the URL.
        try:
            response=self.http.post('https://api.telegram.org/bot'+self.service.config['bot_token']+'/'+method,json=payload,timeout=35)
            result=response.json()
            if not response.ok or not result.get('ok'):
                raise TelegramError(result.get('error_code',response.status_code),method,(result.get('parameters') or {}).get('retry_after',300),result.get('description',''))
            return result['result']
        except (requests.RequestException,ValueError): raise TelegramError(method=method) from None

    def nav_key(self,chat_id):return 'tg_nav:'+digest(chat_id)

    def send(self,chat_id,text,reply_markup=None,*,parse_mode=None,keep=False):
        """Send a message. Navigation screens replace the menu the user tapped;
        keep=True is for content the user must retain (invoices, logins, prompts)."""
        payload={'chat_id':chat_id,'text':text,'link_preview_options':{'is_disabled':True}}
        if reply_markup: payload['reply_markup']=reply_markup
        if parse_mode: payload['parse_mode']=parse_mode
        if not keep and self.editing and self.editing[0]==chat_id:
            edited=self.edit(self.editing[1],payload)
            if edited is not None: return edited
        result=self.api('sendMessage',payload)
        if not keep and isinstance(result,dict) and type(result.get('message_id')) is int:
            self.store.metadata(self.nav_key(chat_id),result['message_id'])
        return result

    def edit(self,message_id,payload):
        """Edit the tapped menu message. Returns None when Telegram refuses, so the caller sends a fresh message."""
        self.editing=None  # one edit per callback; further sends in this handler are new messages
        if 'force_reply' in (payload.get('reply_markup') or {}): return None
        try:
            result=self.api('editMessageText',dict(payload,message_id=message_id))
        except TelegramError as exc:
            if exc.code!=400: raise
            if 'not modified' in exc.description: return {'message_id':message_id}
            return None  # too old, deleted or not editable: fall back to a new message
        return result if isinstance(result,dict) else {'message_id':message_id}

    def answer_callback(self,payload):
        try:
            self.api('answerCallbackQuery',payload)
        except TelegramError as exc:
            # Telegram expires callback acknowledgements quickly. An old click
            # must not block this update and every newer message in the queue.
            if exc.code!=400: raise

    def is_admin(self,uid):
        return uid is not None and uid==self.service.config.get('support_admin_id')

    def trial_used(self,uid):
        """True once this customer's one free trial has been delivered; the menu then points at a subscription instead."""
        if not uid or not hasattr(self.service,'trial_status'):return False
        trial=self.service.trial_status(uid)
        return bool(trial and trial['status']=='fulfilled')

    def announce_trial_grant(self,uid):
        """Tell the customer the owner has allowed another free trial, with the button that starts it."""
        self.send(uid,'🎁 Good news: you have been given another free 24-hour trial.\nTap the button below whenever you are ready to start it.',
                  {'inline_keyboard':[[{'text':'🎁 Start another free trial','callback_data':'menu:newtrial'}],
                                      [{'text':'Main menu','callback_data':'menu'}]]})

    def trial_upgradable(self,uid):
        if not uid or not hasattr(self.service,'trial_upgrade_target'):return False
        return self.service.trial_upgrade_target(uid) is not None

    def menu(self,uid=None):
        """(text, keyboard) for the main menu, built around this user's current state."""
        return self.menus.build(uid)

    def menu_keyboard(self,uid=None):return self.menus.build(uid)[1]

    @staticmethod
    def gbp(value):
        return '£'+format(float(value),'.2f').rstrip('0').rstrip('.')

    def menu_text(self,uid=None):return self.menus.build(uid)[0]

    def account_screen(self,uid):return self.menus.account(uid)

    def login_screen(self,uid):
        """The customer's current login again: their membership if they have one, otherwise their trial."""
        state=self.menus.state(uid)
        subs=state.get('subs') or []
        if len(subs)>1:
            # Every login, each in its own box; the setup guide is the same for all, so it is shown once.
            texts=[membership_ready_text(sub['order']['plan'],sub['order']['credentials']) for sub in subs]
            boxes=[text.split('</blockquote>')[0]+'</blockquote>' for text in texts]
            return '\n'.join(boxes)+texts[0].split('</blockquote>',1)[1]
        if subs:
            order=subs[0]['order']
            return membership_ready_text(order['plan'],order['credentials'])
        trial=state.get('trial')
        if trial and trial['status']=='fulfilled' and trial.get('credentials'):
            return trial_ready_text(trial['credentials'])
        raise CheckoutError('You do not have a login yet. Start a free trial or choose a plan.')

    def watch_screen(self,device=None):
        text=watch_text(device) if device else None
        if text:
            return text,{'inline_keyboard':[[{'text':'🔑 Show my login','callback_data':'menu:login'}],
                                            [{'text':'⬅️ Other devices','callback_data':'menu:watch'},{'text':'🛟 Support','callback_data':'menu:contact'}],
                                            [{'text':'🏠 Main menu','callback_data':'menu'}]]}
        rows=[[{'text':label,'callback_data':'menu:watch:'+key}] for key,label in WATCH_DEVICES]
        rows.append([{'text':'⬅️ Back','callback_data':'menu'}])
        return watch_menu_text(),{'inline_keyboard':rows}

    def faq_screen(self,index=None):
        from html import escape
        items=self.service.faq.items()
        if not items:
            return ('<b>💡 FAQ</b>\n\nNo questions have been added yet. Contact support and we will help.',
                    {'inline_keyboard':[[{'text':'🛟 Support','callback_data':'menu:contact'}],[{'text':'⬅️ Back','callback_data':'menu'}]]})
        if index is not None and 0<=index<len(items):
            item=items[index]
            return ('<b>💡 '+escape(item['question'])+'</b>\n\n'+escape(item['answer']),
                    {'inline_keyboard':[[{'text':'⬅️ All questions','callback_data':'menu:faq'},{'text':'🛟 Support','callback_data':'menu:contact'}],
                                        [{'text':'🏠 Main menu','callback_data':'menu'}]]})
        rows=[[{'text':item['question'][:60],'callback_data':'menu:faq:'+str(i)}] for i,item in enumerate(items)]
        rows.append([{'text':'🛟 Still stuck? Contact support','callback_data':'menu:contact'}])
        rows.append([{'text':'⬅️ Back','callback_data':'menu'}])
        return '<b>💡 FAQ</b>\n\nTap a question:',{'inline_keyboard':rows}

    def find_plan(self,months,adult=False,connections=None):
        for plan in self.service.config.get('plans',[]):
            if not plan.get('active',True):continue
            if (plan.get('months')==months
                    and bool(plan.get('adult_content',False))==adult
                    and (connections is None or plan.get('connections')==connections)):
                return plan
        return None

    def duration_keyboard(self):
        durations=sorted({p['months'] for p in self.service.config.get('plans',[]) if p.get('active',True)})
        buttons=[[{'text':f'📅 {months} month'+('s' if months!=1 else ''),
                   'callback_data':f'plan:duration:{months}'} for months in durations[i:i+2]]
                 for i in range(0,len(durations),2)]
        buttons.append([{'text':'⬅️ Back','callback_data':'menu:plans'}])
        return {'inline_keyboard':buttons}

    PLANS_TEXT='📱 PLANS FOR 2 OR 3 DEVICES\n\nChoose a subscription length, then how many devices:'

    def pick_screen(self,months):
        """One screen for a duration: a button per connection count."""
        row=[]
        for connections in sorted({p['connections'] for p in self.service.config.get('plans',[]) if p.get('months')==months and p.get('active',True)}):
            plan=self.find_plan(months,False,connections)
            if plan:
                row.append({'text':f'{connections} device'+('s' if connections!=1 else '')+' · '+self.gbp(plan['gbp_price']),
                            'callback_data':f'plan:pick:{months}:0:{connections}'})
        if not row: raise CheckoutError('That membership length is unavailable.')
        rows=[row,[{'text':'⬅️ Back','callback_data':'menu:plans'}]]
        text=(f'📅 {months} month'+('s' if months!=1 else '')+'\n\n'
              'How many devices will watch at the same time?\n'
              '🏠 All devices must be in the same household.\n\n'
              'Prices in GBP. Nothing is ordered until you choose a coin on the next screen.')
        return text,{'inline_keyboard':rows}

    def membership_step(self,action):
        """Return (text, keyboard) for a navigation screen, or the chosen plan dict."""
        parts=action.split(':')
        if parts in (['plan','back','duration'],['plan','duration']):
            return self.PLANS_TEXT,self.duration_keyboard()
        if parts[:2]==['plan','duration'] and len(parts)==3:
            return self.pick_screen(int(parts[2]))
        if parts[:2] in (['plan','pick'],['plan','connections']) and len(parts)==5:
            months=int(parts[2]);adult=parts[3];connections=int(parts[4])
            if adult!='0': raise CheckoutError('Adult content plans are no longer offered. Choose a plan from Membership plans.')
            plan=self.find_plan(months,False,connections)
            if not plan: raise CheckoutError('That membership option is unavailable.')
            return plan
        # Buttons on menus sent before this layout existed still land somewhere sensible.
        if parts[:2]==['plan','content'] and len(parts)==4: return self.pick_screen(int(parts[2]))
        if parts[:3]==['plan','back','content'] and len(parts)==5: return self.pick_screen(int(parts[3]))
        if parts[:3]==['plan','back','connections'] and len(parts)==5: return self.pick_screen(int(parts[3]))
        raise CheckoutError('That membership option is unavailable. Start again from Membership plans.')

    def trial_text(self,order):
        if order['status']=='fulfilled':
            return trial_ready_text(order['credentials'])
        if order['status']=='review':
            if order.get('account_identity_unknown'):
                return ('Your panel-generated trial could not be confirmed. Support must identify the account '
                        'before another creation is attempted. '+self.service.config['support'])
            return ('Your trial could not be confirmed. Tap Check / retry trial to check for an existing account '
                    'before retrying this same request, or use /retrytrial. '+self.service.config['support'])
        return 'Your trial is being prepared. I will send the details here when it is ready. You can also use /trial to check.'

    @staticmethod
    def trial_mode(order):
        return 'HTML' if order['status']=='fulfilled' else None  # login details carry formatting

    def trial_keyboard(self,order,uid=None):
        if order['status']=='review':
            if order.get('account_identity_unknown'):
                return {'inline_keyboard':[[{'text':'Contact support','callback_data':'menu:contact'}],
                                           [{'text':'Back to main menu','callback_data':'menu'}]]}
            return {'inline_keyboard':[[{'text':'Check / retry trial','callback_data':'menu:retrytrial'}],
                                       [{'text':'Back to main menu','callback_data':'menu'}]]}
        keyboard=self.menu_keyboard(uid)
        if (order['status']=='fulfilled' and self.trial_upgradable(uid)
                and not any(b['callback_data']=='pay:upgrade' for row in keyboard['inline_keyboard'] for b in row)):
            keyboard['inline_keyboard'].insert(0,[{'text':'🚀 Upgrade this trial to a subscription','callback_data':'pay:upgrade'}])
        return keyboard

    def handle_callback(self,query):
        callback_id=query.get('id')
        sender=query.get('from') or {}
        message=query.get('message') or {}
        chat=message.get('chat') or {}
        uid=sender.get('id')
        if (not isinstance(callback_id,str) or not isinstance(uid,int) or uid<=0
                or chat.get('type')!='private' or chat.get('id')!=uid):
            if isinstance(callback_id,str):
                self.answer_callback({'callback_query_id':callback_id,
                                                'text':'Open this menu in a private chat.'})
            return
        if not self.store.limit('telegram:'+str(uid),20,60):
            self.answer_callback({'callback_query_id':callback_id,
                                            'text':'Please wait a minute before trying again.'})
            return
        action=query.get('data','')
        allowed={'menu','menu:plans','menu:trial','menu:retrytrial','menu:newtrial','menu:status','menu:account','menu:link','menu:more',
                 'menu:contact','menu:about','menu:privacy','menu:login','menu:watch','menu:faq','menu:another'}
        if not isinstance(action,str) or (action not in allowed and not action.startswith(('plan:','pay:','rs:','nt:','tr:','pa:','tk:','menu:watch:','menu:faq:'))):
            self.answer_callback({'callback_query_id':callback_id,
                                            'text':'This menu option is unavailable.'})
            return
        self.answer_callback({'callback_query_id':callback_id})
        # Edit in place only when the tapped message is this user's latest menu, so logins,
        # invoices and older messages up the chat are never overwritten.
        message_id=message.get('message_id')
        current=self.store.metadata(self.nav_key(uid))
        self.editing=(uid,message_id) if type(message_id) is int and current is not None and str(current)==str(message_id) else None
        self.remember(sender)
        try: self._callback(uid,action,callback_id,sender)
        finally: self.editing=None

    def _callback(self,uid,action,callback_id,sender):
        try:
            self.notifications.contact(uid,incoming=True)
            if self.payment_approval.callback(uid,action):return
            if self.trial_recovery.callback(uid,action):return
            if self.notifications.callback(uid,action):return
            if self.reseller.callback(uid,action,sender):return
            if self.tickets.callback(uid,action):return
            if action=='menu:contact':
                self.tickets.menu(uid);return
            member=self.service.resellers.member(uid)
            if member and member['status']=='suspended' and action.startswith(('pay:','plan:','menu:trial','menu:retrytrial','menu:newtrial')):
                raise CheckoutError('Your reseller account is suspended. Contact support for help.')
            if action.startswith('pay:'):
                self.checkout.handle_callback(uid,action,callback_id)
                return
            self.checkout.clear_session(uid)
            markup=None;keep=False;mode=None
            if action.startswith('plan:'):
                step=self.membership_step(action)
                if isinstance(step,dict):
                    self.checkout.choose(uid,step);return
                text,markup=step
            elif action in ('menu','menu:more'):  # "More" sat on menus sent before this layout
                text,markup=self.menu(uid)
            elif action in ('menu:plans','menu:another'):
                text,markup=self.menus.plans(another=action=='menu:another' and bool(self.menus.subscription(uid)));mode='HTML'
            elif action=='menu:login':
                text=self.login_screen(uid);mode='HTML';keep=True  # login details must stay in the chat
            elif action=='menu:watch' or action.startswith('menu:watch:'):
                text,markup=self.watch_screen(action[11:] or None);mode='HTML'
            elif action=='menu:faq' or action.startswith('menu:faq:'):
                tail=action[9:]
                text,markup=self.faq_screen(int(tail) if tail.isdigit() else None);mode='HTML'
            elif action in ('menu:trial','menu:retrytrial','menu:newtrial'):
                order=(self.service.retry_trial(uid) if action=='menu:retrytrial'
                       else self.service.create_trial(uid,another=action=='menu:newtrial'))
                text,markup=self.trial_text(order),self.trial_keyboard(order,uid)
                keep=order['status']=='fulfilled'  # login details must stay in the chat
                mode=self.trial_mode(order)
                if keep: self.store.metadata('trial_sent:'+order['id'],'1')
            elif action in ('menu:account','menu:status'):
                text,markup=self.account_screen(uid)
            elif action=='menu:link':
                text=('🔗 LINK AN ACCOUNT\n\nOpen your account page on the website, tap “Link Telegram” to get a one-time code, '
                      'then send it here as:\n/link CODE\n\nCodes expire after 10 minutes.')
                markup={'inline_keyboard':[[{'text':'⬅️ Back','callback_data':'menu:account'}]]}
            elif action=='menu:about':
                text=(self.service.config['brand']+' provides subscription access and account support.\n'
                      'Choose Membership plans to review available options, or contact support for help.')
            else:
                text=('This assistant stores your Telegram ID, trial history and accounts you choose to link. '
                      'Login details are encrypted. Using contact support shares your identity and messages '
                      'with support. Notification preferences and delivery history are stored; deals require opt-in. '
                      'Use /notifications to manage reminders or /contact for data requests.')
            self.send(uid,text,markup if markup is not None else self.menu_keyboard(uid),parse_mode=mode,keep=keep)
        except CheckoutError as exc:
            self.send(uid,str(exc),self.menu_keyboard(uid))
        except ValueError:
            self.send(uid,'That membership option is invalid. Please choose Membership plans to start again.',
                      self.menu_keyboard(uid))

    def handle(self,update):
        if update.get('callback_query'):
            self.handle_callback(update['callback_query'])
            return
        message=update.get('message') or {}
        chat=message.get('chat') or {};sender=message.get('from') or {}
        if chat.get('type')!='private' or chat.get('id')!=sender.get('id'): return
        uid=sender.get('id')
        if not isinstance(uid,int) or uid<=0: return
        incoming_id=message.get('message_id',update.get('update_id'))
        accepted_key='telegram_accepted:'+digest(f'{uid}:{incoming_id}') if type(incoming_id) is int else None
        if not accepted_key or not self.store.metadata(accepted_key):
            if not self.store.limit('telegram:'+str(uid),20,60):
                self.send(uid,'Please wait a minute before trying again.');return
            if accepted_key:self.store.metadata(accepted_key,'1')
        self.remember(sender)
        text=message.get('text','').strip()
        parts=text.split(maxsplit=1);command=(parts[0].split('@')[0].lower() if parts else '')
        try:
            self.notifications.contact(uid,incoming=True)
            from .offers import command as offer_command
            if offer_command(self,uid,command,parts[1] if len(parts)>1 else ''):return
            if self.payment_approval.message(uid,command,parts[1] if len(parts)>1 else ''):return
            if self.trial_recovery.message(uid,command,parts[1] if len(parts)>1 else ''):return
            if self.notifications.message(uid,command,parts[1] if len(parts)>1 else ''):return
            if self.reseller.message(message,command,parts[1] if len(parts)>1 else ''):return
            if command=='/retrytrial':
                self.checkout.clear_session(uid)
                order=self.service.retry_trial(uid)
                self.send(uid,self.trial_text(order),self.trial_keyboard(order,uid),parse_mode=self.trial_mode(order),keep=order['status']=='fulfilled')
                if order['status']=='fulfilled': self.store.metadata('trial_sent:'+order['id'],'1')
                return
            if self.checkout.handle_message(message,command):return
            if self.support.handle(message,command,parts[1] if len(parts)>1 else ''):return
            if command in ('/start','/help') or not command:
                self.send(uid,*self.menu(uid))
            elif command=='/trial':
                order=self.service.create_trial(uid)
                self.send(uid,self.trial_text(order),self.trial_keyboard(order,uid),parse_mode=self.trial_mode(order),keep=order['status']=='fulfilled')
                if order['status']=='fulfilled': self.store.metadata('trial_sent:'+order['id'],'1')
            elif command=='/link':
                if len(parts)!=2: self.send(uid,'Use /link CODE with the one-time code from your account page.');return
                result=self.service.link_account(parts[1].strip(),uid)
                self.send(uid,'Account linked. '+result['plan']['name']+' — '+result['status']+'. Use /status to check it.',self.menu_keyboard(uid))
            elif command=='/status':
                self.send(uid,*self.account_screen(uid))
            elif command=='/privacy':
                self.send(uid,'This assistant stores your numeric Telegram ID, trial history and accounts you choose to link. Login details are encrypted on the server. Notification preferences and delivery history are stored; deals require opt-in. Use /notifications to manage reminders. /contact shares messages and your Telegram identity with support. Reply routing is encrypted; message contents are copied through Telegram. Your ID is retained to enforce one trial per user. Contact support to request access or deletion. '+self.service.config['support'],self.menu_keyboard(uid))
            else:
                self.send(uid,*self.menu(uid))
        except CheckoutError as exc: self.send(uid,str(exc))

    def notify_trials(self):
        with self.store.connection() as db:
            ids=[row[0] for row in db.execute("SELECT id FROM orders WHERE kind='trial' AND status='fulfilled' AND NOT EXISTS(SELECT 1 FROM metadata WHERE key='trial_sent:'||orders.id) AND NOT EXISTS(SELECT 1 FROM metadata WHERE key='trial_retry:'||orders.id AND CAST(value AS INTEGER)>?) LIMIT 5",(int(time.time()),))]
        for order_id in ids:
            order=self.store.get(order_id)
            try:
                self.send(order['telegram_id'],self.trial_text(self.service.public(order)),parse_mode='HTML',keep=True)
                self.store.metadata('trial_sent:'+order_id,'1')
            except Exception as exc:
                if isinstance(exc,TelegramError) and exc.code==403:
                    self.store.metadata('trial_sent:'+order_id,'blocked')
                else:
                    self.store.metadata('trial_retry:'+order_id,int(time.time())+300)
                    log.warning('Trial notification deferred for order %s (%s).',order_id,type(exc).__name__)
                    break

    def run(self,stop):
        dispatcher=ChatDispatcher(self.handle,workers=self.HANDLER_THREADS,on_error=self.handler_failed)
        try:self._poll(stop,dispatcher)
        finally:dispatcher.shutdown(wait=True)  # finish taps already in progress before the thread ends

    def _poll(self,stop,dispatcher):
        registered=False
        offset=None
        while not stop.is_set():
            stage='offset_load'
            try:
                if offset is None:
                    offset=int(self.store.metadata('telegram_offset') or '0')
                if not registered:
                    stage='registration'
                    self.notifications.recover()
                    me=self.api('getMe',{})
                    if isinstance(me,dict) and isinstance(me.get('username'),str):self.store.metadata('bot_username',me['username'])  # for the web panel's Log in with Telegram link
                    self.api('setMyCommands',{'commands':[{'command':c,'description':d} for c,d in [('start','Account assistant'),('trial','One free 24-hour trial'),('status','Linked account status'),('discount','Apply a membership discount'),('refer','Your referral link and rewards'),('link','Link an existing account'),('notifications','Reminders and optional deals'),('contact','Message support'),('support','Message support'),('cancel','Leave support chat'),('myid','Show my Telegram ID'),('privacy','Data information')]]})
                    registered=True
                stage='poll'
                updates=self.api('getUpdates',{'offset':offset,'timeout':0 if self.notifications.backlog else 25,'allowed_updates':['message','callback_query']})
                self.service.health['Telegram']=('Connected',int(time.time()))
                for update in updates:
                    if stop.is_set(): break
                    stage='handle_update'
                    dispatcher.submit(self.chat_key(update),update)  # handled on a chat thread; failures are logged there
                    stage='save_offset'
                    next_offset=update['update_id']+1
                    self.store.metadata('telegram_offset',next_offset)
                    offset=next_offset
                stage='trial_notifications'
                self.notify_trials()
                self.backfill_usernames()
                stage='payment_notifications'
                self.checkout.notify()
                stage='reseller_notifications'
                self.reseller.notify()
                stage='expiry_and_deal_notifications'
                self.notifications.tick()
                if self.notifications.backlog:stop.wait(1)
            except Exception as exc:
                if isinstance(exc,TelegramError):
                    self.service.health['Telegram']=('Unavailable',int(time.time()))
                    log.warning('Telegram assistant paused (%s, Telegram API code %s); retrying.',exc.method or 'request',exc.code)
                    stop.wait(5)
                    continue
                db_stage=getattr(exc,'db_stage','unknown')
                if db_stage not in ('connect','query','commit'): db_stage='unknown'
                state=getattr(exc,'sqlstate','unavailable')
                if not isinstance(state,str) or not re.fullmatch(r'[A-Z0-9]{5}',state): state='unavailable'
                log.warning('Telegram assistant paused (stage=%s, error=%s, db_stage=%s, SQLSTATE=%s); retrying.',
                            stage,type(exc).__name__,db_stage,state)
                stop.wait(5)
