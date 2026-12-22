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
        for uid, panel_id in enumerate(('101', '102', '103', '104', '105'), start=40):  # all five were delivered here
            self.orders[panel_id] = self.deliver(uid, panel_id=panel_id)

    def deliver(self, uid, **credentials):
        trial = self.service.create_trial(uid)
        self.store.update(trial['id'], status='fulfilled', credentials=dict(dict(username='u', password='p'), **credentials))
        return trial['id']

    def test_nothing_is_shown_until_the_worker_has_read_the_panel(self):
        view = self.lines.view(ACTOR)
        self.assertEqual((view['lines'], view['checkedAt'], view['counts']['all'], view['live']), ([], 0, 0, True))

    def test_lines_are_listed_newest_first_with_their_state(self):
        self.assertTrue(self.lines.refresh())
        view = self.lines.view(ACTOR)
        self.assertEqual([(l['id'], l['state'], l['watching'], l['connections']) for l in view['lines']],
                         [('105', 'active', 0, 0), ('104', 'disabled', 0, 3), ('103', 'expired', 0, 1), ('102', 'expiring', 0, 1), ('101', 'active', 1, 2)])
        self.assertEqual(view['counts'], dict(all=5, active=2, expiring=1, expired=1, disabled=1, unlinked=0, trials=5, subscriptions=0))
        self.assertEqual(view['lines'][0]['expiresAt'], 0)  # an unreadable date is shown as unknown, not guessed
        self.assertEqual(view['panelUrl'], 'https://panel.example.invalid')
        self.assertGreater(view['checkedAt'], 0)
        self.assertEqual([l['id'] for l in self.lines.view(ACTOR, only='expired')['lines']], ['103'])
        self.assertEqual([l['id'] for l in self.lines.view(ACTOR, search='BBB')['lines']], ['102'])
        self.assertEqual([l['id'] for l in self.lines.view(ACTOR, search='104')['lines']], ['104'])
        with self.assertRaises(CheckoutError): self.lines.view(ACTOR, only='everything')
        with self.assertRaises(CheckoutError): self.lines.view('nobody')
        self.assertNotIn('"password"', self.store.metadata(PanelLines.KEY))  # the list, passwords included, is sealed at rest

    def test_only_lines_sold_here_are_listed(self):
        # The same panel login also holds lines from elsewhere: they are counted and never shown.
        self.panel.line_rows.return_value += [
            dict(panel_id='900', username='other-site', password='x', expires_at=stamp(86400 * 30), connections='0/1', enabled='1'),
            dict(panel_id='901', username='old-order', password='y', expires_at=stamp(86400 * 30), connections='0/1', enabled='1')]
        old = self.deliver(60, username='old-order')  # delivered before panel IDs were recorded: matched by username
        self.lines.refresh()
        view = self.lines.view(ACTOR)
        self.assertEqual([l['id'] for l in view['lines']], ['901', '105', '104', '103', '102', '101'])
        self.assertEqual((view['counts']['all'], view['counts']['unlinked']), (6, 1))
        linked = {l['id']: (l['source'], l['orderId']) for l in view['lines']}
        self.assertEqual((linked['101'], linked['901']), (('trial', self.orders['101']), ('trial', old)))
        self.assertEqual(self.lines.view(ACTOR, search='other-site')['lines'], [])
        with self.assertRaises(CheckoutError): self.lines.view(ACTOR, only='unlinked')
        # Trials and paid subscriptions can be looked at separately.
        with self.store.connection() as db:
            db.execute("UPDATE orders SET kind='paid',telegram_id=NULL WHERE id=?", (self.orders['101'],))
        view = self.lines.view(ACTOR, kind='paid')
        self.assertEqual(([l['id'] for l in view['lines']], view['counts']['subscriptions'], view['counts']['trials'], view['counts']['all']), (['101'], 1, 5, 1))
        self.assertEqual(len(self.lines.view(ACTOR, kind='trial')['lines']), 5)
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
        self.assertEqual([view['101'][k] for k in ('notes', 'speed', 'stream', 'ip', 'isp')],
                         ['Paid cash', '4.1 Mbps', 'Sky Sports 1', '203.0.113.9', 'Example Telecom'])
        self.assertEqual([view['102'][k] for k in ('notes', 'speed', 'stream', 'ip', 'isp')], ['VIP', '', '', '198.51.100.7', 'Example ISP'])
        self.assertEqual([view['103'][k] for k in ('notes', 'speed', 'stream', 'ip', 'isp')], [''] * 5)  # not reported: left blank
        self.assertEqual([l['id'] for l in self.lines.view(ACTOR, search='telecom')['lines']], ['101'])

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
        self.assertEqual((view['counts']['all'], view['problem'], view['problemAt'] > 0), (5, 'down', True))  # the owner is told why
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
