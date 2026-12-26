"""The bot's wording and its app codes, as the owner changes them in the dashboard."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock
from cryptography.fernet import Fernet
from streambot import trial_message
from streambot.bot import TelegramBot, TelegramError
from streambot.config import load_config
from streambot.service import CheckoutError, CheckoutService
from streambot.store import Store
from streambot.wording import catalogue, check, piece_id, reword, rule

ADMIN = 9001


class WordingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / 'db.sqlite3', Fernet.generate_key())
        self.service = CheckoutService(load_config(env={'APP_MODE': 'demo', 'SUPPORT_ADMIN_ID': str(ADMIN)}), self.store, Mock(), Mock())
        self.addCleanup(trial_message.use, None)
        self.bot = TelegramBot(self.service)
        self.sent = []
        self.bot.post = lambda method, payload: self.sent.append((method, payload)) or {'message_id': 1}

    def said(self, text, **more):
        self.bot.call('sendMessage', dict(chat_id=1, text=text, **more))
        return self.sent[-1][1]

    def test_the_catalogue_holds_what_the_bot_says_and_not_its_queries_or_keys(self):
        texts = {piece['text'] for piece in catalogue()}
        self.assertIn('👤 My account', texts)
        self.assertIn('<b>APP DOWNLOAD CODES</b>', texts)
        self.assertTrue(next(p for p in catalogue() if p['text'] == 'Payment requested from the %s: %s, paying in %s')['template'])
        self.assertFalse([t for t in texts if t.upper().startswith(('SELECT ', 'INSERT ', 'UPDATE '))])
        self.assertFalse([t for t in texts if ' ' not in t])
        self.assertEqual(len(texts), len(catalogue()))

    def test_a_reworded_piece_is_sent_in_the_owners_words(self):
        self.assertEqual(self.said('Menu\n👤 My account')['text'], 'Menu\n👤 My account')
        listing = self.service.wording.save(ADMIN, piece_id('👤 My account'), '  👤 My profile ')
        self.assertEqual(listing['changed'], 1)
        self.assertEqual(next(p for p in listing['pieces'] if p['original'] == '👤 My account')['text'], '👤 My profile')
        out = self.said('Menu\n👤 My account', reply_markup={'inline_keyboard': [[{'text': '👤 My account', 'callback_data': 'menu:account'}]]})
        self.assertEqual(out['text'], 'Menu\n👤 My profile')
        self.assertEqual(out['reply_markup']['inline_keyboard'][0][0], {'text': '👤 My profile', 'callback_data': 'menu:account'})
        # putting it back: empty wording
        self.assertEqual(self.service.wording.save(ADMIN, piece_id('👤 My account'), '')['changed'], 0)
        self.assertEqual(self.said('👤 My account')['text'], '👤 My account')

    def test_plain_wording_is_escaped_in_an_html_message_and_tags_must_be_kept(self):
        self.service.wording.save(ADMIN, piece_id('👤 My account'), '👤 Me & <mine>')
        self.assertEqual(self.said('👤 My account', parse_mode='HTML')['text'], '👤 Me &amp; &lt;mine&gt;')
        self.assertEqual(self.said('👤 My account')['text'], '👤 Me & <mine>')
        with self.assertRaises(CheckoutError): self.service.wording.save(ADMIN, piece_id('<b>APP DOWNLOAD CODES</b>'), 'APP CODES')
        with self.assertRaises(CheckoutError): self.service.wording.save(ADMIN, piece_id('<b>APP DOWNLOAD CODES</b>'), '<b>APPS & CODES</b>')
        self.service.wording.save(ADMIN, piece_id('<b>APP DOWNLOAD CODES</b>'), '<b>APPS &amp; CODES</b>')
        self.assertEqual(self.said('x\n<b>APP DOWNLOAD CODES</b>', parse_mode='HTML')['text'], 'x\n<b>APPS &amp; CODES</b>')

    def test_placeholders_are_kept_and_filled(self):
        self.assertEqual(check('Keep the FAQ to %d questions or fewer.', 'No more than %d questions.', True), 'No more than %d questions.')
        with self.assertRaises(CheckoutError): check('Keep the FAQ to %d questions or fewer.', 'Fewer questions.', True)
        with self.assertRaises(CheckoutError): check('%s is ready', 'Ready: %s', True)
        made = [(True, rule('Keep the FAQ to %d questions or fewer.', 'No more than %d questions.', True))]
        self.assertEqual(reword('Error: Keep the FAQ to 30 questions or fewer.', made, False), 'Error: No more than 30 questions.')
        made = [(True, rule('Payment requested from the %s: %s, paying in %s', 'Asked the %s for payment (%s) in %s', True))]
        self.assertEqual(reword('Payment requested from the bot: 1 month, paying in BTC', made, False), 'Asked the bot for payment (1 month) in BTC')

    def test_what_was_put_in_is_not_reworded_again_and_longer_pieces_go_first(self):
        made = [(False, rule('Renew this subscription now', 'Open my account', False)), (False, rule('my account', 'my profile', False))]
        self.assertEqual(reword('Renew this subscription now, or see my account', made, False), 'Open my account, or see my profile')

    def test_a_message_telegram_cannot_read_goes_as_the_code_wrote_it(self):
        self.service.wording.save(ADMIN, piece_id('👤 My account'), '👤 Mine')
        tries = []
        def post(method, payload):
            tries.append(payload['text'])
            if len(tries) == 1: raise TelegramError(400, method, 300, "Bad Request: can't parse entities")
            return {'message_id': 2}
        self.bot.post = post
        self.bot.call('sendMessage', {'chat_id': 1, 'text': '👤 My account'})
        self.assertEqual(tries, ['👤 Mine', '👤 My account'])

    def test_only_the_owner_changes_wording(self):
        with self.assertRaises(CheckoutError): self.service.wording.save(77, piece_id('👤 My account'), 'x y z')
        with self.assertRaises(CheckoutError): self.service.wording.listing(77)
        with self.assertRaises(CheckoutError): self.service.wording.save(ADMIN, 'nothing-here', 'x y z')

    def test_the_owner_changes_the_apps_codes_and_links(self):
        before = self.service.guide.get(ADMIN)
        self.assertFalse(before['changed']); self.assertEqual(before['message'], trial_message.APP_DOWNLOAD_GUIDE)
        self.service.wording.save(ADMIN, piece_id('<b>APP DOWNLOAD CODES</b>'), '<b>YOUR APPS</b>')
        self.assertTrue(self.service.guide.get(ADMIN)['message'].startswith('<b>YOUR APPS</b>\n'))   # shown as it is sent
        self.service.wording.save(ADMIN, piece_id('<b>APP DOWNLOAD CODES</b>'), '')
        self.assertEqual(before['firestick']['apps'][0], {'name': 'Sky Live', 'codes': ['2976199', '565410', '6261787', '962396', '969828']})
        new = dict(firestick=dict(apps=[dict(name='FlixFlex', codes=['123456', ' 7654321 '])], note=''),
                   apple=dict(site='example.com/app', urlCode='ZZ112233'), android=dict(apps=[dict(name='Smarters', url='https://example.com/a.apk')]))
        after = self.service.guide.save(ADMIN, new)
        self.assertTrue(after['changed'])
        self.assertIn('<b>FlixFlex</b>\n<code>123456</code> • <code>7654321</code>', after['message'])
        self.assertIn('URL Code <code>ZZ112233</code>', after['message']); self.assertNotIn('Sky Live', after['message'])
        self.assertIn('<code>123456</code>', trial_message.trial_ready_text({'username': 'u', 'password': 'p'}))
        self.assertIn('<code>7654321</code>', trial_message.watch_text('firestick'))
        self.assertIn('https://example.com/a.apk', trial_message.watch_text('android'))
        self.assertEqual(trial_message.guide()['android']['apps'][0].get('icon'), 'img/smarters-icon.jpg')   # the picture stays with the name
        self.assertEqual(len(trial_message.guide()['firestick']['steps']), 6)
        for bad in (dict(new, firestick=dict(apps=[], note='')), dict(new, firestick=dict(apps=[dict(name='A', codes=['12 34'])], note='')),
                    dict(new, android=dict(apps=[dict(name='A', url='javascript:alert(1)')])), dict(new, apple=dict(site='a b', urlCode='ZZ112233')),
                    dict(new, firestick=dict(apps=[dict(name='<b>', codes=['123456'])], note=''))):
            with self.assertRaises(CheckoutError): self.service.guide.save(ADMIN, bad)
        with self.assertRaises(CheckoutError): self.service.guide.save(77, new)
        self.assertEqual(self.service.guide.save(ADMIN, {'reset': True})['message'], trial_message.APP_DOWNLOAD_GUIDE)


if __name__ == '__main__':
    unittest.main()
