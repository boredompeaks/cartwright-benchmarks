from django.urls import path

from config.urls import urlpatterns as cartwright_urlpatterns

from bench.webhook import bench_webhook

# Cartwright's own routes, plus the endpoint the mock gateway delivers its webhooks to
urlpatterns = [path("api/v1/webhooks/bench/", bench_webhook), *cartwright_urlpatterns]
