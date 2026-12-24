"""A payment that reached the owner's wallet in a different coin from the one the order asked for.

Nothing is accepted automatically: the two coins are not priced against each other. The owner is told,
and confirms the order on the dashboard if the amount is right.
"""
import logging
import time

from .config import display_units

log = logging.getLogger(__name__)
NOTICE = 'wrong_coin:'


def find(service, asset, text, other_networks_only=False):
    """(asset, proof) when the transaction paid one of the owner's other coins, else None."""
    from .chains import ChainUnavailable, PaymentPending, PaymentRejected
    for asset_id, other in service.config['assets'].items():
        if asset_id == asset.get('id') or not other.get('enabled', True): continue
        if other_networks_only and other['network'] == asset.get('network'): continue
        txid = service.extract_txid(text, other['network'])
        if not txid: continue
        try: proof = service.verifier.verify(dict(other), txid, 0, int(time.time()))
        except (PaymentPending, PaymentRejected, ChainUnavailable): continue
        if (isinstance(proof, dict) and proof.get('network') == other['network']
                and type(proof.get('amount_units')) is int and proof['amount_units'] > 0):
            return other, proof
    return None


def received(asset, proof):
    return display_units(proof['amount_units'], asset['decimals']) + ' ' + asset['symbol']


def flag(service, order, text, other_networks_only=False):
    """Tell the owner about an unused wrong-coin payment on a pending order. True when it was one."""
    from .payment_confirm import PaymentConfirm
    if order['kind'] != 'paid': return False
    try:
        found = find(service, order['asset'], text, other_networks_only)
        if not found: return False
        other, proof = found
        with service.store.connection() as db:
            if PaymentConfirm(service).used(db, order['id'], proof['network'], proof['txid']): return False
    except Exception as exc:  # an extra check must never stop normal payment checking
        log.warning('Could not check for a payment in another coin (%s).', type(exc).__name__)
        return False
    asked = order['asset']
    paid_in = other['symbol'] + ' (' + other['network'] + ')'
    message = ('We can see your payment, but it was sent in ' + paid_in + ' instead of ' + asked['symbol'] + ' (' + asked['network'] +
               '). Support has been told and will confirm it. Do not pay again.')
    txid = proof['txid']
    service.remember_failed_txid(order['id'], txid, 'Paid in ' + paid_in + ': received ' + received(other, proof) +
                                 '. Press Confirm payment if this is right.', alert=False)
    with service.store.connection() as db:
        db.execute("UPDATE orders SET txid=NULL,message=? WHERE id=? AND status='pending'", (message, order['id']))
    key = NOTICE + order['id'] + ':' + txid
    if not service.store.metadata(key) and notify(service, order, other, proof):
        service.store.metadata(key, str(int(time.time())))
    return True


def notify(service, order, other, proof):
    asset = order['asset']
    when = time.strftime('%d %b %Y %H:%M UTC', time.gmtime(proof['block_time'])) if type(proof.get('block_time')) is int else 'unknown'
    worth = ''
    try:
        units = proof['amount_units'] / 10 ** other['decimals']
        worth = ' (about $%.2f at the current rate)' % (units / float(service.rates.snapshot(other['symbol'])['crypto_per_usd']))
    except Exception:
        pass
    text = '\n'.join(['⚠️ Payment in a different coin',
                      str(order['plan'].get('name', 'Order')),
                      'Asked: ' + display_units(order['amount_units'], asset['decimals']) + ' ' + asset['symbol'] + ' (' + asset['network'] + ')',
                      'Received: ' + received(other, proof) + ' (' + other['network'] + ')' + worth,
                      'Paid on: ' + when + ('. This is BEFORE the order was made, so check it is theirs.' if type(proof.get('block_time')) is int
                                           and proof['block_time'] < order['created_at'] else ''),
                      'Order: ' + order['id'],
                      'TXID: ' + proof['txid'],
                      '',
                      'Not confirmed yet. If it is right, open the order on the dashboard, press Confirm payment and paste this TXID.'])
    admin = service.config.get('support_admin_id')
    if not admin: return False
    owner_bot = service.admin_bot
    if owner_bot is not None:
        try:
            owner_bot.send(text, parse_mode=None)
            return True
        except Exception as exc:
            log.warning('Owner bot could not send a wrong-coin alert (%s).', type(exc).__name__)
    if not (service.config.get('telegram_enabled') and service.config.get('bot_token')): return False
    try:
        from .bot import TelegramBot
        TelegramBot(service).api('sendMessage', {'chat_id': admin, 'text': text})
        return True
    except Exception as exc:
        log.warning('Could not send a wrong-coin alert (%s).', type(exc).__name__)
        return False
