# WordPress 7.2 (official image, Apache + mod_php 8.3, pinned by digest) with WooCommerce 11.4.1, Redis Object Cache 3.1.1
# (its bundled Predis client), the benchmark's payment gateway plugin and seed script, and wp-cli for seeding.
# The plugin zips come from wordpress.org (vendor/SOURCES pins their sha256; the build hook fetches and checks them).
FROM wordpress:cli-2.12.0-php8.3@sha256:fc50189ac8d3256891d0d964f8d80cf62189eb6262f53c7fd8bfc40debd71029 AS cli
FROM wordpress:7.2-php8.3-apache@sha256:572ef519ee464a6c39a3dbbfb2920c82b43298993bd58e085065bc475c47cb39
COPY --from=cli /usr/local/bin/wp /usr/local/bin/wp
COPY php/zz-bench.ini /usr/local/etc/php/conf.d/zz-bench.ini
COPY vendor/ /tmp/vendor/
RUN set -eu; cd /tmp/vendor; while read -r f h u; do case "$f" in ''|'#'*) continue;; esac; echo "$h  $f" | sha256sum -c -; \
      php -r '$z=new ZipArchive; $z->open($argv[1])===true or exit(1); $z->extractTo("/usr/src/wordpress/wp-content/plugins") or exit(1);' "$f"; done < SOURCES; \
    cp /usr/src/wordpress/wp-content/plugins/redis-cache/includes/object-cache.php /usr/src/wordpress/wp-content/object-cache.php; \
    rm -rf /tmp/vendor; \
    sed -i 's/^Listen 80$/Listen 3000/' /etc/apache2/ports.conf; sed -i 's/<VirtualHost \*:80>/<VirtualHost *:3000>/' /etc/apache2/sites-enabled/000-default.conf
COPY plugins/bench-gateway/ /usr/src/wordpress/wp-content/plugins/bench-gateway/
COPY mu-plugins/ /usr/src/wordpress/wp-content/mu-plugins/
COPY bench/ /usr/src/bench/
