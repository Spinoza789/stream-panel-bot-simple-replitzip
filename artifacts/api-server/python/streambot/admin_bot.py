"""A second, private Telegram bot for the owner: tickets, orders and failed transactions.

It talks only to SUPPORT_ADMIN_ID. Customers never see it; the customer bot keeps doing its job.
Order alerts are driven from the orders table, so they cover every route an order can take
(on-chain verification, manual confirmation, dashboard go-ahead). Each stage is announced once.
"""
import logging
import re
import time
from html import escape

import requests

from .config import display_units
from .service import CheckoutError
from .store import digest

log = logging.getLogger(__name__)
NOTICE = 'admin_notice:'
STAGE = "CASE WHEN o.status='provisioning' THEN 'paid' ELSE o.status END"
WATCHED = "o.status IN ('paid','provisioning','fulfilled','review')"


class AdminBot:
    SCAN_EVERY = 5
    BATCH = 20

    def __init__(self, service, api=None):
        self.service = service; self.store = service.store
        self.http = requests.Session(); self.api = api or self.call
        self.quiet_until = 0
        service.admin_bot = self

    @property
    def admin(self): return self.service.config.get('support_admin_id')

    def call(self, method, payload):
        from .bot import TelegramError
        # Do not log URLs: the bot token is part of the URL.
        try:
            response = self.http.post('https://api.telegram.org/bot' + self.service.config['admin_bot_token'] + '/' + method, json=payload, timeout=35)
            result = response.json()
            if not response.ok or not result.get('ok'):
                raise TelegramError(result.get('error_code', response.status_code), method, (result.get('parameters') or {}).get('retry_after', 300), result.get('description', ''))
            return result['result']
        except (requests.RequestException, ValueError): raise TelegramError(method=method) from None

    def send(self, text, parse_mode='HTML'):
        payload = {'chat_id': self.admin, 'text': text[:4000], 'link_preview_options': {'is_disabled': True}}
        if parse_mode: payload['parse_mode'] = parse_mode
        return self.api('sendMessage', payload)

    # ---------- tickets: the owner answers by replying to the alert ----------
    def route_key(self, message_id): return 'tk_route_admin:%s:%s' % (self.admin, message_id)

    def ticket(self, ticket_id, text):
        """Deliver a ticket alert. Returns False when it could not be sent, so the customer bot delivers it instead."""
        try:
            result = self.send(text, parse_mode=None)
        except Exception as exc:
            log.warning('Admin bot could not deliver ticket %s (%s); using the customer bot.', ticket_id, type(exc).__name__)
            return False
        mid = result.get('message_id') if isinstance(result, dict) else None
        if type(mid) is int and mid > 0: self.store.metadata(self.route_key(mid), ticket_id)
        return True

    def handle(self, update):
        message = update.get('message') or {}
        sender = (message.get('from') or {}).get('id')
        chat = (message.get('chat') or {}).get('id')
        if not self.admin or sender != self.admin or chat != self.admin:
            if type(chat) is int:
                try: self.api('sendMessage', {'chat_id': chat, 'text': 'This bot is private.'})
                except Exception: pass
            return
        text = message.get('text') if isinstance(message.get('text'), str) else ''
        tickets = self.service.tickets
        try:
            if text.startswith('/close'):
                tid = text[6:].strip().upper()
                tickets.admin_status(self.admin, tid, 'closed')
                self.send('⚪️ Ticket ' + escape(tid) + ' closed.')
            elif message.get('reply_to_message'):
                reply = message['reply_to_message'].get('message_id')
                tid = self.store.metadata(self.route_key(reply)) if type(reply) is int else None
                if not tid: self.send('Reply to a ticket alert to answer its customer.'); return
                if not text.strip(): self.send('Ticket answers must be text.'); return
                once = 'tk_sent:' + digest('admin-bot:%s:%s' % (self.admin, message.get('message_id')))
                if self.store.metadata(once): return
                _, delivered = tickets.admin_reply(self.admin, tid, text)
                self.store.metadata(once, '1')
                self.send(('✅ Reply saved on ' + tid + ' and sent to the customer.') if delivered else
                          ('⚠️ Reply saved on ' + tid + ' but Telegram could not deliver it. They can still read it in the web panel.'))
            else:
                self.send(self.summary())
        except CheckoutError as exc: self.send(escape(str(exc)))

    def summary(self):
        with self.store.connection() as db:
            counts = {row[0]: int(row[1]) for row in db.execute('SELECT status,COUNT(*) AS n FROM orders GROUP BY status').fetchall()}
        lines = ['<b>🛠 Admin alerts are on</b>',
                 'Orders in review: ' + str(counts.get('review', 0)),
                 'Being prepared: ' + str(counts.get('paid', 0) + counts.get('provisioning', 0)),
                 'Awaiting payment: ' + str(counts.get('pending', 0))]
        if getattr(self.service.tickets, 'ready', False):
            tickets = self.service.tickets.admin_counts()
            lines.append('Open tickets: ' + str(tickets['open']))
        lines += ['', 'You get a message here for new tickets, paid and delivered orders, orders that need review, and rejected transaction IDs.',
                  'Reply to a ticket alert to answer it. /close TICKET closes one.']
        return '\n'.join(lines)

    # ---------- failed transactions ----------
    def failed_txid(self, order_id, txid, reason):
        order = self.store.get(order_id)
        if not order: return
        self.send('<b>❌ Transaction rejected</b>\n' + self.order_lines(order) +
                  '\nTXID: <code>' + escape(txid) + '</code>\nReason: ' + escape(reason))

    # ---------- orders ----------
    def owner(self, db, order):
        accounts = self.service.accounts
        uid = order.get('telegram_id') or accounts.owners(db, [order['id']]).get(order['id'])
        if not uid: return 'Website checkout'
        name = accounts.usernames(db, [uid]).get(int(uid), '')
        return ('@' + name + ' ' if name else '') + '(ID ' + str(uid) + ')'

    def order_lines(self, order):
        plan, asset = order['plan'], order['asset']
        with self.store.connection() as db: who = self.owner(db, order)
        lines = [escape(str(plan.get('name', plan.get('id', 'Membership'))))]
        if order['kind'] == 'paid' and asset.get('symbol'):
            lines[0] += ' · ' + display_units(order['amount_units'], asset.get('decimals', 0)) + ' ' + escape(asset['symbol']) + ' (' + escape(str(asset.get('network', ''))) + ')'
        lines += ['Customer: ' + escape(who), 'Order: <code>' + order['id'] + '</code>']
        return '\n'.join(lines)

    def order_text(self, order, stage):
        plan = order['plan']; trial = order['kind'] == 'trial'
        if stage == 'review':
            from .order_review import REASON_KEY
            why = self.store.metadata(REASON_KEY + order['id'])
            return ('<b>🛟 ' + ('Trial' if trial else 'Order') + ' needs review</b>\n' + self.order_lines(order) +
                    ('\nWhat stopped it: ' + escape(why) if why else '') + '\nOpen it on the dashboard to decide what happens next.')
        if stage == 'paid':
            if trial: return None  # a trial request is announced when it is delivered or needs review
            head = '🎁 Membership added by support' if plan.get('admin_grant') else '💰 Payment received'
            return '<b>' + head + '</b>\n' + self.order_lines(order) + ('\nTXID: <code>' + escape(order['txid']) + '</code>' if order.get('txid') else '')
        if plan.get('reseller_purchase'): head = '🪙 Reseller credits added'
        elif trial: head = '🎁 Trial delivered'
        elif plan.get('trial_upgrade'): head = '✅ Trial upgraded to a membership'
        elif plan.get('renew_of'): head = '✅ Membership renewed'
        else: head = '✅ Order delivered'
        username = (order.get('credentials') or {}).get('username')
        return '<b>' + head + '</b>\n' + self.order_lines(order) + ('\nLogin: <code>' + escape(str(username)) + '</code>' if username else '')

    def baseline(self):
        """First run: everything already in the database counts as announced, so the owner is not flooded with history."""
        if self.store.metadata('admin_notice_baseline'): return
        with self.store.connection() as db:
            db.execute("INSERT INTO metadata(key,value) SELECT '" + NOTICE + "'||o.id," + STAGE + " FROM orders o WHERE " + WATCHED +
                       " AND NOT EXISTS (SELECT 1 FROM metadata m WHERE m.key='" + NOTICE + "'||o.id)")
        self.store.metadata('admin_notice_baseline', int(time.time()))

    def scan(self):
        """Announce each order stage the owner has not been told about yet. Returns how many alerts were sent."""
        if not self.admin or time.time() < self.quiet_until: return 0
        self.baseline()
        with self.store.connection() as db:
            rows = db.execute("SELECT o.*," + STAGE + " AS stage FROM orders o LEFT JOIN metadata m ON m.key='" + NOTICE + "'||o.id WHERE " + WATCHED +
                              " AND (m.value IS NULL OR m.value!=" + STAGE + ") ORDER BY o.created_at LIMIT ?", (self.BATCH,)).fetchall()
        sent = 0
        for row in rows:
            stage = row['stage']; item = dict(row); item.pop('stage')
            text = self.order_text(self.store.decode(item), stage)
            if text:
                try: self.send(text); sent += 1
                except Exception as exc:
                    # Not delivered (the owner has not started the bot, or Telegram is down): try again later.
                    self.quiet_until = time.time() + min(getattr(exc, 'retry_after', 60), 300)
                    log.warning('Admin bot alert not delivered (%s, Telegram API code %s); retrying later.', type(exc).__name__, getattr(exc, 'code', 0))
                    break
            self.store.metadata(NOTICE + row['id'], stage)
        return sent

    # ---------- threads ----------
    def run_alerts(self, stop):
        while not stop.is_set():
            try: self.scan()
            except Exception as exc: log.warning('Admin alert scan skipped (%s).', type(exc).__name__)
            stop.wait(self.SCAN_EVERY)

    def run(self, stop):
        offset = None; registered = False
        while not stop.is_set():
            try:
                if offset is None: offset = int(self.store.metadata('admin_bot_offset') or '0')
                if not registered:
                    self.api('setMyCommands', {'commands': [{'command': 'start', 'description': 'Alert status'},
                                                            {'command': 'close', 'description': 'Close a ticket: /close TICKET'}]})
                    registered = True
                updates = self.api('getUpdates', {'offset': offset, 'timeout': 25, 'allowed_updates': ['message']})
                self.service.health['Admin bot'] = ('Connected', int(time.time()))
                for update in updates or []:
                    if type(update.get('update_id')) is int: offset = update['update_id'] + 1
                    try: self.handle(update)
                    except Exception as exc: log.warning('Admin bot update skipped (%s).', type(exc).__name__)
                    self.store.metadata('admin_bot_offset', offset)
            except Exception as exc:
                self.service.health['Admin bot'] = ('Unavailable', int(time.time()))
                log.warning('Admin bot polling paused (%s); retrying.', type(exc).__name__)
                stop.wait(min(getattr(exc, 'retry_after', 10), 60))
