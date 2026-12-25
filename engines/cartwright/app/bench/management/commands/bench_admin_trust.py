"""manage.py bench_admin_trust: trust the bench admin's TOTP device, as Cartwright does after one MFA login on it
(accounts.mfa_trust.grant_trust), and print the signed trust marker that device's browser would then hold. The k6
adapter sends it with the admin's login, so the admin signs in with password + trusted device and no code."""
from django.contrib.auth.models import User
from django.core import signing
from django.core.management.base import BaseCommand
from django.db import transaction

from accounts import mfa_trust
from accounts.models import TOTPDevice


class Command(BaseCommand):
    def handle(self, *args, **o):
        user = User.objects.get(username="bench-admin")
        with transaction.atomic():
            device = TOTPDevice.objects.select_for_update().get(user=user)
            mfa_trust.grant_trust(device)
        self.stdout.write(signing.dumps({"user": user.pk, "device": device.pk}, salt=mfa_trust.TRUST_SALT))
