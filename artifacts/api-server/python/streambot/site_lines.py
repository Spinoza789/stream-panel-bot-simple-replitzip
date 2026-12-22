"""The owner's "Our lines" page: every subscription and trial this site has delivered.

Everything here is read from this site's own database - delivered orders, and the lines resellers
made through the site. The panel is never contacted, so the page works whether or not the panel can
be reached, and it can never show a line that somebody made on the panel by other means.
"""
import json
import time

from .service import CheckoutError

PER_PAGE = 50
WEEK = 7 * 86400
KINDS = ('', 'subscription', 'trial')
STATES = ('', 'active', 'expiring', 'expired')


class SiteLines:
    def __init__(self, service):
        self.service = service
        self.store = service.store
        self.accounts = service.accounts

    # ---- reading the site's records ----------------------------------------------------

    def _direct(self, db):
        """Lines sold straight to customers: delivered orders, one line per login.

        A renewal or a trial that was upgraded is another order for the same login, so orders are
        folded together by username and the line takes the furthest expiry among them.
        """
        deleted = self.accounts.removed(db)
        linked = self.accounts.owners(db)
        found = {}
        for row in db.execute("SELECT id,kind,telegram_id,plan_json,created_at,credentials FROM orders "
                              "WHERE status='fulfilled' AND credentials IS NOT NULL ORDER BY created_at,id").fetchall():
            if row['id'] in deleted: continue
            plan = json.loads(row['plan_json'])
            if plan.get('reseller_purchase'): continue  # a credit pack, not a line
            login = self.store.unseal(row['credentials']) or {}
            username = login.get('username')
            if not isinstance(username, str) or not username: continue
            trial = row['kind'] == 'trial'
            ends = self.accounts.expiry(row['created_at'], login, None if trial else int(plan.get('months') or 1))
            line = found.setdefault(username, dict(
                key='order:' + row['id'], panelId='', username=username, password='', connections=1, expiresAt=0,
                startedAt=int(row['created_at']), kind='trial', seller='', customer='', plan='24-hour trial',
                orderId=row['id'], owner=None, note=''))
            line['orderId'] = row['id']
            line['panelId'] = line['panelId'] or str(login.get('panel_id') or '')
            line['owner'] = line['owner'] or row['telegram_id'] or linked.get(row['id'])
            line['note'] = line['note'] or str(plan.get('customer_note') or '')
            if ends >= line['expiresAt']:
                line['expiresAt'] = int(ends)
                line['password'] = str(login.get('password') or '')
            if not trial:
                line['kind'] = 'subscription'
                line['connections'] = int(plan.get('connections') or 1)
                line['plan'] = str(plan.get('name') or plan.get('id') or 'Subscription')
        return list(found.values())

    def _through_resellers(self, db):
        """Lines resellers made through the site, from the site's reseller records."""
        if not self.service.resellers.ready: return []
        try:
            rows = db.execute('SELECT s.id,s.provider_id,s.customer_ref,s.kind,s.connections,s.expires_at,s.created_at,s.credentials,'
                              'r.username AS reseller_name,r.telegram_id AS reseller_telegram FROM rs_subscriptions s '
                              'JOIN rs_resellers r ON r.id=s.reseller_id WHERE s.deleted_at IS NULL').fetchall()
        except Exception:
            return []  # reseller tables not published yet; the direct lines still show
        lines = []
        for row in rows:
            login = self.store.unseal(row['credentials']) or {}
            if not login.get('username'): continue
            trial = row['kind'] == 'trial'
            lines.append(dict(
                key='reseller:' + row['id'], panelId=str(row['provider_id'] or ''), username=str(login['username']),
                password=str(login.get('password') or ''), connections=int(row['connections']), expiresAt=int(row['expires_at']),
                startedAt=int(row['created_at']), kind='trial' if trial else 'subscription',
                seller=('@' + row['reseller_name']) if row['reseller_name'] else str(row['reseller_telegram']),
                customer=str(row['customer_ref'] or ''), plan='24-hour trial' if trial else 'Reseller subscription',
                orderId='', owner=None, note=''))
        return lines

    def everything(self):
        """Every line the site has delivered, newest first, each with its current state."""
        now = int(time.time())
        with self.store.connection() as db:
            lines = self._direct(db) + self._through_resellers(db)
            people = sorted({int(line['owner']) for line in lines if line['owner']})
            names = self.accounts.usernames(db, people) if people else {}
        for line in lines:
            owner, note = line.pop('owner'), line.pop('note')
            if owner:
                line['customer'] = ('@' + names[int(owner)]) if names.get(int(owner)) else str(owner)
            elif not line['customer']:
                line['customer'] = note or ('' if line['seller'] else 'Website checkout')
            if line['expiresAt'] <= now: line['state'] = 'expired'
            elif line['kind'] == 'subscription' and line['expiresAt'] - now <= WEEK: line['state'] = 'expiring'
            else: line['state'] = 'active'
        lines.sort(key=lambda line: (-line['startedAt'], line['key']))
        return lines

    # ---- the page ----------------------------------------------------------------------

    @staticmethod
    def _matches(line, needle):
        if any(needle in line[field].casefold() for field in ('username', 'customer', 'seller', 'plan')): return True
        if needle == line['panelId']: return True
        return len(needle) >= 6 and line['orderId'].startswith(needle)

    def page(self, actor, find='', kind='', state='', number=1):
        self.accounts.admin(actor)
        if (kind not in KINDS or state not in STATES or not isinstance(find, str) or len(find) > 80
                or type(number) is not int or not 1 <= number <= 100000):
            raise CheckoutError('Invalid filter.')
        lines = self.everything()
        totals = dict(everything=len(lines),
                      subscriptions=sum(line['kind'] == 'subscription' for line in lines),
                      trials=sum(line['kind'] == 'trial' for line in lines),
                      active=sum(line['state'] == 'active' for line in lines),
                      expiring=sum(line['state'] == 'expiring' for line in lines),
                      expired=sum(line['state'] == 'expired' for line in lines))
        needle = find.strip().lstrip('@').casefold()
        shown = [line for line in lines
                 if (not kind or line['kind'] == kind) and (not state or line['state'] == state)
                 and (not needle or self._matches(line, needle))]
        pages = max(1, -(-len(shown) // PER_PAGE))
        number = min(number, pages)
        return dict(lines=shown[(number - 1) * PER_PAGE:number * PER_PAGE], matched=len(shown), page=number, pages=pages,
                    totals=totals, panelUrl=str(self.service.config.get('panel_base_url') or '').rstrip('/'))
