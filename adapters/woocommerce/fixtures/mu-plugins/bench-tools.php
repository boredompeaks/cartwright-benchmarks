<?php
/**
 * Plugin Name: Commerce Bench Tools
 * Description: Outbound-effect suppression and benchmark-safe defaults. Payment runs through the bench-payment plugin. Synthetic data only.
 * Version: 2.0.0
 * Author: commerce-bench
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/*
 * No real email. Returning a non-null value from pre_wp_mail short-circuits
 * wp_mail() before any transport is touched.
 */
add_filter( 'pre_wp_mail', '__return_true', 1 );

/*
 * No real carrier, payment-provider, update or webhook traffic. Local
 * service names stay reachable for health checks and tooling.
 */
/*
 * WooCommerce's REST API basic authentication only runs when is_ssl() is
 * true. The benchmark edge is plain HTTP on loopback and the adapter documents
 * REST v3 over HTTP for WP_ENVIRONMENT_TYPE=local, so present exactly those
 * Basic-auth REST requests as HTTPS. Everything else (login cookies, Store
 * API, redirects) keeps the real scheme.
 */
if ( ! empty( $_SERVER['PHP_AUTH_USER'] )
	&& isset( $_SERVER['REQUEST_URI'] )
	&& false !== strpos( $_SERVER['REQUEST_URI'], '/wp-json/' ) ) {
	$_SERVER['HTTPS'] = 'on';
}

add_filter(
	'pre_http_request',
	static function ( $pre, $args, $url ) {
		$host    = wp_parse_url( $url, PHP_URL_HOST );
		$allowed = array( '127.0.0.1', 'localhost', 'db', 'redis', 'web', 'host.docker.internal' );
		// CI seeding installs pinned plugins from WordPress.org. Keep the
		// block strict everywhere else (the default is off).
		if ( '1' === getenv( 'BENCH_ALLOW_WP_ORG' ) ) {
			$allowed = array_merge(
				$allowed,
				array( 'wordpress.org', 'www.wordpress.org', 'api.wordpress.org', 'downloads.wordpress.org', 'plugins.svn.wordpress.org' )
			);
		}
		if ( $host && in_array( $host, $allowed, true ) ) {
			return $pre;
		}
		return new WP_Error( 'bench_http_blocked', 'Outbound HTTP is disabled by commerce-bench.' );
	},
	1,
	3
);

/*
 * Payment: the benchmark-only mock-gateway bridge lives outside the SUT tree in
 * adapters/woocommerce/payment and is mounted as the `bench-payment` plugin.
 * No in-process fake capture exists here: a capture is only recorded after the
 * shared gateway confirms it.
 */

/* Keep the admin lean: no marketing suggestions during a benchmark run. */
add_filter(
	'woocommerce_admin_features',
	static function ( $features ) {
		return array_values(
			array_filter(
				$features,
				static function ( $feature ) {
					return 'marketing' !== $feature;
				}
			)
		);
	}
);

/* Deterministic, quiet environment. */
add_filter( 'woocommerce_allow_tracking', '__return_false' );
add_filter( 'pre_option_woocommerce_coming_soon', static fn() => 'no' );
