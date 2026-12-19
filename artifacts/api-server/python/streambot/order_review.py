"""Owner go-ahead for a paid order stuck in review.

The order is only ever finished or re-queued after the panel itself has been read, so the
go-ahead cannot extend a line twice or create a second account:

* renewal / trial upgrade: the line's expiry on the panel shows whether the extension was
  applied. Applied -> the order is completed as delivered. Not applied -> the same order is
  re-queued and the worker extends it once.
* new membership: the saved pre-creation snapshot shows whether an account appeared. Nothing
  submitted or nothing new -> re-queued. Exactly one unclaimed new line -> offered to the owner
  to attach. Anything else is left for a manual check.
"""
import json
import re
import time

from .panel import PanelError, panel_lock
from .service import CheckoutError

DAY = 86400
REASON_KEY = 'review_reason:'
RENEWED = 'Your membership has been extended. Same login, new expiry.'
UPGRADED = 'Your trial login is now a paid membership. Same login, new expiry.'
QUEUED = 'Support checked your order and it is being prepared now. Do not pay again.'


def remember_reason(store, order_id, exc=None, text=None):
    """Keep why an order went to review. Only our own PanelError wording is stored, never raw provider output."""
    if text is None:
        text = str(exc) if isinstance(exc, PanelError) else 'Unexpected error (' + type(exc).__name__ + ')'
    store.metadata(REASON_KEY + order_id, text[:300])


class OrderReview:
    def __init__(self, service):
        self.service = service; self.store = service.store; self.config = service.config

    # ---- cheap checks (no panel traffic): used by the order page on every refresh ------------
    def eligible(self, db, row):
        """(True, '') when the go-ahead applies, else (False, why not)."""
        if not row or row['kind'] != 'paid' or row['status'] != 'review':
            return False, 'Only a paid order in review can be given the go-ahead.'
        plan = json.loads(row['plan_json'])
        if plan.get('reseller_purchase'):
            return False, 'Credit purchases are settled from the reseller pages.'
        paid = db.execute('SELECT 1 FROM payments WHERE order_id=?', (row['id'],)).fetchone()
        if not paid and not plan.get('admin_grant'):
            return False, 'No verified payment is recorded for this order.'
        if self.config['mode'] == 'live' and not self.config.get('panel_writes'):
            return False, 'Panel writes are switched off, so nothing can be delivered yet.'
        return True, ''

    def reason(self, order_id):
        return self.store.metadata(REASON_KEY + order_id) or ''

    # ---- the go-ahead ------------------------------------------------------------------------
    def resolve(self, actor, order_id, attach_panel_id=None):
        self.service.accounts.admin(actor)
        if not isinstance(order_id, str) or not re.fullmatch(r'[a-f0-9]{24}', order_id):
            raise CheckoutError('Order not found.')
        if attach_panel_id is not None and (not isinstance(attach_panel_id, str) or not re.fullmatch(r'[1-9][0-9]{0,18}', attach_panel_id)):
            raise CheckoutError('Invalid panel line.')
        # The panel lock keeps the provisioning worker out while the line is read and the order is settled.
        with panel_lock(self.service.panel):
            with self.store.connection() as db:
                row = db.execute('SELECT * FROM orders WHERE id=?', (order_id,)).fetchone()
                ok, why = self.eligible(db, row)
                if not ok: raise CheckoutError(why)
            order = self.store.decode(row)
            try:
                if order['plan'].get('renew_of'):
                    if attach_panel_id: raise CheckoutError('This order extends an existing login; there is no line to attach.')
                    plan = self._renewal(order)
                else:
                    plan = self._creation(order, attach_panel_id)
            except PanelError as exc:
                raise CheckoutError('The panel check did not complete, so nothing was changed: ' + str(exc) + '.') from None
            if plan['outcome'] == 'confirm':
                return dict(orderId=order_id, outcome='confirm', message=plan['note'], panelId=plan['panel_id'])
            self._apply(actor, order_id, plan)
        return dict(orderId=order_id, outcome=plan['outcome'], message=plan['note'], panelId='')

    def _apply(self, actor, order_id, plan):
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            if plan['outcome'] == 'fulfilled':
                changed = db.execute("UPDATE orders SET status='fulfilled',credentials=?,message=? WHERE id=? AND kind='paid' AND status='review'",
                                     (self.store.seal(plan['credentials']), plan['message'], order_id)).rowcount
            else:
                keep = '' if plan.get('keep_credentials') else 'credentials=NULL,'
                changed = db.execute("UPDATE orders SET " + keep + "status='paid',message=? WHERE id=? AND kind='paid' AND status='review'",
                                     (QUEUED, order_id)).rowcount
            if changed != 1: raise CheckoutError('This order changed while it was being checked. Nothing was done; open it again.')
            self.service.accounts.audit(db, actor, 'order_review_go_ahead', order_id, 'Owner go-ahead after panel check',
                                        dict(outcome=plan['outcome'], evidence=plan['evidence']))
            db.execute('DELETE FROM metadata WHERE key=?', (REASON_KEY + order_id,))

    # ---- sorted out off platform ---------------------------------------------------------------
    OFF_PLATFORM = 'Sorted out directly with support.'

    def close_off_platform(self, actor, order_id):
        """Take a paid order out of review without doing anything: the owner dealt with it outside the platform.

        Nothing is created or extended on the panel and the customer is not messaged. The order is kept
        as completed with no login of its own, so it stops counting as review and never shows as a subscription.
        """
        self.service.accounts.admin(actor)
        if not isinstance(order_id, str) or not re.fullmatch(r'[a-f0-9]{24}', order_id): raise CheckoutError('Order not found.')
        with panel_lock(self.service.panel):  # never while the worker is part-way through this order
            with self.store.connection() as db:
                db.execute('BEGIN IMMEDIATE')
                row = db.execute('SELECT * FROM orders WHERE id=?', (order_id,)).fetchone()
                if not row or row['kind'] != 'paid' or row['status'] != 'review':
                    raise CheckoutError('Only a paid order in review can be marked as sorted off platform.')
                plan = json.loads(row['plan_json'])
                plan['off_platform'] = dict(at=int(time.time()))
                self.service.accounts.audit(db, actor, 'order_sorted_off_platform', order_id, 'Owner marked the order as sorted out off platform', {})
                db.execute("UPDATE orders SET status='fulfilled',credentials=NULL,plan_json=?,message=? WHERE id=? AND status='review'",
                           (json.dumps(plan), self.OFF_PLATFORM, order_id))
                # Nothing was delivered here, so neither the customer nor the owner's alert bot is told it was.
                db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', ('tg_notice:' + order_id, 'fulfilled:' + self.OFF_PLATFORM))
                db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', ('admin_notice:' + order_id, 'fulfilled'))
                db.execute('DELETE FROM metadata WHERE key=?', (REASON_KEY + order_id,))
        return dict(orderId=order_id, outcome='closed', panelId='',
                    message='The order is out of review. Nothing was changed on the panel and the customer was not messaged.')

    # ---- renewal / trial upgrade ---------------------------------------------------------------
    def _known_expiry(self, original):
        """The latest expiry our own records hold for the login an order extends."""
        def expiry(order):
            months = None if order['kind'] == 'trial' else int(order['plan'].get('months') or 1)
            return self.service.accounts.expiry(order['created_at'], order.get('credentials'), months)
        known = expiry(original)
        with self.store.connection() as db:
            rows = db.execute("SELECT * FROM orders WHERE kind='paid' AND status='fulfilled'").fetchall()
        for row in rows:
            if json.loads(row['plan_json']).get('renew_of') == original['id']:
                known = max(known, expiry(self.store.decode(row)))
        return known

    def _renewal(self, order):
        plan = order['plan']
        original = self.store.get(plan['renew_of'])
        credentials = dict((original or {}).get('credentials') or {})
        panel_id = str(credentials.get('panel_id') or '')
        if not original or original['status'] != 'fulfilled' or not panel_id or panel_id != str(plan.get('renew_panel_id')):
            raise CheckoutError('The login this order extends no longer matches our records. Nothing was changed; use Add subscription instead.')
        months = int(plan['months'])
        known = self._known_expiry(original)
        current = self.service.resellers.ops.provider.read(panel_id)
        if current['status'] == 'disabled':
            raise CheckoutError('The line is disabled on the panel. Nothing was changed; enable it there first.')
        now_expiry = int(current['expires_at'])
        evidence = dict(panel_id=panel_id, recorded_expiry=known, panel_expiry=now_expiry, months=months)
        when = time.strftime('%d %b %Y', time.gmtime(now_expiry))
        if now_expiry <= known + 2 * DAY:
            return dict(outcome='queued', evidence=evidence,
                        note='The panel shows the line has not been extended yet (expires ' + when + '). '
                             'The order is queued again and the extension will be applied once; the customer is told in Telegram.')
        if now_expiry >= max(known, order['created_at']) + months * 28 * DAY - 2 * DAY:
            credentials.update(expires_at=now_expiry, renewed_at=int(time.time()), renewed_from=plan['renew_of'])
            return dict(outcome='fulfilled', evidence=evidence, credentials=credentials,
                        message=UPGRADED if plan.get('trial_upgrade') else RENEWED,
                        note='The panel shows the extension was already applied (line now expires ' + when + '). '
                             'The order is marked delivered without extending again; the customer is told in Telegram.')
        raise CheckoutError('The line now expires ' + when + ', which matches neither "not extended" nor "extended by ' + str(months) +
                            (' month' if months == 1 else ' months') + '". Nothing was changed; check the line on the panel.')

    # ---- new membership ------------------------------------------------------------------------
    def _claimed(self, except_id):
        """Panel line IDs that already belong to another order or reseller subscription."""
        ids = set()
        with self.store.connection() as db:
            for row in db.execute('SELECT id,credentials FROM orders WHERE credentials IS NOT NULL').fetchall():
                if row['id'] == except_id: continue
                try: details = self.store.unseal(row['credentials'])
                except Exception: continue
                if isinstance(details, dict) and details.get('panel_id'): ids.add(str(details['panel_id']))
            if self.service.resellers.ready:
                for row in db.execute('SELECT provider_id FROM rs_subscriptions WHERE provider_id IS NOT NULL').fetchall():
                    ids.add(str(row['provider_id']))
        return ids

    def _creation(self, order, attach_panel_id):
        details = order.get('credentials') or {}
        snapshot = details.get('before_ids')
        uncertain = details.get('generation_mode') == 'panel' and details.get('post_attempted', True)
        if not uncertain:
            # Nothing was submitted (the pre-submission marker is saved before every creation request),
            # or a legacy order whose stored login the worker looks up on the panel before creating.
            if attach_panel_id: raise CheckoutError('No account request was sent for this order, so there is no line to attach.')
            return dict(outcome='queued', evidence=dict(stage='not_submitted'), keep_credentials=bool(details.get('username')),
                        note='No account request had been sent for this order. It is queued again and the account will be created once; '
                             'the customer gets the login in Telegram.')
        if not isinstance(snapshot, list):
            raise CheckoutError('An account request may have been sent and there is no snapshot to identify it. '
                                'Nothing was changed; find the line on the panel.')
        after = self.service.panel.account_snapshot()
        candidates = sorted(set(after) - set(snapshot) - self._claimed(order['id']), key=int)
        evidence = dict(stage='submitted', candidates=candidates)
        if not candidates:
            if attach_panel_id: raise CheckoutError('That line is no longer available. Nothing was changed.')
            return dict(outcome='queued', evidence=evidence,
                        note='The panel has no new unclaimed line since this order was attempted, so no account was created. '
                             'It is queued again and the account will be created once.')
        if len(candidates) > 1:
            raise CheckoutError(str(len(candidates)) + ' unclaimed lines were created on the panel since this order was attempted '
                                '(IDs ' + ', '.join(candidates[:6]) + '). Nothing was changed; identify the right one on the panel.')
        account = self.service.panel.verify_account(after[candidates[0]], str(order['plan']['package_id']))
        if attach_panel_id != candidates[0]:
            if attach_panel_id: raise CheckoutError('The panel check found a different line. Nothing was changed; start again.')
            return dict(outcome='confirm', panel_id=candidates[0], evidence=evidence,
                        note='An account request was sent for this order and exactly one unclaimed line has appeared on the panel since: "' +
                             account['username'] + '" (ID ' + candidates[0] + '). If that is this customer\'s account, attach it. '
                             'No new account will be created.')
        return dict(outcome='fulfilled', evidence=evidence, credentials=account, message='Your account is ready.',
                    note='Line "' + account['username'] + '" is attached to this order and marked delivered; the customer gets the login in Telegram.')
