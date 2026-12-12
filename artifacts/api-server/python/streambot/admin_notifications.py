"""Owner-confirmed announcements backed by the existing durable delivery queue."""
import re
import secrets
from types import SimpleNamespace

from flask import jsonify, request

from .notifications import Notifications, now, normalize_subscription_groups
from .service import CheckoutError
from .store import digest

MAX_TEXT = 20000


def split_text(text, limit=3500):
    """Telegram counts UTF-16 units; never split a Python Unicode character."""
    parts, chunk, units = [], [], 0
    for char in text:
        size = 2 if ord(char) > 0xffff else 1
        if units + size > limit:
            parts.append(''.join(chunk)); chunk, units = [], 0
        chunk.append(char); units += size
    if chunk: parts.append(''.join(chunk))
    return parts


def register_notification_routes(routes, service):
    notifications = Notifications(SimpleNamespace(service=service, store=service.store))
    store = service.store

    def require_ready():
        service.resellers.finance.admin(request.admin_actor)
        if not notifications.ready:
            raise CheckoutError('Notification tables are unavailable. Publish the database schema first.')

    def key():
        return 'nt_web_draft:' + digest(request.admin_actor)

    def subscription_filter(value):
        if value not in ('all','paid','trial','expired'):
            raise CheckoutError('Choose a subscription filter.')
        return value

    def subscription_groups(value):
        try:return normalize_subscription_groups(value)
        except ValueError as exc:raise CheckoutError(str(exc)) from None

    def public_campaigns():
        return [dict(id=c['id'], body=c['body'], audience=c['audience'], status=c['status'],
                     createdAt=c['created_at'], counts=c['counts'],sendAt=int(store.metadata('nt_schedule:'+c['id']) or 0))
                for c in notifications.campaigns(request.admin_actor)]

    def contact_rows(where='', params=(), limit=''):
        with store.connection() as db:
            return db.execute("""
                SELECT c.telegram_id,c.deals,c.blocked,r.status,
                       COALESCE(NULLIF(m.value,''),NULLIF(r.username,''),
                           (SELECT t.username FROM tk_tickets t WHERE t.telegram_id=c.telegram_id
                            AND t.username!='' ORDER BY t.updated_at DESC,t.id DESC LIMIT 1),'') AS username
                FROM nt_contacts c LEFT JOIN rs_resellers r ON r.telegram_id=c.telegram_id
                LEFT JOIN metadata m ON m.key='tg_username:'||CAST(c.telegram_id AS TEXT)
                """+where+' ORDER BY c.telegram_id '+limit, params).fetchall()

    def public_contact(row):
        reason=('Blocked the bot' if row['blocked']
                else 'Reseller account is not active' if row['status'] not in (None,'active') else '')
        return dict(telegramId=str(row['telegram_id']),username=row['username'],
                    kind='retail' if row['status'] is None else 'reseller',eligible=not reason,reason=reason)

    @routes.get('/notifications/recipients')
    def search_recipients():
        require_ready()
        q=request.args.get('q','').strip().lstrip('@')[:80].lower()
        try: page=int(request.args.get('page','0'))
        except ValueError: raise CheckoutError('Invalid page.') from None
        if not 0<=page<=10000: raise CheckoutError('Invalid page.')
        segment=subscription_filter(request.args.get('subscriptionFilter','all'))
        groups=subscription_groups(request.args['subscriptionGroups'].split(',') if 'subscriptionGroups' in request.args else None)
        like='%'+q.replace('!','!!').replace('%','!%').replace('_','!_')+'%'
        where=""" WHERE (CAST(c.telegram_id AS TEXT) LIKE ? ESCAPE '!'
                   OR LOWER(COALESCE(m.value,'')) LIKE ? ESCAPE '!'
                   OR LOWER(COALESCE(r.username,'')) LIKE ? ESCAPE '!'
                   OR EXISTS(SELECT 1 FROM tk_tickets t WHERE t.telegram_id=c.telegram_id
                             AND LOWER(t.username) LIKE ? ESCAPE '!')) """
        if segment=='all' and groups is None:
            rows=contact_rows(where,(like,like,like,like,26,page*25),'LIMIT ? OFFSET ?')
        else:
            matching=notifications.subscription_users(groups if groups is not None else segment)
            rows=[r for r in contact_rows(where,(like,like,like,like)) if r['telegram_id'] in matching]
            rows=rows[page*25:page*25+26]
        return jsonify(items=[public_contact(r) for r in rows[:25]],more=len(rows)>25,page=page)

    @routes.get('/notifications')
    def list_notifications():
        require_ready()
        return jsonify(items=public_campaigns(), telegramEnabled=bool(service.config.get('telegram_enabled')),
                       maxCharacters=MAX_TEXT)

    @routes.post('/notifications/preview')
    def preview_notification():
        require_ready()
        data = request.get_json(silent=True) or {}
        text, audience, image = data.get('body', ''), data.get('audience'), data.get('imageId', '')
        segment=subscription_filter(data.get('subscriptionFilter','all'))
        groups=subscription_groups(data.get('subscriptionGroups'))
        if not isinstance(text, str) or len(text) > MAX_TEXT:
            raise CheckoutError('Messages can contain up to 20,000 characters.')
        if not text.strip() and not image: raise CheckoutError('Write a message or attach an image.')
        if audience not in ('retail', 'resellers', 'all', 'specific'): raise CheckoutError('Choose an audience.')
        if not isinstance(image, str) or (image and not re.fullmatch(r'[a-f0-9-]{36}', image)):
            raise CheckoutError('Invalid image.')
        selected=data.get('recipientIds',[])
        if audience=='specific':
            if not isinstance(selected,list) or not 1<=len(selected)<=100:
                raise CheckoutError('Select between 1 and 100 users.')
            if any(not isinstance(uid,str) or not re.fullmatch(r'[1-9][0-9]{0,18}',uid) or int(uid)>=2**63 for uid in selected):
                raise CheckoutError('Invalid Telegram ID.')
            selected=sorted({int(uid) for uid in selected})
        else: selected=[]
        recipients = notifications.eligible(audience,selected if audience=='specific' else None,
                                             require_opt_in=False,subscription_filter=segment,subscription_groups=groups)
        selected_users=[]
        if selected:
            marks=','.join('?' for _ in selected)
            selected_users=[public_contact(r) for r in contact_rows(' WHERE c.telegram_id IN ('+marks+')',tuple(selected))]
            for user in selected_users:
                if user['eligible'] and int(user['telegramId']) not in recipients:
                    user.update(eligible=False,reason='Does not match the subscription filter')
        if len(recipients) > 5000: raise CheckoutError('Choose a smaller audience. Maximum 5,000 recipients.')
        send_at=data.get('sendAt',0)
        if type(send_at)!=int or (send_at and not now()<send_at<=now()+366*86400):
            raise CheckoutError('Choose a future time within one year.')
        link=data.get('buttonUrl','')
        label=data.get('buttonLabel','')
        from urllib.parse import urlparse
        if link or label:
            if not isinstance(link,str) or not isinstance(label,str) or not 1<=len(label.strip())<=50 or len(link)>500:
                raise CheckoutError('Enter a button label and HTTPS link.')
            try:parsed=urlparse(link)
            except ValueError:raise CheckoutError('Invalid link.') from None
            if parsed.scheme!='https' or not parsed.hostname or parsed.username or any(c.isspace() for c in link):
                raise CheckoutError('Enter a valid HTTPS link.')
        parts = []
        if image:
            parts.append(dict(photo=service.config['public_url'] + '/api/notification-images/' + image))
        parts += [dict(text=chunk) for chunk in split_text(text.strip())]
        if link:parts[-1]['button']=dict(text=label.strip(),url=link)
        draft = dict(sendAt=send_at,id=secrets.token_hex(16), body=text.strip(), audience=audience,
                     recipients=recipients, expires=now() + 600, parts=parts, imageId=image,admin_notice=True,
                     subscriptionFilter=segment,subscriptionGroups=groups)
        store.metadata(key(), store.seal(draft))
        return jsonify(sendAt=send_at,buttonUrl=link,buttonLabel=label,previewId=draft['id'], audience=audience, recipients=len(recipients),
                       partsPerRecipient=len(parts), expiresAt=draft['expires'],
                       body=draft['body'], imageId=image,selectedUsers=selected_users,
                       skippedRecipients=max(0,len(selected)-len(recipients)),subscriptionFilter=segment,
                       **(dict(subscriptionGroups=groups) if groups is not None else {}))

    @routes.post('/notifications/test')
    def send_test():
        require_ready()
        uid=service.config.get('support_admin_id')
        if not uid or not service.config.get('telegram_enabled') or not service.config.get('bot_token'):
            raise CheckoutError('Connect Telegram and configure the support administrator first.')
        draft=store.unseal(store.metadata(key()))
        if not draft or draft['expires']<=now() or draft['id']!=request.json.get('previewId'):
            raise CheckoutError('Preview your message again.')
        if not store.limit('owner_test',5,60):raise CheckoutError('Wait a minute before another test.')
        from .bot import TelegramBot
        bot=TelegramBot(service)
        try:
            for part in draft['parts']:
                payload=dict(part,chat_id=uid)
                button=payload.pop('button',None)
                if button:payload['reply_markup']={'inline_keyboard':[[button]]}
                bot.api('sendPhoto' if 'photo' in payload else 'sendMessage',payload)
        except Exception:raise CheckoutError('Telegram could not confirm the test. Check your admin chat.') from None
        return jsonify(ok=True)

    @routes.post('/notifications/send')
    def send_notification():
        require_ready()
        if not service.config.get('telegram_enabled'):
            raise CheckoutError('Telegram sending is disabled in this environment.')
        data = request.get_json(silent=True) or {}
        raw = store.metadata(key())
        draft = store.unseal(raw) if raw else None
        if not draft or draft['id'] != data.get('previewId') or draft['expires'] <= now():
            raise CheckoutError('Preview expired or changed. Preview your message again.')
        if draft.get('sendAt') and draft['sendAt']<=now():raise CheckoutError('Scheduled time passed. Preview again.')
        if not draft['recipients']: raise CheckoutError('There are no eligible recipients in this audience.')
        # The queue deduplicates confirmation retries by the preview/campaign id.
        cid = notifications.queue_campaign(request.admin_actor, draft)
        return jsonify(campaignId=cid, items=public_campaigns())

    @routes.post('/notifications/<cid>/cancel')
    def cancel_notification(cid):
        require_ready()
        if not re.fullmatch(r'[a-f0-9]{16,32}', cid): raise CheckoutError('Invalid announcement.')
        notifications.cancel(request.admin_actor, cid)
        return jsonify(items=public_campaigns())
