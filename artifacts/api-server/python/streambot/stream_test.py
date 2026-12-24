"""The owner's stream tester: check a line's playlist and whether its channels and VOD actually play.

The owner gives an M3U link, a single stream link, or a server with a username and password. Unless the owner
saves a line (kept encrypted), nothing is stored: the login is used for the requests it takes to
answer and is never logged or written to the database. A test opens the stream the way a player would, reads a few seconds of it and reports
what came back.

The lists of channels, movies and shows can be large, so each is fetched once and kept in memory
for a few minutes (names and stream numbers only) while the owner searches and tests.
"""
import array
from datetime import datetime, timedelta
import base64
import hashlib
import hmac
import ipaddress
import json
import math
import os
import random
import re
import secrets
import socket
import threading
from concurrent.futures import ThreadPoolExecutor, wait
import time
from urllib.parse import parse_qs, quote, urljoin, urlsplit

import requests

from .service import CheckoutError

AGENT = 'VLC/3.0.20 LibVLC/3.0.20'   # streaming servers commonly refuse anything that is not a player
KINDS = ('live', 'movie', 'series')
LIST_BYTES = 96 * 1024 * 1024         # largest channel/VOD list read from the server's own lists
FILE_BYTES = 300 * 1024 * 1024        # largest M3U file read (only titles, categories and addresses are kept)
LIST_SECONDS = 50
KEEP_SECONDS = 900                    # how long a fetched list is kept in memory
KEEP_LISTS = 6
PROBE_BYTES = 768 * 1024              # a test stops after this much video...
PROBE_SECONDS = 8                     # ...or this long
PLAY_BYTES = 192 * 1024               # before playing, only enough is read to see what the stream is
PLAY_SECONDS = 5
REDIRECTS = 5
TICKET_SECONDS = 4 * 3600             # how long a Play link works: long enough for a film
TICKETS = 40
VIDEO_FILES = ('.mp4', '.mkv', '.avi', '.mov', '.m4v', '.wmv', '.flv', '.mpg', '.mpeg')
STATUS_REASONS = {
    401: 'The server refused the username and password',
    403: 'The server refused the request (line blocked, expired, or too many connections)',
    404: 'The server has no such stream',
    406: 'The server refused the request',
    429: 'The server says too many requests',
    456: 'The server refused the request (line blocked or too many connections)',
    458: 'The server refused the request (line blocked or too many connections)',
    502: 'The streaming server is not reachable behind its front end',
    503: 'The server says the stream is unavailable',
    509: 'The server says the bandwidth limit is exceeded',
}


SAVED_KEY = 'stream_test_line'
LIBRARY_KEY = 'stream_player_library'
LIBRARY = 300           # favourites kept, and titles remembered as watched
WATCHED_EPISODES = 600  # episodes remembered for one show
SHELF = 18
ABOUT = ('plot', 'image', 'backdrop', 'genre', 'year', 'rating', 'cast', 'director', 'duration')
EPG_KEY = 'stream_epg'
EPG_AHEAD = 56 * 3600    # how far ahead a saved guide runs: it is fetched once a day, so the page's window is always covered
EPG_ROWS = 220           # programmes saved for one channel
EPG_BLURB = 300
EPG_WINDOW = 30 * 3600   # how far ahead the page is given: the rest of today and tomorrow
EPG_SHOWN = 110
EPG_DETAILED = 8 * 3600  # programmes starting later than this are sent with a shorter blurb
EPG_BRIEF = 140
HIDDEN = 600             # groups that can be hidden
ADULT = re.compile(r'adult|xxx|18\s?\+|\+\s?18|porn|erotic', re.I)  # how servers name the groups a PIN is kept on
PIN_TRIES = 5            # wrong PINs before a wait
PIN_WAIT = 60
EPG_WAIT = 25
EPG_RETRY = 600          # a channel whose guide could not be fetched is left alone this long
REMINDERS = 50
REMIND_AHEAD = 14 * 86400
ARCHIVE_SECONDS = 300    # how long a channel's list of past programmes is kept
ARCHIVE_ROWS = 500
ALIKE = 12               # titles offered as "more like this"
ALIKE_LOOKED_AT = 20     # films whose details are read to find them
ALIKE_AT_ONCE = 8
# Shelves named for where films come from. A film from one is only ever likened to others from the same place.
WORLDS = (('bollywood', 'bollywood|hindi|indian'), ('punjabi', 'punjabi'), ('pakistani', 'pakistani|urdu'), ('bangla', 'bangla|bengali'),
          ('south', 'south dubbed|south indian|tamil|telugu|malayalam|kannada'), ('arabic', 'arabic'), ('turkish', 'turkish'), ('korean', 'korean'),
          ('japanese', 'japanese|anime'), ('chinese', 'chinese'), ('french', 'french'), ('german', 'german'), ('spanish', 'spanish|latino'),
          ('italian', 'italian'), ('polish', 'polish'), ('portuguese', 'portuguese|brazilian'), ('russian', 'russian'), ('greek', 'greek'), ('dutch', 'dutch'))
ALIKE_WAIT = 12


def _public(host):
    """Only real internet hosts may be tested, never this machine or its private network."""
    try:
        found = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except OSError:
        raise CheckoutError('That server name could not be found.') from None
    for entry in found:
        address = ipaddress.ip_address(entry[4][0].split('%')[0])
        if not address.is_global:
            raise CheckoutError('That address is not a public streaming server.')


def _text(value, size):
    if value is None: return ''
    if not isinstance(value, str) or len(value) > size: raise CheckoutError('Invalid request.')
    return value.strip()


def _cut(value, size):
    """Text from the server, tidied and shortened; never refused."""
    return ' '.join(str(value or '').split())[:size]


def _picture(value):
    """A poster or logo address from the server's list, only if it is a plain web address."""
    value = str(value or '').strip()
    return value if len(value) <= 500 and re.match(r'https?://[^\s"<>]+$', value, re.I) else ''


def _backdrop(value):
    """The wide picture behind a title; servers send one address or a list of them."""
    if isinstance(value, (list, tuple)): value = next((each for each in value if each), '')
    return _picture(value)


def _words(value, size):
    """Guide text arrives base64-encoded from most servers, and plain from a few."""
    text = str(value or '').strip()
    try: text = base64.b64decode(text, validate=True).decode('utf-8')
    except (ValueError, UnicodeDecodeError): pass
    return ' '.join(text.split())[:size]


def _number(value):
    try: return int(str(value).strip())
    except (TypeError, ValueError): return 0


def _tags(value):
    """Genres as plain words, however the server punctuates them: "Sci-Fi & Fantasy" and "Science Fiction, Fantasy" agree."""
    parts = re.split('[,/|&]', str(value or '').casefold().replace('science fiction', 'scifi').replace('sci-fi', 'scifi'))
    return frozenset(filter(None, (re.sub('[^a-z]', '', part) for part in parts)))


def _world(category):
    name = str(category or '').casefold()
    return next((world for world, words in WORLDS if re.search(r'\b(?:%s)\b' % words, name)), '')


def _shelf(category):
    """The genres a shelf's name stands for: "DOCUMENTARIES" is documentary, "MUSICAL" is what the details call music."""
    tags = _tags(category)
    tags |= {re.sub('ies$', 'y', tag) for tag in tags} | {re.sub('s$', '', tag) for tag in tags}
    return tags | ({'music'} if 'musical' in tags else set()) | ({'kids'} if tags & {'family', 'animation'} else set())


def _other_script(name):
    """Whether a title is written in something other than the Latin alphabet."""
    return any(letter.isalpha() and ord(letter) > 0x24F for letter in str(name))


def _people(value):
    return frozenset(list(filter(None, (part.strip().casefold()[:60] for part in str(value or '').split(','))))[:12])


def _year(*values):
    """The year a title came out: from a release date, or the "(1988)" or "- 1988" that ends its name."""
    for value in values:
        found = re.search(r'^((?:19|20)\d{2})\b|[(\-–]\s*((?:19|20)\d{2})\)?\s*$', str(value or '').strip())
        if found: return int(found.group(1) or found.group(2))
    return 0


def _rating(value):
    try: return max(0.0, min(10.0, float(value)))
    except (TypeError, ValueError): return 0.0


def _liked(value):
    """A rating as a measure of popularity. The server gives no count of votes, but an average of many votes comes
    with three decimals ("8.123") and one of a handful comes round ("10", "8.5"), so the round ones are marked down,
    and a perfect ten, which no widely watched title keeps, further still."""
    text = str(value or '').strip()
    decimals = len(text.partition('.')[2].rstrip('0'))
    rating = _rating(value)
    return max(0.0, rating - (3 - min(3, decimals)) - (3 if rating >= 10 else 0))


def _stem(name):
    """A title without its year, number or part: "Short Circuit 2 (1988)" and "Short Circuit" share one."""
    plain = re.sub(r'\s*[(\-–]\s*(?:19|20)\d{2}\)?\s*$', '', str(name).casefold())
    return re.sub(r'[\s:]+(?:\d{1,2}|ii|iii|iv|part .*|chapter .*)$', '', plain).strip()


def _alike(mine, other):
    """How alike two titles are, from (genres, cast, director, year, rating): shared genres count most."""
    genres, cast, director, year, _ = mine
    theirs, their_cast, their_director, their_year, their_rating = other
    score = 3 * len(genres & theirs) / len(genres | theirs) if genres and theirs else 0
    score += 0.5 * min(3, len(cast & their_cast)) + (1 if director and director == their_director else 0)
    if score <= 0: return 0
    return score - (min(30, abs(year - their_year)) / 30 if year and their_year else 0.5) + their_rating / 10


class _Listed:
    """Channels, movies or shows as the server's own list gave them: number -> (name, where to find it, category, picture)."""
    def __init__(self, items, order=(), more=None, adult=()):
        self.items = items
        self.more = more or {}  # what else the list said: a channel's days of catch-up, a title's rating, a show's genres and cast
        counts = {}
        for entry in items.values(): counts[entry[2]] = counts.get(entry[2], 0) + 1
        names = [name for name in order if name in counts] + sorted(name for name in counts if name not in order)
        self.categories = [(name, counts[name]) for name in names if name]
        self.adult = {name for name in counts if name and ADULT.search(name)} | {name for name in adult if name}  # by its name, or because the server marks what is in it

    def __len__(self): return len(self.items)

    def get(self, number):
        item = self.items.get(number)
        return item[:2] if item else None

    def pick(self, find, category, limit, shuffle, offset=0, only=None, without=(), order=None, outside=()):
        """The entries asked for. `only` names the ones wanted, in their order; `without` leaves some out; `order` ranks the rest, highest first;
        `outside` names groups to leave out."""
        hits = [(number, name, group, image) for number, (name, _, group, image) in self.items.items()
                if (category is None or group == category) and (not find or find in name.casefold()) and number not in without and (only is None or number in only) and (not outside or group not in outside)]
        if only is not None: hits.sort(key=lambda hit: only.index(hit[0]))
        elif order: hits.sort(key=lambda hit: order(hit[0]), reverse=True)  # the server's own order settles ties
        if order and only is None:  # the same title is often listed twice, once per quality: ranked lists show it once
            seen = set(); hits = [hit for hit in hits if hit[1].casefold() not in seen and not seen.add(hit[1].casefold())]
        return len(hits), random.sample(hits, min(limit, len(hits))) if shuffle else hits[offset:offset + limit]


class _File:
    """One kind of entry (live, movie or series) read from an M3U file.

    A full playlist runs to hundreds of thousands of entries and over a hundred megabytes, most of
    it artwork links. Only each entry's title and address are kept, packed into one block, with a
    small number per entry saying which category it belongs to.
    """
    EPISODE = re.compile(r'\bS\d{1,4}\s?E\d{1,4}\b', re.I)
    YEAR = re.compile(r'(\(\d{4}\)|\s-\s\d{4})\s*$')
    GROUP = re.compile(rb'group-title="([^"]*)"')
    ENDINGS = tuple(ending.encode() for ending in VIDEO_FILES)

    def __init__(self):
        self.data = bytearray(); self.starts = array.array('I'); self.groups = array.array('H')
        self.names = []; self.counts = []; self.index = {}

    def __len__(self): return len(self.starts)

    @property
    def categories(self):
        return [(name, count) for name, count in zip(self.names, self.counts) if name]

    @property
    def adult(self):
        return {name for name in self.names if name and ADULT.search(name)}

    def add(self, name, group, address):
        if len(self.data) >= 2 ** 32 - 4096: raise CheckoutError('That list is too large to read here.')
        number = self.index.get(group)
        if number is None:
            if len(self.names) >= 65535: group = b''; number = self.index.get(group)
            if number is None:
                number = self.index[group] = len(self.names)
                self.names.append(group.decode('utf-8', 'replace').strip()[:200]); self.counts.append(0)
        self.counts[number] += 1
        self.starts.append(len(self.data)); self.groups.append(number)
        self.data += name.replace(b'\x00', b'') + b'\x00' + address + b'\n'

    def _entry(self, at):
        end = (self.starts[at + 1] if at + 1 < len(self.starts) else len(self.data)) - 1
        name, _, address = bytes(self.data[self.starts[at]:end]).partition(b'\x00')
        address = address.decode('utf-8', 'replace')
        return (name.decode('utf-8', 'replace').strip() or address.rsplit('/', 1)[-1])[:200], address

    def get(self, number):
        if not re.fullmatch('[1-9][0-9]{0,8}', number) or int(number) > len(self): return None
        name, address = self._entry(int(number) - 1)
        return name, ('url', address)

    def pick(self, find, category, limit, shuffle, offset=0, outside=()):
        wanted = None
        left_out = {number for number, name in enumerate(self.names) if name in outside} if outside else ()
        if category is not None:
            wanted = next((number for number, name in enumerate(self.names) if name == category), -1)
        if not find:
            where = (range(len(self)) if not left_out else [at for at, group in enumerate(self.groups) if group not in left_out]) if wanted is None else [at for at, group in enumerate(self.groups) if group == wanted]
            chosen = random.sample(where, min(limit, len(where))) if shuffle else where[offset:offset + limit]
            return len(where), [(str(at + 1), self._entry(at)[0], self.names[self.groups[at]]) for at in chosen]
        hits = []
        for at in range(len(self)):
            if wanted is not None and self.groups[at] != wanted: continue
            if left_out and self.groups[at] in left_out: continue
            name = self._entry(at)[0]
            if find in name.casefold(): hits.append((str(at + 1), name, self.names[self.groups[at]]))
        return len(hits), random.sample(hits, min(limit, len(hits))) if shuffle else hits[offset:offset + limit]

    @classmethod
    def kind(cls, name, address):
        """Live, movie or series: from the address when it says, otherwise from how the title is written."""
        path = address.split(b'?', 1)[0].lower()
        if b'/series/' in path: return 'series'
        if b'/movie/' in path: return 'movie'
        if b'/live/' in path: return 'live'
        title = name.decode('utf-8', 'replace')
        if cls.EPISODE.search(title): return 'series'
        if path.endswith(cls.ENDINGS) or cls.YEAR.search(title): return 'movie'
        return 'live'


class _FileReader:
    """Reads an M3U file as it arrives, so the whole download never has to sit in memory."""
    def __init__(self):
        self.lists = {kind: _File() for kind in KINDS}
        self.rest = b''; self.name = b''; self.group = b''

    def feed(self, chunk):
        lines = (self.rest + chunk).split(b'\n')
        self.rest = lines.pop()
        for line in lines: self.line(line)

    def line(self, line):
        line = line.strip()
        if not line: return
        if line[:1] == b'#':
            if line.startswith(b'#EXTINF'):
                # The title follows the last quoted attribute when there are any, otherwise the first comma,
                # so titles that themselves contain commas come through whole.
                cut = line.rfind(b'",')
                self.name = line[cut + 2:].strip() if cut >= 0 else line.partition(b',')[2].strip()
                found = _File.GROUP.search(line)
                self.group = found.group(1) if found else b''
            return
        self.lists[_File.kind(self.name, line)].add(self.name, self.group, line)
        self.name = b''; self.group = b''

    def finish(self):
        if self.rest: self.line(self.rest)
        self.rest = b''
        return self.lists


class StreamTester:
    def __init__(self, service, session=None, public=_public):
        self.service = service
        self.session = session or requests.Session()
        self.public = public
        self._kept = {}
        self._shows = {}
        self._guides = {}
        self._guide_day = ''
        self._tables = {}
        self._guide_failed = {}
        self._tickets = {}
        self._archives = {}
        self._abouts = {}
        self._likes = {}
        self._lock = threading.Lock()
        self._pin_lock = threading.Lock()
        self._pin_wrong = (0, 0.0)  # wrong PINs in a row, and when the last one was

    # ---- what the owner gave -----------------------------------------------------------

    def source(self, data):
        """Work out what is being tested from a pasted link, or from server + username + password."""
        if not isinstance(data, dict): raise CheckoutError('Invalid request.')
        if data.get('saved') is True: data = self._saved()
        link = _text(data.get('link'), 2000)
        server, username, password = _text(data.get('server'), 300), _text(data.get('username'), 200), _text(data.get('password'), 200)
        if link:
            parts = self._parts(link)
            base = parts.scheme + '://' + parts.netloc
            query = parse_qs(parts.query)
            if query.get('username') and query.get('password'):
                return dict(mode='xtream', base=base, username=query['username'][0], password=query['password'][0], link=link)
            return dict(mode='link', base=base, link=link)
        # A username and password on their own mean a line on the site's own streaming server.
        server = server or (self._home() if username and password else '')
        if server and username and password:
            parts = self._parts(server if '://' in server else 'http://' + server)
            return dict(mode='xtream', base=parts.scheme + '://' + parts.netloc, username=username, password=password, link='')
        raise CheckoutError('Paste an M3U or stream link, or enter the server, username and password.')

    # ---- the owner's saved line --------------------------------------------------------
    # Kept encrypted in the site's own records and never sent back to the browser: the page asks
    # for "the saved line" and the login is filled in here.

    def _saved(self):
        store = self.service.store
        kept = store.metadata(SAVED_KEY)
        if not kept: raise CheckoutError('No line is saved. Enter a link or a login.')
        try: data = json.loads(store.cipher.decrypt(kept.encode()).decode())
        except Exception: raise CheckoutError('The saved line could not be read. Remove it and save it again.') from None
        return data if isinstance(data, dict) else {}

    def saved(self, actor):
        self.service.accounts.admin(actor)
        if not self.service.store.metadata(SAVED_KEY): return dict(saved=False, host='')
        try: return dict(saved=True, host=self._host(self.source(dict(saved=True))))
        except CheckoutError: return dict(saved=True, host='')

    def save(self, actor, data):
        self.service.accounts.admin(actor)
        if not isinstance(data, dict) or data.get('saved'): raise CheckoutError('Enter the link or login to save.')
        self.source(data)  # refuses anything that is not a usable link or login
        keep = {key: _text(data.get(key), size) for key, size in (('link', 2000), ('server', 300), ('username', 200), ('password', 200)) if data.get(key)}
        store = self.service.store
        store.metadata(SAVED_KEY, store.cipher.encrypt(json.dumps(keep).encode()).decode())
        return self.saved(actor)

    def forget(self, actor):
        self.service.accounts.admin(actor)
        with self.service.store.connection() as db: db.execute('DELETE FROM metadata WHERE key=?', (SAVED_KEY,))
        return dict(saved=False, host='')

    def _home(self):
        """The streaming server the site's own lines play from (config: stream_server_url); '' when none is set."""
        return str(os.environ.get('STREAMBOT_STREAM_SERVER_URL') or self.service.config.get('stream_server_url') or '').strip().rstrip('/')

    def _veil(self, src, result):
        """Nothing sent to the page says where the site's own lines play from: no server name, no address to copy."""
        if self._host(src): return result
        names = {urlsplit(self._home()).hostname or '', result.get('host') or ''} - {''}
        result = dict(result, host='')
        if 'link' in result: result['link'] = ''
        for name in names:
            result['verdict'] = re.sub(re.escape(name), 'the server', str(result.get('verdict', '')), flags=re.I)
        return result

    # ---- favourites and what has been watched ------------------------------------------
    # One library for the player, kept in the site's own records so it follows the owner between devices.

    def _library(self):
        try: kept = json.loads(self.service.store.metadata(LIBRARY_KEY) or '{}')
        except ValueError: kept = {}
        if not isinstance(kept, dict): kept = {}
        now = time.time()
        for shelf in ('favourites', 'history'):  # entries saved before the player remembered where a title was left
            for e in kept.get(shelf, []) if isinstance(kept.get(shelf), list) else []:
                if isinstance(e, dict):
                    e.setdefault('position', 0); e.setdefault('length', 0); e.setdefault('episode', '')
                    if not isinstance(e.get('positions'), dict): e['positions'] = {}
        return dict(favourites=[e for e in kept.get('favourites', []) if isinstance(e, dict)], history=[e for e in kept.get('history', []) if isinstance(e, dict)],
                    reminders=[e for e in kept.get('reminders', []) if isinstance(e, dict) and _number(e.get('end')) > now],
                    hidden=[e for e in kept.get('hidden', []) if isinstance(e, str)] if isinstance(kept.get('hidden'), list) else [],
                    pin=kept.get('pin') if isinstance(kept.get('pin'), str) else '')

    def _hidden(self, kind):
        """The groups of one kind that are hidden."""
        return {each[len(kind) + 1:] for each in self._library()['hidden'] if each.startswith(kind + ':')}

    @staticmethod
    def _shown(kept):
        """The library as the page sees it: whether there is a PIN, never the PIN."""
        return dict(kept, pin=bool(kept.get('pin')))

    @staticmethod
    def _sealed(pin, salt=None):
        salt = salt or secrets.token_hex(8)
        return salt + ':' + hashlib.pbkdf2_hmac('sha256', pin.encode(), salt.encode(), 60_000).hex()

    def _pin_matches(self, kept, pin):
        """Whether this is the PIN. A run of wrong ones has to wait, so four digits cannot simply be run through."""
        now = time.time()
        with self._pin_lock:
            wrong, since = self._pin_wrong
            if wrong >= PIN_TRIES and now - since < PIN_WAIT: raise CheckoutError('Too many wrong PINs. Wait a minute and try again.')
            if wrong >= PIN_TRIES: wrong = 0
            sealed = kept.get('pin') or ''
            right = isinstance(pin, str) and bool(sealed) and hmac.compare_digest(self._sealed(pin, sealed.partition(':')[0]), sealed)
            self._pin_wrong = (0, now) if right else (wrong + 1, now)
        return right

    def library(self, actor):
        self.service.accounts.admin(actor)
        return self._shown(self._library())

    def library_change(self, actor, data):
        """Add or remove a favourite, or note that a title (and which episode of a show) was watched."""
        self.service.accounts.admin(actor)
        if not isinstance(data, dict): raise CheckoutError('Invalid request.')
        action = data.get('action')
        if action not in ('favourite', 'unfavourite', 'watched', 'forget', 'clear', 'remind', 'unremind', 'progress', 'hide', 'unhide', 'pin', 'unlock'): raise CheckoutError('Invalid request.')
        with self._lock:
            kept = self._library()
            if action == 'unlock':  # the PIN for the adult groups, checked
                if not kept['pin']: raise CheckoutError('Choose a PIN first.')
                if not self._pin_matches(kept, data.get('pin')): raise CheckoutError('That is not the PIN.')
                return self._shown(kept)
            if action == 'pin':  # choosing the PIN, or changing it, which takes the one in use
                pin = data.get('pin')
                if not isinstance(pin, str) or not re.fullmatch('[0-9]{4}', pin): raise CheckoutError('A PIN is four digits.')
                if kept['pin'] and not self._pin_matches(kept, data.get('old')): raise CheckoutError('That is not the PIN in use.')
                kept['pin'] = self._sealed(pin)
            elif action == 'clear':
                kept['history'] = []
            elif action in ('hide', 'unhide'):  # groups of channels, films or shows the viewer does not want listed
                kind, names = data.get('kind'), data.get('names')
                if kind not in ('live', 'movie', 'series') or not isinstance(names, list) or not 1 <= len(names) <= HIDDEN or not all(isinstance(each, str) and 0 < len(each) <= 200 for each in names):
                    raise CheckoutError('Invalid request.')
                marked = [kind + ':' + each for each in names]
                kept['hidden'] = [each for each in kept['hidden'] if each not in marked]
                if action == 'hide': kept['hidden'] = (kept['hidden'] + list(dict.fromkeys(marked)))[-HIDDEN:]
            elif action in ('remind', 'unremind'):  # a programme on a channel, to be told about when it starts
                number, start = _text(data.get('id'), 40), data.get('start')
                if not number or type(start) is not int: raise CheckoutError('Invalid request.')
                kept['reminders'] = [e for e in kept['reminders'] if not (e.get('id') == number and e.get('start') == start)]
                if action == 'remind':
                    name, title, end = _cut(data.get('name'), 200), _cut(data.get('title'), 200), data.get('end')
                    now = time.time()
                    if not name or not title or type(end) is not int or not start < end or end <= now or start > now + REMIND_AHEAD: raise CheckoutError('That programme has already finished.')
                    entry = dict(id=number, name=name, image=_picture(data.get('image')), category=_cut(data.get('category'), 120), title=title, start=start, end=end)
                    kept['reminders'] = sorted(kept['reminders'] + [entry], key=lambda e: e['start'])[:REMINDERS]
            else:
                kind, number = data.get('kind'), _text(data.get('id'), 40)
                if kind not in ('live', 'movie', 'series') or not number: raise CheckoutError('Invalid request.')
                shelf = 'favourites' if action in ('favourite', 'unfavourite') else 'history'
                old = next((e for e in kept[shelf] if e.get('kind') == kind and e.get('id') == number), None)
                if action == 'progress':  # how far into a film or episode the viewer has got, so it can be picked up there
                    position, length, episode = data.get('position'), data.get('length', 0), _text(data.get('episode'), 40)
                    if type(position) is not int or type(length) is not int or not 0 <= position <= 86400 or not 0 <= length <= 86400 or kind == 'live': raise CheckoutError('Invalid request.')
                    if not old: return self._shown(kept)  # forgotten while it played
                    if length and position >= max(length - 90, length * 0.95): position = 0  # the credits: next time it starts afresh
                    old.update(position=position, length=length, episode=episode)
                    if kind == 'series' and episode:
                        places = {key: value for key, value in old['positions'].items() if key != episode and type(value) is int}
                        if position: places[episode] = position
                        old['positions'] = dict(list(places.items())[-WATCHED_EPISODES:])
                    self.service.store.metadata(LIBRARY_KEY, json.dumps(kept, separators=(',', ':')))
                    return self._shown(kept)
                kept[shelf] = [e for e in kept[shelf] if e is not old]
                if action in ('favourite', 'watched'):
                    name = _cut(data.get('name'), 200)
                    if not name: raise CheckoutError('Invalid request.')
                    entry = dict(kind=kind, id=number, name=name, image=_picture(data.get('image')), category=_cut(data.get('category'), 120), at=int(time.time()), episodes=[],
                                 position=0, length=0, episode='', positions={})
                    if action == 'watched' and old: entry.update({key: old[key] for key in ('position', 'length', 'episode', 'positions')})
                    if action == 'watched' and kind == 'series':
                        episodes = [e for e in (old or {}).get('episodes', []) if isinstance(e, str)]
                        episode = _text(data.get('episode'), 40)
                        if episode and episode not in episodes: episodes.append(episode)
                        if episode: entry['episode'] = episode  # the one to carry on with
                        entry['episodes'] = episodes[-WATCHED_EPISODES:]
                    kept[shelf] = ([entry] + kept[shelf])[:LIBRARY]
            self.service.store.metadata(LIBRARY_KEY, json.dumps(kept, separators=(',', ':')))
        return self._shown(kept)

    def _host(self, src):
        """The server's name for display. The site's own server is not named: the page just calls it the default."""
        return '' if self._home() and src['base'] == self._home() else urlsplit(src['base']).hostname or ''

    @staticmethod
    def _parts(link):
        try: parts = urlsplit(link)
        except ValueError: raise CheckoutError('That link is not a valid web address.') from None
        if parts.scheme not in ('http', 'https') or not parts.hostname:
            raise CheckoutError('The link must start with http:// or https://.')
        return parts

    # ---- talking to the server ---------------------------------------------------------

    def _get(self, url):
        """Open a URL the way a player would, following redirects only to public hosts."""
        for _ in range(REDIRECTS + 1):
            parts = self._parts(url)
            self.public(parts.hostname)
            try:
                response = self.session.get(url, stream=True, allow_redirects=False, timeout=(8, 10),
                                            headers={'User-Agent': AGENT, 'Accept': '*/*'})
            except requests.exceptions.Timeout:
                raise CheckoutError('The server did not answer in time.') from None
            except requests.exceptions.SSLError:
                raise CheckoutError('The server\'s secure connection failed. Try the http:// address.') from None
            except requests.exceptions.RequestException:
                raise CheckoutError('Could not connect to the server.') from None
            target = response.headers.get('Location')
            if response.status_code in (301, 302, 303, 307, 308) and target:
                response.close(); url = urljoin(url, target); continue
            return response, url
        raise CheckoutError('The server kept redirecting.')

    def _read(self, url, take, limit):
        """Read a list from the server piece by piece, within a size and a time limit."""
        response, _ = self._get(url)
        try:
            if response.status_code != 200:
                raise CheckoutError(STATUS_REASONS.get(response.status_code, 'The server answered with error %d' % response.status_code) + '.')
            size, deadline = 0, time.monotonic() + LIST_SECONDS
            try:
                for chunk in response.iter_content(262144):
                    size += len(chunk)
                    if size > limit: raise CheckoutError('That list is too large to read here (over %d MB).' % (limit // 1048576))
                    if time.monotonic() > deadline: raise CheckoutError('The server took too long to send the list.')
                    take(chunk)
            except requests.exceptions.RequestException:
                raise CheckoutError('The connection dropped while reading from the server.') from None
        finally:
            response.close()

    def _download(self, url, limit=None):
        parts = []
        self._read(url, parts.append, LIST_BYTES if limit is None else limit)
        return b''.join(parts)

    def _api(self, src, action='', **extra):
        url = src['base'] + '/player_api.php?username=' + quote(src['username'], safe='') + '&password=' + quote(src['password'], safe='')
        if action: url += '&action=' + action
        for key, value in extra.items(): url += '&' + key + '=' + quote(str(value), safe='')
        try: return json.loads(self._download(url))
        except ValueError: raise CheckoutError('The server did not answer in the usual playlist format.') from None

    # ---- opening a source --------------------------------------------------------------

    def open(self, actor, data):
        self.service.accounts.admin(actor)
        src = self.source(data)
        host = self._host(src)
        unknown = dict(known=False, status='', expiresAt=0, trial=False, activeConnections=0, maxConnections=0)
        if src['mode'] == 'xtream':
            try:
                info = self._api(src)
            except CheckoutError:
                if not src['link']: raise
                info = None  # not that kind of server: read the M3U file itself below
            user = info.get('user_info') if isinstance(info, dict) else None
            if isinstance(user, dict):
                if str(user.get('auth', 1)) == '0': raise CheckoutError('The server refused this username and password.')
                account = dict(known=True, status=str(user.get('status') or ''), expiresAt=_number(user.get('exp_date')),
                               trial=str(user.get('is_trial') or '0') == '1', activeConnections=_number(user.get('active_cons')),
                               maxConnections=_number(user.get('max_connections')))
                return dict(mode='xtream', host=host, account=account, counts=dict(live=-1, movies=-1, series=-1))
        if not src['link']: raise CheckoutError('The server did not answer in the usual playlist format.')
        if self._is_playlist(src):
            lists = self._playlist(src)
            return dict(mode='playlist', host=host, account=unknown,
                        counts=dict(live=len(lists['live']), movies=len(lists['movie']), series=len(lists['series'])))
        return dict(mode='stream', host=host, account=unknown, counts=dict(live=0, movies=0, series=0))

    def _is_playlist(self, src):
        """A channel list, as opposed to a single stream (whose own playlist carries #EXT-X tags)."""
        response, _ = self._get(src['link'])
        try:
            if response.status_code != 200: return False
            head = b''
            try:
                for chunk in response.iter_content(16384):
                    head += chunk
                    if len(head) >= 65536: break
            except requests.exceptions.RequestException:
                return False
            return head.lstrip(b'\xef\xbb\xbf \r\n\t').startswith(b'#EXTM3U') and b'#EXT-X-' not in head and b'#EXTINF' in head
        finally:
            response.close()

    # ---- lists of channels, movies and shows -------------------------------------------

    def _key(self, src, kind):
        return hashlib.sha256('\n'.join((src['base'], src.get('username', ''), src.get('password', ''), src['link'], kind)).encode()).hexdigest()

    def _keep(self, key, items):
        with self._lock:
            now = time.time()
            for old in [k for k, (at, _) in self._kept.items() if now - at > KEEP_SECONDS]: del self._kept[old]
            while len(self._kept) >= KEEP_LISTS: del self._kept[min(self._kept, key=lambda k: self._kept[k][0])]
            self._kept[key] = (now, items)
        return items

    def _recall(self, key):
        with self._lock:
            kept = self._kept.get(key)
            return kept[1] if kept and time.time() - kept[0] <= KEEP_SECONDS else None

    def _playlist(self, src):
        """Read an M3U file into live / movie / series entries, each with its own stream address."""
        key = self._key(src, 'file')
        kept = self._recall(key)
        if kept is not None: return kept
        reader = _FileReader()
        self._read(src['link'], reader.feed, FILE_BYTES)
        lists = reader.finish()
        with self._lock:  # one file is plenty to hold in memory at a time
            for old in [k for k, (_, value) in self._kept.items() if isinstance(value, dict) and 'live' in value]: del self._kept[old]
        return self._keep(key, lists)

    def _catalog(self, src, kind):
        if kind not in KINDS: raise CheckoutError('Invalid request.')
        if src['mode'] != 'xtream' or self._recall(self._key(src, 'file-only')):
            return self._playlist(src)[kind]
        key = self._key(src, kind)
        kept = self._recall(key)
        if kept is not None: return kept
        action = dict(live='get_live_streams', movie='get_vod_streams', series='get_series')[kind]
        try:
            rows = self._api(src, action)
        except CheckoutError:
            if not src['link']: raise
            self._keep(self._key(src, 'file-only'), True)  # this server only offers the M3U file
            return self._playlist(src)[kind]
        if not isinstance(rows, list): raise CheckoutError('The server did not send a list.')
        groups = {}
        try:  # categories are a nicety: the list is still usable without them
            for row in self._api(src, dict(live='get_live_categories', movie='get_vod_categories', series='get_series_categories')[kind]):
                if isinstance(row, dict) and row.get('category_id') is not None:
                    groups[str(row['category_id'])] = str(row.get('category_name') or '').strip()[:200]
        except (CheckoutError, TypeError):
            groups = {}
        items, more, adult = {}, {}, set()
        for row in rows:
            if not isinstance(row, dict): continue
            number = str(row.get('series_id' if kind == 'series' else 'stream_id') or '')
            if not re.fullmatch('[0-9]{1,12}', number): continue
            if kind == 'live':
                if str(row.get('tv_archive')) == '1' and _number(row.get('tv_archive_duration')) > 0: more[number] = min(60, _number(row.get('tv_archive_duration')))
            elif kind == 'movie':
                more[number] = (_rating(row.get('rating')), _number(row.get('added')), _liked(row.get('rating')))
            else:
                more[number] = (_tags(row.get('genre')), _people(row.get('cast')), str(row.get('director') or '').strip().casefold()[:80],
                                _year(row.get('releaseDate'), row.get('release_date'), row.get('name')), _rating(row.get('rating')), _number(row.get('last_modified')), _liked(row.get('rating')))
            extension = re.sub('[^a-z0-9]', '', str(row.get('container_extension') or '').lower())[:5]
            ref = ('series', number) if kind == 'series' else ('movie', number, extension or 'mp4') if kind == 'movie' else ('live', number)
            if str(row.get('is_adult')) == '1': adult.add(groups.get(str(row.get('category_id') or ''), ''))
            items[number] = (str(row.get('name') or number).strip()[:200], ref, groups.get(str(row.get('category_id') or ''), ''),
                             _picture(row.get('cover' if kind == 'series' else 'stream_icon')))
        return self._keep(key, _Listed(items, list(groups.values()), more, adult))

    def list(self, actor, data):
        self.service.accounts.admin(actor)
        src = self.source(data)
        kind = data.get('kind')
        find = _text(data.get('q'), 80).casefold()
        limit = data.get('limit', 25)
        if type(limit) is not int or not 1 <= limit <= 100: raise CheckoutError('Invalid request.')
        offset = data.get('offset', 0)
        if type(offset) is not int or not 0 <= offset <= 5_000_000: raise CheckoutError('Invalid request.')
        category = _text(data.get('category'), 200) or None
        shuffle = data.get('shuffle', False)
        if type(shuffle) is not bool: raise CheckoutError('Invalid request.')
        show = data.get('show') or ''
        if show not in ('', 'popular', 'latest', 'unwatched', 'watching') or (show and kind == 'live'): raise CheckoutError('Invalid request.')
        entries = self._catalog(src, kind)
        more = {}
        if show and isinstance(entries, _Listed):  # a playlist file says nothing about ratings or dates, and is shown as it comes
            facts = entries.more
            if show == 'popular': more = dict(order=lambda number: (facts.get(number) or (0,) * 3)[2] if kind == 'movie' else (facts.get(number) or (0,) * 7)[6])
            elif show == 'latest': more = dict(order=lambda number: (facts.get(number) or (0,) * 3)[1] if kind == 'movie' else (facts.get(number) or (0,) * 7)[5])
            else:
                seen = [e for e in self._library()['history'] if e.get('kind') == kind]
                if show == 'unwatched': more = dict(without={e.get('id') for e in seen})
                # Being watched: a film left part-way, or a show that has been started; the one watched last comes first.
                else: more = dict(only=[e.get('id') for e in seen if kind == 'series' or e.get('position')])
        # Hidden groups are left out of the whole list; a search still finds what is in them, and a hidden group can still be opened by name.
        outside = self._hidden(kind) if category is None and not find else set()
        # Adult groups are left out of everything, searches included, until the page says the PIN has been given.
        unlocked = data.get('adult', False)
        if type(unlocked) is not bool: raise CheckoutError('Invalid request.')
        if not unlocked:
            if category in entries.adult: raise CheckoutError('Enter the PIN to open this group.')
            outside |= entries.adult
        if outside: more['outside'] = outside
        matched, shown = entries.pick(find, category, limit, shuffle, offset, **more)
        return dict(total=len(entries), matched=matched,
                    categories=[dict(name=name, count=count, adult=name in entries.adult) for name, count in entries.categories],
                    items=[dict(id=entry[0], name=entry[1], category=entry[2], image=entry[3] if len(entry) > 3 else '') for entry in shown])

    # ---- a show's seasons and episodes --------------------------------------------------

    def _show(self, src, number):
        """One show as the server describes it: its blurb and every episode, season by season. Kept for a while."""
        key = self._key(src, 'show:' + number)
        with self._lock:
            kept = self._shows.get(key)
            if kept and time.time() - kept[0] <= KEEP_SECONDS: return kept[1]
        info = self._api(src, 'get_series_info', series_id=number)
        about = info.get('info') if isinstance(info, dict) and isinstance(info.get('info'), dict) else {}
        episodes = info.get('episodes') if isinstance(info, dict) else None
        listed = list(episodes.items()) if isinstance(episodes, dict) else list(enumerate(episodes, 1)) if isinstance(episodes, list) else []
        seasons = []
        for season_number, season in listed:
            found = []
            for episode in season if isinstance(season, list) else []:
                if not isinstance(episode, dict): continue
                ident = str(episode.get('id') or '')
                if not re.fullmatch('[0-9]{1,12}', ident): continue
                more = episode.get('info') if isinstance(episode.get('info'), dict) else {}
                found.append(dict(id=ident, extension=re.sub('[^a-z0-9]', '', str(episode.get('container_extension') or '').lower())[:5] or 'mp4',
                                  season=_cut(episode.get('season') or season_number, 8), episode=_cut(episode.get('episode_num') or '?', 8),
                                  title=_cut(episode.get('title') or '', 200), plot=_cut(more.get('plot') or '', 600),
                                  image=_picture(more.get('movie_image')), duration=_cut(more.get('duration') or '', 12)))
            if found: seasons.append(dict(season=found[0]['season'], episodes=found))
        seasons.sort(key=lambda each: (not each['season'].isdigit(), int(each['season']) if each['season'].isdigit() else 0))
        show = dict(plot=_cut(about.get('plot') or '', 1200), image=_picture(about.get('cover')), genre=_cut(about.get('genre') or '', 120),
                    backdrop=_backdrop(about.get('backdrop_path')), cast=_cut(about.get('cast') or '', 300), director=_cut(about.get('director') or '', 120), duration='',
                    year=_cut(about.get('releaseDate') or about.get('release_date') or '', 4), rating=_cut(about.get('rating') or '', 6), seasons=seasons)
        with self._lock:
            while len(self._shows) >= 40: del self._shows[min(self._shows, key=lambda k: self._shows[k][0])]
            self._shows[key] = (time.time(), show)
        return show

    def series(self, actor, data):
        """A show's seasons and episodes, for the owner to pick one. A plain M3U file lists episodes singly, so it has none."""
        self.service.accounts.admin(actor)
        src = self.source(data)
        item = self._catalog(src, 'series').get(_text(data.get('id'), 40))
        if not item: raise CheckoutError('That entry is no longer in the list. Search again.')
        name, ref = item
        empty = dict(name=name, plot='', image='', backdrop='', genre='', year='', rating='', cast='', director='', duration='', seasons=[])
        if ref[0] != 'series': return empty
        show = self._show(src, ref[1])
        return dict(empty, **{key: show[key] for key in ABOUT},
                    seasons=[dict(season=each['season'], episodes=[{key: episode[key] for key in ('id', 'episode', 'title', 'plot', 'image', 'duration')}
                                                                   for episode in each['episodes']]) for each in show['seasons']])

    def movie(self, actor, data):
        """What the server says about one film: blurb, artwork, cast. Missing details come back empty."""
        self.service.accounts.admin(actor)
        src = self.source(data)
        entries = self._catalog(src, 'movie')
        number = _text(data.get('id'), 40)
        item = entries.get(number)
        if not item: raise CheckoutError('That entry is no longer in the list. Search again.')
        name, ref = item
        about = dict(name=name, plot='', image='', backdrop='', genre='', year='', rating='', cast='', director='', duration='')
        if ref[0] != 'movie': return about
        key = self._key(src, 'film:' + ref[1])
        with self._lock:
            kept = self._shows.get(key)
            if kept and time.time() - kept[0] <= KEEP_SECONDS: return kept[1]
        try:
            info = self._api(src, 'get_vod_info', vod_id=ref[1])
            info = info.get('info') if isinstance(info, dict) and isinstance(info.get('info'), dict) else {}
        except (CheckoutError, requests.RequestException):
            info = {}
        about.update(plot=_cut(info.get('plot') or info.get('description') or '', 1200), image=_picture(info.get('movie_image') or info.get('cover_big')),
                     backdrop=_backdrop(info.get('backdrop_path')), genre=_cut(info.get('genre') or '', 120),
                     year=_cut(info.get('releasedate') or info.get('release_date') or info.get('year') or '', 4), rating=_cut(info.get('rating') or '', 6),
                     cast=_cut(info.get('cast') or info.get('actors') or '', 300), director=_cut(info.get('director') or '', 120), duration=_cut(info.get('duration') or '', 12))
        with self._lock:
            while len(self._shows) >= 40: del self._shows[min(self._shows, key=lambda k: self._shows[k][0])]
            self._shows[key] = (time.time(), about)
        return about

    def shelves(self, actor, data):
        """Films or shows a shelf at a time: each category with its first few titles, for a wall of rows."""
        self.service.accounts.admin(actor)
        src = self.source(data)
        kind = data.get('kind')
        if kind not in ('movie', 'series'): raise CheckoutError('Invalid request.')
        offset, limit = data.get('offset', 0), data.get('limit', 6)
        if type(offset) is not int or not 0 <= offset <= 5000 or type(limit) is not int or not 1 <= limit <= 10: raise CheckoutError('Invalid request.')
        entries = self._catalog(src, kind)
        hidden = self._hidden(kind)
        if data.get('adult') is not True: hidden |= entries.adult
        names = [(name, count) for name, count in entries.categories if name not in hidden] or [(None, len(entries))]
        shelves = []
        for name, count in names[offset:offset + limit]:
            _, shown = entries.pick('', name, SHELF, False)
            shelves.append(dict(name=name or '', count=count,
                                items=[dict(id=entry[0], name=entry[1], category=entry[2], image=entry[3] if len(entry) > 3 else '') for entry in shown]))
        return dict(total=len(names), shelves=shelves)

    # ---- what is on: the programme guide ------------------------------------------------

    def _listings(self, src, action, archive=False, **extra):
        rows = self._api(src, action, **extra)
        rows = rows.get('epg_listings') if isinstance(rows, dict) else None
        found = []
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict): continue
            start, end = _number(row.get('start_timestamp')), _number(row.get('stop_timestamp'))
            if not start or end <= start: continue
            each = dict(title=_words(row.get('title'), 200), description=_words(row.get('description'), EPG_BLURB), start=start, end=end)
            if archive:  # the server's own clock time for the programme is what it wants back to replay it
                stamp = str(row.get('start') or '')
                each.update(kept=str(row.get('has_archive')) == '1', stamp=stamp if re.fullmatch(r'\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?', stamp) else '')
            found.append(each)
        return found

    # ---- catch-up: programmes the server has kept -----------------------------------------

    def _archive(self, src, number):
        key = self._key(src, 'archive:' + number)
        with self._lock:
            kept = self._archives.get(key)
            if kept and time.time() - kept[0] <= ARCHIVE_SECONDS: return kept[1]
        rows = [each for each in self._listings(src, 'get_simple_data_table', archive=True, stream_id=number) if each['kept'] and each['stamp']]
        rows = sorted({each['start']: each for each in rows}.values(), key=lambda each: -each['start'])[:ARCHIVE_ROWS]
        with self._lock:
            while len(self._archives) >= 20: del self._archives[min(self._archives, key=lambda k: self._archives[k][0])]
            self._archives[key] = (time.time(), rows)
        return rows

    def catchup(self, actor, data):
        """The programmes a channel's server has kept and can play again, newest first."""
        self.service.accounts.admin(actor)
        src = self.source(data)
        number = _text(data.get('id'), 40)
        channels = self._catalog(src, 'live') if src['mode'] == 'xtream' and not self._recall(self._key(src, 'file-only')) else None
        days = getattr(channels, 'more', {}).get(number, 0)
        if not days: return dict(days=0, programmes=[])
        now = time.time()
        return dict(days=days, programmes=[{key: each[key] for key in ('title', 'description', 'start', 'end')} for each in self._archive(src, number) if each['start'] < now])

    # ---- more like this -----------------------------------------------------------------

    def _film(self, src, number):
        """A film's genres, cast and director, which the server only gives one film at a time. Kept, as they do not change."""
        key = self._key(src, 'about:' + number)
        with self._lock:
            if key in self._abouts: return self._abouts[key]
            page = self._shows.get(self._key(src, 'film:' + number))
        if page: info = dict(genre=page[1]['genre'], cast=page[1]['cast'], director=page[1]['director'], releasedate=page[1]['year'])
        else:
            try:
                info = self._api(src, 'get_vod_info', vod_id=number)
                info = info.get('info') if isinstance(info, dict) and isinstance(info.get('info'), dict) else {}
            except (CheckoutError, requests.RequestException, ValueError, TypeError):
                return None
        about = (_tags(info.get('genre')), _people(info.get('cast') or info.get('actors')), str(info.get('director') or '').strip().casefold()[:80], _year(info.get('releasedate'), info.get('release_date')))
        with self._lock:
            if len(self._abouts) >= 5000: self._abouts.clear()
            self._abouts[key] = about
        return about

    def similar(self, actor, data):
        """Titles like this one: the same kinds of story first, then the same people in them.

        A show's genres, cast and director come with the list of shows, so every show is compared. Films are listed
        with a category only, so the likeliest few (from the categories named after this film's genres, of about
        the same age) have their details read and are then compared the same way.
        """
        self.service.accounts.admin(actor)
        src = self.source(data)
        kind, number = data.get('kind'), _text(data.get('id'), 40)
        if kind not in ('movie', 'series'): raise CheckoutError('Invalid request.')
        entries = self._catalog(src, kind)
        item = entries.items.get(number) if isinstance(entries, _Listed) else None
        if not item: return dict(items=[])
        key = self._key(src, 'like:' + kind + number)
        with self._lock:
            kept = self._likes.get(key)
            if kept and time.time() - kept[0] <= KEEP_SECONDS: return kept[1]
        name, stem = item[0], _stem(item[0])
        # Titles of one story begin alike; the quick look at the first letters spares working out forty thousand stems.
        related = lambda other: len(stem) >= 5 and other[:5].casefold() == stem[:5] and len(_stem(other)) >= 5 and (_stem(other).startswith(stem) or stem.startswith(_stem(other)))
        others = [(each, entry) for each, entry in entries.items.items() if each != number and entry[0].casefold() != name.casefold()]
        scored = []
        if kind == 'series':
            mine = entries.more.get(number)
            for each, entry in others:
                if _world(entry[2]) != _world(item[2]): continue
                theirs = entries.more.get(each)
                score = (_alike(mine[:5], theirs[:5]) if mine and theirs else 0) + (2 if related(entry[0]) else 0)
                if score > 0: scored.append((score, each, entry))
        else:
            mine = self._film(src, item[1][1]) or (frozenset(), frozenset(), '', 0)
            if True:
                year = mine[3] or _year(name)
                mine = mine[:3] + (year, 0)
                wanted, world, plain = mine[0], _world(item[2]), not _other_script(name)
                sizes = dict(entries.categories)
                rated = lambda each: (entries.more.get(each) or (0, 0))[0]
                shelves = {shelf: (_world(shelf), _shelf(shelf)) for shelf in sizes}
                likely = []
                for each, entry in others:
                    if related(entry[0]): likely.append((99, each, entry)); continue
                    their_world, their_tags = shelves.get(entry[2]) or ('', frozenset())
                    if their_world != world or (plain and _other_script(entry[0])): continue
                    # From elsewhere in the world, any film off its own shelves; otherwise the shelves named after this film's genres.
                    if not world and not their_tags & wanted and not (not wanted and entry[2] == item[2]): continue
                    their_year = _year(entry[0])
                    # A smaller category says more about a film than a huge one; then films of about the same age, and well liked.
                    likely.append(((1 if entry[2] == item[2] else 0) + math.log(max(2, len(entries)) / max(1, sizes.get(entry[2], 1))) - (min(30, abs(year - their_year)) / 10 if year and their_year else 1.5) + rated(each) / 10, each, entry))
                likely = sorted(likely, key=lambda found: -found[0])[:ALIKE_LOOKED_AT]
                pool = ThreadPoolExecutor(max_workers=ALIKE_AT_ONCE)
                jobs = {pool.submit(self._film, src, entry[1][1]): (each, entry) for _, each, entry in likely}
                done, _ = wait(jobs, timeout=ALIKE_WAIT)
                pool.shutdown(wait=False, cancel_futures=True)
                for job in done:
                    each, entry = jobs[job]
                    theirs = job.result()
                    score = (_alike(mine, theirs[:3] + (theirs[3] or _year(entry[0]), rated(each))) if theirs else 0) + (2 if related(entry[0]) else 0)
                    if score > 0: scored.append((score, each, entry))
                # A film the server says little about still gets company: its own shelves, about its own age.
                scored += [(found[0] - 200, found[1], found[2]) for found in likely if found[0] < 99]
        seen, items = set(), []
        for _, each, entry in sorted(scored, key=lambda found: -found[0]):
            if entry[0].casefold() in seen: continue  # the same title is often listed twice
            seen.add(entry[0].casefold())
            items.append(dict(id=each, name=entry[0], category=entry[2], image=entry[3]))
            if len(items) >= ALIKE: break
        result = dict(items=items)
        with self._lock:
            while len(self._likes) >= 200: del self._likes[min(self._likes, key=lambda k: self._likes[k][0])]
            self._likes[key] = (time.time(), result)
        return result

    # ---- the guide, saved day by day ---------------------------------------------------------

    def _fetch_guide(self, src, number):
        """A channel's programmes for the day ahead, straight from the server; None when it could not be asked."""
        now = time.time()
        try:
            found = self._listings(src, 'get_simple_data_table', stream_id=number)
            if found: self._tables[src['base']] = True
            # A server that has never given a full table may only have the short guide; one that has is not asked twice.
            elif not self._tables.get(src['base']): found = self._listings(src, 'get_short_epg', stream_id=number, limit=10)
        except (CheckoutError, requests.RequestException, ValueError, TypeError):
            return None
        ahead = sorted((each for each in found if each['end'] > now and each['start'] < now + EPG_AHEAD), key=lambda each: each['start'])
        return list({each['start']: each for each in reversed(ahead)}.values())[::-1][:EPG_ROWS]  # servers often list a programme twice

    def epg(self, actor, data):
        """The next few hours of programmes for a screenful of channels.

        Each channel's guide for the day ahead is fetched once a day and saved in the site's own records, so it
        opens at once and survives a restart; yesterday's saved guides are cleared as today's arrive. The saved
        guides for a screenful are read, and new ones written, in one go each.
        """
        self.service.accounts.admin(actor)
        src = self.source(data)
        ids = data.get('ids')
        if not isinstance(ids, list) or not 1 <= len(ids) <= 60 or not all(isinstance(each, str) for each in ids): raise CheckoutError('Invalid request.')
        if src['mode'] != 'xtream' or self._recall(self._key(src, 'file-only')): return dict(guides=[])
        channels = self._catalog(src, 'live')
        wanted = [each for each in dict.fromkeys(ids) if (channels.get(each) or (None, ('',)))[1][0] == 'live']
        day = time.strftime('%Y%m%d', time.gmtime())
        prefix = ':'.join((EPG_KEY, day, hashlib.sha256(src['base'].encode()).hexdigest()[:10], ''))
        store = self.service.store
        with self._lock: guides = {each: self._guides[prefix + each] for each in wanted if prefix + each in self._guides}
        unknown = [each for each in wanted if each not in guides]
        if unknown:
            with store.connection() as db:
                rows = db.execute('SELECT key,value FROM metadata WHERE key IN (%s)' % ','.join('?' * len(unknown)), [prefix + each for each in unknown]).fetchall()
            for row in rows:
                try: kept = json.loads(row[1])
                except ValueError: continue
                if isinstance(kept, list): guides[row[0][len(prefix):]] = kept
        # A server that is busy or limiting requests is not asked again and again for the same channels.
        now = time.time()
        with self._lock: failed = [each for each in unknown if each not in guides and now - self._guide_failed.get(prefix + each, 0) < EPG_RETRY]
        unknown = [each for each in unknown if each not in guides and each not in failed]
        if unknown:
            pool = ThreadPoolExecutor(max_workers=4)
            jobs = {pool.submit(self._fetch_guide, src, each): each for each in unknown}
            done, _ = wait(jobs, timeout=EPG_WAIT)
            pool.shutdown(wait=False, cancel_futures=True)
            fresh = {jobs[job]: job.result() for job in done if job.result() is not None}
            missed = [each for job, each in jobs.items() if job not in done or job.result() is None]
            failed += missed
            with self._lock:
                if len(self._guide_failed) >= 6000: self._guide_failed.clear()
                for each in missed: self._guide_failed[prefix + each] = now
            if fresh:
                with self._lock: stale, self._guide_day = self._guide_day != day, day
                with store.connection() as db:
                    if stale: db.execute('DELETE FROM metadata WHERE key LIKE ? AND key NOT LIKE ?', (EPG_KEY + ':%', EPG_KEY + ':' + day + ':%'))
                    db.execute('INSERT OR REPLACE INTO metadata VALUES ' + ','.join(['(?,?)'] * len(fresh)),
                               [value for each, found in fresh.items() for value in (prefix + each, json.dumps(found, separators=(',', ':')))])
                guides.update(fresh)
        with self._lock:
            if len(self._guides) >= 6000: self._guides.clear()
            for each, found in guides.items(): self._guides[prefix + each] = found
        now = time.time()
        brief = lambda each: each if each['start'] < now + EPG_DETAILED or len(each.get('description') or '') <= EPG_BRIEF else dict(each, description=each['description'][:EPG_BRIEF - 1].rstrip() + '…')
        shown = lambda found: [brief(each) for each in found if each['end'] > now and each['start'] < now + EPG_WINDOW][:EPG_SHOWN]
        kept = getattr(channels, 'more', {})  # how many days of catch-up each channel has
        return dict(guides=[dict(id=each, programmes=shown(guides.get(each, [])), catchup=kept.get(each, 0)) for each in wanted if each in guides or each in failed])


    # ---- testing one stream ------------------------------------------------------------

    def _addresses(self, src, kind, data):
        """The title and the address(es) a player would open for one entry, or a ready-made failure."""
        if kind == 'direct':
            return 'This link', [src['link'] or src['base']], None
        number = _text(data.get('id'), 40)
        item = self._catalog(src, kind).get(number)
        if not item: raise CheckoutError('That entry is no longer in the list. Search again.')
        name, ref = item
        if ref[0] == 'url':
            if not re.match('https?://', ref[1], re.I):
                return name, [], self._result(name, False, 'This playlist has no stream address for this entry, only "%s"' % ref[1][:60])
            return name, [ref[1]], None
        who = '/' + quote(src['username'], safe='') + '/' + quote(src['password'], safe='') + '/'
        if ref[0] == 'live' and data.get('catchup') is not None:  # a programme that has been on, replayed from the server's recording
            at = data.get('catchup')
            row = next((each for each in self._archive(src, ref[1]) if each['start'] == at), None) if type(at) is int else None
            if not row: raise CheckoutError('That programme is no longer kept by the server.')
            minutes, skip = max(1, (row['end'] - row['start']) // 60), data.get('skip', 0)
            if type(skip) is not int or not 0 <= skip < minutes: raise CheckoutError('Invalid request.')
            begin = datetime.strptime(row['stamp'][:16], '%Y-%m-%d %H:%M') + timedelta(minutes=skip)  # in the server's own clock time, as it gave it
            minutes, stamp = minutes - skip, begin.strftime('%Y-%m-%d:%H-%M')
            return name + ' · ' + row['title'], [
                src['base'] + '/timeshift' + who + '%d/%s/%s.ts' % (minutes, stamp, ref[1]),
                src['base'] + '/streaming/timeshift.php?username=' + quote(src['username'], safe='') + '&password=' + quote(src['password'], safe='') + '&stream=%s&start=%s&duration=%d' % (ref[1], stamp, minutes)], None
        if ref[0] == 'live':
            return name, [src['base'] + '/live' + who + ref[1] + '.ts', src['base'] + who + ref[1]], None
        if ref[0] == 'movie':
            return name, [src['base'] + '/movie' + who + ref[1] + '.' + ref[2]], None
        chosen = _text(data.get('episode'), 40)
        for season in self._show(src, ref[1])['seasons']:
            for episode in season['episodes']:
                if chosen and episode['id'] != chosen: continue
                label = 'S%sE%s' % (episode['season'], episode['episode'])
                return name + ' · ' + label, [src['base'] + '/series' + who + episode['id'] + '.' + episode['extension']], None
        if chosen: raise CheckoutError('That episode is no longer listed. Open the show again.')
        return name, [], self._result(name, False, 'The server lists no episodes for this show')

    def _tested(self, actor, data, quick=False):
        """Test one entry; the result also carries the address that worked, for the player."""
        self.service.accounts.admin(actor)
        src = self.source(data)
        if not self.service.store.limit('stream_test:' + str(actor), 240, 600):
            raise CheckoutError('That is a lot of tests in a short time. Wait a few minutes and carry on.')
        name, urls, failed = self._addresses(src, data.get('kind'), data)
        return self._veil(src, failed or self._first_working(name, urls, quick))

    def probe(self, actor, data):
        result = self._tested(actor, data)
        result.pop('address', None)
        return result

    # ---- playing one stream in the owner's browser -------------------------------------

    def play(self, actor, data):
        """Test an entry and, when it plays, hand out a short-lived ticket the gateway can relay it with.

        The dashboard is served over https and most streams are plain http, which a browser refuses
        to load from an https page, so the gateway fetches the stream and passes it on. The ticket
        names one address this tester has just opened successfully; nothing else can be relayed.
        """
        result = self._at_once(actor, data) or self._tested(actor, data, quick=True)  # a viewer is waiting: the stream is opened, recognised and handed over
        address = result.pop('address', '')
        ticket = ''
        if result['ok'] and address:
            ticket = secrets.token_hex(16)
            with self._lock:
                now = time.time()
                for old in [key for key, (at, _) in self._tickets.items() if now - at > TICKET_SECONDS]: del self._tickets[old]
                while len(self._tickets) >= TICKETS: del self._tickets[min(self._tickets, key=lambda key: self._tickets[key][0])]
                self._tickets[ticket] = (now, address)
        return self._veil(self.source(data), dict(result, ticket=ticket, link=address if result['ok'] else ''))

    def _at_once(self, actor, data):
        """A live channel on a line, handed to the player without being opened here first.

        Opening it here and then again for the player made every change of channel wait twice, and a channel
        that is off the air held the viewer until the wait ran out. The player finds out for itself what the
        channel carries and whether it is there at all.
        """
        if data.get('instant') is not True or data.get('kind') != 'live' or data.get('catchup') is not None: return None
        self.service.accounts.admin(actor)
        src = self.source(data)
        name, urls, failed = self._addresses(src, 'live', data)
        if failed or not urls or not urls[0].endswith('.ts'): return None  # a playlist file's own address is checked the usual way
        return self._veil(src, dict(self._result(name, True, 'Plays', format='MPEG-TS'), address=urls[0]))

    def ticket(self, actor, ticket):
        self.service.accounts.admin(actor)
        with self._lock:
            kept = self._tickets.get(ticket if isinstance(ticket, str) else '')
        if not kept or time.time() - kept[0] > TICKET_SECONDS: raise CheckoutError('This player link has expired. Press Play again.')
        return dict(url=kept[1])

    def _first_working(self, name, urls, quick=False):
        first = None
        for url in urls:
            try:
                result = self._watch(name, url, quick=quick)
            except CheckoutError as problem:
                result = self._result(name, False, str(problem).rstrip('.'), host=urlsplit(url).hostname or '')
            if result['ok']: return dict(result, address=url)
            first = first or result
        return first

    @staticmethod
    def _result(name, ok, verdict, **more):
        result = dict(ok=ok, name=name, verdict=verdict, status=0, format='', tracks='', bytes=0, seconds=0.0, firstByteMs=0, kbps=0, host='', hls=False)
        result.update(more)
        return result

    @staticmethod
    def _format(head, content_type):
        for at in range(min(188, max(0, len(head) - 377))):  # a live stream may be joined mid-packet
            if head[at] == 0x47 and head[at + 188] == 0x47 and head[at + 376] == 0x47: return 'MPEG-TS'
        if head[4:8] == b'ftyp': return 'MP4'
        if head[:4] == b'\x1a\x45\xdf\xa3': return 'MKV'
        if head[:4] == b'RIFF' and head[8:12] == b'AVI ': return 'AVI'
        if head[:3] == b'FLV': return 'FLV'
        if head[:3] == b'ID3' or head[:2] in (b'\xff\xf1', b'\xff\xf9'): return 'Audio'
        kind = content_type.split(';')[0].strip().lower()
        return 'Video' if kind.startswith('video/') else ''

    TS_STREAMS = {0x01: 'MPEG-2 video', 0x02: 'MPEG-2 video', 0x10: 'MPEG-4 video', 0x1b: 'H.264 video', 0x24: 'HEVC video',
                  0x03: 'MP2 audio', 0x04: 'MP2 audio', 0x0f: 'AAC audio', 0x11: 'AAC audio', 0x81: 'AC-3 audio', 0x87: 'E-AC-3 audio'}
    TS_PRIVATE = {0x6a: 'AC-3 audio', 0x7a: 'E-AC-3 audio', 0x7b: 'DTS audio', 0x59: 'subtitles', 0x56: 'teletext'}
    FILE_MARKS = ((b'V_MPEGH/ISO/HEVC', 'HEVC video'), (b'hvc1', 'HEVC video'), (b'hev1', 'HEVC video'),
                  (b'V_MPEG4/ISO/AVC', 'H.264 video'), (b'avc1', 'H.264 video'), (b'avc3', 'H.264 video'),
                  (b'V_MPEG4/ISO/ASP', 'MPEG-4 video'), (b'XVID', 'MPEG-4 video'), (b'DX50', 'MPEG-4 video'), (b'V_AV1', 'AV1 video'), (b'av01', 'AV1 video'),
                  (b'A_EAC3', 'E-AC-3 audio'), (b'ec-3', 'E-AC-3 audio'), (b'A_AC3', 'AC-3 audio'), (b'ac-3', 'AC-3 audio'),
                  (b'A_AAC', 'AAC audio'), (b'mp4a', 'AAC audio'), (b'A_DTS', 'DTS audio'), (b'A_MPEG/L3', 'MP3 audio'), (b'A_OPUS', 'Opus audio'))

    @classmethod
    def _tracks(cls, head, kind):
        """What the stream says it carries (for example "H.264 video, AAC audio"), read from its own headers."""
        found = []
        def add(label):
            if label not in found: found.append(label)
        if kind == 'MPEG-TS':
            start = next((at for at in range(min(188, max(0, len(head) - 377)))
                          if head[at] == 0x47 and head[at + 188] == 0x47 and head[at + 376] == 0x47), None)
            program = None
            for at in range(start or 0, len(head) - 187, 188) if start is not None else ():
                packet = head[at:at + 188]
                if packet[0] != 0x47 or not packet[1] & 0x40: continue  # only packets that begin a table
                pid = (packet[1] & 0x1f) << 8 | packet[2]
                if pid != 0 and pid != program: continue
                body = 4 + (1 + packet[4] if packet[3] & 0x20 else 0)
                if body >= 187: continue
                table = packet[body + 1 + packet[body]:]
                if len(table) < 12: continue
                end = min(len(table), 3 + ((table[1] & 0x0f) << 8 | table[2]) - 4)
                if pid == 0 and table[0] == 0x00 and program is None:
                    for item in range(8, end - 3, 4):
                        if table[item] << 8 | table[item + 1]:
                            program = (table[item + 2] & 0x1f) << 8 | table[item + 3]; break
                elif pid == program and table[0] == 0x02:
                    item = 12 + ((table[10] & 0x0f) << 8 | table[11])
                    while item + 5 <= end:
                        kind_byte, extra = table[item], (table[item + 3] & 0x0f) << 8 | table[item + 4]
                        if kind_byte in cls.TS_STREAMS: add(cls.TS_STREAMS[kind_byte])
                        elif kind_byte == 0x06:
                            tag = item + 5
                            while tag + 2 <= min(end, item + 5 + extra):
                                if table[tag] in cls.TS_PRIVATE: add(cls.TS_PRIVATE[table[tag]])
                                tag += 2 + table[tag + 1]
                        item += 5 + extra
                    break
        else:
            for mark, label in cls.FILE_MARKS:
                if mark in head: add(label)
        found.sort(key=lambda label: (not label.endswith('video'), not label.endswith('audio')))
        return ', '.join(found)

    def _watch(self, name, url, depth=0, quick=False):
        """Open one stream and read a few seconds of it, the way a player starting playback does."""
        started = time.monotonic()
        response, final = self._get(url)
        host = urlsplit(final).hostname or ''
        try:
            status = response.status_code
            content_type = str(response.headers.get('Content-Type') or '')
            if status not in (200, 206):
                return self._result(name, False, STATUS_REASONS.get(status, 'The server answered with error %d' % status), status=status, host=host)
            head, size, first, deadline = b'', 0, None, started + (PLAY_SECONDS if quick else PROBE_SECONDS)
            try:
                for chunk in response.iter_content(32768):
                    if not chunk: continue
                    if first is None: first = time.monotonic()
                    size += len(chunk)
                    if len(head) < 262144: head += chunk
                    if size >= (PLAY_BYTES if quick else PROBE_BYTES) or time.monotonic() > deadline: break
            except requests.exceptions.RequestException:
                if not size:
                    return self._result(name, False, 'Connected, but the server sent no video', status=status, host=host)
            ended = time.monotonic()
        finally:
            response.close()
        if not size:
            return self._result(name, False, 'Connected, but the server sent no video', status=status, host=host)
        start = head.lstrip(b'\xef\xbb\xbf \r\n\t')
        if start.startswith(b'#EXTM3U'):
            inner = next((line.strip() for line in head.decode('utf-8', 'replace').splitlines() if line.strip() and not line.startswith('#')), '')
            if not inner or depth >= 2:
                return self._result(name, False, 'The stream\'s playlist has nothing in it', status=status, host=host, hls=True)
            result = self._watch(name, urljoin(final, inner), depth + 1, quick)
            result['hls'] = True
            return result
        if start[:1] == b'<' or start[:1] == b'{':
            return self._result(name, False, 'The server sent a web page or message instead of video', status=status, host=host, bytes=size)
        kind = self._format(head, content_type)
        took = max(ended - (first or started), 0.05)
        kbps = int(size * 8 / took / 1000)
        if not kind:
            return self._result(name, False, 'The server sent data that is not recognisable video', status=status, host=host, bytes=size,
                                seconds=round(ended - started, 2), firstByteMs=int(((first or started) - started) * 1000), kbps=kbps)
        return self._result(name, True, 'Plays', status=status, format=kind, tracks=self._tracks(head, kind), bytes=size, seconds=round(ended - started, 2),
                            firstByteMs=int(((first or started) - started) * 1000), kbps=kbps, host=host)
