"""The platform's own lines on the owner's upstream panel, for the owner's dashboard only.

The panel login is shared with lines that were not sold here (made by hand, or by another
site using the same login). Only lines this platform delivered are shown: a retail order, a
trial or a reseller subscription with the same panel ID (or, for old orders without one, the
same username). Everything else on the login is counted but never listed.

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

    def links(self):
        """(panel ID -> where the platform delivered it, username -> the same for orders that recorded no panel ID)."""
        found, names = {}, {}
        with self.store.connection() as db:
            for row in db.execute("SELECT id,kind,credentials FROM orders WHERE credentials IS NOT NULL AND status='fulfilled' ORDER BY created_at").fetchall():
                try: credentials = self.store.unseal(row['credentials']) or {}
                except Exception: continue
                link = dict(source='trial' if row['kind'] == 'trial' else 'order', orderId=row['id'], kind='trial' if row['kind'] == 'trial' else 'paid')
                panel_id = str(credentials.get('panel_id') or '')
                if panel_id: found[panel_id] = link
                elif isinstance(credentials.get('username'), str) and credentials['username']: names[credentials['username']] = link
            if self.service.resellers.ready:
                for row in db.execute('SELECT provider_id,kind FROM rs_subscriptions').fetchall():
                    found.setdefault(str(row['provider_id']), dict(source='reseller', orderId='', kind='trial' if row['kind'] == 'trial' else 'paid'))
        return found, names

    def state(self, line, now):
        if not line['enabled']: return 'disabled'
        if line['expiresAt'] and line['expiresAt'] <= now: return 'expired'
        if line['expiresAt'] and line['expiresAt'] - now <= self.SOON: return 'expiring'
        return 'active'

    def view(self, actor, search='', only='', page=1, kind=''):
        self.service.accounts.admin(actor)
        if kind not in ('', 'trial', 'paid') or only not in FILTERS or not isinstance(search, str) or len(search) > 80 or type(page) is not int or not 1 <= page <= 100000:
            raise CheckoutError('Invalid filter.')
        data = self.saved(); now = int(time.time()); links, names = self.links()
        try: problem = json.loads(self.store.metadata(self.PROBLEM) or '{}')
        except ValueError: problem = {}
        rows = []
        for line in data['lines']:
            line = dict(dict(notes='', speed='', stream='', ip='', isp=''), **line)  # copies saved before these fields existed
            link = links.get(line['id']) or names.get(line['username'])
            if not link: continue  # not sold through this platform: never listed
            rows.append(dict(line, state=self.state(line, now), source=link['source'], orderId=link['orderId'], kind=link['kind']))
        counts = dict(all=len(rows), active=0, expiring=0, expired=0, disabled=0, unlinked=len(data['lines']) - len(rows),
                      trials=sum(1 for r in rows if r['kind'] == 'trial'), subscriptions=sum(1 for r in rows if r['kind'] == 'paid'))
        if kind: rows = [r for r in rows if r['kind'] == kind]
        for row in rows: counts[row['state']] += 1
        counts['all'] = len(rows)
        needle = search.strip().lower()
        if needle: rows = [r for r in rows if needle == r['id'] or any(needle in r[k].lower() for k in ('username', 'password', 'notes', 'ip', 'isp'))]
        if only: rows = [r for r in rows if r['state'] == only]
        rows.sort(key=lambda r: int(r['id']) if r['id'].isdigit() else 0, reverse=True)
        pages = max(1, -(-len(rows) // PAGE)); page = min(page, pages)
        return dict(lines=rows[(page - 1) * PAGE:page * PAGE], total=len(rows), page=page, pages=pages, counts=counts,
                    problem=str(problem.get('reason') or ''), problemAt=int(problem.get('at') or 0),
                    checkedAt=int(data.get('at') or 0), refreshing=bool(self.store.metadata(self.WANTED)),
                    panelUrl=str(self.service.config.get('panel_base_url') or '').rstrip('/'),
                    live=self.service.config.get('mode') == 'live')
