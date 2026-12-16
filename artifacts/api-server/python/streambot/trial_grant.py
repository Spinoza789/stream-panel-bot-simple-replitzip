"""Owner permission for one customer to take another free trial.

One trial per customer is enforced by the trial order holding the customer's Telegram ID. The
owner's permission changes nothing by itself. When the customer starts the extra trial in the bot,
the earlier trial is detached from that ID (it stays in their history through account_links) and a
new trial order is created. Each permission is used once.
"""
import time

from .service import CheckoutError

KEY = 'trial_grant:'
FINISHED = ('fulfilled', 'review')


class TrialGrants:
    def __init__(self, service):
        self.service = service; self.store = service.store

    def pending(self, telegram_id):
        return bool(telegram_id) and self.store.metadata(KEY + str(telegram_id)) is not None

    def state(self, telegram_id):
        """('none' | 'available' | 'granted', explanation) for the dashboard."""
        if type(telegram_id) is not int or telegram_id <= 0:
            return 'none', 'This order is not linked to a Telegram customer.'
        if self.pending(telegram_id):
            return 'granted', 'Another trial is allowed. It starts when the customer taps Start another free trial in the bot.'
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
            if not db.execute('SELECT value FROM metadata WHERE key=?', (KEY + str(telegram_id),)).fetchone():
                return False, None
            row = db.execute('SELECT id,status FROM orders WHERE telegram_id=?', (telegram_id,)).fetchone()
            if row and row['status'] not in FINISHED:
                return False, None  # still being prepared: the permission is kept for later
            if row:
                db.execute('UPDATE orders SET telegram_id=NULL WHERE id=?', (row['id'],))
                db.execute('INSERT OR IGNORE INTO account_links VALUES(?,?)', (telegram_id, row['id']))
            db.execute('DELETE FROM metadata WHERE key=?', (KEY + str(telegram_id),))
            return True, row['id'] if row else None
