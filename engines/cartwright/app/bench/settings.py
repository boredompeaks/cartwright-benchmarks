"""Cartwright's own settings, plus the bench app (payment adapter for the mock gateway, its webhook bridge, the seed).
Everything else is configured through Cartwright's documented environment variables in compose.yml."""
from config.settings import *  # noqa: F401,F403
from config.settings import INSTALLED_APPS

INSTALLED_APPS = [*INSTALLED_APPS, "bench"]
ROOT_URLCONF = "bench.urls"

# The benchmark has no error-tracking project: Cartwright's documented way for a host to go without one
# (ops/checks.py, docs/deploy-runbook.md). Admin alerts still go to ALERT_RECIPIENTS, through the dummy mail backend.
SILENCED_SYSTEM_CHECKS = [*globals().get("SILENCED_SYSTEM_CHECKS", []), "ops.E001"]
