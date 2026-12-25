<?php
/**
 * WooCommerce 11.4 seed: the canonical dataset through WooCommerce's own CRUD classes and functions (the ones its admin
 * and REST API use). Run with wp-cli inside the web image:  DATASET=/bench-data/<file> wp eval-file /usr/src/bench/seed.php
 * Historical orders are written as completed with their stock marked as already reduced, so stock is not taken twice.
 * Prints one {"bench_seed": ...} line at the end.
 */
if ( ! defined( 'ABSPATH' ) ) exit( 1 );
$ds  = json_decode( file_get_contents( getenv( 'DATASET' ) ), true );
$t0  = microtime( true );
$log = function ( $m ) use ( $t0 ) { fwrite( STDERR, sprintf( "[seed %ds] %s\n", microtime( true ) - $t0, $m ) ); };
$rup = function ( $minor ) { return number_format( $minor / 100, 2, '.', '' ); };
$TAX = (float) $ds['meta']['tax_rate_pct'];
$st  = function ( $code ) { return 'TG' === $code ? 'TS' : $code; };   // WooCommerce's code for Telangana is TS
wp_defer_term_counting( true );
add_filter( 'woocommerce_email_enabled', '__return_false' );   // no mail from seeding

// store settings: INR, prices exclude tax, taxes on, stock managed, guest checkout, HPOS (the default for a new store)
foreach ( array(
	'woocommerce_currency' => $ds['meta']['currency'], 'woocommerce_default_country' => 'IN:MH', 'woocommerce_calc_taxes' => 'yes',
	'woocommerce_prices_include_tax' => 'no', 'woocommerce_tax_based_on' => 'shipping', 'woocommerce_manage_stock' => 'yes',
	'woocommerce_enable_guest_checkout' => 'yes', 'woocommerce_enable_coupons' => 'yes', 'woocommerce_price_num_decimals' => '2',
	'woocommerce_custom_orders_table_enabled' => 'yes', 'woocommerce_custom_orders_table_data_sync_enabled' => 'no',
	'woocommerce_store_address' => '1 MG Road', 'woocommerce_store_city' => 'Mumbai', 'woocommerce_store_postcode' => '400001',
	'woocommerce_allowed_countries' => 'specific', 'woocommerce_specific_allowed_countries' => array( 'IN' ),
	'woocommerce_ship_to_countries' => 'specific', 'woocommerce_specific_ship_to_countries' => array( 'IN' ),
) as $k => $v ) update_option( $k, $v );

// GST on the standard class (shipping not taxed, as in the dataset); shipping zone India, flat rate
$rate_id = WC_Tax::_insert_tax_rate( array( 'tax_rate_country' => 'IN', 'tax_rate_state' => '', 'tax_rate' => number_format( $TAX, 4, '.', '' ),
	'tax_rate_name' => 'GST', 'tax_rate_priority' => 1, 'tax_rate_compound' => 0, 'tax_rate_shipping' => 0, 'tax_rate_order' => 0, 'tax_rate_class' => '' ) );
$zone = new WC_Shipping_Zone();
$zone->set_zone_name( 'India' ); $zone->add_location( 'IN', 'country' ); $zone->save();
$iid = $zone->add_shipping_method( 'flat_rate' );
update_option( "woocommerce_flat_rate_{$iid}_settings", array( 'title' => 'Standard', 'tax_status' => 'none', 'cost' => $rup( $ds['meta']['shipping_flat_minor'] ) ) );
$log( 'settings, tax, shipping' );

// size: a global attribute (pa_size), the variation axis; brand: WooCommerce's product_brand taxonomy
$attr_id = wc_create_attribute( array( 'name' => 'Size', 'slug' => 'size', 'type' => 'select', 'order_by' => 'menu_order', 'has_archives' => false ) );
register_taxonomy( 'pa_size', array( 'product' ), array( 'hierarchical' => false, 'show_ui' => false, 'query_var' => true, 'rewrite' => false ) );
$all = array_merge( $ds['products'], $ds['race_products'] );
$size_term = array();
foreach ( array_unique( array_merge( ...array_map( fn( $p ) => array_map( fn( $v ) => $v['option']['size'], $p['variants'] ), $all ) ) ) as $s ) {
	$t = wp_insert_term( $s, 'pa_size', array( 'slug' => strtolower( $s ) ) );
	$size_term[ $s ] = is_wp_error( $t ) ? $t->get_error_data() : $t['term_id'];
}
$brand = array();
foreach ( $ds['brands'] as $b ) { $t = wp_insert_term( $b['name'], 'product_brand', array( 'slug' => $b['slug'] ) ); $brand[ $b['id'] ] = $t['term_id']; }

// categories, parents first
$cat = array(); $pending = $ds['categories'];
while ( $pending ) {
	$next = array();
	foreach ( $pending as $c ) {
		if ( $c['parent'] && ! isset( $cat[ $c['parent'] ] ) ) { $next[] = $c; continue; }
		$t = wp_insert_term( $c['name'], 'product_cat', array( 'slug' => $c['slug'], 'parent' => $c['parent'] ? $cat[ $c['parent'] ] : 0 ) );
		$cat[ $c['id'] ] = $t['term_id'];
	}
	$pending = $next;
}
$log( 'attributes, brands, categories' );

// products: one variable product per dataset product, one variation per variant (its own sku, price and stock)
$var_id = array(); $name_of = array();
foreach ( $all as $p ) {
	$prod = new WC_Product_Variable();
	$prod->set_name( $p['name'] ); $prod->set_slug( $p['slug'] ); $prod->set_status( $p['active'] ? 'publish' : 'draft' );
	$prod->set_description( $p['description'] ); $prod->set_category_ids( array( $cat[ $p['category'] ] ) );
	$a = new WC_Product_Attribute();
	$a->set_id( $attr_id ); $a->set_name( 'pa_size' ); $a->set_visible( true ); $a->set_variation( true );
	$a->set_options( array_map( fn( $v ) => $size_term[ $v['option']['size'] ], $p['variants'] ) );
	$prod->set_attributes( array( $a ) );
	$pid = $prod->save();
	wp_set_object_terms( $pid, array( $brand[ $p['brand'] ] ), 'product_brand' );
	wp_set_object_terms( $pid, array_map( fn( $v ) => $size_term[ $v['option']['size'] ], $p['variants'] ), 'pa_size' );
	foreach ( $p['variants'] as $v ) {
		$var = new WC_Product_Variation();
		$var->set_parent_id( $pid ); $var->set_attributes( array( 'pa_size' => strtolower( $v['option']['size'] ) ) );
		$var->set_sku( $v['sku'] ); $var->set_regular_price( $rup( $v['price_minor'] ) ); $var->set_manage_stock( true );
		$var->set_stock_quantity( $v['stock'] ); $var->set_weight( number_format( $v['weight_g'] / 1000, 3, '.', '' ) ); $var->set_tax_class( '' );
		$var->set_status( 'publish' );
		$var_id[ $v['sku'] ] = $var->save(); $name_of[ $v['sku'] ] = $p['name'];
	}
	WC_Product_Variable::sync( $pid );
}
$log( 'products ' . count( $all ) . ', variations ' . count( $var_id ) );

// customers: a WordPress user with the customer role, billing and shipping address (one password hash each)
$cust = array();
foreach ( $ds['customers'] as $c ) {
	$cu = new WC_Customer();
	$cu->set_email( $c['email'] ); $cu->set_username( $c['email'] ); $cu->set_password( $c['password'] );
	$cu->set_first_name( $c['first_name'] ); $cu->set_last_name( $c['last_name'] ); $cu->set_role( 'customer' );
	foreach ( array( 'billing', 'shipping' ) as $k ) {
		$cu->{"set_{$k}_first_name"}( $c['first_name'] ); $cu->{"set_{$k}_last_name"}( $c['last_name'] );
		$cu->{"set_{$k}_address_1"}( $c['address']['line1'] ); $cu->{"set_{$k}_city"}( $c['address']['city'] );
		$cu->{"set_{$k}_state"}( $st( $c['address']['state'] ) ); $cu->{"set_{$k}_postcode"}( $c['address']['postal_code'] ); $cu->{"set_{$k}_country"}( 'IN' );
	}
	$cu->set_billing_email( $c['email'] ); $cu->set_billing_phone( $c['phone'] );
	$cust[ $c['id'] ] = array( 'id' => $cu->save(), 'c' => $c );
}
$log( 'customers ' . count( $cust ) );

foreach ( $ds['coupons'] as $c ) {
	$co = new WC_Coupon();
	$co->set_code( $c['code'] ); $co->set_discount_type( 'percent' === $c['type'] ? 'percent' : 'fixed_cart' );
	$co->set_amount( 'percent' === $c['type'] ? (string) $c['value'] : $rup( $c['value'] ) );
	if ( $c['usage_limit'] ) $co->set_usage_limit( $c['usage_limit'] );
	if ( $c['min_order_minor'] ) $co->set_minimum_amount( $rup( $c['min_order_minor'] ) );
	$co->set_date_expires( strtotime( $c['expires_at'] ) );
	$co->save();
}
$log( 'coupons ' . count( $ds['coupons'] ) );

// historical orders: completed and paid, amounts as the dataset has them. Their stock was taken when they were placed, so
// the import does not take it again (WooCommerce's own filter for that) and marks each order's stock as reduced.
add_filter( 'woocommerce_can_reduce_order_stock', '__return_false' );
foreach ( $ds['orders'] as $o ) {
	$cu = $cust[ $o['customer'] ]; $c = $cu['c'];
	$ord = new WC_Order();
	$ord->set_customer_id( $cu['id'] ); $ord->set_currency( $ds['meta']['currency'] ); $ord->set_prices_include_tax( false );
	$ord->set_date_created( strtotime( $o['created_at'] ) );
	foreach ( array( 'billing', 'shipping' ) as $k ) {
		$ord->{"set_{$k}_first_name"}( $c['first_name'] ); $ord->{"set_{$k}_last_name"}( $c['last_name'] ); $ord->{"set_{$k}_address_1"}( $c['address']['line1'] );
		$ord->{"set_{$k}_city"}( $c['address']['city'] ); $ord->{"set_{$k}_state"}( $st( $c['address']['state'] ) ); $ord->{"set_{$k}_postcode"}( $c['address']['postal_code'] );
		$ord->{"set_{$k}_country"}( 'IN' );
	}
	$ord->set_billing_email( $c['email'] ); $ord->set_billing_phone( $c['phone'] );
	foreach ( $o['lines'] as $l ) {
		$line = $l['qty'] * $l['unit_price_minor']; $tax = (int) round( $line * $TAX / 100 );
		$it = new WC_Order_Item_Product();
		$it->set_product_id( wp_get_post_parent_id( $var_id[ $l['sku'] ] ) ); $it->set_variation_id( $var_id[ $l['sku'] ] );
		$it->set_name( $name_of[ $l['sku'] ] ); $it->set_quantity( $l['qty'] ); $it->set_subtotal( $rup( $line ) ); $it->set_total( $rup( $line ) );
		$it->set_taxes( array( 'total' => array( $rate_id => $rup( $tax ) ), 'subtotal' => array( $rate_id => $rup( $tax ) ) ) );
		$ord->add_item( $it );
	}
	$sh = new WC_Order_Item_Shipping();
	$sh->set_method_title( 'Standard' ); $sh->set_method_id( 'flat_rate' ); $sh->set_instance_id( $iid ); $sh->set_total( $rup( $o['shipping_minor'] ) );
	$ord->add_item( $sh );
	$tx = new WC_Order_Item_Tax();
	$tx->set_rate( $rate_id ); $tx->set_tax_total( $rup( $o['tax_minor'] ) ); $tx->set_shipping_tax_total( 0 );
	$ord->add_item( $tx );
	$ord->set_shipping_total( $rup( $o['shipping_minor'] ) ); $ord->set_cart_tax( $rup( $o['tax_minor'] ) ); $ord->set_total( $rup( $o['total_minor'] ) );
	$ord->set_payment_method( 'bench_gateway' ); $ord->set_payment_method_title( 'Bench gateway' );
	$ord->set_transaction_id( 'hist-' . $o['id'] ); $ord->set_date_paid( strtotime( $o['created_at'] ) ); $ord->set_date_completed( strtotime( $o['created_at'] ) );
	$ord->set_status( 'completed' );
	$ord->save();
	$ord->get_data_store()->set_stock_reduced( $ord->get_id(), true );
}
remove_filter( 'woocommerce_can_reduce_order_stock', '__return_false' );
$log( 'orders ' . count( $ds['orders'] ) );
wp_defer_term_counting( false );

echo wp_json_encode( array( 'bench_seed' => array( 'shipping_rate' => "flat_rate:$iid", 'tax_rate_id' => $rate_id, 'variations' => count( $var_id ),
	'customers' => count( $cust ), 'seconds' => (int) ( microtime( true ) - $t0 ) ) ) ) . "\n";
