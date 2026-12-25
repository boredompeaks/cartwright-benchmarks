<?php
/**
 * Plugin Name: Bench Gateway
 * Description: WooCommerce payment gateway for the benchmark's mock gateway (Stripe-shaped intents, signed webhooks).
 * Version: 1.0.0
 *
 * Built the way WooCommerce's own gateways are:
 *  - process_payment (classic checkout and the Store API's legacy bridge) creates the intent server-side from the order's
 *    own total (idempotency key = order id + total), stores its id on the order and leaves the order pending; the result
 *    carries intent_id, which the Store API returns in payment_result.payment_details.
 *  - POST /wp-json/bench/v1/payment-confirm (the shopper's return) and the webhook at ?wc-api=bench_gateway both read the
 *    intent at the gateway: it must have succeeded and carry this order's id, key, total and currency. Then
 *    payment_complete( intent id ) runs once: both paths hold a MySQL named lock on the order, and skip a paid order.
 *  - the webhook checks the HMAC signature (t=..,v1=hmac(secret, t.body), 300 s) on the raw body; a 5xx makes the
 *    gateway retry.
 */
defined( 'ABSPATH' ) || exit;

function bench_gw_url() { return getenv( 'GATEWAY_URL' ) ?: 'http://127.0.0.1:9099'; }
function bench_gw_secret() { return getenv( 'MOCK_WEBHOOK_SECRET' ) ?: 'bench-webhook-secret'; }
function bench_minor( $amount ) { return (int) round( (float) $amount * 100 ); }

/** One HTTP call to the gateway: [status, decoded json]. */
function bench_gw( $path, $method = 'GET', $body = null, $headers = array() ) {
	$r = wp_remote_request( bench_gw_url() . $path, array(
		'method'  => $method,
		'timeout' => 15,
		'headers' => array_merge( array( 'content-type' => 'application/json' ), $headers ),
		'body'    => null === $body ? null : wp_json_encode( $body ),
	) );
	if ( is_wp_error( $r ) ) return array( 599, null );
	return array( (int) wp_remote_retrieve_response_code( $r ), json_decode( wp_remote_retrieve_body( $r ), true ) );
}

/**
 * Pay an order from a gateway intent, once. Returns [http status, body].
 */
function bench_pay_from_intent( $order_id, $intent_id, $order_key = null ) {
	global $wpdb;
	$order = wc_get_order( $order_id );
	if ( ! $order || 'bench_gateway' !== $order->get_payment_method() ) return array( 404, array( 'error' => 'no such order' ) );
	if ( null !== $order_key && ! hash_equals( $order->get_order_key(), (string) $order_key ) ) return array( 403, array( 'error' => 'wrong order key' ) );
	list( $st, $it ) = bench_gw( '/v1/intents/' . rawurlencode( $intent_id ) );
	if ( $st >= 500 ) return array( 502, array( 'error' => "gateway $st" ) );
	if ( 200 !== $st || ! $it ) return array( 400, array( 'error' => "gateway $st" ) );
	$meta = isset( $it['metadata'] ) ? $it['metadata'] : array();
	if ( (string) ( $meta['order_id'] ?? '' ) !== (string) $order->get_id() || ( $meta['order_key'] ?? '' ) !== $order->get_order_key()
		|| (int) $it['amount_minor'] !== bench_minor( $order->get_total() ) || strtoupper( (string) $it['currency'] ) !== $order->get_currency() ) {
		return array( 400, array( 'error' => 'intent does not belong to this order or amount differs' ) );
	}
	if ( 'succeeded' !== $it['status'] ) return array( 409, array( 'error' => 'intent ' . $it['status'] ) );
	$lock = 'bench-pay-' . $order->get_id();
	if ( '1' !== (string) $wpdb->get_var( $wpdb->prepare( 'SELECT GET_LOCK(%s, 20)', $lock ) ) ) return array( 503, array( 'error' => 'busy' ) );
	try {
		// read again under the lock, from the database: wc_get_order can answer from the persistent object cache (Redis),
		// where another request's payment may not show yet, and the order would be paid twice
		$id = $order->get_id();
		$done = (int) $wpdb->get_var( $wpdb->prepare( "SELECT COUNT(*) FROM {$wpdb->prefix}wc_orders_meta WHERE order_id = %d AND meta_key = '_bench_capture'", $id ) );
		$status = (string) $wpdb->get_var( $wpdb->prepare( "SELECT status FROM {$wpdb->prefix}wc_orders WHERE id = %d", $id ) );
		if ( $done > 0 ) return array( 200, array( 'order_id' => $id, 'status' => preg_replace( '/^wc-/', '', $status ), 'already' => true ) );
		wc_get_container()->get( \Automattic\WooCommerce\Caches\OrderCache::class )->remove( $id );
		wp_cache_delete( $id, 'orders' );
		$order = wc_get_order( $id );
		if ( $order->is_paid() ) return array( 200, array( 'order_id' => $order->get_id(), 'status' => $order->get_status(), 'already' => true ) );
		if ( ! $order->needs_payment() ) return array( 409, array( 'error' => 'order status ' . $order->get_status() ) );
		$order->add_meta_data( '_bench_capture', $intent_id );   // one row per capture, so a double capture shows in the invariants
		$order->add_order_note( 'Payment captured by the bench gateway. Transaction ID: ' . $intent_id );
		$order->payment_complete( $intent_id );
		return array( 200, array( 'order_id' => $order->get_id(), 'status' => $order->get_status() ) );
	} finally {
		$wpdb->query( $wpdb->prepare( 'SELECT RELEASE_LOCK(%s)', $lock ) );
	}
}

add_action( 'plugins_loaded', function () {
	if ( ! class_exists( 'WC_Payment_Gateway' ) ) return;

	class WC_Gateway_Bench extends WC_Payment_Gateway {
		public function __construct() {
			$this->id                 = 'bench_gateway';
			$this->method_title       = 'Bench gateway';
			$this->method_description = 'Benchmark mock gateway';
			$this->title              = 'Bench gateway';
			$this->has_fields         = false;
			$this->supports           = array( 'products' );
			$this->enabled            = 'yes';
			add_action( 'woocommerce_api_bench_gateway', array( $this, 'webhook' ) );
		}

		public function process_payment( $order_id ) {
			$order  = wc_get_order( $order_id );
			$amount = bench_minor( $order->get_total() );
			list( $st, $it ) = bench_gw( '/v1/intents', 'POST', array(
				'amount_minor' => $amount, 'currency' => $order->get_currency(), 'reference' => (string) $order->get_order_number(),
				'webhook_url'  => ( getenv( 'BENCH_PUBLIC_URL' ) ?: 'http://127.0.0.1:3000' ) . '/?wc-api=bench_gateway',
				'metadata'     => array( 'order_id' => (string) $order->get_id(), 'order_key' => $order->get_order_key() ),
			), array( 'idempotency-key' => 'wc-' . $order->get_id() . '-' . $amount ) );
			if ( 200 !== $st || empty( $it['id'] ) ) {
				wc_add_notice( 'The payment gateway is not answering.', 'error' );
				return array( 'result' => 'failure' );
			}
			$order->update_meta_data( '_bench_intent', $it['id'] );
			$order->update_status( 'pending', 'Gateway intent ' . $it['id'] . ' created.' );
			return array( 'result' => 'success', 'redirect' => $order->get_checkout_order_received_url(), 'intent_id' => $it['id'] );
		}

		/** ?wc-api=bench_gateway: signed webhook from the gateway */
		public function webhook() {
			$raw = file_get_contents( 'php://input' );
			$sig = isset( $_SERVER['HTTP_X_MOCK_SIGNATURE'] ) ? (string) $_SERVER['HTTP_X_MOCK_SIGNATURE'] : '';
			if ( ! preg_match( '/^t=(\d+),v1=([0-9a-f]{64})$/', $sig, $m ) || abs( time() - (int) $m[1] ) > 300
				|| ! hash_equals( hash_hmac( 'sha256', $m[1] . '.' . $raw, bench_gw_secret() ), $m[2] ) ) {
				status_header( 400 ); wp_send_json( array( 'error' => 'bad signature' ), 400 );
			}
			$ev = json_decode( $raw, true );
			if ( ! is_array( $ev ) || 'payment_intent.succeeded' !== ( $ev['type'] ?? '' ) || empty( $ev['data']['metadata']['order_id'] ) ) {
				wp_send_json( array( 'ignored' => $ev['type'] ?? null ), 200 );
			}
			list( $st, $body ) = bench_pay_from_intent( (int) $ev['data']['metadata']['order_id'], (string) $ev['data']['intent_id'] );
			// a 5xx makes the gateway retry; a terminal answer (wrong order, already paid) is acknowledged
			wp_send_json( $body, $st >= 500 ? $st : 200 );
		}
	}

	add_filter( 'woocommerce_payment_gateways', function ( $g ) { $g[] = 'WC_Gateway_Bench'; return $g; } );
}, 11 );

// the shopper's return from the gateway: pays the order if the webhook has not yet
add_action( 'rest_api_init', function () {
	register_rest_route( 'bench/v1', '/payment-confirm', array(
		'methods'             => 'POST',
		'permission_callback' => '__return_true',   // the order key and the gateway's intent are the proof, as on a return page
		'callback'            => function ( WP_REST_Request $r ) {
			list( $st, $body ) = bench_pay_from_intent( (int) $r->get_param( 'order_id' ), (string) $r->get_param( 'intent_id' ), (string) $r->get_param( 'order_key' ) );
			return new WP_REST_Response( $body, $st );
		},
	) );
} );
