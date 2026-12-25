<?php
/**
 * Plugin Name: Bench settings
 * Description: The one deployment setting the benchmark needs. In production TLS ends at the edge proxy and WordPress
 *              offers Application Passwords (Basic auth for its REST API) only over HTTPS; this stack runs plain HTTP
 *              behind the edge, so they are allowed here as they would be behind a TLS-terminating proxy.
 */
add_filter( 'wp_is_application_passwords_available', '__return_true' );
