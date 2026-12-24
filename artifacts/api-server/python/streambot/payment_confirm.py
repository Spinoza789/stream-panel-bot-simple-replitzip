"""Owner confirmation of a payment the bot would not accept automatically.

The owner supplies the transaction ID. The chain is read first and the owner is shown what was found:
the order's coin, a different coin sent to one of their wallets, or nothing. Whatever it shows, the owner
may confirm with a second step. The one rule kept: a transaction that already paid for another order
cannot pay again.
"""
import json
import re
import time

from . import wrong_coin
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
        text = txid.strip() if isinstance(txid, str) else ''
        with self.store.connection() as db:
            row = db.execute('SELECT * FROM orders WHERE id=?', (order_id,)).fetchone()
            if not row or not self.eligible(row): raise CheckoutError('Only an order that is still awaiting payment can be confirmed this way.')
            order = self.store.decode(row)
            network = order['asset']['network']
            # A bare hash, an explorer link or a hash missing its 0x are all tidied; anything else is kept as typed.
            found_network, txid = next(((n, self.service.extract_txid(text, n)) for n in [network, *self.service.TXID_SHAPES]
                                        if self.service.extract_txid(text, n)), (network, text))
            if not 3 <= len(txid) <= 120: raise CheckoutError('Enter the transaction ID or payment reference.')
            other = self.used(db, order_id, found_network, txid)
        if other: raise CheckoutError('That transaction already paid for order ' + other + '. Nothing was changed.')
        asset = order['asset']; amount = lambda units: display_units(units, asset['decimals']) + ' ' + asset['symbol']
        quoted = int(order['amount_units'])
        def ask(verdict, units, shown, message):
            return dict(orderId=order_id, outcome='confirm', verdict=verdict, receivedUnits=units, received=shown, message=message)
        proof = None; refusal = ''; wrong = None
        if accept_units != 'unverified':
            try: proof = self.proof(order, txid)
            except CheckoutError as exc:
                refusal = str(exc).replace(' Nothing was changed.', '').replace(' Nothing was changed;', ';')
                wrong = wrong_coin.find(self.service, asset, text)
        if wrong:
            paid_asset, proof = wrong
            network, txid = proof['network'], proof['txid']
            with self.store.connection() as db: other = self.used(db, order_id, network, txid)
            if other: raise CheckoutError('That transaction already paid for order ' + other + '. Nothing was changed.')
        if proof:
            received = proof['amount_units']
            shown = wrong_coin.received(wrong[0], proof) if wrong else amount(received)
            when = time.strftime('%d %b %Y %H:%M UTC', time.gmtime(proof['block_time'])) if type(proof.get('block_time')) is int else 'an unknown time'
            facts = 'Received ' + shown + ' on ' + when + '; the order asks for ' + amount(quoted) + '.'
        else:
            received = 'unverified'; shown = ''
            facts = 'Not verified on the blockchain.'
        if wrong:
            verdict = 'other'
            note = ' This is a different coin, so check the amount is worth what the order asks before confirming.'
        elif proof:
            low, high = self.service.tolerance_range(order)
            verdict = 'short' if received < low else 'over' if received > high else 'match'
            if verdict == 'match': note = ' The amount matches this order.'
            else:
                note = (' That is ' + amount(quoted - received) + ' short.' if verdict == 'short' else ' That is ' + amount(received - quoted) + ' more than the order asks for.')
                from .order_plan import OrderPlan
                plans = OrderPlan(self.service); fit = plans.matching(row, received)
                if fit and fit['id'] != order['plan'].get('id'):
                    note += ' The amount matches ' + plans.label(fit) + ': change the plan on this order first if that is what they paid for.'
                elif verdict == 'short': note += ' Confirm only if you accept the smaller amount.'
                else: note += ' Confirming delivers this order\'s plan as it stands.'
        else:
            verdict = 'unverified'
            note = (' ' + refusal if refusal else '') + ' Confirm only if you have seen the money arrive.'
        if accept_units != str(received):
            # Always show the owner what was found first; the second call must name the same figure.
            return ask(verdict, str(received), shown, facts + note)
        if not proof: proof = dict(network=network, txid=txid, owner_confirmed_without_check=True)
        reason = ('Owner confirmed on the dashboard after an on-chain check: received ' + shown if shown else
                  'Owner confirmed on the dashboard without an on-chain check') + ', quoted ' + amount(quoted)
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
        return dict(orderId=order_id, outcome='confirmed', verdict=verdict, receivedUnits=str(received), received=shown,
                    message=facts + ' ' + done + ' The customer is told in Telegram.')
