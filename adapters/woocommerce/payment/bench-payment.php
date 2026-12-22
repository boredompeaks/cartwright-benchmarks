<?php
/**
 * Plugin Name: Commerce Bench Mock Gateway
 * Description: Benchmark-only WooCommerce gateway that calls the shared local mock gateway for intent + confirm. Never reports an unconfirmed payment as captured.
 * Version: 1.0.0
 * Author: commerce-bench
 *
 * The plugin is mounted read-only from adapters/woocommerce/payment into
 * wp-content/plugins/bench-payment. It is not a vendor plugin and must never
 * be shipped as part of a production stack.
 *
 * Flow (docs/GATEWAY-CONTRACT.md):
 *   POST /v1/intents                     -> intent id (stored on the order)
 *   POST /v1/intents/{id}/confirm        -> succeeded + payment_id, or a fault
 *
 * Only a confirmed `succeeded` result calls WC_Order::payment_complete(). A
 * fault leaves the order failed/uncaptured and records a `confirm_fault` row
 * in {prefix}bench_gateway_events (created by fixtures/seed.php), which the
 * webhook-recovery invariant reads.
 *
 * The webhook receiver verifies an HMAC-SHA256 hex signature over the raw
 * request body and records the event; it never captures on its own.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Append one row to the gateway event ledger. Missing table (plugin used
 * outside a seeded benchmark stack) is a no-op, never a fatal.
 */
function bench_mock_gateway_record( $type, $order, $status, $intent_id = '', $amount_minor = null, $event_id = '' ) {
	global $wpdb;
	$table = $wpdb->prefix . 'bench_gateway_events';
	if ( $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $table ) ) !== $table ) {
		return;
	}
	$order_id = $order ? (int) $order->get_id() : null;
	$now      = gmdate( 'Y-m-d H:i:s' );
	$wpdb->insert(
		$table,
		array(
			'event_id'     => '' !== $event_id ? $event_id : sprintf( '%s-%s-%s-%s', $type, (string) $order_id, $intent_id, bin2hex( random_bytes( 6 ) ) ),
			'order_id'     => $order_id,
			'intent_id'    => '' !== $intent_id ? $intent_id : null,
			'type'         => $type,
			'status'       => $status,
			'amount_minor' => $amount_minor,
			'created_at'   => $now,
			'received_at'  => $now,
			'signature_ok' => 0,
		)
	);
}

add_action( 'plugins_loaded', 'bench_mock_gateway_register_gateway', 20 );

function bench_mock_gateway_register_gateway() {
	if ( ! class_exists( 'WC_Payment_Gateway' ) ) {
		return;
	}

	if ( ! class_exists( 'WC_Gateway_Bench_Mock' ) ) {
		class WC_Gateway_Bench_Mock extends WC_Payment_Gateway {
			public function __construct() {
				$this->id                 = 'bench_gateway';
				$this->method_title       = 'Bench mock gateway';
				$this->method_description = 'Calls the shared local mock gateway. Benchmark only.';
				$this->has_fields         = false;
				$this->supports           = array( 'products' );
				$this->init_settings();
				$this->title   = $this->get_option( 'title', 'Bench mock gateway' );
				$this->enabled = $this->get_option( 'enabled', 'yes' );
				add_action( 'woocommerce_update_options_payment_gateways_' . $this->id, array( $this, 'process_admin_options' ) );
			}

			private function gateway_url() {
				$url = getenv( 'BENCH_GATEWAY_URL' );
				if ( false === $url || '' === $url ) {
					$url = defined( 'BENCH_GATEWAY_URL' ) ? BENCH_GATEWAY_URL : 'http://host.docker.internal:9099';
				}
				return rtrim( $url, '/' );
			}

			/**
			 * One HTTP attempt, bounded timeout, no hidden retry.
			 *
			 * @return array{http:int,error:?string,data:array}
			 */
			private function call( $method, $path, $body = null ) {
				$args = array(
					'method'  => $method,
					'timeout' => 15,
					'headers' => array(
						'accept'       => 'application/json',
						'content-type' => 'application/json',
					),
				);
				if ( null !== $body ) {
					$args['body'] = wp_json_encode( $body );
				}
				$response = wp_remote_request( $this->gateway_url() . $path, $args );
				if ( is_wp_error( $response ) ) {
					return array( 'http' => 0, 'error' => $response->get_error_message(), 'data' => array() );
				}
				$data = json_decode( wp_remote_retrieve_body( $response ), true );
				return array(
					'http'  => (int) wp_remote_retrieve_response_code( $response ),
					'error' => null,
					'data'  => is_array( $data ) ? $data : array(),
				);
			}

			/**
			 * Create the intent once, then confirm with a stable idempotency key.
			 * A retry can never create a second capture: the gateway returns the
			 * same result for the same key, and payment_complete() is guarded by
			 * is_paid().
			 */
			public function process_payment( $order_id ) {
				$order = wc_get_order( $order_id );
				if ( ! $order ) {
					return array( 'result' => 'failure' );
				}
				if ( $order->is_paid() ) {
					return array( 'result' => 'success', 'redirect' => $this->get_return_url( $order ) );
				}

				$order_ref = 'woo-' . $order->get_id();
				$amount    = (int) round( (float) $order->get_total() * 100 );
				$intent_id = (string) $order->get_meta( '_bench_gateway_intent_id' );

				if ( '' === $intent_id ) {
					$created   = $this->call(
						'POST',
						'/v1/intents',
						array(
							'amount_minor'    => $amount,
							'currency'        => $order->get_currency(),
							'order_ref'       => $order_ref,
							'idempotency_key' => $order_ref . '-create',
						)
					);
					$intent_id = isset( $created['data']['id'] ) ? (string) $created['data']['id'] : '';
					if ( '' === $intent_id ) {
						bench_mock_gateway_record( 'intent_fault', $order, 'http_' . $created['http'], '', $amount );
						$order->add_order_note( 'bench_gateway: intent creation failed (http ' . $created['http'] . ')' );
						return array( 'result' => 'failure' );
					}
					$order->update_meta_data( '_bench_gateway_intent_id', $intent_id );
					$order->save();
					bench_mock_gateway_record( 'intent_created', $order, 'requires_payment', $intent_id, $amount );
				}

				$confirmed  = $this->call(
					'POST',
					'/v1/intents/' . rawurlencode( $intent_id ) . '/confirm',
					array(
						'idempotency_key' => $order_ref . '-confirm',
						'payment_ref'     => $order_ref,
					)
				);
				$status     = isset( $confirmed['data']['status'] ) ? (string) $confirmed['data']['status'] : '';
				$payment_id = isset( $confirmed['data']['payment_id'] ) ? (string) $confirmed['data']['payment_id'] : '';

				if ( 'succeeded' === $status && '' !== $payment_id ) {
					$order->payment_complete( $payment_id );
					$order->add_order_note( 'bench_gateway: captured ' . $payment_id );
					bench_mock_gateway_record( 'confirm_succeeded', $order, $status, $intent_id, $amount );
					return array( 'result' => 'success', 'redirect' => $this->get_return_url( $order ) );
				}

				// A fault is never a capture: leave the order unpaid and record it.
				bench_mock_gateway_record( 'confirm_fault', $order, '' !== $status ? $status : 'http_' . $confirmed['http'], $intent_id, $amount );
				$order->update_status( 'failed', 'bench_gateway: not captured (' . ( '' !== $status ? $status : 'http ' . $confirmed['http'] ) . ')' );
				return array( 'result' => 'failure' );
			}
		}
	}

	add_filter(
		'woocommerce_payment_gateways',
		static function ( $gateways ) {
			$gateways[] = 'WC_Gateway_Bench_Mock';
			return $gateways;
		}
	);
}

add_action( 'rest_api_init', 'bench_mock_gateway_register_webhook' );

function bench_mock_gateway_register_webhook() {
	register_rest_route(
		'bench-gateway/v1',
		'/webhook',
		array(
			'methods'             => 'POST',
			'permission_callback' => '__return_true',
			'callback'            => 'bench_mock_gateway_webhook',
		)
	);
}

/**
 * Webhook receiver. Signature = hex HMAC-SHA256 of the raw body with
 * MOCK_WEBHOOK_SECRET (default matches docs/GATEWAY-CONTRACT.md). The event is
 * recorded; an order is completed at most once and only for a succeeded event.
 */
function bench_mock_gateway_webhook( WP_REST_Request $request ) {
	$raw       = $request->get_body();
	$secret    = getenv( 'MOCK_WEBHOOK_SECRET' );
	$secret    = false === $secret || '' === $secret ? 'mock-gateway-secret' : $secret;
	$signature = (string) ( $request->get_header( 'x-bench-signature' ) ?: $request->get_header( 'x-mock-signature' ) );
	if ( '' === $signature || ! hash_equals( hash_hmac( 'sha256', $raw, $secret ), strtolower( $signature ) ) ) {
		return new WP_Error( 'invalid_signature', 'invalid mock gateway signature', array( 'status' => 401 ) );
	}

	$event = json_decode( $raw, true );
	if ( ! is_array( $event ) ) {
		return new WP_Error( 'invalid_event', 'event body is not JSON', array( 'status' => 400 ) );
	}

	$order_id = isset( $event['order_id'] ) ? (int) $event['order_id'] : 0;
	if ( ! $order_id && isset( $event['order_ref'] ) && preg_match( '/^woo-(\d+)$/', (string) $event['order_ref'], $match ) ) {
		$order_id = (int) $match[1];
	}
	$order = $order_id ? wc_get_order( $order_id ) : null;

	$event_type  = isset( $event['type'] ) ? (string) $event['type'] : 'unknown';
	$status      = isset( $event['status'] ) ? (string) $event['status'] : '';
	$event_id    = isset( $event['event_id'] ) ? (string) $event['event_id'] : '';
	$payment_id  = isset( $event['payment_id'] ) ? (string) $event['payment_id'] : '';

	if ( $order && 'succeeded' === $status && '' !== $payment_id && ! $order->is_paid() ) {
		$order->payment_complete( $payment_id );
		$order->add_order_note( 'bench_gateway webhook: captured ' . $payment_id );
	}
	$record_type = 'succeeded' === $status ? 'webhook_succeeded' : 'webhook_' . $event_type;
	bench_mock_gateway_record( $record_type, $order, $status, isset( $event['intent_id'] ) ? (string) $event['intent_id'] : '', null, $event_id );

	return array( 'received' => true, 'event_id' => $event_id );
}
