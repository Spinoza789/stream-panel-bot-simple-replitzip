"""What the Telegram bot says, as the owner has reworded it in the admin dashboard.

The bot's messages are written throughout the code, most of them put together from several pieces. Rather than
move every one of them, the pieces are read from the source once (the catalogue), the owner's own wording for any
piece is kept in the database, and each message is reworded just before it goes to Telegram. A piece the owner
has not touched is sent exactly as the code wrote it.
"""
import ast
import hashlib
import json
import pathlib
import re
import time
from html import escape

from .service import CheckoutError

KEY = 'bot_wording'
# Where each piece is written, in the order the dashboard shows them. A piece written in two places is listed once.
AREAS = (
    ('Main menu', ('menu',)),
    ('Login message and set-up guide', ('trial_message',)),
    ('Customer bot: general', ('bot', 'support')),
    ('Ordering and payment', ('order_flow', 'order_plan', 'telegram_payments', 'payment_confirm', 'payment_approval', 'wrong_coin', 'pricing', 'offers')),
    ('Trials', ('trial_grant', 'trial_recovery', 'order_review')),
    ('Reminders and announcements', ('notifications', 'notification_bot')),
    ('Support tickets', ('ticket_bot', 'tickets')),
    ('Resellers', ('reseller_bot', 'reseller_operations', 'reseller_ledger', 'resellers')),
    ('Status and error messages', ('service',)),
)
PLACE = re.compile(r'%(?:\(\w+\))?[-+0#]*\d*(?:\.\d+)?[sdifgr]')
TAG = re.compile(r'</?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote|tg-spoiler)>|<a href="[^"<>]*">|</a>')
ENTITY = re.compile(r'&(?:amp|lt|gt|quot|#\d{1,7});')
QUERY = re.compile(r'(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|WITH|DROP|PRAGMA|AND|OR|WHERE|FROM|ORDER BY|GROUP BY|LEFT JOIN|JOIN|VALUES|SET|ON CONFLICT|LIMIT)\b|.*(?:\bLIKE \?|[=<>]\s*\?|\bIS NULL\b|\bCOALESCE\()')
NOT_SENT = ('debug', 'info', 'warning', 'error', 'exception', 'critical', 'execute', 'executemany')
MAX_TEXT = 2000
MAX_CHANGES = 600
_catalogue = None


def piece_id(text): return hashlib.sha1(text.encode()).hexdigest()[:12]


def catalogue():
    """Every piece of wording in the bot's code: [{id, text, area, template}], in the order of AREAS."""
    global _catalogue
    if _catalogue is not None: return _catalogue
    found, here = {}, pathlib.Path(__file__).parent
    for area, modules in AREAS:
        for module in modules:
            try: tree = ast.parse((here / (module + '.py')).read_text(encoding='utf-8'))
            except (OSError, SyntaxError): continue
            unsent, templates = set(), set()
            for node in ast.walk(tree):
                if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant): unsent.add(id(node.value))   # a docstring
                elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in NOT_SENT:
                    unsent.update(id(each) for each in ast.walk(node) if isinstance(each, ast.Constant))               # a log line or a query
                elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod):
                    templates.update(id(each) for each in ast.walk(node.left) if isinstance(each, ast.Constant))
            for node in ast.walk(tree):
                if not isinstance(node, ast.Constant) or not isinstance(node.value, str) or id(node) in unsent: continue
                template = id(node) in templates and bool(PLACE.search(node.value))
                text = node.value.replace('%%', '%').strip() if template else node.value.strip()
                if len(text) < 6 or len(text) > MAX_TEXT or ' ' not in text or not re.search(r'[A-Za-z]{2}', text) or QUERY.match(text): continue
                if text not in found: found[text] = dict(id=piece_id(text), text=text, area=area, template=template)
    _catalogue = list(found.values())
    return _catalogue


def places(text): return PLACE.findall(text)


def marked(text): return bool(TAG.search(text) or ENTITY.search(text))


def check(original, text, template):
    """The owner's wording for one piece, or a CheckoutError saying what to put right."""
    if not isinstance(text, str): raise CheckoutError('Enter the new wording.')
    text = text.replace('\r\n', '\n').strip()
    if len(text) > MAX_TEXT: raise CheckoutError('Keep the wording to %d characters or fewer.' % MAX_TEXT)
    if any(ord(c) < 32 and c != '\n' for c in text): raise CheckoutError('The wording has a character that cannot be sent.')
    if template:
        if places(text) != places(original):
            raise CheckoutError('Keep the placeholders exactly as they are, and in the same order: ' + ' '.join(places(original)))
        first, last = PLACE.match(original), [m for m in PLACE.finditer(original) if m.end() == len(original)]
        if (first and not PLACE.match(text)) or (last and not text.endswith(last[0].group())):
            raise CheckoutError('A placeholder at the very start or end of the wording has to stay at the very start or end.')
    if marked(original):
        if TAG.findall(text) != TAG.findall(original):
            raise CheckoutError('Keep the formatting tags exactly as they are, and in the same order: ' + ' '.join(TAG.findall(original)))
        rest = ENTITY.sub('', TAG.sub('', text))
        if '<' in rest or '>' in rest or '&' in rest:
            raise CheckoutError('In this wording write &amp; for &, &lt; for < and &gt; for >.')
    return text


def rule(original, text, template):
    """How one reworded piece is found in a message, and what goes in its place: for a plain message and for an HTML one."""
    made = {}
    for html in (False, True):
        dress = (lambda value: value) if not html or marked(original) else (lambda value: escape(value, quote=False))
        if not template:
            made[html] = (dress(original), dress(text)); continue
        find, cut = '', 0
        for match in PLACE.finditer(original):
            find += re.escape(dress(original[cut:match.start()])) + (r'(-?\d[\d,.]*)' if match.group()[-1] in 'difg' else '(.+?)')
            cut = match.end()
        find += re.escape(dress(original[cut:]))
        made[html] = (re.compile(find), [dress(part) for part in PLACE.split(text)])
    return made


def reword(text, rules, html):
    """`text` with every reworded piece in it changed. What has been put in is not looked at again."""
    if not isinstance(text, str) or not text: return text
    put = []

    def hold(value): put.append(value); return '\x00%d\x00' % (len(put) - 1)
    for template, made in rules:
        find, to = made[html]
        if not template:
            if find in text: text = text.replace(find, hold(to))
        else:
            text = find.sub(lambda match: hold(''.join(part + (match.group(at + 1) if at < len(to) - 1 else '') for at, part in enumerate(to))), text)
    return re.sub('\x00(\\d+)\x00', lambda match: put[int(match.group(1))], text) if put else text


def rewrite(payload, rules):
    """A Telegram request with its message, caption and button labels reworded. The payload given is left as it was."""
    if not rules or not isinstance(payload, dict): return payload
    html, out = payload.get('parse_mode') == 'HTML', dict(payload)
    for field in ('text', 'caption'):
        if isinstance(out.get(field), str): out[field] = reword(out[field], rules, html)
    markup = out.get('reply_markup')
    if isinstance(markup, dict):
        markup = dict(markup)
        for kind in ('inline_keyboard', 'keyboard'):
            if isinstance(markup.get(kind), list):
                markup[kind] = [[dict(button, text=reword(button['text'], rules, False)) if isinstance(button, dict) and isinstance(button.get('text'), str) else button
                                 for button in row] if isinstance(row, list) else row for row in markup[kind]]
        out['reply_markup'] = markup
    return out


class Wording:
    AGE = 20   # seconds a process goes on using what it last read: the bot and the website may be separate processes

    def __init__(self, service):
        self.service = service; self.store = service.store
        self.read_at = 0; self.raw = None; self.made = []

    def changes(self):
        raw = self.store.metadata(KEY)
        try: data = json.loads(raw) if raw else {}
        except ValueError: data = {}
        return {k: v for k, v in data.items() if isinstance(k, str) and isinstance(v, str)} if isinstance(data, dict) else {}

    def rules(self):
        """The reworded pieces, longest first, ready to be used on a message."""
        now = time.monotonic()
        if now - self.read_at < self.AGE and self.raw is not None: return self.made
        try: changes = self.changes()
        except Exception: return self.made
        raw = json.dumps(changes, sort_keys=True)
        if raw != self.raw:
            templates = {piece['text']: piece['template'] for piece in catalogue()}
            made = []
            for original in sorted(changes, key=len, reverse=True):
                if original not in templates: continue   # the code no longer says this
                try: made.append((templates[original], rule(original, changes[original], templates[original])))
                except re.error: continue
            self.made = made; self.raw = raw
        self.read_at = now
        return self.made

    def rewrite(self, payload):
        try: return rewrite(payload, self.rules())
        except Exception: return payload   # the bot says what the code wrote before it says nothing

    def listing(self, actor):
        self.service.resellers.finance.admin(actor)
        changes, known = self.changes(), set()
        pieces = []
        for piece in catalogue():
            known.add(piece['text'])
            pieces.append(dict(id=piece['id'], area=piece['area'], original=piece['text'], text=changes.get(piece['text'], ''),
                               placeholders=places(piece['text']) if piece['template'] else [], tags=TAG.findall(piece['text']) if marked(piece['text']) else []))
        unused = [dict(id=piece_id(k), original=k, text=v) for k, v in changes.items() if k not in known]
        return dict(areas=[area for area, _ in AREAS], pieces=pieces, unused=unused, changed=len(changes) - len(unused))

    def save(self, actor, piece, text):
        """Reword one piece, by its id. Empty wording, or the wording the code has, puts it back as it was."""
        self.service.resellers.finance.admin(actor)
        changes = self.changes()
        found = next((each for each in catalogue() if each['id'] == piece), None)
        if not found:
            gone = next((k for k in changes if piece_id(k) == piece), None)
            if gone is None or (isinstance(text, str) and text.strip()): raise CheckoutError('That wording is no longer in the bot. Reload the page.')
            del changes[gone]
        else:
            text = '' if isinstance(text, str) and not text.strip() else check(found['text'], text, found['template'])
            if not text or text == found['text']: changes.pop(found['text'], None)
            else:
                if found['text'] not in changes and len(changes) >= MAX_CHANGES: raise CheckoutError('That is the most wording that can be changed. Put some back first.')
                changes[found['text']] = text
        self.store.metadata(KEY, json.dumps(changes))
        self.read_at = 0
        return self.listing(actor)


class Guide:
    """The apps customers are told to install, and the codes and links for them: the owner's list in place of the one in the code."""
    NAME = re.compile(r'[^\x00-\x1f<>]{1,40}')
    CODE = re.compile(r'[A-Za-z0-9]{3,12}')
    SITE = re.compile(r'[A-Za-z0-9][A-Za-z0-9./_-]{2,99}')
    LINK = re.compile(r'https?://[A-Za-z0-9][^\s<>"\x00-\x1f]{3,190}')

    def __init__(self, service):
        self.service = service; self.store = service.store
        self.bot = None   # tests put their own here

    def view(self):
        from . import trial_message
        guide = trial_message.guide()
        return dict(firestick=dict(apps=[dict(name=app['name'], codes=list(app['codes'])) for app in guide['firestick']['apps']], note=guide['firestick']['note']),
                    apple=dict(site=guide['apple']['site'], urlCode=guide['apple']['url_code']),
                    android=dict(apps=[dict(name=app['name'], url=app['url']) for app in guide['android']['apps']]),
                    changed=bool(self.store.metadata(trial_message.KEY)),
                    own=self.store.metadata(trial_message.KEY_MESSAGE) or '', automatic=trial_message.automatic_guide(),
                    message=self.service.wording.rewrite(dict(text=trial_message.download_guide(), parse_mode='HTML'))['text'])   # as it is sent: reworded too

    MAX_MESSAGE = 3000   # Telegram takes 4096 characters, and the login sits above this in the same message

    def message(self, value):
        """The owner's whole message, as Telegram HTML that cannot be refused: known tags only, each one closed, in order."""
        if not isinstance(value, str): raise CheckoutError('Enter the message.')
        value = '\n'.join(line.rstrip() for line in value.replace('\r\n', '\n').strip().split('\n'))
        if any(ord(c) < 32 and c != '\n' for c in value): raise CheckoutError('The message has a character that cannot be sent.')
        value = re.sub(r'&(?!(?:amp|lt|gt|quot|#\d{1,7});)', '&amp;', value)
        if len(value) > self.MAX_MESSAGE: raise CheckoutError('Keep the message to %d characters or fewer.' % self.MAX_MESSAGE)
        rest = TAG.sub('', value)
        if '<' in rest or '>' in rest:
            raise CheckoutError('Only <b>bold</b>, <i>italic</i>, <u>underline</u> and <code>tap to copy</code> can be used. Write &lt; and &gt; for the < and > signs themselves.')
        open_ = []
        for tag in TAG.findall(value):
            name = re.match(r'</?([a-z-]+)', tag).group(1)
            if not tag.startswith('</'): open_.append(name)
            elif not open_ or open_.pop() != name: raise CheckoutError('A </%s> has no <%s> before it, or closes in the wrong order.' % (name, name))
        if open_: raise CheckoutError('A <%s> is never closed with </%s>.' % (open_[-1], open_[-1]))
        return value

    def get(self, actor):
        self.service.resellers.finance.admin(actor)
        return self.view()

    def name(self, value):
        value = ' '.join(value.split()) if isinstance(value, str) else ''
        if not self.NAME.fullmatch(value): raise CheckoutError('Each app needs a name of up to 40 characters.')
        return value

    def apps(self, value):
        if not isinstance(value, list) or not 1 <= len(value) <= 12 or not all(isinstance(app, dict) for app in value):
            raise CheckoutError('List between 1 and 12 apps.')
        return value

    def test(self, actor, data):
        """Send the owner the message as a customer would get it: under a made-up login, in the owner's own Telegram chat.
        The message is the one being written, saved or not; nothing is saved here."""
        from . import trial_message
        from .bot import TelegramBot, TelegramError
        self.service.resellers.finance.admin(actor)
        config = self.service.config
        uid = config.get('support_admin_id')
        if not uid or not config.get('telegram_enabled') or not config.get('bot_token'):
            raise CheckoutError('Connect Telegram and configure the support administrator first.')
        written = data.get('message') if isinstance(data, dict) else None
        message = self.message(written) if isinstance(written, str) and written.strip() else trial_message.download_guide()
        if not self.store.limit('owner_test', 5, 60): raise CheckoutError('Wait a minute before another test.')
        text = ('<blockquote><u>TEST — how a customer sees it</u>\n\n<b>Username: example-user</b>\n<b>Password: example-pass</b></blockquote>\n\n' + message)
        try: (self.bot or TelegramBot(self.service)).api('sendMessage', {'chat_id': uid, 'text': text, 'parse_mode': 'HTML', 'link_preview_options': {'is_disabled': True}})
        except TelegramError as exc:
            raise CheckoutError('Telegram would not take the message. Open the bot in Telegram and press Start first, then try again.' if exc.code == 403 else 'Telegram could not send the test just now. Try again in a moment.') from None
        return dict(sent=True)

    def save(self, actor, data):
        from . import trial_message
        self.service.resellers.finance.admin(actor)
        if not isinstance(data, dict): raise CheckoutError('Nothing was sent to save.')
        if 'message' in data:   # the whole message written out; empty goes back to the one made from the list
            self.store.metadata(trial_message.KEY_MESSAGE, self.message(data['message']) if isinstance(data['message'], str) and data['message'].strip() else '')
            trial_message.forget()
            return self.view()
        if data.get('reset') is True:
            self.store.metadata(trial_message.KEY, ''); trial_message.forget()
            return self.view()
        fire, apple, android = (data.get(k) if isinstance(data.get(k), dict) else {} for k in ('firestick', 'apple', 'android'))
        fire_apps = []
        for app in self.apps(fire.get('apps')):
            codes = [c.strip() for c in app.get('codes')] if isinstance(app.get('codes'), list) and all(isinstance(c, str) for c in app['codes']) else []
            if not 1 <= len(codes) <= 12 or not all(self.CODE.fullmatch(c) for c in codes):
                raise CheckoutError('Each Fire Stick app needs 1 to 12 codes, each 3 to 12 letters or numbers.')
            fire_apps.append(dict(name=self.name(app.get('name')), codes=codes))
        note = ' '.join(fire.get('note').split()) if isinstance(fire.get('note'), str) else ''
        if len(note) > 300: raise CheckoutError('Keep the note under the codes to 300 characters.')
        site = apple.get('site').strip() if isinstance(apple.get('site'), str) else ''
        code = apple.get('urlCode').strip() if isinstance(apple.get('urlCode'), str) else ''
        if not self.SITE.fullmatch(site): raise CheckoutError('Enter the Apple app page as an address, such as viziplayer.com/app.')
        if not self.CODE.fullmatch(code) and not re.fullmatch(r'[A-Za-z0-9]{3,20}', code): raise CheckoutError('The Apple URL code is 3 to 20 letters or numbers.')
        android_apps = []
        for app in self.apps(android.get('apps')):
            link = app.get('url').strip() if isinstance(app.get('url'), str) else ''
            if not self.LINK.fullmatch(link): raise CheckoutError('Each Android app needs a link that starts with https:// or http://.')
            android_apps.append(dict(name=self.name(app.get('name')), url=link))
        self.store.metadata(trial_message.KEY, json.dumps(dict(firestick=dict(apps=fire_apps, note=note), apple=dict(site=site, url_code=code), android=dict(apps=android_apps))))
        trial_message.forget()
        return self.view()
