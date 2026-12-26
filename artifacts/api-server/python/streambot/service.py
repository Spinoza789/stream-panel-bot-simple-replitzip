import logging
import secrets
import time
from decimal import Decimal, ROUND_DOWN, ROUND_UP, ROUND_HALF_UP
from .config import display_units, units
from .store import digest
from .rates import Rates, RateUnavailable
from .panel import PanelError, ProvisioningUncertain, panel_lock

log = logging.getLogger(__name__)


class CheckoutError(Exception): pass


class CheckoutService:
    def __init__(self, config, store, verifier, panel, rates=None):
        self.config = config; self.store = store; self.verifier = verifier; self.panel = panel
        self.health = {}
        self.admin_bot = None  # set by AdminBot when the owner's alert bot is configured
        self.rates = rates or Rates(demo=config['mode']=='demo')
        from .resellers import Resellers
        self.resellers=Resellers(self)
        from .tickets import Tickets
        self.tickets=Tickets(self)
        from .pricing import Pricing
        self.pricing=Pricing(self)
        from .faq import Faq
        self.faq=Faq(self)
        from .wording import Wording, Guide
        from . import trial_message
        self.wording=Wording(self); self.guide=Guide(self); trial_message.use(store)
        from .admin_subscriptions import AdminSubscriptions
        self.accounts=AdminSubscriptions(self)
        from .admin_logs import AdminLogs
        self.logs=AdminLogs(self)
        from .trial_grant import TrialGrants
        self.trial_grants=TrialGrants(self)
        self.environment_admin_id=config.get('support_admin_id')
        try:self.load_admin()
        except Exception as exc:log.warning('Saved Telegram admin could not be loaded (%s).',type(exc).__name__)

    def public(self, order, credentials=True):
        allowed = ('id','kind','plan','asset','amount_units','created_at','expires_at','status','txid','message','last_check')
        result = {key: order[key] for key in allowed}
        stored_credentials=order.get('credentials') or {}
        if (order['status']=='review' and stored_credentials.get('generation_mode')=='panel'
                and stored_credentials.get('post_attempted',True)):
            result['account_identity_unknown']=True
        result['amount'] = display_units(order['amount_units'], order['asset'].get('decimals',0))
        if 'crypto_base_units' in order['plan']:
            result['matching_adjustment']=display_units(int(order['amount_units'])-int(order['plan']['crypto_base_units']),order['asset']['decimals'])
        if order['status'] == 'pending' and int(time.time()) > order['expires_at']:
            result['quote_expired'] = True
        if credentials and order['status'] == 'fulfilled': result['credentials'] = order['credentials']
        return result

    def create_order(self, plan_id, asset_id, *, owner_telegram_id=None, request_key=None):
        if not isinstance(plan_id,str) or not isinstance(asset_id,str): raise CheckoutError('Choose a plan and a payment network.')
        plan = next((p for p in self.config['plans'] if p['id']==plan_id and p.get('active',True)),None)
        asset = self.config['assets'].get(asset_id)
        if not plan or not asset or not asset.get('enabled',True): raise CheckoutError('Unknown plan or payment network.')
        return self.quote_plan(plan,asset_id,owner_telegram_id=owner_telegram_id,request_key=request_key)

    def quote_plan(self,plan,asset_id,*,owner_telegram_id=None,request_key=None):
        self.resellers.guard(owner_telegram_id)
        asset=self.config['assets'].get(asset_id)
        if not asset or not asset.get('enabled',True):raise CheckoutError('Unknown payment network.')
        from .offers import apply
        plan = apply(self.store,owner_telegram_id,dict(plan))
        if 'gbp_price' in plan:
            try: quote = self.rates.snapshot(asset['symbol'])
            except RateUnavailable as exc:
                self.health['Exchange rates']=('Unavailable',int(time.time()))
                raise CheckoutError(str(exc)) from None
            self.health['Exchange rates']=('Connected',int(time.time()))
            rate=quote['crypto_per_gbp']
            plan['fx_rate'] = str(rate)
            plan['gbp_usd_rate']=str(quote['usd_per_gbp'])
            plan['crypto_per_usd']=str(quote['crypto_per_usd'])
            plan['usd_price']=str((Decimal(plan['gbp_price'])*quote['usd_per_gbp']).quantize(Decimal('0.01'),rounding=ROUND_HALF_UP))
            plan['rate_fetched_at'] = quote['fetched_at']
            base_units = int((Decimal(plan['gbp_price']) * rate * 10**asset['decimals']).to_integral_value(rounding=ROUND_UP))
            # Payments a little under or over the quote are still accepted (see amount_check). Fixed at quote time.
            tolerance=self.config.get('payment_tolerance_usd',{})
            scale=quote['crypto_per_usd']*10**asset['decimals']
            plan['tolerance_under_units']=str(int((Decimal(tolerance.get('under','0'))*scale).to_integral_value(rounding=ROUND_DOWN)))
            plan['tolerance_over_units']=str(int((Decimal(tolerance.get('over','0'))*scale).to_integral_value(rounding=ROUND_UP)))
        else: base_units = units(plan['prices'][asset_id],asset['decimals'])
        quantum = 10**max(0,asset['decimals']-8)
        max_nonce=999
        if 'gbp_price' in plan:
            # Cap the identifying suffix at one penny, even for BTC.
            max_nonce=min(999,int(Decimal('0.01')*rate*10**asset['decimals']//quantum))
            if max_nonce<1: raise CheckoutError('The selected asset cannot currently support an exact payment quote.')
        plan['crypto_base_units']=str(base_units)
        asset_snapshot = {k:v for k,v in asset.items() if k not in ('rpc_url','rpc_env')}
        try:
            token, order = self.store.create(plan, asset_snapshot, base_units, quantum, lifetime=self.config['quote_minutes']*60,
                                            max_nonce=max_nonce,owner_telegram_id=owner_telegram_id,request_key=request_key)
        except ValueError as exc: raise CheckoutError(str(exc)) from None
        return {'token':token,'order':self.public(order)}

    def renew_order(self,telegram_id,order_id,asset_id,request_key):
        """Quote a renewal of a fulfilled retail membership: same plan, same panel account, extended on payment."""
        self.resellers.guard(telegram_id)
        original=self.store.owned_order(telegram_id,order_id)
        if not original or original['kind']!='paid' or original['status']!='fulfilled':raise CheckoutError('Only a delivered membership can be renewed.')
        credentials=original.get('credentials') or {}
        panel_id=str(credentials.get('panel_id') or '')
        if not panel_id.isdigit():raise CheckoutError('This account cannot be renewed automatically. Contact support.')
        base=original['plan']
        if base.get('reseller_purchase') or (base.get('renew_of') and not base.get('trial_upgrade')):
            raise CheckoutError('Renew from your original membership order in My orders.')
        plan=next((p for p in self.config['plans'] if p['id']==base.get('id')),None) or base
        renewal=dict(plan,name=plan['name']+' renewal',detail='Extends your current login by '+str(plan['months'])+(' month' if plan['months']==1 else ' months'),
                     renew_of=order_id,renew_panel_id=panel_id)
        renewal.pop('reseller_purchase',None)
        renewal.pop('trial_upgrade',None)
        if 'discount_code' in renewal:
            original_price = Decimal(renewal['gbp_price']) + Decimal(renewal.pop('discount_pence'))/100
            renewal['gbp_price'] = str(original_price)
            renewal.pop('discount_code')
        return self.quote_plan(renewal,asset_id,owner_telegram_id=telegram_id,request_key=request_key)

    def trial_upgrade_target(self,telegram_id):
        """The customer's delivered 24-hour trial, if its panel login can be extended into a paid membership.

        Returns None when there is no such trial, it is still queued or under review, or it was
        created before panel ids were recorded. Trials already upgraded return None as well so the
        menus fall back to renewal from the membership order.
        """
        trial=self.store.trial(telegram_id)
        if not trial or trial['kind']!='trial' or trial['status']!='fulfilled':return None
        panel_id=str((trial.get('credentials') or {}).get('panel_id') or '')
        if not panel_id.isdigit():return None
        for order in self.store.telegram_orders(telegram_id):
            # Only an upgrade of this trial counts: an earlier trial (see trial_grant) may have had its own.
            if (order['plan'].get('trial_upgrade') and order['plan'].get('renew_of')==trial['id'] and not order['plan'].get('off_platform')
                    and order['status'] in ('paid','provisioning','fulfilled')):return None
        return dict(id=trial['id'],panel_id=panel_id,expires_at=(trial.get('credentials') or {}).get('expires_at'))

    def trial_upgrade_plans(self):
        """Plans a trial login can be upgraded to: the trial line is a one-device line and the verified
        extension path never changes a line's device count."""
        return [p for p in self.config['plans'] if p.get('active',True) and int(p.get('connections',0))==1 and 'gbp_price' in p]

    def upgrade_trial_order(self,telegram_id,plan_id,asset_id,request_key):
        """Quote a paid plan as an extension of the customer's own trial login: same username and password, new expiry."""
        self.resellers.guard(telegram_id)
        target=self.trial_upgrade_target(telegram_id)
        if not target:raise CheckoutError('No trial login to upgrade. Choose a plan under Subscription Plans instead.')
        plan=next((p for p in self.trial_upgrade_plans() if p['id']==plan_id),None)
        if not plan:raise CheckoutError('That plan cannot be applied to a trial login. Choose a one-device plan.')
        months=int(plan['months'])
        upgrade=dict(plan,name=plan['name']+' · trial upgrade',detail='Extends your trial login by '+str(months)+(' month' if months==1 else ' months'),
                     renew_of=target['id'],renew_panel_id=target['panel_id'],trial_upgrade=True)
        upgrade.pop('reseller_purchase',None)
        return self.quote_plan(upgrade,asset_id,owner_telegram_id=telegram_id,request_key=request_key)

    def _provision_renewal(self,order):
        """Extend the original panel account instead of creating a new one. Uses the reseller provider's verified renewal path."""
        with panel_lock(self.panel):return self._provision_renewal_locked(order)

    def _provision_renewal_locked(self,order):
        plan=order['plan'];provider=self.resellers.ops.provider
        original=self.store.get(plan['renew_of'])
        credentials=dict((original or {}).get('credentials') or {})
        panel_id=str(credentials.get('panel_id') or '')
        if not original or panel_id!=str(plan.get('renew_panel_id')):raise PanelError('Renewal target does not match the original order')
        current=provider.read(panel_id)
        record=dict(provider_id=panel_id,connections=int(plan['connections']),adult=False,expires_at=current['expires_at'])
        operation=dict(operation_type='extend',package_id=provider.package(int(plan['months']),int(plan['connections']),False),connections=int(plan['connections']),months=int(plan['months']))
        context=provider.prepare(operation,record)
        account=provider.execute(operation,context)
        credentials.update(expires_at=account['expires_at'],renewed_at=int(time.time()),renewed_from=plan['renew_of'])
        message=('Your trial login is now a paid membership. Same login, new expiry.' if plan.get('trial_upgrade')
                 else 'Your membership has been extended. Same login, new expiry.')
        self.store.update(order['id'],status='fulfilled',credentials=credentials,message=message)

    def get_order(self, token):
        order = self.store.by_token(token)
        if not order: raise CheckoutError('Order not found. Use the private recovery link from checkout.')
        return self.public(order)

    def submit_tx(self, token, txid):
        order = self.store.by_token(token)
        if not order: raise CheckoutError('Order not found.')
        return self._submit_tx(order,txid)

    def telegram_order(self,telegram_id,order_id):
        order=self.store.owned_order(telegram_id,order_id)
        if not order: raise CheckoutError('Order not found.')
        return self.public(order)

    def submit_telegram_tx(self,telegram_id,order_id,txid):
        self.resellers.guard(telegram_id)
        order=self.store.owned_order(telegram_id,order_id)
        if not order: raise CheckoutError('Order not found.')
        return self._submit_tx(order,txid)

    def _submit_tx(self,order,txid):
        if order['status'] != 'pending': return self.public(order)
        found=self.extract_txid(txid,order['asset'].get('network'))
        if not found:
            # A hash from another network may still be a real payment to one of the owner's wallets.
            from . import wrong_coin
            for network in self.TXID_SHAPES:
                other=self.extract_txid(txid,network) if network!=order['asset'].get('network') else None
                if not other:continue
                self.store.submit_tx(order['id'],other)
                if wrong_coin.flag(self,order,other,other_networks_only=True):return self.public(self.store.get(order['id']))
                self.store.update_pending_verification(order['id'],other,message='',txid=None)
                break
            # Keep what was sent so the owner can see the attempt; it is not a usable transaction ID.
            if isinstance(txid,str) and txid.strip():
                self.remember_failed_txid(order['id'],txid.strip()[:120],'Not a transaction ID for '+str(order['asset'].get('network'))+' (as typed by the customer)')
            raise CheckoutError('That does not look like a transaction ID for '+self.NETWORK_LABELS.get(order['asset'].get('network'),'this network')+
                                '. Copy the transaction hash from your wallet or exchange and paste it here. If you paid on a different network, contact support.')
        # Do not reserve a TXID until the blockchain proves the invoice belongs to it.
        self.store.submit_tx(order['id'],found)
        from .order_flow import note
        note(self.store,order['id'],'txid_submitted','Customer provided a TXID',found)
        self.store.metadata(self.TXID_SEEN+order['id'],found+'|'+str(int(time.time())))
        return self.public(self.store.get(order['id']))

    TXID_SEEN='txid_seen:'
    TXID_SHAPES={'ethereum':r'(?:0x)?[0-9a-fA-F]{64}','bitcoin':r'[0-9a-fA-F]{64}','solana':r'[1-9A-HJ-NP-Za-km-z]{80,90}'}

    @classmethod
    def extract_txid(cls,text,network):
        """The transaction hash inside what the customer pasted: a bare hash, an explorer link, or a sentence containing one."""
        import re
        shape=cls.TXID_SHAPES.get(network)
        if not shape or not isinstance(text,str) or len(text)>2000:return None
        found=re.findall(r'(?<![A-Za-z0-9])('+shape+r')(?![A-Za-z0-9])',text)
        if len({item.lower() for item in found})!=1:return None  # nothing usable, or several different hashes
        txid=found[0]
        if network=='ethereum':txid=(txid if txid.startswith('0x') else '0x'+txid).lower()
        return txid

    NOT_FOUND_AFTER=3600

    def late_grace(self):
        return int(self.config.get('late_payment_minutes',120))*60

    def match_payment(self,order,siblings,proof):
        """The order a verified payment pays for: the one it was submitted on, or another unpaid order of the same customer.

        A customer often pays one quote and then submits the transaction on a newer one, or pays a few
        minutes after the quote ran out. The payment is accepted for whichever of their own orders it
        fits: paid no earlier than that order was created, no later than the grace period after its
        quote expired, and for the right amount. Other customers' quotes still protect each other.
        """
        from .chains import PaymentRejected
        grace=self.late_grace();own={order['id']}|{o['id'] for o in siblings}
        fits=[];amount_error=None;in_window=False
        for candidate in [order]+siblings:
            if not candidate['created_at']<=proof['block_time']<=candidate['expires_at']+grace:continue
            in_window=True
            try:self.amount_check(candidate,proof,grace=grace,own=own)
            except PaymentRejected as exc:
                if candidate is order or amount_error is None:amount_error=exc
                continue
            fits.append(candidate)
        if not fits:
            if amount_error:raise amount_error
            raise PaymentRejected('The payment was made outside this quote’s time window. Do not pay again; contact support with your TXID.' if not in_window
                                  else 'The received amount does not match this order. Do not pay again; contact support with your TXID.')
        exact=[c for c in fits if int(c['amount_units'])==proof['amount_units']]
        if exact:return exact[0]
        return order if order in fits else fits[0]

    def verify_order(self, token=None, *, order_id=None):
        from .chains import PaymentPending, PaymentRejected, ChainUnavailable
        order = self.store.get(order_id) if order_id else self.store.by_token(token)
        if not order or order['status']!='pending' or not order['txid']: return
        asset = dict(order['asset'])
        asset['rpc_url'] = self.config['assets'][asset['id']].get('rpc_url','')
        proof = None
        try:
            # The same customer's other unpaid orders for this coin from the last day: the payment may belong to one of them.
            siblings=[o for o in self.store.sibling_orders(order['id'],order['created_at']-86400) if o['asset'].get('id')==asset['id']]
            window=[order]+siblings
            proof = self.verifier.verify(asset,order['txid'],min(o['created_at'] for o in window),max(o['expires_at'] for o in window)+self.late_grace())
            self.health['Payments']=('Connected',int(time.time()))
            if proof['network'] != asset['network']: raise PaymentRejected('Wrong payment network.')
            used=self.store.payment_owner(proof['network'],proof['txid'])
            if not used:
                from .payment_confirm import PaymentConfirm
                with self.store.connection() as db:used=PaymentConfirm(self).used(db,order['id'],proof['network'],proof['txid'])
            if used:
                if used==order['id']:return
                raise PaymentRejected('This transaction has already been used for order '+used[:8]+'. Each payment can only pay for one order.')
            target=self.match_payment(order,siblings,proof)
            if not self.store.claim_payment(target['id'],proof):return  # paid or changed by another worker meanwhile
            from .order_flow import note
            note(self.store,target['id'],'verified','Payment verified automatically'+('' if target['id']==order['id'] else ' (TXID was entered on order '+order['id'][:8]+')'),proof['txid'])
            if target['id']!=order['id']:note(self.store,order['id'],'moved','The payment belonged to order '+target['id'][:8]+' and was applied there',proof['txid'])
            if target['id']!=order['id']:
                self.store.update_pending_verification(order['id'],order['txid'],txid=None,
                    message='Your payment was matched to your order '+target['id'][:8]+'. Nothing more is needed for this one.')
        except PaymentPending as exc:
            seen=(self.store.metadata(self.TXID_SEEN+order['id']) or '').rpartition('|')
            progress=getattr(exc,'confirmations',None)
            stuck=progress is None or (progress==0 and asset['network']!='bitcoin')  # an unconfirmed Bitcoin payment can take hours
            if progress is None:
                from . import wrong_coin
                if wrong_coin.flag(self,order,order['txid'],other_networks_only=True):return
            if stuck and seen[0]==order['txid'] and seen[2].isdigit() and time.time()-int(seen[2])>self.NOT_FOUND_AFTER:
                # Never seen on this chain: usually paid on a different network, or a mistyped hash. Free the order for the right TXID.
                reason=('We could not find this transaction on '+self.NETWORK_LABELS.get(asset['network'],'this network')+
                        '. Check which network you paid on and submit the correct TXID, or contact support. Do not pay again.')
                self.remember_failed_txid(order['id'],order['txid'],reason)
                self.store.update_pending_verification(order['id'],order['txid'],message=reason,txid=None)
            else:
                if seen[0]!=order['txid']:self.store.metadata(self.TXID_SEEN+order['id'],order['txid']+'|'+str(int(time.time())))
                if type(progress) is int:
                    from .order_flow import note
                    note(self.store,order['id'],'seen','Transaction found on the blockchain; waiting for confirmations',order['txid'])
                self.store.update_pending_verification(order['id'],order['txid'],message=self.pending_message(exc,asset))
        except PaymentRejected as exc:
            from . import wrong_coin
            if proof is None and wrong_coin.flag(self,order,order['txid']):return  # nothing arrived in the order's own coin
            self.remember_failed_txid(order['id'],order['txid'],str(exc))
            self.store.update_pending_verification(order['id'],order['txid'],message=str(exc),txid=None)
        except ChainUnavailable:
            self.health['Payments'] = ('Unavailable',int(time.time()))
            self.store.update_pending_verification(order['id'],order['txid'],message='The blockchain provider is temporarily unavailable. We will retry automatically.')
        finally: self.store.update_pending_verification(order['id'],order['txid'],last_check=int(time.time()))

    PANEL_BALANCE='panel_balance'
    PANEL_BALANCE_EVERY=300

    def refresh_panel_balance(self,force=False):
        """Read the owner's credit balance from the panel now and then, for the dashboard header.

        Runs in the account worker so the dashboard itself never waits on the panel. A failed read
        keeps the last known figure; it never stops order processing.
        """
        import json
        read=getattr(self.panel,'credit_balance',None)
        if self.config.get('mode')!='live' or not callable(read):return None
        if not force and time.time()-getattr(self,'_panel_balance_tried',0)<self.PANEL_BALANCE_EVERY:return None
        self._panel_balance_tried=time.time()
        try:
            with panel_lock(self.panel):credits=read()
            if not isinstance(credits,str) or not credits.replace('.','',1).isdigit():raise PanelError('Unusable balance')
            self.store.metadata(self.PANEL_BALANCE,json.dumps(dict(credits=credits,at=int(time.time()))))
            return credits
        except Exception as exc:
            log.warning('Panel credit balance could not be read (%s).',type(exc).__name__)
            return None

    def panel_account(self):
        """What the owner sees in the dashboard header: panel login name, link and last known credits."""
        import json
        try:saved=json.loads(self.store.metadata(self.PANEL_BALANCE) or '{}')
        except ValueError:saved={}
        return dict(username=str(self.config.get('panel_username') or ''),url=str(self.config.get('panel_base_url') or ''),
                    credits=str(saved.get('credits') or ''),checkedAt=int(saved.get('at') or 0))

    ADMIN_KEY='support_admin_override'

    def load_admin(self):
        """The Telegram admin chosen on the dashboard replaces the one from the environment.

        Every part of the bot reads config['support_admin_id'] when it needs it, so updating the
        shared config switches alerts and admin commands over without a restart.
        """
        saved=self.store.metadata(self.ADMIN_KEY)
        if isinstance(saved,str) and saved.isdigit() and int(saved)>0:self.config['support_admin_id']=int(saved)
        return self.config.get('support_admin_id')

    def set_admin(self,actor,telegram_id):
        self.accounts.admin(actor)
        if type(telegram_id) is not int or not 0<telegram_id<2**63:raise CheckoutError('Enter the numeric Telegram ID of the new admin account.')
        previous=self.config.get('support_admin_id')
        if telegram_id==previous:raise CheckoutError('That account is already the Telegram admin.')
        if (self.resellers.member(telegram_id) or {}).get('status')=='suspended':raise CheckoutError('That account is a suspended reseller.')
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            self.accounts.audit(db,actor,'telegram_admin_change',telegram_id,'Owner changed the Telegram admin account',dict(previous=previous))
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)',(self.ADMIN_KEY,str(telegram_id)))
        self.config['support_admin_id']=telegram_id
        return previous

    FAILED_TXIDS='txid_failed:'

    def remember_failed_txid(self,order_id,txid,reason,alert=True):
        """A rejected transaction ID is cleared from the order so the customer can submit another; keep it for the owner."""
        try:
            kept=[item for item in self.failed_txids(order_id) if item['txid'].lower()!=txid.lower()]
            kept.append(dict(txid=txid,reason=reason[:300],at=int(time.time())))
            self.store.metadata(self.FAILED_TXIDS+order_id,self.store.seal(kept[-10:]))
            admin_bot=getattr(self,'admin_bot',None)
            if alert and admin_bot is not None:admin_bot.failed_txid(order_id,txid,reason)
        except Exception as exc:  # a note for the dashboard must never stop payment checking
            log.warning('Could not record a rejected transaction ID (%s).',type(exc).__name__)

    def failed_txids(self,order_id):
        saved=self.store.metadata(self.FAILED_TXIDS+order_id)
        return self.store.unseal(saved) if saved else []

    NETWORK_LABELS={'ethereum':'Ethereum','bitcoin':'Bitcoin','solana':'Solana'}
    PENDING_PREFIX='Waiting for blockchain confirmation'
    PROGRESS_WIDTH=12

    @classmethod
    def pending_message(cls,exc,asset):
        """Customer-facing progress for a payment that is seen but not yet final.

        Shows the live count the chain reported ("3 of 12 confirmations") with a progress
        bar; without a count it falls back to the generic waiting message.
        """
        done,required=getattr(exc,'confirmations',None),getattr(exc,'required',None)
        network=cls.NETWORK_LABELS.get(asset.get('network'),'the network')
        if type(done) is not int or type(required) is not int or required<1:
            return cls.PENDING_PREFIX+'. No need to pay again.'
        shown=min(done,required)
        filled=round(cls.PROGRESS_WIDTH*shown/required)
        bar='▰'*filled+'▱'*(cls.PROGRESS_WIDTH-filled)
        head=cls.PENDING_PREFIX+' · %d of %d confirmations on %s %s'%(shown,required,network,bar)
        if getattr(exc,'stage',None)=='finality':
            tail='All confirmations in; waiting for %s to mark the block final (usually under 15 minutes).'%network
        elif done==0:
            tail='Your transaction has been seen and is waiting to be included in a block.'
        else:
            tail='Each new block adds one confirmation.'
        return head+'\n'+tail+' No need to pay again.'

    CHECK_INTERVAL=15

    def check_now(self,telegram_id,order_id):
        """Re-check an order on the chain when the customer taps Check payment status.

        Rate limited per order so repeated taps cannot hammer the RPC provider; the
        background worker keeps checking regardless.
        """
        order=self.store.owned_order(telegram_id,order_id)
        if not order: raise CheckoutError('Order not found.')
        if order['status']=='pending' and order['txid'] and time.time()-order['last_check']>=self.CHECK_INTERVAL:
            self.verify_order(order_id=order['id'])
        return self.public(self.store.get(order['id']))

    @staticmethod
    def tolerance_range(order):
        quoted=int(order['amount_units']); plan=order['plan']
        return quoted-int(plan.get('tolerance_under_units',0)), quoted+int(plan.get('tolerance_over_units',0))

    def amount_check(self,order,proof,grace=0,own=()):
        """Accept the exact quote, or an amount within the tolerance, unless it plainly belongs to another open order.

        The exact figure (with its identifying suffix) always wins: a payment that equals
        another open quote is that quote's, and an inexact amount that several open quotes
        could claim is left for support rather than handed to whoever submits the TXID first.
        """
        from .chains import PaymentRejected
        received=proof['amount_units']; quoted=int(order['amount_units'])
        if received==quoted: return
        low,high=self.tolerance_range(order)
        if not low<=received<=high:
            raise PaymentRejected('The received amount does not match this order. Do not pay again; contact support with your TXID.')
        # The customer's own other orders are not rivals: match_payment chooses between them.
        rivals=[o for o in self.store.competing_orders(order['asset']['id'],order['id'],proof['block_time'],grace) if o['id'] not in own]
        for other in rivals:
            if received==int(other['amount_units']):
                raise PaymentRejected('The received amount matches a different order exactly. Do not pay again; contact support with your TXID.')
        for other in rivals:
            other_low,other_high=self.tolerance_range(other)
            if other_low<=received<=other_high:
                raise PaymentRejected('The received amount is close to more than one open order, so it must be matched by hand. Do not pay again; contact support with your TXID.')

    def demo_pay(self, token):
        if self.config['mode']!='demo': raise CheckoutError('Demo payments are disabled.')
        order = self.store.by_token(token)
        if not order: raise CheckoutError('Order not found.')
        self._demo_pay(order)

    def demo_pay_telegram(self,telegram_id,order_id):
        self.resellers.guard(telegram_id)
        if self.config['mode']!='demo': raise CheckoutError('Demo payments are disabled.')
        order=self.store.owned_order(telegram_id,order_id)
        if not order: raise CheckoutError('Order not found.')
        self._demo_pay(order)

    def _demo_pay(self,order):
        self.store.claim_payment(order['id'],dict(network=order['asset']['network'],txid='demo-'+order['id'],amount_units=int(order['amount_units']),block_time=int(time.time()),confirmations=0))

    def provision_pending(self):
        for order in self.store.select('paid',10):
            if order['plan'].get('reseller_purchase'):
                self.resellers.finance.grant(order['id'])
                continue
            if not self.store.claim_provision(order['id']): continue
            with panel_lock(self.panel): self._provision_one(order)
        self.resellers.process()

    def _provision_one(self,order):
        generation = None; credentials = order.get('credentials')
        try:
            if order['plan'].get('renew_of'):
                self._provision_renewal(order)
                return
            credentials = order['credentials']
            if credentials and credentials.get('generation_mode')=='panel':
                raise ProvisioningUncertain('Previous generation requires manual reconciliation')
            if credentials and credentials.get('username'):
                existing = self.panel.find_account(credentials['username'])
                if existing is not None:
                    if (existing.get('username')!=credentials['username'] or existing.get('password')!=credentials['password']
                            or existing.get('package_id',str(order['plan']['package_id']))!=str(order['plan']['package_id'])):
                        raise PanelError('Existing account credentials do not match')
                    self.store.update(order['id'],status='fulfilled',credentials=existing,message='Your account is ready.')
                    return
            generation = self.panel.prepare_generation(str(order['plan']['package_id']))
            # Persist correlation before POST; never repeat an uncertain blank-field submission.
            self.store.update(order['id'],credentials=generation)
            account = self.panel.create_account(str(order['plan']['package_id']),'','','',generation=generation)
            if not all(isinstance(account.get(key),str) and account[key] for key in ('username','password')):
                raise ValueError('Panel account confirmation mismatch')
            self.store.update(order['id'],status='fulfilled',credentials=account,message='Your account is ready.')
        except Exception as exc:
            if generation is None and not credentials and isinstance(exc,PanelError):
                # prepare_generation failed before any business POST. Preserve
                # this proof so retry can requeue this order, not a new trial.
                self.store.update(order['id'],credentials=dict(
                    generation_mode='panel',package_id=str(order['plan']['package_id']),
                    post_attempted=False,failure_stage='generation_preflight'))
            if generation and isinstance(exc,PanelError) and not isinstance(exc,ProvisioningUncertain):
                generation['post_attempted']=False
                self.store.update(order['id'],credentials=generation)
            reason = exc.reason if isinstance(exc,ProvisioningUncertain) else (
                'generation_preflight' if generation is None and not credentials else 'unclassified_error')
            log.error('Panel provisioning requires review for order %s (%s, %s)',order['id'],type(exc).__name__,reason)
            from .order_review import remember_reason
            remember_reason(self.store,order['id'],exc)
            self.store.update(order['id'],status='review',message='Your order needs a manual account check. Do not pay again. Contact support with your order ID.')
            if order['kind']=='trial':
                self.store.metadata('trial_recheck_after:'+order['id'],int(time.time())+120)

    def recover_interrupted(self):
        self.resellers.recover()
        for order in self.store.select('provisioning',10000):
            self.store.update(order['id'],status='review',message='An interrupted account request needs a manual check. Do not pay again.')
            from .order_review import remember_reason
            remember_reason(self.store,order['id'],text='The service restarted while this order was being prepared')

    def check_payments(self):
        started=time.monotonic()
        for order in self.store.select('pending',3):
            if order['txid'] and time.time()-order['last_check']>=20:
                self.verify_order(order_id=order['id'])
            if time.monotonic()-started>20: break

    def tick(self):
        # Synchronous helper for tests. The server uses independent workers.
        self.provision_pending()
        self.check_payments()
        self.provision_pending()

    def create_trial(self, telegram_id, another=False):
        """The customer's free trial. another=True starts the extra trial the owner allowed (see trial_grant)."""
        if type(telegram_id) is not int or telegram_id<=0: raise CheckoutError('Invalid Telegram user.')
        self.resellers.guard(telegram_id)
        if (self.resellers.member(telegram_id) or {}).get('status')=='active':
            raise CheckoutError('Use Reseller area → Create Trial for customer trials. Your reseller limits apply there.')
        plan = dict(id='trial',name='24-hour trial',package_id=str(self.config['trial_package_id']))
        daily_limit=self.config['trial_daily_limit']
        if another and not self.store.trial(telegram_id): another=False  # first trial ever: nothing to use up
        if another:
            used,previous=self.trial_grants.consume(telegram_id)
            if not used:
                current=self.store.trial(telegram_id)
                if current and current['status'] not in ('fulfilled','review'):return self.public(current)  # double tap: still preparing
                raise CheckoutError('You have no free trials left. Each paid order adds '+str(self.trial_grants.per_order())+' more.'
                                    if self.trial_grants.allowance(telegram_id)[0] else
                                    'There is no extra trial waiting for you. Contact support if you were expecting one.')
            if previous: plan['repeat_of']=previous
            daily_limit=10**9  # the owner allowed this one; the public daily allowance does not apply
        try:
            _, order = self.store.create(plan,dict(id='trial',network='none',decimals=0),0,telegram_id=telegram_id,daily_limit=daily_limit)
        except ValueError as exc: raise CheckoutError(str(exc)) from None
        return self.public(order)

    def trial_status(self, telegram_id):
        order = self.store.trial(telegram_id)
        return self.public(order) if order else None

    def retry_trial(self, telegram_id):
        if type(telegram_id) is not int or telegram_id<=0: raise CheckoutError('Invalid Telegram user.')
        self.resellers.guard(telegram_id)
        order = self.store.trial(telegram_id)
        if not order: raise CheckoutError('Start your trial first with /trial.')
        if order['status']!='review': return self.public(order)
        if (self.resellers.member(telegram_id) or {}).get('status')=='active':
            raise CheckoutError('Contact support to recover your existing retail trial. Create customer trials from the reseller menu.')
        credentials = order['credentials']
        if credentials and credentials.get('generation_mode')=='panel':
            if credentials.get('post_attempted',True):
                raise CheckoutError('This panel-generated trial needs support to identify its account. No second account will be created.')
            if self.config['mode']=='live' and not self.config['panel_writes']:
                raise CheckoutError('Panel account creation is disabled. No retry was queued.')
            retry_after=int(self.store.metadata('trial_recheck_after:'+order['id']) or '0')
            if time.time()<retry_after or not self.store.limit('trial-recheck:'+str(telegram_id),2,3600):
                raise CheckoutError('Please wait before checking this trial again.')
            self.store.resolve_trial_review(order['id'],telegram_id,clear_credentials=True)
            return self.public(self.store.get(order['id']))
        if not credentials or not credentials.get('username') or not credentials.get('password'):
            raise CheckoutError('This trial needs support to check its stored account details.')
        retry_after = int(self.store.metadata('trial_recheck_after:'+order['id']) or order['created_at']+120)
        if time.time()<retry_after or not self.store.limit('trial-recheck:'+str(telegram_id),2,3600):
            raise CheckoutError('Please wait before checking this trial again. Contact support if it remains unavailable.')
        try: account = self.panel.find_account(credentials['username'])
        except Exception:
            raise CheckoutError('The panel could not be checked safely. No retry was queued; please contact support.') from None
        if account is not None:
            if (account.get('username')!=credentials['username'] or
                    account.get('password')!=credentials['password'] or
                    account.get('package_id',str(order['plan']['package_id']))!=str(order['plan']['package_id'])):
                raise CheckoutError('The existing panel account needs support to verify it. No retry was queued.')
        elif self.config['mode']=='live' and not self.config['panel_writes']:
            raise CheckoutError('Panel account creation is disabled. No retry was queued.')
        self.store.resolve_trial_review(order['id'],telegram_id,account)
        return self.public(self.store.get(order['id']))

    def create_link_code(self, token):
        order = self.store.by_token(token)
        if not order or order['status']!='fulfilled': raise CheckoutError('An active account is required.')
        code = secrets.token_hex(8).upper()
        with self.store.connection() as db:
            db.execute('DELETE FROM links WHERE expires_at<? OR order_id=?',(int(time.time()),order['id']))
            db.execute('INSERT INTO links VALUES(?,?,?)',(digest(code),order['id'],int(time.time())+600))
        return code

    def link_account(self, code, telegram_id):
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM links WHERE code_hash=? AND expires_at>=?',(digest(code.upper()),int(time.time()))).fetchone()
            if not row: raise CheckoutError('Linking code is invalid or expired.')
            existing=db.execute('SELECT telegram_id FROM account_links WHERE order_id=?',(row['order_id'],)).fetchone()
            if existing and existing[0]!=telegram_id: raise CheckoutError('This account is already linked. Contact support to change it.')
            db.execute('INSERT OR IGNORE INTO account_links VALUES(?,?)',(telegram_id,row['order_id']))
            db.execute('DELETE FROM links WHERE code_hash=?',(digest(code.upper()),))
            order_id=row['order_id']
        return self.public(self.store.get(order_id),credentials=False)

    def linked_accounts(self, telegram_id):
        with self.store.connection() as db:
            ids=[row[0] for row in db.execute('SELECT order_id FROM account_links WHERE telegram_id=?',(telegram_id,))]
        return [self.public(self.store.get(order_id),credentials=False) for order_id in ids]
