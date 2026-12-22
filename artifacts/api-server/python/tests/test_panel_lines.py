"""The owner's copy of the panel line list: read by the worker, shown from the sealed copy."""
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock

from cryptography.fernet import Fernet

from streambot.config import load_config
from streambot.panel import PanelError
from streambot.panel_lines import PanelLines
from streambot.service import CheckoutError, CheckoutService
from streambot.store import Store

ACTOR = 'replit:test_owner:' + '1' * 64


def stamp(offset):
    from datetime import datetime
    from zoneinfo import ZoneInfo
    return datetime.fromtimestamp(time.time() + offset, ZoneInfo('Europe/London')).strftime('%d-%m-%Y %H:%M')


class PanelLinesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / 'db.sqlite3', Fernet.generate_key())
        config = load_config(env={'APP_MODE': 'demo'})
        config.update(mode='live', panel_base_url='https://panel.example.invalid/')
        self.panel = Mock()
        self.panel.line_rows.return_value = [
            dict(panel_id='101', username='aaa', password='p1', expires_at=stamp(300 * 86400), connections='1/2', enabled='1'),
            dict(panel_id='102', username='bbb', password='p2', expires_at=stamp(2 * 86400), connections='<span>0/1</span>', enabled='1'),
            dict(panel_id='103', username='ccc', password='p3', expires_at=stamp(-86400), connections='0/1', enabled='1'),
            dict(panel_id='104', username='ddd', password='p4', expires_at=stamp(90 * 86400), connections='3', enabled='0'),
            dict(panel_id='105', username='eee', password='p5', expires_at='soon', connections=''),
        ]
        self.service = CheckoutService(config, self.store, Mock(), self.panel)
        self.lines = PanelLines(self.service)
        self.orders = {}
        for uid, name in enumerate(('aaa', 'bbb', 'ccc', 'ddd', 'eee'), start=40):  # all five were sold here
            self.orders[name] = self.deliver(uid, username=name, password='site-' + name)

    def deliver(self, uid, **credentials):
        trial = self.service.create_trial(uid)
        self.store.update(trial['id'], status='fulfilled', credentials=dict(dict(username='u', password='p'), **credentials))
        return trial['id']

    def test_the_sites_own_lines_are_listed_even_before_the_panel_is_read(self):
        view = self.lines.view(ACTOR)
        self.assertEqual((sorted(l['username'] for l in view['lines']), view['checkedAt'], view['counts']['all']), (['aaa', 'bbb', 'ccc', 'ddd', 'eee'], 0, 5))
        line = next(l for l in view['lines'] if l['username'] == 'aaa')
        self.assertEqual((line['id'], line['password'], line['onPanel'], line['source'], line['orderId'], line['kind']),
                         ('', 'site-aaa', False, 'trial', self.orders['aaa'], 'trial'))
        self.assertGreater(line['expiresAt'], 0)  # the site's own record of the expiry
        self.assertEqual(view['panelUrl'], 'https://panel.example.invalid')
        # The panel ID is the site's own record too, so the row links to the panel without a panel read.
        self.store.update(self.orders['bbb'], credentials=dict(username='bbb', password='site-bbb', panel_id='102'))
        self.assertEqual(next(l for l in self.lines.view(ACTOR)['lines'] if l['username'] == 'bbb')['id'], '102')

    def test_panel_details_are_added_to_the_sites_lines(self):
        self.assertTrue(self.lines.refresh())
        view = self.lines.view(ACTOR)
        by = {l['username']: l for l in view['lines']}
        self.assertEqual({n: (l['id'], l['watching'], l['onPanel']) for n, l in by.items()},
                         dict(aaa=('101', 1, True), bbb=('102', 0, True), ccc=('103', 0, True), ddd=('104', 0, True), eee=('105', 0, True)))
        # Password, expiry and connections stay the site's own record; the panel does not overwrite them.
        self.assertEqual((by['aaa']['password'], by['aaa']['connections'], by['ccc']['state']), ('site-aaa', 1, 'expiring'))
        self.assertEqual(by['ddd']['state'], 'disabled')  # switched off on the panel
        self.assertEqual((view['counts']['all'], view['counts']['disabled'], view['counts']['unlinked'], view['counts']['trials']), (5, 1, 0, 5))
        self.assertGreater(view['checkedAt'], 0)
        self.assertEqual([l['username'] for l in self.lines.view(ACTOR, only='disabled')['lines']], ['ddd'])
        self.assertEqual([l['username'] for l in self.lines.view(ACTOR, search='BBB')['lines']], ['bbb'])
        self.assertEqual([l['username'] for l in self.lines.view(ACTOR, search='104')['lines']], ['ddd'])
        with self.assertRaises(CheckoutError): self.lines.view(ACTOR, only='everything')
        with self.assertRaises(CheckoutError): self.lines.view('nobody')
        self.assertNotIn('"password"', self.store.metadata(PanelLines.KEY))  # the list, passwords included, is sealed at rest

    def test_lines_from_elsewhere_on_the_same_panel_login_are_never_listed(self):
        self.panel.line_rows.return_value += [
            dict(panel_id='900', username='other-site', password='x', expires_at=stamp(86400 * 30), connections='0/1', enabled='1')]
        self.panel.line_rows.return_value = [r for r in self.panel.line_rows.return_value if r['username'] != 'ccc']  # deleted on the panel
        self.lines.refresh()
        view = self.lines.view(ACTOR)
        self.assertEqual(sorted(l['username'] for l in view['lines']), ['aaa', 'bbb', 'ccc', 'ddd', 'eee'])
        self.assertEqual((view['counts']['all'], view['counts']['unlinked']), (5, 1))
        self.assertFalse(next(l for l in view['lines'] if l['username'] == 'ccc')['onPanel'])
        self.assertEqual(self.lines.view(ACTOR, search='other-site')['lines'], [])
        with self.assertRaises(CheckoutError): self.lines.view(ACTOR, only='unlinked')
        # Trials and paid subscriptions can be looked at separately.
        with self.store.connection() as db:
            db.execute("UPDATE orders SET kind='paid',telegram_id=NULL WHERE id=?", (self.orders['aaa'],))
        view = self.lines.view(ACTOR, kind='paid')
        self.assertEqual(([l['username'] for l in view['lines']], view['counts']['subscriptions'], view['counts']['trials'], view['counts']['all']), (['aaa'], 1, 4, 1))
        self.assertEqual((view['lines'][0]['source'], view['lines'][0]['orderId']), ('order', self.orders['aaa']))
        self.assertEqual(len(self.lines.view(ACTOR, kind='trial')['lines']), 4)
        with self.assertRaises(CheckoutError): self.lines.view(ACTOR, kind='other')

    def test_notes_speed_watching_ip_and_isp_come_from_the_panels_own_record(self):
        rows = self.panel.line_rows.return_value
        # Named by the page's own column titles ...
        rows[0].update(_headings={'notes': 'memo', 'speed': 'kbps', 'watching': 'now', 'ip': 'addr'},
                       _row=dict(memo='<i>Paid cash</i>', kbps='4.1 Mbps', now='Sky Sports 1', addr='203.0.113.9', isp_desc='Example Telecom', is_isplock=1))
        # ... or by the usual field names when the page does not say.
        rows[1].update(_row=dict(reseller_notes='VIP', user_ip='198.51.100.7', stream_display_name='-', isp='Example ISP'))
        self.lines.refresh()
        view = {l['id']: l for l in self.lines.view(ACTOR)['lines']}
        self.assertEqual(sorted(view), ['101', '102', '103', '104', '105'])
        self.assertEqual([view['101'][k] for k in ('notes', 'speed', 'stream', 'ip', 'isp')],
                         ['Paid cash', '4.1 Mbps', 'Sky Sports 1', '203.0.113.9', 'Example Telecom'])
        self.assertEqual([view['102'][k] for k in ('notes', 'speed', 'stream', 'ip', 'isp')], ['VIP', '', '', '198.51.100.7', 'Example ISP'])
        self.assertEqual([view['103'][k] for k in ('notes', 'speed', 'stream', 'ip', 'isp')], [''] * 5)  # not reported: left blank
        self.assertEqual([l['id'] for l in self.lines.view(ACTOR, search='telecom')['lines']], ['101'])
        self.assertTrue(all(l['customer'] for l in view.values()))

    def test_refresh_is_paced_and_the_owner_can_ask_for_one(self):
        self.assertTrue(self.lines.refresh())
        self.assertFalse(self.lines.refresh())  # not due yet
        self.lines.ask(ACTOR)
        self.assertTrue(self.lines.view(ACTOR)['refreshing'])
        self.assertTrue(self.lines.refresh())
        self.assertFalse(self.lines.view(ACTOR)['refreshing'])
        self.assertEqual(self.panel.line_rows.call_count, 2)
        with self.assertRaises(CheckoutError): self.lines.ask('nobody')

    def test_a_failed_read_keeps_the_last_list(self):
        self.lines.refresh()
        self.panel.line_rows.side_effect = PanelError('down')
        self.assertFalse(self.lines.refresh(force=True))
        view = self.lines.view(ACTOR)
        self.assertEqual((view['counts']['all'], view['problem'], view['problemAt'] > 0, view['lines'][0]['onPanel']), (5, 'down', True, True))  # the owner is told why
        self.panel.line_rows.side_effect = KeyError('secret detail')
        self.lines.refresh(force=True)
        self.assertEqual(self.lines.view(ACTOR)['problem'], 'Unexpected error (KeyError)')  # never raw internals
        self.panel.line_rows.side_effect = None
        self.assertTrue(self.lines.refresh(force=True))
        self.assertEqual(self.lines.view(ACTOR)['problem'], '')
        self.service.config['mode'] = 'demo'
        self.panel.line_rows.side_effect = None
        self.assertFalse(self.lines.refresh(force=True))  # the panel is never read outside live mode


if __name__ == '__main__':
    unittest.main()
