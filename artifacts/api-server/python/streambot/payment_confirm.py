"""Owner confirmation of a payment the bot would not accept automatically.

A customer who pays after the quote expired, or pays an old quote, is refused by the normal check.
Here the owner supplies the transaction ID. The chain is still read: the transaction must be a real,
confirmed payment of this order's coin to this order's wallet, and must not have paid for anything
else. Only the quote's time window is waived, and a short amount needs a second, explicit yes.
"""
import json
import re
import time

from .config import display_units
from .service import CheckoutError


class PaymentConfirm:
    def __init__(self, service):
        self.service = service; self.store = service.store

    @staticmethod
    def eligible(row):
        asset = json.loads(row['asset_json'])
        return row['kind'] == 'paid' and row['status'] == 'pending' and asset.get('network') not in (None, '', 'none')

    def used(self, db, order_id, network, txid):
        """Another order this transaction already belongs to, or None."""
        row = db.execute('SELECT order_id FROM payments WHERE network=? AND lower(txid)=? AND order_id!=?', (network, txid.lower(), order_id)).fetchone()
        if row: return row['order_id']
        row = db.execute("SELECT id FROM orders WHERE lower(txid)=? AND id!=? AND status IN ('paid','provisioning','fulfilled','review')",
                         (txid.lower(), order_id)).fetchone()
        if row: return row['id']
        if self.service.resellers.ready:
            row = db.execute('SELECT id FROM rs_purchases WHERE payment_reference=? AND id!=?', ((network + ':' + txid).casefold(), order_id)).fetchone()
            if row: return row['id']
        return None

    def proof(self, order, txid):
        from .chains import ChainUnavailable, PaymentPending, PaymentRejected
        asset = dict(order['asset'])
        asset['rpc_url'] = self.service.config['assets'][asset['id']].get('rpc_url', '')
        try:
            proof = self.service.verifier.verify(asset, txid, 0, int(time.time()))
        except PaymentPending:
            raise CheckoutError('That transaction is not confirmed on the blockchain yet. Nothing was changed; try again in a few minutes.') from None
        except PaymentRejected as exc:
            raise CheckoutError('That transaction is not a ' + asset['symbol'] + ' payment to your ' + asset['network'] +
                                ' wallet (' + str(exc) + '). Nothing was changed.') from None
        except ChainUnavailable:
            raise CheckoutError('The blockchain could not be checked just now. Nothing was changed; try again shortly.') from None
        if proof.get('network') != asset['network'] or type(proof.get('amount_units')) is not int or proof['amount_units'] <= 0:
            raise CheckoutError('The blockchain check did not return a usable payment. Nothing was changed.')
        return proof

    def confirm(self, actor, order_id, txid, accept_units=None):
        self.service.accounts.admin(actor)
        if not isinstance(order_id, str) or not re.fullmatch(r'[a-f0-9]{24}', order_id): raise CheckoutError('Order not found.')
        txid = txid.strip() if isinstance(txid, str) else ''
        if not re.fullmatch(r'[A-Za-z0-9]{32,100}', txid): raise CheckoutError('Paste the transaction ID only, not an explorer link.')
        with self.store.connection() as db:
            row = db.execute('SELECT * FROM orders WHERE id=?', (order_id,)).fetchone()
            if not row or not self.eligible(row): raise CheckoutError('Only an order that is still awaiting payment can be confirmed this way.')
            order = self.store.decode(row)
            network = order['asset']['network']
            if network == 'ethereum': txid = txid.lower()
            other = self.used(db, order_id, network, txid)
        if other: raise CheckoutError('That transaction already paid for order ' + other + '. Nothing was changed.')
        proof = self.proof(order, txid)
        asset = order['asset']; amount = lambda units: display_units(units, asset['decimals']) + ' ' + asset['symbol']
        received = proof['amount_units']; quoted = int(order['amount_units'])
        low, _ = self.service.tolerance_range(order)
        when = time.strftime('%d %b %Y %H:%M UTC', time.gmtime(proof['block_time'])) if type(proof.get('block_time')) is int else 'an unknown time'
        facts = 'Received ' + amount(received) + ' on ' + when + '; the order asks for ' + amount(quoted) + '.'
        if received < low and accept_units != str(received):
            return dict(orderId=order_id, outcome='confirm', receivedUnits=str(received),
                        message=facts + ' That is ' + amount(quoted - received) + ' short. Confirm only if you accept the smaller amount.')
        reason = 'Owner confirmed on the dashboard after an on-chain check: received ' + amount(received) + ', quoted ' + amount(quoted)
        purchase = order['plan'].get('reseller_purchase')
        if purchase:
            self.service.resellers.finance.grant(order_id, actor=actor, reference=network + ':' + txid, reason=reason)
            done = str(purchase['package']['credits']) + ' credits were added to the reseller\'s balance.'
        else:
            with self.store.connection() as db:
                db.execute('BEGIN IMMEDIATE')
                other = self.used(db, order_id, network, txid)
                if other: raise CheckoutError('That transaction already paid for order ' + other + '. Nothing was changed.')
                self.service.accounts.audit(db, actor, 'manual_payment', order_id, reason, dict(reference=network + ':' + txid))
                changed = db.execute("UPDATE orders SET status='paid',txid=?,message='Payment confirmed by support. Preparing your account.' "
                                     "WHERE id=? AND kind='paid' AND status='pending'", (txid, order_id)).rowcount
                if changed != 1: raise CheckoutError('This order changed while it was being checked. Nothing was done; open it again.')
                db.execute('INSERT INTO payments VALUES(?,?,?,?)', (network, txid, order_id, json.dumps(proof)))
            done = 'The order is queued and the account is being prepared.'
        return dict(orderId=order_id, outcome='confirmed', receivedUnits=str(received),
                    message=facts + ' ' + done + ' The customer is told in Telegram.')
