"""Owner change of what an unpaid order is for.

A customer sometimes opens an order for one plan and then pays for another (say 12 months with
one connection ordered, two connections paid). Before the payment is confirmed the owner can
point the order at the plan that was actually paid for. The order is re-priced at the exchange
rate it was quoted at, so the amount it asks for is what that plan cost the customer at the time.

Only orders still awaiting payment can be changed: nothing has been delivered for them yet, so
no panel account is touched here. Delivery later creates (or, for a renewal, extends) the account
with the new plan's length and connections.
"""
import json
import re
import time
from decimal import Decimal, ROUND_HALF_UP, ROUND_UP

from .config import display_units
from .service import CheckoutError


class OrderPlan:
    def __init__(self, service):
        self.service = service; self.store = service.store

    @staticmethod
    def eligible(row):
        plan = json.loads(row['plan_json'])
        return (row['kind'] == 'paid' and row['status'] == 'pending' and not plan.get('reseller_purchase')
                and 'fx_rate' in plan and 'crypto_base_units' in plan)

    def plans(self):
        return [p for p in self.service.config['plans'] if p.get('active', True) and 'gbp_price' in p]

    @staticmethod
    def label(plan):
        return plan['name'] + ' · ' + plan.get('detail', str(plan.get('connections', 1)) + ' connections')

    def priced(self, row, plan):
        """(base units, amount units) of `plan` at the rate this order was quoted at, keeping its identifying suffix."""
        old = json.loads(row['plan_json']); asset = json.loads(row['asset_json'])
        base = int((Decimal(plan['gbp_price']) * Decimal(old['fx_rate']) * 10 ** asset['decimals']).to_integral_value(rounding=ROUND_UP))
        suffix = max(0, int(row['amount_units']) - int(old['crypto_base_units']))
        return base, base + suffix

    def options(self, row):
        if not self.eligible(row): return []
        current = json.loads(row['plan_json']); asset = json.loads(row['asset_json'])
        return [dict(planId=p['id'], label=self.label(p), months=int(p['months']), connections=int(p.get('connections', 1)),
                     amount=display_units(self.priced(row, p)[1], asset['decimals']), current=p['id'] == current.get('id'))
                for p in self.plans()]

    def matching(self, row, received):
        """The plan whose price the received amount fits (within the order's tolerance), or None."""
        if not self.eligible(row): return None
        old = json.loads(row['plan_json'])
        under, over = int(old.get('tolerance_under_units', 0)), int(old.get('tolerance_over_units', 0))
        fits = [p for p in self.plans() if self.priced(row, p)[1] - under <= received <= self.priced(row, p)[1] + over]
        return min(fits, key=lambda p: abs(self.priced(row, p)[1] - received)) if fits else None

    def change(self, actor, order_id, plan_id):
        self.service.accounts.admin(actor)
        if not isinstance(order_id, str) or not re.fullmatch(r'[a-f0-9]{24}', order_id): raise CheckoutError('Order not found.')
        new = next((p for p in self.plans() if p['id'] == plan_id), None)
        if not new: raise CheckoutError('Choose one of the plans on sale.')
        with self.store.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM orders WHERE id=?', (order_id,)).fetchone()
            if not row or not self.eligible(row):
                raise CheckoutError('Only an order that is still awaiting payment can be changed. Nothing was changed.')
            old = json.loads(row['plan_json']); asset = json.loads(row['asset_json'])
            if old.get('id') == new['id']: raise CheckoutError('The order is already for that plan.')
            base, amount = self.priced(row, new)
            # Keep the figure unique among open quotes so it still identifies this order.
            quantum = 10 ** max(0, asset['decimals'] - 8)
            taken = {int(r[0]) for r in db.execute("SELECT amount_units FROM orders WHERE id!=? AND status='pending' AND expires_at>=?", (order_id, int(time.time()))).fetchall()}
            while amount in taken: amount += quantum
            plan = dict(old)
            for key in ('id', 'months', 'connections', 'package_id', 'gbp_price'):
                if key in new: plan[key] = new[key]
            months = int(new['months'])
            if old.get('renew_of'):
                plan['name'] = new['name'] + ' renewal'
                plan['detail'] = 'Extends your current login by ' + str(months) + (' month' if months == 1 else ' months')
            else:
                plan['name'] = new['name']; plan['detail'] = new.get('detail', '')
            for key in ('discount_code', 'discount_pence'): plan.pop(key, None)  # the owner sets the plan at its list price
            plan['crypto_base_units'] = str(base)
            if 'gbp_usd_rate' in old:
                plan['usd_price'] = str((Decimal(new['gbp_price']) * Decimal(old['gbp_usd_rate'])).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))
            plan['changed_from'] = dict(id=old.get('id'), amount_units=str(row['amount_units']), at=int(time.time()))
            show = lambda units: display_units(units, asset['decimals']) + ' ' + asset['symbol']
            reason = 'Owner changed the order from %s (%s) to %s (%s)' % (self.label(old), show(int(row['amount_units'])), self.label(new), show(amount))
            self.service.accounts.audit(db, actor, 'order_plan_changed', order_id, reason, dict(previous=old.get('id'), plan=new['id']))
            changed = db.execute("UPDATE orders SET plan_json=?,amount_units=? WHERE id=? AND status='pending'", (json.dumps(plan), str(amount), order_id)).rowcount
            if changed != 1: raise CheckoutError('This order changed while it was being edited. Nothing was done; open it again.')
        return dict(orderId=order_id, planId=new['id'], amount=display_units(amount, asset['decimals']),
                    message='The order is now for ' + self.label(new) + ' and asks for ' + show(amount) + '. Nothing is delivered until the payment is confirmed.')
