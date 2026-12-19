"""The path an order has taken, for the owner's dashboard.

Two views of the same order:

* ``steps`` - the fixed stages (payment requested -> TXID provided -> payment verified ->
  delivered), each worked out from what the order holds right now, so it is right for old
  orders too;
* ``events`` - a dated log of what happened along the way. Things only the bot sees while
  it happens (a TXID being typed in, each status change) are noted as they occur in a
  sealed ``order_flow:<id>`` metadata entry; the rest (creation, rejected TXIDs, the
  on-chain payment, the owner's own actions) is read from where it is already kept.

Notes are best effort: failing to write one must never stop an order.
"""
import json
import logging
import time

log = logging.getLogger(__name__)
KEY = 'order_flow:'
KEEP = 60

STATUS_TEXT = {
    'paid': 'Payment accepted; account preparation queued',
    'provisioning': 'Account preparation started',
    'fulfilled': 'Delivered',
    'review': 'Stopped for manual review',
    'pending': 'Back to waiting for payment',
}
ADMIN_TEXT = {
    'order_resolved': 'You gave the go-ahead',
    'order_sorted_off_platform': 'You marked it sorted off platform',
    'payment_confirmed': 'You confirmed the payment',
    'manual_payment': 'You confirmed the payment',
    'order_plan_changed': 'Plan changed',
}


def note(store, order_id, kind, text='', txid=''):
    """Add one dated line to the order's log; repeats of the newest line are dropped."""
    try:
        saved = store.metadata(KEY + order_id)
        lines = store.unseal(saved) if saved else []
        if lines and (lines[-1]['kind'], lines[-1].get('txid', '')) == (kind, txid or '') and kind != 'status':
            return
        lines.append(dict(kind=kind, text=str(text)[:300], txid=str(txid or '')[:120], at=int(time.time())))
        store.metadata(KEY + order_id, store.seal(lines[-KEEP:]))
    except Exception as exc:
        log.warning('Could not note an order step (%s).', type(exc).__name__)


def noted(store, order_id):
    saved = store.metadata(KEY + order_id)
    return store.unseal(saved) if saved else []


def describe(service, row):
    """(steps, events) for one orders row."""
    store, order_id, status = service.store, row['id'], row['status']
    plan = json.loads(row['plan_json'])
    trial = row['kind'] == 'trial'
    now = int(time.time())
    failed = [] if trial else service.failed_txids(order_id)
    lines = noted(store, order_id)
    with store.connection() as db:
        payment = db.execute('SELECT txid,proof FROM payments WHERE order_id=?', (order_id,)).fetchone()
        from_bot = bool(db.execute('SELECT 1 FROM metadata WHERE key=?', ('tg_order:' + order_id,)).fetchone()) or trial
        admin = []
        if service.resellers.ready:
            admin = [dict(r) for r in db.execute('SELECT action,reason,created_at FROM rs_audit WHERE subject=? ORDER BY created_at LIMIT 30', (order_id,)).fetchall()]
    proof = json.loads(payment['proof']) if payment else {}
    asset = json.loads(row['asset_json']) if row['asset_json'] else {}
    where = 'Telegram bot' if from_bot else 'website checkout'

    events = []
    def add(at, kind, text, txid=''):
        events.append(dict(at=int(at or 0), kind=kind, text=text, txid=txid or ''))

    if trial:
        add(row['created_at'], 'created', 'Free trial requested in the Telegram bot')
    else:
        add(row['created_at'], 'created', 'Payment requested from the %s: %s, paying in %s' % (where, plan.get('name', 'order'), ' on '.join(x for x in (asset.get('symbol'), str(asset.get('network') or '').capitalize()) if x) or 'crypto'))
    for item in failed:
        add(item['at'], 'txid_rejected', 'TXID not accepted: ' + item['reason'], item['txid'])
    for line in lines:
        if line['kind'] == 'status':
            add(line['at'], 'status', STATUS_TEXT.get(line['text'], 'Status changed to ' + line['text']))
        else:
            add(line['at'], line['kind'], line['text'], line.get('txid', ''))
    if proof.get('block_time'):
        add(proof['block_time'], 'chain', 'Payment made on the blockchain', payment['txid'])
    for entry in admin:
        add(entry['created_at'], 'admin', ADMIN_TEXT.get(entry['action'], entry['action'].replace('_', ' ').capitalize()) + ': ' + entry['reason'])
    quiet = not trial and status == 'pending' and not row['txid'] and not failed and not any(l['kind'] == 'txid_submitted' for l in lines)
    if quiet and row['expires_at'] and row['expires_at'] < now:
        add(row['expires_at'], 'expired', 'The quote ran out and no TXID was ever provided')
    events.sort(key=lambda e: e['at'])

    def step(key, label, state, detail='', at=0, txid=''):
        return dict(key=key, label=label, state=state, detail=detail, at=int(at or 0), txid=txid or '')

    accepted = status in ('paid', 'provisioning', 'fulfilled', 'review')
    off_platform = bool(plan.get('off_platform'))
    credits = bool(plan.get('reseller_purchase'))
    if status == 'fulfilled':
        delivered = step('delivered', 'Sorted off platform' if off_platform else 'Credits added' if credits else 'Account delivered', 'done',
                         'Closed by you; nothing was delivered through the platform.' if off_platform else '',
                         next((e['at'] for e in reversed(events) if e['kind'] == 'status' and e['text'] == STATUS_TEXT['fulfilled']), 0))
    elif status == 'review':
        delivered = step('delivered', 'Delivery', 'problem', 'Stopped for a manual check. ' + ('Use Retry on this page.' if trial else 'It needs your go-ahead.'))
    elif accepted:
        delivered = step('delivered', 'Delivery', 'current', 'The account is being prepared.')
    else:
        delivered = step('delivered', 'Credits added' if credits else 'Account delivered', 'waiting')
    if trial:
        return [step('requested', 'Trial requested', 'done', 'In the Telegram bot.', row['created_at']), delivered], events

    steps = [step('requested', 'Payment requested', 'done', 'From the %s. The customer was shown the amount and wallet address.' % where, row['created_at'])]
    txid = (payment['txid'] if payment else None) or row['txid']
    submitted = next((l['at'] for l in reversed(lines) if l['kind'] == 'txid_submitted' and l.get('txid') == txid), 0)
    if txid:
        steps.append(step('txid', 'TXID provided', 'done', '', submitted, txid))
    elif accepted:
        steps.append(step('txid', 'TXID provided', 'done', 'Accepted without a transaction ID on record.'))
    elif failed:
        steps.append(step('txid', 'TXID provided', 'problem', '%d provided, none accepted. The customer can send another.' % len(failed), failed[-1]['at'], failed[-1]['txid']))
    elif row['expires_at'] and row['expires_at'] < now:
        steps.append(step('txid', 'No TXID provided', 'problem', 'The quote ran out without the customer sending a transaction ID. They may not have paid.', row['expires_at']))
    else:
        steps.append(step('txid', 'Waiting for a TXID', 'current', 'The customer has not sent a transaction ID yet.'))
    if accepted:
        steps.append(step('verified', 'Payment verified', 'done', '', proof.get('block_time') or 0))
    elif row['txid']:
        steps.append(step('verified', 'Checking the payment', 'current', row['message'] or 'Waiting for the blockchain.', row['last_check']))
    else:
        steps.append(step('verified', 'Payment verified', 'waiting'))
    steps.append(delivered)
    return steps, events
