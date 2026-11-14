"""Owner-confirmed announcements backed by the existing durable delivery queue."""
import re
import secrets
from types import SimpleNamespace

from flask import jsonify, request

from .notifications import Notifications, now
from .service import CheckoutError
from .store import digest

MAX_TEXT = 20000
FOOTER = '\n\nYou opted in to announcements. Use /stopdeals to unsubscribe.'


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

    def public_campaigns():
        return [dict(id=c['id'], body=c['body'], audience=c['audience'], status=c['status'],
                     createdAt=c['created_at'], counts=c['counts'])
                for c in notifications.campaigns(request.admin_actor)]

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
        if not isinstance(text, str) or len(text) > MAX_TEXT:
            raise CheckoutError('Messages can contain up to 20,000 characters.')
        if not text.strip() and not image: raise CheckoutError('Write a message or attach an image.')
        if audience not in ('retail', 'resellers', 'all'): raise CheckoutError('Choose an audience.')
        if not isinstance(image, str) or (image and not re.fullmatch(r'[a-f0-9-]{36}', image)):
            raise CheckoutError('Invalid image.')
        recipients = notifications.eligible(audience)
        if len(recipients) > 5000: raise CheckoutError('Choose a smaller audience. Maximum 5,000 recipients.')
        parts = []
        if image:
            parts.append(dict(photo=service.config['public_url'] + '/api/notification-images/' + image))
        parts += [dict(text=chunk) for chunk in split_text(text.strip() + FOOTER)]
        draft = dict(id=secrets.token_hex(16), body=text.strip(), audience=audience,
                     recipients=recipients, expires=now() + 600, parts=parts, imageId=image)
        store.metadata(key(), store.seal(draft))
        return jsonify(previewId=draft['id'], audience=audience, recipients=len(recipients),
                       partsPerRecipient=len(parts), expiresAt=draft['expires'],
                       body=draft['body'], imageId=image)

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
        if not draft['recipients']: raise CheckoutError('There are no opted-in recipients in this audience.')
        # The queue deduplicates confirmation retries by the preview/campaign id.
        cid = notifications.queue_campaign(request.admin_actor, draft)
        return jsonify(campaignId=cid, items=public_campaigns())

    @routes.post('/notifications/<cid>/cancel')
    def cancel_notification(cid):
        require_ready()
        if not re.fullmatch(r'[a-f0-9]{16,32}', cid): raise CheckoutError('Invalid announcement.')
        notifications.cancel(request.admin_actor, cid)
        return jsonify(items=public_campaigns())
