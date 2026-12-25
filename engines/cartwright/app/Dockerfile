# Cartwright's own backend image (built from the pinned commit by hooks.sh, its Dockerfile unchanged), plus the bench app:
# the payment adapter for the mock gateway, the webhook bridge and the seed command. Settings: bench.settings, which is
# Cartwright's config.settings with the bench app added.
ARG BASE=local/cartwright:66d1a46
FROM ${BASE}
COPY --chown=appuser:appuser bench /app/bench
ENV DJANGO_SETTINGS_MODULE=bench.settings
