"""The site's own subscriptions and trials with their live panel detail, for the owner only.

The list is the site's own records: every delivered order, trial and reseller subscription.
The panel login is shared with lines that were not sold here; those are never listed. The
copy of the panel's line list is used only to add live detail to the site's own lines,
matched by username.

The list is read from the panel by the account worker and kept, sealed (it holds passwords),
in one metadata entry. The dashboard reads that copy, so a page view never waits on the panel
or competes with order delivery for the panel session. Reading is all this does: nothing here
writes to the panel.

Each line is matched to what the platform knows about it - a retail order or a reseller
subscription that was delivered with the same panel ID - so lines made by hand on the panel
stand out.
"""
import json
import logging
import re
import time

from bs4 import BeautifulSoup

from .panel import PanelError, panel_lock
from .service import CheckoutError

log = logging.getLogger(__name__)
DAY = 86400
FILTERS = ('', 'active', 'expiring', 'expired', 'disabled')
PAGE = 50


def plain(value):
    return BeautifulSoup(str(value or ''), 'html.parser').get_text(' ', strip=True)


class PanelLines:
    KEY = 'panel_lines'
    WANTED = 'panel_lines_refresh'
    PROBLEM = 'panel_lines_problem'
    EVERY = 600        # routine refresh
    SOON = 7 * DAY     # "expiring soon"

    def __init__(self, service):
        self.service = service; self.store = service.store
        self._tried = 0

    # ---- worker side ----------------------------------------------------------------------
    # Field names this kind of panel is known to use, tried only when the page's own column
    # titles do not name the field. A field that is not found is simply left blank.
    ALIASES = dict(notes=('notes', 'reseller_notes', 'admin_notes', 'note'), speed=('speed', 'divergence', 'bitrate'),
                   watching=('watching', 'stream_display_name', 'stream_name', 'active_stream'), ip=('ip', 'user_ip', 'last_ip'))

    @classmethod
    def extra(cls, account):
        """Notes, speed, what is being watched, IP and ISP as the panel reported them (text only)."""
        row = account.get('_row') if isinstance(account.get('_row'), dict) else {}
        headings = account.get('_headings') if isinstance(account.get('_headings'), dict) else {}
        def text(value):
            value = plain(value) if isinstance(value, (str, int, float)) and not isinstance(value, bool) else ''
            return '' if value in ('-', '—', 'null', 'None') else value[:200]
        found = {}
        for name, aliases in cls.ALIASES.items():
            keys = ([headings[name]] if name in headings else []) + list(aliases)
            found[name] = next((text(row[k]) for k in keys if k in row and text(row[k])), '')
        isp = [k for k in row if 'isp' in k.lower() and not k.lower().startswith('is_') and text(row[k]) and not text(row[k]).isdigit()]
        found['isp'] = text(row[sorted(isp, key=len)[0]]) if isp else ''
        return found

    def line(self, account):
        from .reseller_provider import provider_time
        try: expires = provider_time(account.get('expires_at'), self.service.config.get('provider_timezone', 'Europe/London'))
        except PanelError: expires = 0
        text = plain(account.get('connections'))
        using, allowed = 0, 0
        match = re.fullmatch(r'(\d+)\s*/\s*(\d+)', text)
        if match: using, allowed = int(match.group(1)), int(match.group(2))
        elif text.isdecimal(): allowed = int(text)
        extra = self.extra(account)
        return dict(id=str(account.get('panel_id') or ''), username=account['username'], password=plain(account.get('password')),
                    expiresAt=expires, connections=allowed, watching=using,
                    enabled=account.get('enabled') not in ('0', 0, 'false'),
                    notes=extra['notes'], speed=extra['speed'], stream=extra['watching'], ip=extra['ip'], isp=extra['isp'])

    def refresh(self, force=False):
        """Read the whole list from the panel if it is due or the owner asked. Never raises."""
        panel = self.service.panel
        read = getattr(panel, 'line_rows', None)
        if self.service.config.get('mode') != 'live' or not callable(read): return False
        try:
            asked = bool(self.store.metadata(self.WANTED))
            if not (force or asked) and time.time() - self._tried < self.EVERY: return False
            self._tried = time.time()
            if asked: self.store.metadata(self.WANTED, '')
            with panel_lock(panel): rows = read()
            lines = [self.line(account) for account in rows]
            self.store.metadata(self.KEY, self.store.seal(dict(at=int(time.time()), lines=lines)))
            self.store.metadata(self.PROBLEM, '')
            return True
        except Exception as exc:
            log.warning('Panel line list could not be read (%s).', type(exc).__name__)
            # PanelError texts are our own fixed wording; anything else is named by its type only.
            reason = str(exc) if isinstance(exc, PanelError) and str(exc) else 'Unexpected error (' + type(exc).__name__ + ')'
            try: self.store.metadata(self.PROBLEM, json.dumps(dict(at=int(time.time()), reason=reason[:200])))
            except Exception: pass
            return False

    # ---- dashboard side -------------------------------------------------------------------
    def ask(self, actor):
        self.service.accounts.admin(actor)
        self.store.metadata(self.WANTED, str(int(time.time())))

    def saved(self):
        raw = self.store.metadata(self.KEY)
        try: data = self.store.unseal(raw) if raw else None
        except Exception: data = None
        return data if isinstance(data, dict) and isinstance(data.get('lines'), list) else dict(at=0, lines=[])

    def state(self, line, now):
        if not line['enabled']: return 'disabled'
        if line['expiresAt'] and line['expiresAt'] <= now: return 'expired'
        if line['expiresAt'] and line['expiresAt'] - now <= self.SOON: return 'expiring'
        return 'active'

    def view(self, actor, search='', only='', page=1, kind=''):
        """The site's own subscriptions and trials, each with what the panel last reported for that login.

        Everything that identifies a line - panel ID, username, password, expiry, connections,
        customer - comes from the site's own records, so the page is complete whether or not
        the panel has been read. The panel copy only fills the columns the site does not keep:
        who is watching, speed, notes, IP and ISP.
        """
        accounts = self.service.accounts
        accounts.admin(actor)
        if kind not in ('', 'trial', 'paid') or only not in FILTERS or not isinstance(search, str) or len(search) > 80 or type(page) is not int or not 1 <= page <= 100000:
            raise CheckoutError('Invalid filter.')
        data = self.saved(); now = int(time.time())
        try: problem = json.loads(self.store.metadata(self.PROBLEM) or '{}')
        except ValueError: problem = {}
        blank = dict(notes='', speed='', stream='', ip='', isp='')
        panel = {line['username']: dict(blank, **line) for line in data['lines']}
        with self.store.connection() as db:
            names = accounts.usernames(db)
            items = accounts._retail_items(db, names) + accounts._reseller_items(db, names)
            # The panel ID each login was delivered with, from the site's own records.
            ids = {m['account']['username']: m['account']['panelId'] for members in accounts._retail_groups(db).values() for m in members}
            if self.service.resellers.ready:
                sold = {row['id']: str(row['provider_id']) for row in db.execute('SELECT id,provider_id FROM rs_subscriptions').fetchall()}
            else: sold = {}
        rows, seen = [], set()
        for item in items:
            username = item['accountUsername']
            if not username: continue
            live = panel.get(username); seen.add(username)
            if item['source'] == 'reseller':
                seller = '@' + item['resellerUsername'] if item['resellerUsername'] else str(item['resellerTelegramId'])
                customer = 'Reseller ' + seller + (' · ' + item['customerRef'] if item['customerRef'] else '')
            else:
                customer = '@' + item['telegramUsername'] if item['telegramUsername'] else item['customer']
            panel_id = sold.get(item['id'], '') if item['source'] == 'reseller' else ids.get(username, '')
            line = dict(blank, watching=0, enabled=item['status'] != 'disabled')
            if live: line.update({k: live[k] for k in ('notes', 'speed', 'stream', 'ip', 'isp', 'watching', 'enabled')})
            line.update(id=panel_id or (live['id'] if live else ''), password=item['accountPassword'],
                        expiresAt=int(item['expiresAt'] or 0), connections=int(item['connections'] or 0),
                        username=username, ref=item['source'] + ':' + item['id'], customer=customer, onPanel=bool(live),
                        kind='trial' if item['kind'] == 'trial' else 'paid', createdAt=int(item['createdAt']),
                        source='reseller' if item['source'] == 'reseller' else 'trial' if item['kind'] == 'trial' else 'order',
                        orderId=item['id'] if item['source'] == 'retail' else '')
            line['state'] = self.state(line, now)
            rows.append(line)
        counts = dict(all=0, active=0, expiring=0, expired=0, disabled=0, unlinked=len(set(panel) - seen),
                      trials=sum(1 for r in rows if r['kind'] == 'trial'), subscriptions=sum(1 for r in rows if r['kind'] == 'paid'))
        if kind: rows = [r for r in rows if r['kind'] == kind]
        for row in rows: counts[row['state']] += 1
        counts['all'] = len(rows)
        needle = search.strip().lower().lstrip('@')
        if needle: rows = [r for r in rows if needle == r['id'] or (len(needle) >= 6 and r['orderId'].startswith(needle)) or any(needle in r[k].lower() for k in ('username', 'password', 'customer', 'notes', 'ip', 'isp'))]
        if only: rows = [r for r in rows if r['state'] == only]
        rows.sort(key=lambda r: r['createdAt'], reverse=True)
        pages = max(1, -(-len(rows) // PAGE)); page = min(page, pages)
        return dict(lines=rows[(page - 1) * PAGE:page * PAGE], total=len(rows), page=page, pages=pages, counts=counts,
                    problem=str(problem.get('reason') or ''), problemAt=int(problem.get('at') or 0),
                    checkedAt=int(data.get('at') or 0), refreshing=bool(self.store.metadata(self.WANTED)),
                    panelUrl=str(self.service.config.get('panel_base_url') or '').rstrip('/'),
                    live=self.service.config.get('mode') == 'live')
