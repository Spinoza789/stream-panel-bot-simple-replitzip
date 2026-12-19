"""Owner permission for one customer to take another free trial.

One trial per customer is enforced by the trial order holding the customer's Telegram ID. The
owner's permission changes nothing by itself. When the customer starts the extra trial in the bot,
the earlier trial is detached from that ID (it stays in their history through account_links) and a
new trial order is created. Each permission is used once.

Paying customers also earn trials without the owner doing anything: every delivered paid order
adds ``paid_trials_per_order`` (3 by default) extra 24-hour trials to the customer's allowance,
for as long as they have at least one delivered paid order. They start them from the same button.
Reseller credit packs and orders closed as sorted off platform earn nothing.
"""
import json
import time

from .service import CheckoutError

KEY = 'trial_grant:'
USED = 'trial_quota_used:'
FINISHED = ('fulfilled', 'review')


class TrialGrants:
    def __init__(self, service):
        self.service = service; self.store = service.store

    def pending(self, telegram_id):
        return bool(telegram_id) and self.store.metadata(KEY + str(telegram_id)) is not None

    def per_order(self):
        return int(self.service.config.get('paid_trials_per_order', 3))

    def _earned(self, db, telegram_id):
        rows = db.execute("SELECT o.plan_json FROM orders o JOIN account_links a ON a.order_id=o.id "
                          "WHERE a.telegram_id=? AND o.kind='paid' AND o.status='fulfilled'", (telegram_id,)).fetchall()
        plans = [json.loads(r['plan_json']) for r in rows]
        return self.per_order() * sum(1 for p in plans if not p.get('reseller_purchase') and not p.get('off_platform'))

    def _used(self, db, telegram_id):
        row = db.execute('SELECT value FROM metadata WHERE key=?', (USED + str(telegram_id),)).fetchone()
        return int(row['value']) if row and str(row['value']).isdigit() else 0

    def allowance(self, telegram_id):
        """(earned, used, left) of the trials a paying customer gets with their orders."""
        if type(telegram_id) is not int or telegram_id <= 0: return 0, 0, 0
        if (self.service.resellers.member(telegram_id) or {}).get('status') == 'active': return 0, 0, 0
        with self.store.connection() as db:
            earned, used = self._earned(db, telegram_id), self._used(db, telegram_id)
        return earned, used, max(0, earned - used)

    def offer(self, telegram_id):
        """The bot button label for an extra trial the customer may start now, or None."""
        if self.pending(telegram_id): return '🎁 Start another free trial'
        left = self.allowance(telegram_id)[2]
        if not left: return None
        trial = self.store.trial(telegram_id)
        if not trial or trial['status'] not in FINISHED: return None  # the ordinary trial button covers these
        return '🎁 Start a 24-hour trial (%d left)' % left

    def state(self, telegram_id):
        """('none' | 'available' | 'granted', explanation) for the dashboard."""
        if type(telegram_id) is not int or telegram_id <= 0:
            return 'none', 'This order is not linked to a Telegram customer.'
        if self.pending(telegram_id):
            return 'granted', 'Another trial is allowed. It starts when the customer taps Start another free trial in the bot.'
        earned, used, left = self.allowance(telegram_id)
        if left:
            return 'granted', ('As a paying customer they can start %d more 24-hour trial%s themselves in the bot (%d per paid order; %d of %d used).'
                               % (left, '' if left == 1 else 's', self.per_order(), used, earned))
        if (self.service.resellers.member(telegram_id) or {}).get('status') == 'active':
            return 'none', 'Resellers create trials from their reseller menu.'
        trial = self.store.trial(telegram_id)
        if not trial:
            return 'none', 'This customer has not used their free trial yet, so they can already request one in the bot.'
        if trial['status'] not in FINISHED:
            return 'none', 'This customer\'s trial is still being prepared.'
        return 'available', 'This customer has used their free trial.'

    def allow(self, actor, telegram_id):
        self.service.accounts.admin(actor)
        state, why = self.state(telegram_id)
        if state == 'granted': return
        if state != 'available': raise CheckoutError(why)
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            self.service.accounts.audit(db, actor, 'trial_allow_another', telegram_id, 'Owner allowed another free trial', {})
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (KEY + str(telegram_id), str(int(time.time()))))

    def consume(self, telegram_id):
        """Use the permission: detach the earlier trial so a new one can be created. Returns (used, earlier order ID)."""
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            granted = db.execute('SELECT value FROM metadata WHERE key=?', (KEY + str(telegram_id),)).fetchone()
            used = self._used(db, telegram_id)
            if not granted and self._earned(db, telegram_id) <= used:
                return False, None
            row = db.execute('SELECT id,status FROM orders WHERE telegram_id=?', (telegram_id,)).fetchone()
            if row and row['status'] not in FINISHED:
                return False, None  # still being prepared: the permission is kept for later
            if row:
                db.execute('UPDATE orders SET telegram_id=NULL WHERE id=?', (row['id'],))
                db.execute('INSERT OR IGNORE INTO account_links VALUES(?,?)', (telegram_id, row['id']))
            # The owner's one-off permission is spent first; otherwise one of the paid-order trials is.
            if granted: db.execute('DELETE FROM metadata WHERE key=?', (KEY + str(telegram_id),))
            else: db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (USED + str(telegram_id), str(used + 1)))
            return True, row['id'] if row else None
