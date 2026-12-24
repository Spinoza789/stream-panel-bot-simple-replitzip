"""Owner's stream tester: reading a line's lists and checking that streams really play."""
import json
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import requests
from cryptography.fernet import Fernet

from streambot import stream_test
from streambot.config import load_config
from streambot.service import CheckoutError, CheckoutService
from streambot.store import Store
from streambot.stream_test import StreamTester

ADMIN = 9001
BASE = 'http://tv.example'
LOGIN = 'username=alice&password=s3cret'
TS = (b'\x47' + b'\x00' * 187) * 400
MP4 = b'\x00\x00\x00\x20ftypisom' + b'\x00' * 5000


class Answer:
    def __init__(self, status=200, body=b'', headers=None):
        self.status_code = status; self.body = body; self.headers = headers or {}; self.closed = False

    def iter_content(self, size):
        for at in range(0, len(self.body), size): yield self.body[at:at + size]

    def close(self): self.closed = True


class Server:
    """A pretend streaming server: answers by URL and remembers what was asked."""
    def __init__(self): self.pages = {}; self.asked = []

    def get(self, url, **options):
        self.asked.append(url)
        self.options = options
        answer = self.pages.get(url)
        if isinstance(answer, Exception): raise answer
        return answer or Answer(404)


class StreamTesterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        store = Store(Path(self.temp.name) / 'db.sqlite3', Fernet.generate_key())
        self.service = CheckoutService(load_config(env={'APP_MODE': 'demo', 'SUPPORT_ADMIN_ID': str(ADMIN)}), store, Mock(), Mock())
        self.server = Server()
        self.hosts = []
        self.tester = StreamTester(self.service, session=self.server, public=self.hosts.append)
        api = BASE + '/player_api.php?' + LOGIN
        self.put(api, dict(user_info=dict(auth=1, status='Active', exp_date='1900000000', is_trial='0', active_cons='1', max_connections='2')))
        self.put(api + '&action=get_live_streams', [dict(stream_id=11, name='Sky Sports F1', category_id='2'),
                                                    dict(stream_id=12, name='BBC One', category_id='1'), dict(name='broken')])
        self.put(api + '&action=get_live_categories', [dict(category_id='1', category_name='UK | ENTERTAINMENT'), dict(category_id='2', category_name='UK | SPORTS'),
                                                       dict(category_id='3', category_name='EMPTY ONE')])
        self.put(api + '&action=get_vod_streams', [dict(stream_id=21, name='Dune', container_extension='mkv', category_id='7')])
        self.put(api + '&action=get_vod_categories', [dict(category_id='7', category_name='SCI-FI')])
        self.put(api + '&action=get_series', [dict(series_id=31, name='The Bear')])
        self.put(api + '&action=get_series_info&series_id=31', dict(episodes={'2': [dict(id='314', season=2, episode_num=4, container_extension='mp4')]}))
        self.link = dict(link=BASE + '/get.php?' + LOGIN + '&type=m3u_plus')

    def put(self, url, value, **more):
        self.server.pages[url] = Answer(body=json.dumps(value).encode() if not isinstance(value, bytes) else value, **more)

    def test_line_details_lists_and_search(self):
        opened = self.tester.open(ADMIN, self.link)
        self.assertEqual((opened['mode'], opened['host'], opened['counts']), ('xtream', 'tv.example', dict(live=-1, movies=-1, series=-1)))
        self.assertEqual(opened['account'], dict(known=True, status='Active', expiresAt=1900000000, trial=False, activeConnections=1, maxConnections=2))
        self.assertEqual(self.server.options['headers']['User-Agent'], stream_test.AGENT)
        self.assertFalse(self.server.options['allow_redirects'])
        # Server + username + password is the same thing as the link.
        typed = dict(server='tv.example', username='alice', password='s3cret')
        self.assertEqual(self.tester.open(ADMIN, typed)['account']['status'], 'Active')
        found = self.tester.list(ADMIN, dict(typed, kind='live', q='sky'))
        cats = [dict(name='UK | ENTERTAINMENT', count=1, adult=False), dict(name='UK | SPORTS', count=1, adult=False)]  # the server's order; empty ones left out
        self.assertEqual(found, dict(total=2, matched=1, categories=cats, items=[dict(id='11', name='Sky Sports F1', category='UK | SPORTS', image='')]))
        asked = len(self.server.asked)
        some = self.tester.list(ADMIN, dict(self.link, kind='live', limit=1, shuffle=True))
        self.assertEqual((some['total'], len(some['items'])), (2, 1))
        self.assertEqual(self.tester.list(ADMIN, dict(typed, kind='live', q='bbc'))['items'][0]['id'], '12')
        self.assertEqual(len(self.server.asked), asked + 2)  # the link fetched its list and categories once; the typed login reused its own
        # Browsing one category, in the server's order or at random.
        only = self.tester.list(ADMIN, dict(self.link, kind='live', category='UK | SPORTS'))
        self.assertEqual((only['matched'], [i['name'] for i in only['items']]), (1, ['Sky Sports F1']))
        self.assertEqual(self.tester.list(ADMIN, dict(self.link, kind='live', category='UK | SPORTS', q='bbc'))['matched'], 0)
        self.assertEqual([i['id'] for i in self.tester.list(ADMIN, dict(self.link, kind='live'))['items']], ['11', '12'])
        self.assertEqual(self.tester.list(ADMIN, dict(self.link, kind='movie'))['items'], [dict(id='21', name='Dune', category='SCI-FI', image='')])
        # A server that offers no categories still lists its shows.
        shows = self.tester.list(ADMIN, dict(self.link, kind='series'))
        self.assertEqual((shows['items'], shows['categories']), ([dict(id='31', name='The Bear', category='', image='')], []))
        for bad in (dict(self.link, kind='radio'), dict(self.link, kind='live', limit=101), dict(self.link, kind='live', q='x' * 81), dict(self.link, kind='live', shuffle='yes'),
                    dict(kind='live'), dict(link='ftp://tv.example/a', kind='live'), dict(link='not a link', kind='live')):
            with self.assertRaises(CheckoutError): self.tester.list(ADMIN, bad)
        with self.assertRaises(CheckoutError): self.tester.open(4242, self.link)  # owner only

    def test_a_saved_line_opens_without_its_login_being_sent_again(self):
        self.assertEqual(self.tester.saved(ADMIN), dict(saved=False, host=''))
        with self.assertRaises(CheckoutError): self.tester.open(ADMIN, dict(saved=True))
        with self.assertRaises(CheckoutError): self.tester.save(ADMIN, dict(link='not a link'))
        with self.assertRaises(CheckoutError): self.tester.save(42, dict(self.link))  # not the owner
        self.assertEqual(self.tester.save(ADMIN, dict(self.link)), dict(saved=True, host='tv.example'))
        kept = self.service.store.metadata(stream_test.SAVED_KEY)
        self.assertNotIn('s3cret', kept); self.assertNotIn('alice', kept)  # encrypted at rest
        self.assertNotIn('s3cret', json.dumps(self.tester.saved(ADMIN)))
        opened = self.tester.open(ADMIN, dict(saved=True))
        self.assertEqual(opened['mode'], 'xtream'); self.assertEqual(opened['account']['status'], 'Active')
        found = self.tester.list(ADMIN, dict(saved=True, kind='live', limit=1, offset=1))
        self.assertEqual(found['matched'], 2); self.assertEqual(len(found['items']), 1)
        first = self.tester.list(ADMIN, dict(saved=True, kind='live', limit=1))['items']
        self.assertNotEqual(first[0]['id'], found['items'][0]['id'])
        with self.assertRaises(CheckoutError): self.tester.list(ADMIN, dict(saved=True, kind='live', offset=-1))
        self.assertEqual(self.tester.forget(ADMIN), dict(saved=False, host=''))
        with self.assertRaises(CheckoutError): self.tester.list(ADMIN, dict(saved=True, kind='live'))

    def test_posters_seasons_and_the_programme_guide(self):
        import base64, time
        api = BASE + '/player_api.php?' + LOGIN
        self.put(api + '&action=get_vod_streams', [dict(stream_id=21, name='Dune', container_extension='mkv', stream_icon='https://img.example/dune.jpg'),
                                                   dict(stream_id=22, name='Odd', stream_icon='javascript:alert(1)')])
        self.put(api + '&action=get_series', [dict(series_id=31, name='The Bear', cover='http://img.example/bear.jpg')])
        self.put(api + '&action=get_series_info&series_id=31', dict(info=dict(plot='A chef comes home. ' * 200, genre='Drama', releaseDate='2022-06-23', rating='8.6'), episodes={
            '2': [dict(id='314', season=2, episode_num=1, title='Beef', container_extension='mp4', info=dict(plot='p', duration='00:30:00', movie_image='https://img.example/e.jpg'))],
            '1': [dict(id='301', season=1, episode_num=1, title='System', container_extension='mkv'), dict(id='302', season=1, episode_num=2, title='Hands', container_extension='mkv'), dict(id='bad')]}))
        movies = self.tester.list(ADMIN, dict(self.link, kind='movie'))['items']
        self.assertEqual([m['image'] for m in movies], ['https://img.example/dune.jpg', ''])  # only plain web addresses are passed on
        self.assertEqual(self.tester.list(ADMIN, dict(self.link, kind='series'))['items'][0]['image'], 'http://img.example/bear.jpg')
        show = self.tester.series(ADMIN, dict(self.link, id='31'))
        self.assertEqual((show['name'], show['genre'], show['year'], show['rating'], len(show['plot'])), ('The Bear', 'Drama', '2022', '8.6', 1200))
        self.assertEqual([(s['season'], [e['id'] for e in s['episodes']]) for s in show['seasons']], [('1', ['301', '302']), ('2', ['314'])])
        self.assertEqual(show['seasons'][1]['episodes'][0], dict(id='314', episode='1', title='Beef', plot='p', image='https://img.example/e.jpg', duration='00:30:00'))
        self.put(BASE + '/series/alice/s3cret/302.mkv', MP4)
        played = self.tester.probe(ADMIN, dict(self.link, kind='series', id='31', episode='302'))
        self.assertTrue(played['ok']); self.assertEqual(played['name'], 'The Bear · S1E2')
        with self.assertRaises(CheckoutError): self.tester.probe(ADMIN, dict(self.link, kind='series', id='31', episode='999'))
        with self.assertRaises(CheckoutError): self.tester.series(ADMIN, dict(self.link, id='77'))
        with self.assertRaises(CheckoutError): self.tester.series(42, dict(self.link, id='31'))
        self.assertEqual((show['backdrop'], show['cast']), ('', ''))
        self.put(api + '&action=get_vod_info&vod_id=21', dict(info=dict(plot='Sand.', genre='Sci-Fi', releasedate='2021-10-22', rating='8', duration='02:35:00', cast='A, B', director='D',
                                                                       backdrop_path=['https://img.example/wide.jpg'], movie_image='https://img.example/dune-big.jpg')))
        film = self.tester.movie(ADMIN, dict(self.link, id='21'))
        self.assertEqual(film, dict(name='Dune', plot='Sand.', image='https://img.example/dune-big.jpg', backdrop='https://img.example/wide.jpg', genre='Sci-Fi', year='2021',
                                    rating='8', cast='A, B', director='D', duration='02:35:00'))
        self.assertEqual(self.tester.movie(ADMIN, dict(self.link, id='22'))['plot'], '')  # the server has nothing on it: still answers
        with self.assertRaises(CheckoutError): self.tester.movie(ADMIN, dict(self.link, id='999'))
        shelves = self.tester.shelves(ADMIN, dict(self.link, kind='movie'))
        self.assertEqual((shelves['total'], [(s['name'], s['count'], [i['name'] for i in s['items']]) for s in shelves['shelves']]), (1, [('', 2, ['Dune', 'Odd'])]))
        for bad in (dict(kind='live'), dict(kind='movie', limit=11), dict(kind='movie', offset=-1)):
            with self.assertRaises(CheckoutError): self.tester.shelves(ADMIN, dict(self.link, **bad))
        # The guide: titles arrive base64-encoded; programmes that have finished are left out.
        now = int(time.time()); code = lambda text: base64.b64encode(text.encode()).decode()
        listings = dict(epg_listings=[
            dict(title=code('Old show'), description='', start_timestamp=now - 7200, stop_timestamp=now - 3600),
            dict(title=code('Grand Prix Live'), description=code('The race.'), start_timestamp=str(now - 600), stop_timestamp=str(now + 3000)),
            dict(title='Plain title', description='', start_timestamp=now + 3000, stop_timestamp=now + 6000),
            dict(title='Tomorrow night', description=code('A long evening. ' * 20), start_timestamp=now + 20 * 3600, stop_timestamp=now + 21 * 3600),
            dict(title='Next week', description='', start_timestamp=now + 90 * 3600, stop_timestamp=now + 91 * 3600)])
        self.put(api + '&action=get_simple_data_table&stream_id=11', listings)
        guide = self.tester.epg(ADMIN, dict(self.link, ids=['11']))['guides']
        self.assertEqual([(g['id'], [p['title'] for p in g['programmes']]) for g in guide], [('11', ['Grand Prix Live', 'Plain title', 'Tomorrow night'])])  # today and tomorrow
        self.assertEqual(len(guide[0]['programmes'][2]['description']), 140)  # far ahead, the blurb is cut short
        self.assertEqual(guide[0]['programmes'][0]['description'], 'The race.')
        # The day's guide is saved: a fresh start reads it back without asking the server, and yesterday's is cleared.
        day = time.strftime('%Y%m%d', time.gmtime())
        with self.service.store.connection() as db: saved = [row[0] for row in db.execute("SELECT key FROM metadata WHERE key LIKE 'stream_epg:%'").fetchall()]
        self.assertEqual(len(saved), 1); self.assertIn(':' + day + ':', saved[0]); self.assertTrue(saved[0].endswith(':11'))
        self.assertEqual([p['title'] for p in json.loads(self.service.store.metadata(saved[0]))], ['Grand Prix Live', 'Plain title', 'Tomorrow night'])
        self.service.store.metadata('stream_epg:20000101:abc:11', '[]')
        del self.server.pages[api + '&action=get_simple_data_table&stream_id=11']
        again = stream_test.StreamTester(self.service, session=self.server, public=lambda host: None)
        self.assertEqual(len(again.epg(ADMIN, dict(self.link, ids=['11']))['guides'][0]['programmes']), 3)
        # A server without the full table still gives its short guide.
        self.put(api + '&action=get_simple_data_table&stream_id=12', dict(epg_listings=[]))
        self.put(api + '&action=get_short_epg&stream_id=12&limit=10', dict(epg_listings=[dict(title='Short', description='', start_timestamp=now, stop_timestamp=now + 600)]))
        self.assertEqual([p['title'] for p in again.epg(ADMIN, dict(self.link, ids=['12']))['guides'][0]['programmes']], ['Short'])
        self.assertIsNone(self.service.store.metadata('stream_epg:20000101:abc:11'))
        self.put(api + '&action=get_simple_data_table&stream_id=11', listings)
        both = self.tester.epg(ADMIN, dict(self.link, ids=['11', '12', '21', 'nope']))['guides']  # 21 is not a channel
        self.assertEqual(sorted((g['id'], len(g['programmes'])) for g in both), [('11', 3), ('12', 1)])
        for bad in ([], 'x', [1], ['1'] * 61):
            with self.assertRaises(CheckoutError): self.tester.epg(ADMIN, dict(self.link, ids=bad))
        with self.assertRaises(CheckoutError): self.tester.epg(42, dict(self.link, ids=['11']))

    def test_a_login_alone_uses_the_sites_own_server_without_naming_it(self):
        self.service.config['stream_server_url'] = BASE
        opened = self.tester.open(ADMIN, dict(username='alice', password='s3cret'))
        self.assertEqual((opened['mode'], opened['host'], opened['account']['status']), ('xtream', '', 'Active'))
        self.assertEqual(self.tester.save(ADMIN, dict(username='alice', password='s3cret')), dict(saved=True, host=''))
        self.assertEqual(len(self.tester.list(ADMIN, dict(saved=True, kind='live'))['items']), 2)
        # Playing from the site's own server gives the page a ticket and nothing that names the server.
        self.server.pages[BASE + '/alice/s3cret/11'] = Answer(body=TS)
        played = self.tester.play(ADMIN, dict(saved=True, kind='live', id='11'))
        self.assertTrue(played['ok']); self.assertRegex(played['ticket'], '^[0-9a-f]{32}$')
        self.assertEqual((played['host'], played['link']), ('', ''))
        self.assertNotIn('tv.example', json.dumps(played)); self.assertNotIn('s3cret', json.dumps(played))
        failed = self.tester.probe(ADMIN, dict(saved=True, kind='live', id='12'))
        self.assertFalse(failed['ok']); self.assertNotIn('tv.example', json.dumps(failed))
        self.put('http://other.example/player_api.php?' + LOGIN, dict(user_info=dict(auth=1, status='Active')))
        self.assertEqual(self.tester.open(ADMIN, dict(server='http://other.example', username='alice', password='s3cret'))['host'], 'other.example')  # a custom URL still works

    def test_favourites_and_what_has_been_watched_are_remembered(self):
        self.assertEqual(self.tester.library(ADMIN), dict(favourites=[], history=[], reminders=[], hidden=[], pin=False))
        with self.assertRaises(CheckoutError): self.tester.library(4242)  # owner only
        dune = dict(kind='movie', id='21', name='Dune', image='https://img.example/dune.jpg', category='Sci-Fi')
        self.tester.library_change(ADMIN, dict(dune, action='favourite'))
        kept = self.tester.library_change(ADMIN, dict(dune, action='favourite'))  # twice is still once
        self.assertEqual([(e['kind'], e['id'], e['name'], e['image'], e['category']) for e in kept['favourites']], [('movie', '21', 'Dune', 'https://img.example/dune.jpg', 'Sci-Fi')])
        show = dict(kind='series', id='31', name='Dark', category='Drama')
        self.tester.library_change(ADMIN, dict(show, action='watched', episode='900'))
        self.tester.library_change(ADMIN, dict(dune, action='watched'))
        kept = self.tester.library_change(ADMIN, dict(show, action='watched', episode='901'))
        self.assertEqual([(e['id'], e['episodes']) for e in kept['history']], [('31', ['900', '901']), ('21', [])])  # latest first, episodes kept
        self.assertEqual(kept['history'][0]['episode'], '901')  # the one to carry on with
        self.assertEqual(self.tester.library(ADMIN), kept)
        self.assertEqual(self.tester.library_change(ADMIN, dict(dune, action='unfavourite'))['favourites'], [])
        self.assertEqual([e['id'] for e in self.tester.library_change(ADMIN, dict(kind='series', id='31', action='forget'))['history']], ['21'])
        self.assertEqual(self.tester.library_change(ADMIN, dict(action='clear'))['history'], [])
        for bad in (dict(action='nope'), dict(action='favourite', kind='movie', id='1'), dict(action='watched', kind='radio', id='1', name='x'), dict(dune, action='favourite', image='javascript:alert(1)', id='')):
            with self.assertRaises(CheckoutError): self.tester.library_change(ADMIN, bad)
        with self.assertRaises(CheckoutError): self.tester.library_change(4242, dict(dune, action='favourite'))
        self.service.config['stream_server_url'] = ''
        with self.assertRaises(CheckoutError): self.tester.open(ADMIN, dict(username='alice', password='s3cret'))

    def test_a_film_or_episode_is_picked_up_where_it_was_left(self):
        dune = dict(kind='movie', id='21', name='Dune', category='Sci-Fi')
        show = dict(kind='series', id='31', name='Dark', category='Drama')
        self.assertEqual(self.tester.library_change(ADMIN, dict(dune, action='progress', position=600, length=7200))['history'], [])  # not something being watched
        self.tester.library_change(ADMIN, dict(dune, action='watched'))
        kept = self.tester.library_change(ADMIN, dict(dune, action='progress', position=600, length=7200))
        self.assertEqual([(e['position'], e['length'], e['positions']) for e in kept['history']], [(600, 7200, {})])
        self.tester.library_change(ADMIN, dict(show, action='watched', episode='900'))
        self.tester.library_change(ADMIN, dict(show, action='progress', episode='900', position=300, length=3000))
        self.tester.library_change(ADMIN, dict(show, action='watched', episode='901'))  # the next episode: the first one's place is kept
        kept = self.tester.library_change(ADMIN, dict(show, action='progress', episode='901', position=45, length=3000))
        self.assertEqual([(e['id'], e['episode'], e['position'], e['positions']) for e in kept['history']], [('31', '901', 45, {'900': 300, '901': 45}), ('21', '', 600, {})])  # and the order is what was watched last
        kept = self.tester.library_change(ADMIN, dict(show, action='progress', episode='901', position=2950, length=3000))  # the credits: finished
        self.assertEqual((kept['history'][0]['position'], kept['history'][0]['positions']), (0, {'900': 300}))
        self.assertEqual(self.tester.library_change(ADMIN, dict(dune, action='watched'))['history'][0]['position'], 600)  # watching again does not lose the place
        self.assertEqual([e['id'] for e in self.tester.library_change(ADMIN, dict(dune, action='forget'))['history']], ['31'])  # taken off Watch it again
        for bad in (dict(dune, action='progress', position=-1), dict(dune, action='progress', position='x'), dict(dune, action='progress', position=5, length=10 ** 6), dict(dune, kind='live', action='progress', position=5)):
            with self.assertRaises(CheckoutError): self.tester.library_change(ADMIN, bad)
        # Entries saved before places were kept still read.
        self.service.store.metadata(stream_test.LIBRARY_KEY, json.dumps(dict(history=[dict(kind='movie', id='21', name='Dune', image='', category='', at=1, episodes=[])])))
        self.assertEqual({key: self.tester.library(ADMIN)['history'][0][key] for key in ('position', 'length', 'episode', 'positions')}, dict(position=0, length=0, episode='', positions={}))

    def test_a_live_channel_is_handed_over_without_being_opened_first(self):
        self.tester.list(ADMIN, dict(self.link, kind='live'))
        asked = len(self.server.asked)
        played = self.tester.play(ADMIN, dict(self.link, kind='live', id='12', instant=True))
        self.assertEqual(len(self.server.asked), asked)  # nothing is fetched: the player opens it and finds out what it is
        self.assertEqual((played['ok'], played['name'], played['format'], played['tracks']), (True, 'BBC One', 'MPEG-TS', ''))
        self.assertEqual(self.tester.ticket(ADMIN, played['ticket'])['url'], BASE + '/live/alice/s3cret/12.ts')
        self.assertFalse(self.tester.play(ADMIN, dict(self.link, kind='movie', id='21', instant=True))['ok'])  # a film is still looked at first: there is none at this address
        with self.assertRaises(CheckoutError): self.tester.play(ADMIN, dict(self.link, kind='live', id='999', instant=True))
        with self.assertRaises(CheckoutError): self.tester.play(4242, dict(self.link, kind='live', id='12', instant=True))

    def test_films_and_shows_by_popularity_newest_and_what_has_been_watched(self):
        api = BASE + '/player_api.php?' + LOGIN
        film = lambda number, name, rating, added, category='7': dict(stream_id=number, name=name, container_extension='mp4', category_id=category, rating=rating, added=added)
        self.put(api + '&action=get_vod_categories', [dict(category_id='7', category_name='SCI-FI'), dict(category_id='8', category_name='DRAMA')])
        self.put(api + '&action=get_vod_streams', [film(1, 'Old Good', '8.123', '100'), film(2, 'New Poor', '3.456', '900'), film(3, 'Mid', '6.512', '500', '8'), film(4, 'Unrated', '', ''), film(5, 'Three Votes', '10', '10')])
        self.put(api + '&action=get_series', [dict(series_id=31, name='The Bear', rating='8.111', last_modified='50'), dict(series_id=32, name='Dark', rating='8.912', last_modified='70'), dict(series_id=33, name='Lost', rating='7.345', last_modified='90')])
        names = lambda **ask: [each['name'] for each in self.tester.list(ADMIN, dict(self.link, **ask))['items']]
        self.assertEqual(names(kind='movie'), ['Old Good', 'New Poor', 'Mid', 'Unrated', 'Three Votes'])
        self.assertEqual(names(kind='movie', show='popular'), ['Old Good', 'Mid', 'Three Votes', 'New Poor', 'Unrated'])  # a perfect score from a handful of votes does not lead
        self.assertEqual(names(kind='movie', show='latest'), ['New Poor', 'Mid', 'Old Good', 'Three Votes', 'Unrated'])
        self.assertEqual(names(kind='movie', show='latest', category='SCI-FI', limit=2), ['New Poor', 'Old Good'])  # within a genre, a page at a time
        self.assertEqual(names(kind='movie', show='latest', category='SCI-FI', limit=2, offset=2), ['Three Votes', 'Unrated'])
        self.assertEqual(names(kind='series', show='popular'), ['Dark', 'The Bear', 'Lost'])
        self.assertEqual(names(kind='series', show='latest'), ['Lost', 'Dark', 'The Bear'])
        self.assertEqual(names(kind='movie', show='watching'), [])
        for number, name in (('1', 'Old Good'), ('3', 'Mid'), ('2', 'New Poor')): self.tester.library_change(ADMIN, dict(kind='movie', id=number, name=name, action='watched'))
        self.tester.library_change(ADMIN, dict(kind='movie', id='1', action='progress', position=600, length=7200))
        self.tester.library_change(ADMIN, dict(kind='movie', id='3', action='progress', position=900, length=7200))
        self.tester.library_change(ADMIN, dict(kind='series', id='32', name='Dark', action='watched', episode='9'))
        found = self.tester.list(ADMIN, dict(self.link, kind='movie', show='unwatched'))
        self.assertEqual(([each['name'] for each in found['items']], found['matched'], found['total']), (['Unrated', 'Three Votes'], 2, 5))
        self.assertEqual(names(kind='movie', show='watching'), ['Mid', 'Old Good'])  # left part-way, the latest first; one watched to the end is not among them
        self.assertEqual(names(kind='movie', show='watching', category='DRAMA'), ['Mid'])
        self.assertEqual(names(kind='series', show='watching'), ['Dark'])
        self.assertEqual(names(kind='series', show='unwatched'), ['The Bear', 'Lost'])
        for bad in (dict(kind='movie', show='oldest'), dict(kind='live', show='popular')):
            with self.assertRaises(CheckoutError): self.tester.list(ADMIN, dict(self.link, **bad))

    def test_hidden_groups_are_left_out_of_the_lists(self):
        names = lambda **more: [item['name'] for item in self.tester.list(ADMIN, dict(self.link, kind='live', **more))['items']]
        self.assertEqual(names(), ['Sky Sports F1', 'BBC One'])
        kept = self.tester.library_change(ADMIN, dict(action='hide', kind='live', names=['UK | SPORTS', 'EMPTY ONE']))
        self.assertEqual(kept['hidden'], ['live:UK | SPORTS', 'live:EMPTY ONE'])
        self.tester.library_change(ADMIN, dict(action='hide', kind='live', names=['UK | SPORTS']))  # twice is still once
        self.assertEqual(sorted(self.tester.library(ADMIN)['hidden']), ['live:EMPTY ONE', 'live:UK | SPORTS'])
        found = self.tester.list(ADMIN, dict(self.link, kind='live'))
        self.assertEqual([item['name'] for item in found['items']], ['BBC One'])
        self.assertEqual(len(found['categories']), 2)  # every group is still named, so it can be shown again
        self.assertEqual(names(q='sky'), ['Sky Sports F1'])               # a search still finds it
        self.assertEqual(names(category='UK | SPORTS'), ['Sky Sports F1'])  # and the group can still be opened
        # Films have their own hidden groups: the shelf goes from the front page.
        self.assertEqual([s['name'] for s in self.tester.shelves(ADMIN, dict(self.link, kind='movie'))['shelves']], ['SCI-FI'])
        self.tester.library_change(ADMIN, dict(action='hide', kind='movie', names=['SCI-FI']))
        self.assertNotIn('SCI-FI', [s['name'] for s in self.tester.shelves(ADMIN, dict(self.link, kind='movie'))['shelves']])
        self.assertEqual(self.tester.list(ADMIN, dict(self.link, kind='movie'))['items'], [])
        self.assertEqual(self.tester.library_change(ADMIN, dict(action='unhide', kind='live', names=['UK | SPORTS', 'EMPTY ONE']))['hidden'], ['movie:SCI-FI'])
        self.assertEqual(names(), ['Sky Sports F1', 'BBC One'])
        for bad in (dict(kind='live'), dict(kind='live', names=[]), dict(kind='live', names=[5]), dict(kind='radio', names=['x']), dict(kind='live', names=['x' * 201])):
            with self.assertRaises(CheckoutError): self.tester.library_change(ADMIN, dict(action='hide', **bad))
        with self.assertRaises(CheckoutError): self.tester.library_change(42, dict(action='hide', kind='live', names=['UK | SPORTS']))

    def test_adult_groups_stay_shut_until_the_pin_is_given(self):
        api = BASE + '/player_api.php?' + LOGIN
        self.put(api + '&action=get_live_streams', [dict(stream_id=11, name='Sky Sports F1', category_id='2'), dict(stream_id=12, name='BBC One', category_id='1'),
                                                    dict(stream_id=13, name='Late Night', category_id='4'), dict(stream_id=14, name='After Dark', category_id='5', is_adult='1')])
        self.put(api + '&action=get_live_categories', [dict(category_id='1', category_name='UK | ENTERTAINMENT'), dict(category_id='2', category_name='UK | SPORTS'),
                                                       dict(category_id='4', category_name='For Adults'), dict(category_id='5', category_name='Night Channels')])
        self.put(api + '&action=get_vod_streams', [dict(stream_id=21, name='Dune', container_extension='mkv', category_id='7'), dict(stream_id=22, name='Late Film', container_extension='mp4', category_id='8')])
        self.put(api + '&action=get_vod_categories', [dict(category_id='7', category_name='SCI-FI'), dict(category_id='8', category_name='XXX VOD')])
        channels = lambda **more: self.tester.list(ADMIN, dict(self.link, kind='live', **more))
        found = channels()
        self.assertEqual([item['name'] for item in found['items']], ['Sky Sports F1', 'BBC One'])
        # Named as adult, or holding channels the server marks as adult: both are flagged, so the page can put a lock on them.
        self.assertEqual({c['name']: c['adult'] for c in found['categories']}, {'UK | ENTERTAINMENT': False, 'UK | SPORTS': False, 'For Adults': True, 'Night Channels': True})
        self.assertEqual(channels(q='late')['items'], [])  # not found by a search either
        with self.assertRaises(CheckoutError): channels(category='For Adults')
        self.assertEqual([item['name'] for item in channels(adult=True)['items']], ['Sky Sports F1', 'BBC One', 'Late Night', 'After Dark'])
        self.assertEqual([item['name'] for item in channels(adult=True, category='For Adults')['items']], ['Late Night'])
        with self.assertRaises(CheckoutError): channels(adult='yes')
        films = lambda **more: [s['name'] for s in self.tester.shelves(ADMIN, dict(self.link, kind='movie', **more))['shelves']]
        self.assertEqual((films(), films(adult=True)), (['SCI-FI'], ['SCI-FI', 'XXX VOD']))
        self.assertEqual([i['name'] for i in self.tester.list(ADMIN, dict(self.link, kind='movie', show='latest'))['items']], ['Dune'])
        # The PIN: four digits, kept sealed, and never sent back.
        change = lambda **data: self.tester.library_change(ADMIN, data)
        self.assertIs(self.tester.library(ADMIN)['pin'], False)
        with self.assertRaises(CheckoutError): change(action='unlock', pin='1234')  # none chosen yet
        for bad in ('123', '12345', 'abcd', 1234, None):
            with self.assertRaises(CheckoutError): change(action='pin', pin=bad)
        self.assertIs(change(action='pin', pin='1234')['pin'], True)
        self.assertNotIn('1234', self.service.store.metadata('stream_player_library'))
        self.assertIs(change(action='unlock', pin='1234')['pin'], True)
        with self.assertRaises(CheckoutError): change(action='unlock', pin='0000')
        with self.assertRaises(CheckoutError): change(action='pin', pin='9999')              # changing it takes the one in use
        with self.assertRaises(CheckoutError): change(action='pin', pin='9999', old='0000')
        change(action='pin', pin='9999', old='1234')
        change(action='unlock', pin='9999')
        self.assertIs(change(action='favourite', kind='live', id='12', name='BBC One')['pin'], True)  # other changes leave it alone
        change(action='unlock', pin='9999')
        # Guessing is slowed down: after five wrong ones even the right one has to wait.
        for _ in range(5):
            with self.assertRaises(CheckoutError): change(action='unlock', pin='0000')
        with self.assertRaisesRegex(CheckoutError, 'Wait'): change(action='unlock', pin='9999')
        clock = stream_test.time.time() + 61
        with patch.object(stream_test.time, 'time', lambda: clock): change(action='unlock', pin='9999')
        with self.assertRaises(CheckoutError): self.tester.library_change(42, dict(action='unlock', pin='9999'))

    def test_reminders_are_kept_until_the_programme_is_over(self):
        now = int(stream_test.time.time())
        news = dict(action='remind', kind='live', id='12', name='BBC One', image='https://img.example/one.png', category='UK', title='News at Ten', start=now + 3600, end=now + 5400)
        film = dict(news, id='11', name='Sky Sports F1', title='Qualifying', start=now + 600, end=now + 900)
        self.tester.library_change(ADMIN, news)
        self.tester.library_change(ADMIN, news)  # twice is still once
        kept = self.tester.library_change(ADMIN, film)
        self.assertEqual([(e['id'], e['title'], e['start']) for e in kept['reminders']], [('11', 'Qualifying', now + 600), ('12', 'News at Ten', now + 3600)])  # soonest first
        self.assertEqual(kept['reminders'][1], dict(id='12', name='BBC One', image='https://img.example/one.png', category='UK', title='News at Ten', start=now + 3600, end=now + 5400))
        self.assertEqual((kept['favourites'], kept['history']), ([], []))
        real = stream_test.time.time
        stream_test.time.time = lambda: real() + 1000  # the first programme has finished
        try: self.assertEqual([e['id'] for e in self.tester.library(ADMIN)['reminders']], ['12'])
        finally: stream_test.time.time = real
        self.assertEqual(self.tester.library_change(ADMIN, dict(action='unremind', id='12', start=now + 3600))['reminders'][0]['id'], '11')
        for bad in (dict(news, start=now - 7200, end=now - 3600), dict(news, end=now + 10), dict(news, title=''), dict(news, id=''), dict(news, start='soon'), dict(news, start=now + 40 * 86400, end=now + 41 * 86400)):
            with self.assertRaises(CheckoutError): self.tester.library_change(ADMIN, bad)
        with self.assertRaises(CheckoutError): self.tester.library_change(4242, news)

    def test_catch_up_lists_what_the_server_kept_and_replays_it(self):
        api = BASE + '/player_api.php?' + LOGIN
        now = int(stream_test.time.time())
        self.put(api + '&action=get_live_streams', [dict(stream_id=11, name='Sky Sports F1', category_id='2', tv_archive=0, tv_archive_duration=0),
                                                    dict(stream_id=12, name='BBC One', category_id='1', tv_archive='1', tv_archive_duration='7')])
        row = lambda title, start, length, kept, stamp: dict(title=title, description='About ' + title, start=stamp, start_timestamp=str(start), stop_timestamp=str(start + length), has_archive=kept)
        self.put(api + '&action=get_simple_data_table&stream_id=12', dict(epg_listings=[
            row('Breakfast', now - 7200, 3600, '1', '2026-03-01 06:00:00'), row('Homes', now - 3600, 3000, 1, '2026-03-01 07:00:00'),
            row('Lost', now - 90000, 3600, '0', '2026-02-28 06:00:00'), row('Odd', now - 80000, 3600, '1', 'yesterday'), row('News', now + 600, 1800, '0', '2026-03-01 09:10:00')]))
        self.put(api + '&action=get_simple_data_table&stream_id=11', dict(epg_listings=[]))
        self.put(api + '&action=get_short_epg&stream_id=11&limit=10', dict(epg_listings=[]))
        guides = {each['id']: each for each in self.tester.epg(ADMIN, dict(self.link, ids=['11', '12']))['guides']}
        self.assertEqual((guides['11']['catchup'], guides['12']['catchup']), (0, 7))
        self.assertEqual([p['title'] for p in guides['12']['programmes']], ['News'])  # the guide itself still looks ahead only
        kept = self.tester.catchup(ADMIN, dict(self.link, id='12'))
        self.assertEqual(kept['days'], 7)
        self.assertEqual([(p['title'], p['start']) for p in kept['programmes']], [('Homes', now - 3600), ('Breakfast', now - 7200)])  # newest first; only what was kept
        self.assertEqual(set(kept['programmes'][0]), {'title', 'description', 'start', 'end'})
        self.assertEqual(self.tester.catchup(ADMIN, dict(self.link, id='11')), dict(days=0, programmes=[]))
        with self.assertRaises(CheckoutError): self.tester.catchup(4242, dict(self.link, id='12'))
        # Replaying asks the server for that programme by its own clock time and length.
        self.put(BASE + '/timeshift/alice/s3cret/60/2026-03-01:06-00/12.ts', TS, headers={'Content-Type': 'video/mp2t'})
        played = self.tester.play(ADMIN, dict(self.link, kind='live', id='12', catchup=now - 7200))
        self.assertEqual((played['ok'], played['name'], bool(played['ticket'])), (True, 'BBC One · Breakfast', True))
        self.assertEqual(self.tester.ticket(ADMIN, played['ticket'])['url'], BASE + '/timeshift/alice/s3cret/60/2026-03-01:06-00/12.ts')
        self.put(BASE + '/timeshift/alice/s3cret/35/2026-03-01:06-25/12.ts', TS, headers={'Content-Type': 'video/mp2t'})  # 25 minutes in
        self.assertTrue(self.tester.play(ADMIN, dict(self.link, kind='live', id='12', catchup=now - 7200, skip=25))['ok'])
        self.put(BASE + '/streaming/timeshift.php?username=alice&password=s3cret&stream=12&start=2026-03-01:07-00&duration=50', TS, headers={'Content-Type': 'video/mp2t'})
        self.assertTrue(self.tester.play(ADMIN, dict(self.link, kind='live', id='12', catchup=now - 3600))['ok'])  # the other way servers offer it
        for bad in (dict(catchup=now - 90000), dict(catchup=now + 600), dict(catchup='x'), dict(catchup=now - 7200, skip=60), dict(catchup=now - 7200, skip=-1)):
            with self.assertRaises(CheckoutError, msg=bad): self.tester.play(ADMIN, dict(self.link, kind='live', id='12', **bad))

    def test_more_like_this_goes_by_genre_and_people_not_by_shelf(self):
        api = BASE + '/player_api.php?' + LOGIN
        film = lambda number, name, category, rating='6': dict(stream_id=number, name=name, container_extension='mp4', category_id=category, rating=rating)
        self.put(api + '&action=get_vod_categories', [dict(category_id='1', category_name='JUST RELEASED'), dict(category_id='2', category_name='ANIMATION'),
                                                      dict(category_id='3', category_name='HORROR'), dict(category_id='4', category_name='FAMILY'),
                                                      dict(category_id='5', category_name='BOLLYWOOD'), dict(category_id='6', category_name='JUST RELEASED BOLLYWOOD')])
        self.put(api + '&action=get_vod_streams', [film(1, 'The Cat in the Hat (2026)', '1'), film(2, 'Scary Night (2026)', '1'), film(3, 'Toy Robots (2024)', '2'), film(4, 'Paint Dry - 1990', '2', '2'),
                                                   film(5, 'Dog Days (2025)', '4'), film(6, 'Chainsaw (2025)', '3'), film(7, 'The Cat in the Hat - 2003', '4'), film(8, 'Toy Robots (2024)', '4'),
                                                   film(9, 'Dil Family (2025)', '5'), film(10, 'Pyaar Comedy (2024)', '6'), film(11, 'Quiet One (2023)', '5'), film(12, 'Кот (2025)', '4')])
        about = {1: ('Animation, Family, Comedy', 'Bill Hader', 'A'), 3: ('Animation, Family, Comedy', 'Someone', 'B'), 4: ('Animation', '', ''), 5: ('Family, Comedy', 'Bill Hader', 'C'),
                 7: ('Family, Comedy, Fantasy', 'Mike Myers', 'D'), 8: ('Animation, Family, Comedy', 'Someone', 'B'),
                 9: ('Family, Comedy', '', ''), 10: ('Family, Comedy', '', ''), 11: ('', '', ''), 12: ('Animation, Family, Comedy', '', '')}
        for number, (genre, cast, director) in about.items():
            self.put(api + '&action=get_vod_info&vod_id=%d' % number, dict(info=dict(genre=genre, cast=cast, director=director)))
        found = self.tester.similar(ADMIN, dict(self.link, kind='movie', id='1'))['items']
        self.assertEqual([each['name'] for each in found], ['Toy Robots (2024)', 'The Cat in the Hat - 2003', 'Dog Days (2025)', 'Paint Dry - 1990'])  # the same kind of film, then the same story; never the horror shelved beside it
        self.assertIn(found[0], [dict(id=number, name='Toy Robots (2024)', category=shelf, image='') for number, shelf in (('3', 'ANIMATION'), ('8', 'FAMILY'))])  # listed twice, offered once
        self.assertFalse([url for url in self.server.asked if re.search('vod_id=(2|6|9|10|11|12)$', url)])  # nor films from elsewhere, or titled in another alphabet
        # A Bollywood film is only likened to Bollywood films, whichever of their shelves they sit on; one with no details still comes after.
        self.assertEqual([each['name'] for each in self.tester.similar(ADMIN, dict(self.link, kind='movie', id='9'))['items']], ['Pyaar Comedy (2024)', 'Quiet One (2023)'])
        self.assertEqual([each['name'] for each in self.tester.similar(ADMIN, dict(self.link, kind='movie', id='11'))['items']], ['Dil Family (2025)', 'Pyaar Comedy (2024)'])
        asked = len(self.server.asked)
        self.assertEqual(self.tester.similar(ADMIN, dict(self.link, kind='movie', id='1'))['items'], found)
        self.assertEqual(len(self.server.asked), asked)  # remembered
        # Shows say their genres and cast in the list itself, so every one is compared and nothing more is asked.
        show = lambda number, name, genre, cast='', year='2015': dict(series_id=number, name=name, genre=genre, cast=cast, director='', releaseDate=year + '-01-01', rating='8', cover='https://img.example/%d.jpg' % number)
        self.put(api + '&action=get_series', [show(31, 'Breaking Bad', 'Drama / Crime', 'Bryan Cranston, Aaron Paul', '2008'), show(32, 'Better Call Saul', 'Crime, Drama', 'Bob Odenkirk, Aaron Paul'),
                                              show(33, 'Peppa Pig', 'Animation / Kids'), show(34, 'Ozark', 'Crime & Drama'), show(35, 'Your Honor', 'Drama', 'Bryan Cranston', '2020'), dict(series_id=36, name='No Details')])
        asked = len(self.server.asked)
        shows = self.tester.similar(ADMIN, dict(self.link, kind='series', id='31'))['items']
        self.assertEqual([each['name'] for each in shows], ['Better Call Saul', 'Ozark', 'Your Honor'])
        self.assertEqual(shows[0]['image'], 'https://img.example/32.jpg')
        self.assertEqual(len(self.server.asked) - asked, 2)  # the list and its categories
        self.assertEqual(self.tester.similar(ADMIN, dict(self.link, kind='series', id='36')), dict(items=[]))
        self.assertEqual(self.tester.similar(ADMIN, dict(self.link, kind='movie', id='999')), dict(items=[]))
        with self.assertRaises(CheckoutError): self.tester.similar(ADMIN, dict(self.link, kind='live', id='11'))
        with self.assertRaises(CheckoutError): self.tester.similar(4242, dict(self.link, kind='movie', id='1'))

    def test_wrong_login_and_unreachable_server(self):
        self.put(BASE + '/player_api.php?username=alice&password=wrong', dict(user_info=dict(auth=0)))
        with self.assertRaisesRegex(CheckoutError, 'refused this username'): self.tester.open(ADMIN, dict(server=BASE, username='alice', password='wrong'))
        self.server.pages[BASE + '/player_api.php?username=bob&password=x'] = requests.exceptions.ConnectTimeout()
        with self.assertRaisesRegex(CheckoutError, 'did not answer in time'): self.tester.open(ADMIN, dict(server=BASE, username='bob', password='x'))
        self.tester.public = Mock(side_effect=CheckoutError('That address is not a public streaming server.'))
        with self.assertRaisesRegex(CheckoutError, 'not a public'): self.tester.open(ADMIN, self.link)

    def test_only_public_hosts_are_contacted(self):
        for host in ('127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', 'localhost'):
            with self.assertRaises(CheckoutError, msg=host): stream_test._public(host)
        stream_test._public('93.184.216.34')

    def test_live_movie_and_show_are_played_and_measured(self):
        self.server.pages[BASE + '/live/alice/s3cret/11.ts'] = Answer(body=TS, headers={'Content-Type': 'video/mp2t'})
        live = self.tester.probe(ADMIN, dict(self.link, kind='live', id='11'))
        self.assertEqual((live['ok'], live['name'], live['verdict'], live['format'], live['status'], live['host'], live['hls']),
                         (True, 'Sky Sports F1', 'Plays', 'MPEG-TS', 200, 'tv.example', False))
        self.assertEqual(live['bytes'], len(TS)); self.assertGreater(live['kbps'], 0)
        self.assertNotIn('s3cret', json.dumps(live))
        # A movie served from another host after a redirect.
        self.server.pages[BASE + '/movie/alice/s3cret/21.mkv'] = Answer(302, headers={'Location': 'http://cdn.example/v/21.mkv?t=1'})
        self.server.pages['http://cdn.example/v/21.mkv?t=1'] = Answer(206, b'\x1a\x45\xdf\xa3' + b'\x00' * 900)
        movie = self.tester.probe(ADMIN, dict(self.link, kind='movie', id='21'))
        self.assertEqual((movie['ok'], movie['format'], movie['status'], movie['host']), (True, 'MKV', 206, 'cdn.example'))
        self.assertIn('cdn.example', self.hosts)  # the redirect target was checked too
        # A show is tested on its first listed episode.
        self.server.pages[BASE + '/series/alice/s3cret/314.mp4'] = Answer(body=MP4)
        show = self.tester.probe(ADMIN, dict(self.link, kind='series', id='31'))
        self.assertEqual((show['ok'], show['name'], show['format']), (True, 'The Bear · S2E4', 'MP4'))

    def test_result_says_what_video_and_audio_the_stream_carries(self):
        def packet(pid, table):
            body = bytes([0x47, 0x40 | pid >> 8, pid & 0xff, 0x10, 0x00]) + table
            return body + b'\xff' * (188 - len(body))
        pat = bytes([0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe1, 0x00]) + b'\0' * 4                    # programme 1 is described on PID 0x100
        streams = bytes([0x24, 0xe1, 0x01, 0xf0, 0, 0x0f, 0xe1, 0x02, 0xf0, 0, 0x06, 0xe1, 0x03, 0xf0, 2, 0x6a, 0])  # HEVC, AAC, private AC-3
        pmt = bytes([0x02, 0xb0, 13 + len(streams), 0, 1, 0xc1, 0, 0, 0xe1, 0x01, 0xf0, 0]) + streams + b'\0' * 4
        filler = bytes([0x47, 0x1f, 0xff, 0x10]) + b'\xff' * 184
        live = b'\x00' * 37 + filler * 3 + packet(0, pat) + filler + packet(0x100, pmt) + filler * 400   # joined mid-packet, as live streams are
        self.server.pages[BASE + '/live/alice/s3cret/11.ts'] = Answer(body=live)
        result = self.tester.probe(ADMIN, dict(self.link, kind='live', id='11'))
        self.assertEqual((result['ok'], result['format'], result['tracks']), (True, 'MPEG-TS', 'HEVC video, AAC audio, AC-3 audio'))
        self.server.pages[BASE + '/movie/alice/s3cret/21.mkv'] = Answer(body=b'\x1a\x45\xdf\xa3' + b'\0' * 90 + b'V_MPEG4/ISO/AVC' + b'\0' * 40 + b'A_DTS' + b'\0' * 500)
        self.assertEqual(self.tester.probe(ADMIN, dict(self.link, kind='movie', id='21'))['tracks'], 'H.264 video, DTS audio')
        self.server.pages[BASE + '/live/alice/s3cret/12.ts'] = Answer(body=TS)  # plays, but says nothing about itself in the part read
        self.assertEqual(self.tester.probe(ADMIN, dict(self.link, kind='live', id='12'))['tracks'], '')
        # A show is tested on its first episode, labelled with its season even when the episode does not carry one.
        self.put(BASE + '/player_api.php?' + LOGIN + '&action=get_series_info&series_id=31', dict(episodes={'3': [dict(id='900', episode_num=1)]}))
        self.server.pages[BASE + '/series/alice/s3cret/900.mp4'] = Answer(body=MP4)
        self.assertEqual(self.tester.probe(ADMIN, dict(self.link, kind='series', id='31'))['name'], 'The Bear · S3E1')

    def test_play_hands_out_a_ticket_only_for_a_stream_that_works(self):
        self.server.pages[BASE + '/alice/s3cret/11'] = Answer(body=TS)  # only the older address form works for this channel
        played = self.tester.play(ADMIN, dict(self.link, kind='live', id='11'))
        self.assertEqual((played['ok'], played['format'], played['link']), (True, 'MPEG-TS', BASE + '/alice/s3cret/11'))
        self.assertRegex(played['ticket'], '^[0-9a-f]{32}$')
        self.assertEqual(self.tester.ticket(ADMIN, played['ticket']), dict(url=BASE + '/alice/s3cret/11'))
        self.assertNotIn('address', played)
        self.assertNotIn('address', self.tester.probe(ADMIN, dict(self.link, kind='live', id='11')))
        failed = self.tester.play(ADMIN, dict(self.link, kind='live', id='12'))
        self.assertEqual((failed['ok'], failed['ticket'], failed['link']), (False, '', ''))
        for bad in ('', 'nope', '0' * 32, None):
            with self.assertRaises(CheckoutError): self.tester.ticket(ADMIN, bad)
        with self.assertRaises(CheckoutError): self.tester.ticket(4242, played['ticket'])  # owner only
        self.tester._tickets[played['ticket']] = (0, BASE + '/alice/s3cret/11')
        with self.assertRaisesRegex(CheckoutError, 'expired'): self.tester.ticket(ADMIN, played['ticket'])
        old, stream_test.TICKETS = stream_test.TICKETS, 2
        self.addCleanup(setattr, stream_test, 'TICKETS', old)
        for _ in range(5): self.tester.play(ADMIN, dict(self.link, kind='live', id='11'))
        self.assertEqual(len(self.tester._tickets), 2)  # old tickets make way for new ones

    def test_failures_say_what_went_wrong(self):
        probe = lambda number='12': self.tester.probe(ADMIN, dict(self.link, kind='live', id=number))
        self.assertEqual((probe()['ok'], probe()['verdict'], probe()['status']), (False, 'The server has no such stream', 404))
        self.assertEqual(self.server.asked[-2:], [BASE + '/live/alice/s3cret/12.ts', BASE + '/alice/s3cret/12'])  # both usual addresses tried
        self.server.pages[BASE + '/live/alice/s3cret/12.ts'] = Answer(403)
        self.assertIn('too many connections', probe()['verdict'])
        self.server.pages[BASE + '/live/alice/s3cret/12.ts'] = Answer(body=b'')
        self.assertEqual(probe()['verdict'], 'Connected, but the server sent no video')
        self.server.pages[BASE + '/live/alice/s3cret/12.ts'] = Answer(body=b'<html><body>Offline</body></html>')
        self.assertIn('web page', probe()['verdict'])
        self.server.pages[BASE + '/live/alice/s3cret/12.ts'] = requests.exceptions.ConnectionError()
        self.assertEqual(probe()['verdict'], 'Could not connect to the server')
        # The older address form works when the usual one does not.
        self.server.pages[BASE + '/alice/s3cret/12'] = Answer(body=TS)
        self.assertTrue(probe()['ok'])
        with self.assertRaisesRegex(CheckoutError, 'no longer in the list'): probe('999')
        self.put(BASE + '/player_api.php?' + LOGIN + '&action=get_series_info&series_id=31', dict(episodes=[]))
        self.assertIn('no episodes', self.tester.probe(ADMIN, dict(self.link, kind='series', id='31'))['verdict'])

    def test_plain_m3u_file_and_single_stream_link(self):
        listing = ('#EXTM3U\n#EXTINF:-1 tvg-id="a" group-title="News",BBC News\nhttp://tv.example/play/1\n'
                   '#EXTINF:-1,Dune\nhttp://tv.example/movie/u/p/5.mp4\n#EXTINF:-1,The Bear S01E01\nhttp://tv.example/series/u/p/9.mkv\n').encode()
        self.put('http://tv.example/list.m3u', listing)
        source = dict(link='http://tv.example/list.m3u')
        opened = self.tester.open(ADMIN, source)
        self.assertEqual((opened['mode'], opened['account']['known'], opened['counts']), ('playlist', False, dict(live=1, movies=1, series=1)))
        news = self.tester.list(ADMIN, dict(source, kind='live'))
        self.assertEqual((news['items'], news['categories']), ([dict(id='1', name='BBC News', category='News', image='')], [dict(name='News', count=1, adult=False)]))
        self.server.pages['http://tv.example/play/1'] = Answer(body=TS)
        self.assertTrue(self.tester.probe(ADMIN, dict(source, kind='live', id='1'))['ok'])
        self.server.pages['http://tv.example/series/u/p/9.mkv'] = Answer(body=b'\x1a\x45\xdf\xa3' + b'\x00' * 500)
        self.assertEqual(self.tester.probe(ADMIN, dict(source, kind='series', id='1'))['name'], 'The Bear S01E01')
        # A single stream link, here one that plays through its own playlist of segments.
        self.put('http://tv.example/hls/9.m3u8', b'#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg1.ts\n')
        self.server.pages['http://tv.example/hls/seg1.ts'] = Answer(body=TS)
        single = dict(link='http://tv.example/hls/9.m3u8')
        self.assertEqual(self.tester.open(ADMIN, single)['mode'], 'stream')
        result = self.tester.probe(ADMIN, dict(single, kind='direct'))
        self.assertEqual((result['ok'], result['format'], result['hls']), (True, 'MPEG-TS', True))

    def test_a_full_size_playlist_with_awkward_titles_and_no_addresses(self):
        # The shape of a real export: titles with commas, a stray attribute block, and a placeholder where each address should be.
        listing = ('#EXTM3U\r\n#EXTINF:-1,Short Circuit 2 (1988)\r\n{URL_1}\r\n'
                   '#EXTINF:-1,Sealed, Delivered for Christmas (2014)" tvg-logo="http://img/x.jpg" group-title="Movies - Christmas",Signed, Sealed, Delivered for Christmas (2014)\r\n{URL_1}\r\n'
                   '#EXTINF:-1,Evelyn - 2002\r\n{URL_1}\r\n#EXTINF:-1,USA: CBS Kiro (Seattle,WA) VIP\r\n{URL_1}\r\n'
                   '#EXTINF:-1,The Bear S02 E04\r\n{URL_1}\r\n#EXTINF:-1,Pawn Stars S2019 E13\r\n{URL_1}\r\n\r\n').encode()
        self.put('http://tv.example/big.m3u', listing)
        source = dict(link='http://tv.example/big.m3u')
        self.assertEqual(self.tester.open(ADMIN, source)['counts'], dict(live=1, movies=3, series=2))
        names = lambda kind, q: [i['name'] for i in self.tester.list(ADMIN, dict(source, kind=kind, q=q))['items']]
        self.assertEqual(names('movie', 'signed'), ['Signed, Sealed, Delivered for Christmas (2014)'])
        self.assertEqual(names('live', 'cbs'), ['USA: CBS Kiro (Seattle,WA) VIP'])
        self.assertEqual(names('series', 's'), ['The Bear S02 E04', 'Pawn Stars S2019 E13'])
        self.assertEqual(len(self.tester.list(ADMIN, dict(source, kind='movie', limit=2))['items']), 2)
        movies = self.tester.list(ADMIN, dict(source, kind='movie', category='Movies - Christmas'))
        self.assertEqual((movies['categories'], movies['matched'], movies['items'][0]['category']),
                         ([dict(name='Movies - Christmas', count=1, adult=False)], 1, 'Movies - Christmas'))
        picked = self.tester.list(ADMIN, dict(source, kind='movie', shuffle=True, limit=3))
        self.assertEqual(sorted(i['id'] for i in picked['items']), ['1', '2', '3'])
        asked = len(self.server.asked)
        result = self.tester.probe(ADMIN, dict(source, kind='series', id='1'))
        self.assertEqual((result['ok'], result['name']), (False, 'The Bear S02 E04'))
        self.assertIn('no stream address', result['verdict'])
        self.assertEqual(len(self.server.asked), asked)  # nothing is contacted for a placeholder
        for bad in ('0', '3', 'x', ''):
            with self.assertRaises(CheckoutError): self.tester.probe(ADMIN, dict(source, kind='series', id=bad))

    def test_an_m3u_link_still_works_when_the_server_has_no_line_details(self):
        del self.server.pages[BASE + '/player_api.php?' + LOGIN]
        del self.server.pages[BASE + '/player_api.php?' + LOGIN + '&action=get_live_streams']
        self.put(self.link['link'], b'#EXTM3U\n#EXTINF:-1,BBC One\nhttp://tv.example/alice/s3cret/12\n')
        opened = self.tester.open(ADMIN, self.link)
        self.assertEqual((opened['mode'], opened['counts']['live']), ('playlist', 1))
        self.assertEqual(self.tester.list(ADMIN, dict(self.link, kind='live', q='bbc'))['items'], [dict(id='1', name='BBC One', category='', image='')])
        self.server.pages['http://tv.example/alice/s3cret/12'] = Answer(body=TS)
        self.assertTrue(self.tester.probe(ADMIN, dict(self.link, kind='live', id='1'))['ok'])

    def test_lists_are_not_kept_forever_and_oversized_lists_are_refused(self):
        self.tester.list(ADMIN, dict(self.link, kind='live'))
        self.assertEqual(len(self.tester._kept), 1)
        for key in list(self.tester._kept): self.tester._kept[key] = (0, self.tester._kept[key][1])
        asked = len(self.server.asked)
        self.tester.list(ADMIN, dict(self.link, kind='live'))
        self.assertEqual(len(self.server.asked), asked + 2)  # list and categories read again once the kept copy is old
        self.put(BASE + '/player_api.php?' + LOGIN + '&action=get_vod_streams', b'[' + b' ' * 4096 + b']')
        old, stream_test.LIST_BYTES = stream_test.LIST_BYTES, 1024
        self.addCleanup(setattr, stream_test, 'LIST_BYTES', old)
        tester = StreamTester(self.service, session=self.server, public=lambda host: None)
        with self.assertRaisesRegex(CheckoutError, 'too large'): tester._download(BASE + '/player_api.php?' + LOGIN + '&action=get_vod_streams', 1024)
        # An M3U file arrives in pieces; an entry split across two pieces is still read whole.
        reader = stream_test._FileReader()
        whole = b'#EXTM3U\n#EXTINF:-1 group-title="UK | SPORTS",Sky Sports F1\nhttp://tv.example/live/u/p/1.ts\n#EXTINF:-1 group-title="SCI-FI",Dune\nhttp://tv.example/movie/u/p/2.mkv'
        for at in range(0, len(whole), 7): reader.feed(whole[at:at + 7])
        lists = reader.finish()
        self.assertEqual((lists['live'].get('1'), lists['movie'].get('1')),
                         (('Sky Sports F1', ('url', 'http://tv.example/live/u/p/1.ts')), ('Dune', ('url', 'http://tv.example/movie/u/p/2.mkv'))))
        self.assertEqual((lists['live'].categories, lists['movie'].categories, len(lists['series'])), ([('UK | SPORTS', 1)], [('SCI-FI', 1)], 0))


if __name__ == '__main__':
    unittest.main()
