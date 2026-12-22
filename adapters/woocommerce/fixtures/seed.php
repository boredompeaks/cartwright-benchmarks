<?php
/**
 * Deterministic WooCommerce dataset seed for commerce-bench.
 *
 * Run inside the WP-CLI container:
 *   wp eval-file /bench/fixtures/seed.php
 *
 * Counts are overridable with BENCH_* environment variables so the same
 * script can generate a smoke dataset during adapter development. The
 * canonical run uses dataset.yaml counts (the defaults below).
 *
 * This script is idempotent: it exits early when the dataset marker for
 * this WooCommerce version is already present. To reseed, restore the
 * seed snapshot or start from a fresh volume.
 *
 * Synthetic data only: example.invalid emails, fake people, no payment or
 * carrier provider calls.
 */

if ( ! defined( 'ABSPATH' ) ) {
	fwrite( STDERR, "seed.php must run through wp eval-file\n" );
	exit( 1 );
}

function bench_log( $message ) {
	if ( class_exists( 'WP_CLI' ) ) {
		WP_CLI::log( $message );
	} else {
		fwrite( STDOUT, $message . "\n" );
	}
}

function bench_env_int( $name, $default, $legacy = '' ) {
	$value = getenv( $name );
	if ( ( false === $value || '' === $value ) && '' !== $legacy ) {
		$value = getenv( $legacy );
	}
	return false === $value || '' === $value ? (int) $default : (int) $value;
}

function bench_env( $name, $default = '', $legacy = '' ) {
	$value = getenv( $name );
	if ( ( false === $value || '' === $value ) && '' !== $legacy ) {
		$value = getenv( $legacy );
	}
	return false === $value || '' === $value ? $default : $value;
}

/**
 * Drop per-object caches so a long seed does not grow without bound.
 *
 * The WP-CLI container is capped at 384 MiB (compose.yml) and a canonical seed
 * creates 10k variations, 5k customers and 50k orders. WooCommerce caches every
 * order/product/user object it touches, so without this the process is
 * OOM-killed (exit 137) part-way through the historical-order loop.
 */
function bench_release_memory() {
	global $wp_object_cache;
	if ( function_exists( 'wp_cache_flush_runtime' ) && is_object( $wp_object_cache ) && method_exists( $wp_object_cache, 'flush_runtime' ) ) {
		wp_cache_flush_runtime();
	} else {
		wp_cache_flush();
	}
	if ( function_exists( 'gc_collect_cycles' ) ) {
		gc_collect_cycles();
	}
}

// The cli service only mounts mail.ini, so bench.ini's 256M does not apply.
// Raise a lower PHP CLI default; the cgroup limit stays the outer guard.
$bench_memory_limit = ini_get( 'memory_limit' );
if ( '-1' !== $bench_memory_limit
	&& function_exists( 'wp_convert_hr_to_bytes' )
	&& wp_convert_hr_to_bytes( $bench_memory_limit ) < 256 * 1024 * 1024 ) {
	ini_set( 'memory_limit', '256M' );
}

// Canonical dataset.yaml names win; the older adapter-local names stay as
// aliases so existing snapshots/scripts keep working. One seed env name is
// shared by every adapter: BENCH_SEED (canonical seed 42).
$seed        = bench_env_int( 'BENCH_SEED', 42, 'BENCH_DATASET_SEED' );
$seed        = bench_env_int( 'BENCH_SEED', $seed, 'BENCH_RANDOM_SEED' );
$counts      = array(
	'categories' => bench_env_int( 'BENCH_CATEGORY_COUNT', 50, 'BENCH_CATEGORIES' ),
	'products'   => bench_env_int( 'BENCH_PRODUCT_COUNT', 2000, 'BENCH_PRODUCTS' ),
	'variants'   => bench_env_int( 'BENCH_VARIANTS_PER_PRODUCT', 5 ),
	'hot'        => bench_env_int( 'BENCH_HOT_PRODUCT_COUNT', 200, 'BENCH_HOT_PRODUCTS' ),
	'customers'  => bench_env_int( 'BENCH_CUSTOMER_COUNT', 5000, 'BENCH_CUSTOMERS' ),
	'addresses'  => bench_env_int( 'BENCH_ADDRESSES_PER_CUSTOMER', 2 ),
	'orders'     => bench_env_int( 'BENCH_HISTORICAL_ORDER_COUNT', 50000, 'BENCH_HISTORICAL_ORDERS' ),
	'cold_stock' => bench_env_int( 'BENCH_COLD_STOCK', 1000000 ),
	'hot_stock'  => bench_env_int( 'BENCH_HOT_STOCK', 100000 ),
	'staff'      => bench_env_int( 'BENCH_STAFF_POOL_SIZE', 64 ),
);
foreach ( array( 'categories', 'products', 'variants', 'customers', 'orders' ) as $required ) {
	if ( $counts[ $required ] < 1 ) {
		fwrite( STDERR, "BENCH_* count '{$required}' must be a positive integer\n" );
		exit( 1 );
	}
}
$marker      = 'bench_dataset_v2_wc_' . WC()->version;
$customer_pw = bench_env( 'BENCH_CUSTOMER_PASSWORD' );
$email_domain = bench_env( 'BENCH_CUSTOMER_EMAIL_DOMAIN', 'example.invalid' );
$admin_email = bench_env( 'WOO_ADMIN_EMAIL', 'benchadmin@example.invalid' );

if ( get_option( 'bench_dataset_marker' ) === $marker ) {
	bench_log( "Dataset marker {$marker} already present; nothing to do." );
	return;
}

if ( '' === $customer_pw ) {
	fwrite( STDERR, "BENCH_CUSTOMER_PASSWORD is required\n" );
	exit( 1 );
}

mt_srand( $seed );
wp_defer_term_counting( true );
wp_defer_comment_counting( true );

bench_log( "Seeding WooCommerce {$marker} with seed {$seed}" );

/* ------------------------------------------------------------------ */
/* Attributes and terms                                                */
/* ------------------------------------------------------------------ */

/**
 * Ensure a global product attribute plus its terms exist and are
 * registered in this request (wc_create_attribute only registers on the
 * next request otherwise).
 */
function bench_ensure_attribute( $slug, $label, array $terms ) {
	$taxonomy = 'pa_' . $slug;
	$attribute_id = wc_attribute_taxonomy_id_by_name( $slug );
	if ( ! $attribute_id ) {
		$attribute_id = wc_create_attribute(
			array(
				'name'         => $label,
				'slug'         => $slug,
				'type'         => 'select',
				'order_by'     => 'menu_order',
				'has_archives' => false,
			)
		);
		if ( is_wp_error( $attribute_id ) ) {
			$attribute_id = 0;
		}
		delete_transient( 'wc_attribute_taxonomies' );
	}
	if ( ! taxonomy_exists( $taxonomy ) ) {
		register_taxonomy(
			$taxonomy,
			array( 'product', 'product_variation' ),
			array(
				'hierarchical' => false,
				'show_ui'      => false,
				'query_var'    => false,
				'rewrite'      => false,
				'public'       => false,
			)
		);
	}
	$term_ids  = array();
	$term_slugs = array();
	foreach ( $terms as $term ) {
		$existing = get_term_by( 'name', $term, $taxonomy );
		if ( ! $existing ) {
			$created  = wp_insert_term( $term, $taxonomy );
			$existing = is_wp_error( $created ) ? null : get_term( (int) $created['term_id'], $taxonomy );
		}
		$term_ids[ $term ]   = $existing ? (int) $existing->term_id : 0;
		$term_slugs[ $term ] = $existing ? $existing->slug : sanitize_title( $term );
	}
	return array(
		'name'       => $taxonomy,
		'label'      => $label,
		'term_ids'   => $term_ids,
		'term_slugs' => $term_slugs,
	);
}

$size_labels  = array( 'S', 'M', 'L', 'XL', 'XXL' );
$color_labels = array( 'Black', 'White' );
for ( $v = count( $size_labels ); $v < $counts['variants']; $v++ ) {
	$size_labels[] = 'V' . ( $v + 1 );
}
$size_attr  = bench_ensure_attribute( 'size', 'Size', $size_labels );
$color_attr = bench_ensure_attribute( 'color', 'Color', $color_labels );

/* ------------------------------------------------------------------ */
/* Categories: BENCH_CATEGORY_COUNT terms in a 3-level tree            */
/* ------------------------------------------------------------------ */

/**
 * Idempotent term creation: a reseed on an existing volume reuses the term
 * instead of failing on term_exists.
 */
function bench_ensure_term( $name, $taxonomy, $parent = 0 ) {
	$existing = term_exists( $name, $taxonomy );
	if ( $existing ) {
		return (int) ( is_array( $existing ) ? $existing['term_id'] : $existing );
	}
	$created = wp_insert_term( $name, $taxonomy, $parent ? array( 'parent' => $parent ) : array() );
	return is_wp_error( $created ) ? 0 : (int) $created['term_id'];
}

$category_ids   = array();
$category_total = max( 1, (int) $counts['categories'] );
$root_total     = min( 2, $category_total );
$roots          = array();
for ( $i = 1; $i <= $root_total; $i++ ) {
	$term_id          = bench_ensure_term( sprintf( 'Bench Root %02d', $i ), 'product_cat' );
	$roots[]          = $term_id;
	$category_ids[]   = $term_id;
}
$group_total = min( 8, max( 0, $category_total - $root_total ) );
$groups      = array();
for ( $i = 1; $i <= $group_total; $i++ ) {
	$term_id        = bench_ensure_term( sprintf( 'Bench Group %02d', $i ), 'product_cat', $roots[ ( $i - 1 ) % count( $roots ) ] );
	$groups[]       = $term_id;
	$category_ids[] = $term_id;
}
$leaf_total = max( 0, $category_total - $root_total - $group_total );
$leaf_ids   = array();
for ( $i = 1; $i <= $leaf_total; $i++ ) {
	$parent         = $groups ? $groups[ ( $i - 1 ) % count( $groups ) ] : $roots[ ( $i - 1 ) % count( $roots ) ];
	$term_id        = bench_ensure_term( sprintf( 'Bench Category %02d', $i ), 'product_cat', $parent );
	$category_ids[] = $term_id;
	$leaf_ids[]     = $term_id;
}
$category_ids = array_values( array_filter( $category_ids ) );
$leaf_ids     = array_values( array_filter( $leaf_ids ) );
// Products are filed under the named leaf categories (Bench Category NN).
$product_category_ids = $leaf_ids ? $leaf_ids : $category_ids;
bench_log( 'Categories: ' . count( $category_ids ) );

/* ------------------------------------------------------------------ */
/* Shared product image                                                */
/* ------------------------------------------------------------------ */

// One canonical image shared with every platform (media/bench-product.png).
// The cli container mounts the canonical media directory read-only.
$media_file = getenv( 'BENCH_MEDIA_FILE' ) ?: '/bench/media/bench-product.png';
$png        = @file_get_contents( $media_file );
if ( false === $png ) {
	fwrite( STDERR, "Cannot read canonical media file: {$media_file}\n" );
	exit( 1 );
}
$canonical_hash = hash( 'sha256', $png );

$image_id     = (int) get_option( 'bench_image_id', 0 );
$current_file = $image_id ? get_attached_file( $image_id ) : '';
$image_stale  = ! $image_id || ! get_post( $image_id ) || ! $current_file || ! file_exists( $current_file )
	|| ! hash_equals( $canonical_hash, hash_file( 'sha256', $current_file ) );
if ( $image_stale ) {
	$upload = wp_upload_bits( 'bench-product.png', null, $png );
	if ( ! empty( $upload['error'] ) ) {
		fwrite( STDERR, 'Image upload failed: ' . $upload['error'] . "\n" );
		exit( 1 );
	}
	$image_id = wp_insert_attachment(
		array(
			'post_title'     => 'Bench product image',
			'post_mime_type' => 'image/png',
			'post_status'    => 'inherit',
		),
		$upload['file']
	);
	require_once ABSPATH . 'wp-admin/includes/image.php';
	wp_update_attachment_metadata( $image_id, wp_generate_attachment_metadata( $image_id, $upload['file'] ) );
	update_option( 'bench_image_id', $image_id );
}

/* ------------------------------------------------------------------ */
/* Products and variations                                             */
/* ------------------------------------------------------------------ */

$hot_product_ids = array();
$hot_variation_ids = array();
$all_variation_ids = array();
$product_count = $counts['products'];

// Baseline stock per variation, so the oversold invariant can compare
// captured units against the stock the snapshot started with (WooCommerce has
// no separate stock-movement ledger of its own).
global $wpdb;
$baseline_table = $wpdb->prefix . 'bench_stock_baseline';
$wpdb->query(
	"CREATE TABLE IF NOT EXISTS {$baseline_table} (
		variation_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
		product_id BIGINT UNSIGNED NOT NULL,
		initial_stock BIGINT NOT NULL,
		KEY product_id (product_id)
	) " . $wpdb->get_charset_collate()
);

// Mock-gateway event ledger: the bench_gateway payment plugin appends intent,
// confirm and webhook outcomes here; the webhook-recovery invariant reads it.
$gateway_events_table = $wpdb->prefix . 'bench_gateway_events';
$wpdb->query(
	"CREATE TABLE IF NOT EXISTS {$gateway_events_table} (
		id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
		event_id VARCHAR(191) NOT NULL,
		order_id BIGINT UNSIGNED NULL,
		intent_id VARCHAR(191) NULL,
		type VARCHAR(64) NOT NULL,
		status VARCHAR(32) NULL,
		amount_minor BIGINT NULL,
		created_at DATETIME NOT NULL,
		received_at DATETIME NOT NULL,
		signature_ok TINYINT(1) NOT NULL DEFAULT 0,
		UNIQUE KEY event_id (event_id),
		KEY order_type (order_id, type)
	) " . $wpdb->get_charset_collate()
);

for ( $i = 1; $i <= $product_count; $i++ ) {
	$is_hot = $i <= $counts['hot'];
	$sku    = sprintf( 'BENCH-%06d', $i );

	$product = new WC_Product_Variable();
	$product->set_name( sprintf( 'Bench Product %05d', $i ) );
	$product->set_sku( $sku );
	$product->set_status( 'publish' );
	$product->set_catalog_visibility( 'visible' );
	$product->set_short_description( sprintf( 'Synthetic benchmark product %05d.', $i ) );
	$product->set_category_ids( array( $product_category_ids[ ( $i - 1 ) % count( $product_category_ids ) ] ) );
	$product->set_image_id( $image_id );

	$size = new WC_Product_Attribute();
	$size->set_name( $size_attr['name'] );
	$size->set_options( array_values( $size_attr['term_ids'] ) );
	$size->set_visible( true );
	$size->set_variation( true );

	$color = new WC_Product_Attribute();
	$color->set_name( $color_attr['name'] );
	$color->set_options( array_values( $color_attr['term_ids'] ) );
	$color->set_visible( true );
	$color->set_variation( true );

	$product->set_attributes( array( $size, $color ) );
	$product->update_meta_data( '_bench_hot', $is_hot ? 'yes' : 'no' );
	$product_id = $product->save();

	if ( $is_hot ) {
		$hot_product_ids[] = $product_id;
	}

	for ( $v = 0; $v < $counts['variants']; $v++ ) {
		$variation = new WC_Product_Variation();
		$variation->set_parent_id( $product_id );
		$variation->set_attributes(
			array(
				$size_attr['name']  => $size_attr['term_slugs'][ $size_labels[ $v ] ],
				$color_attr['name'] => $color_attr['term_slugs'][ $color_labels[ $v % count( $color_labels ) ] ],
			)
		);
		// dataset.yaml variant_sku: slot 1 -> s, slot 2 -> l, then v3, v4, ...
		$slot = 0 === $v ? 's' : ( 1 === $v ? 'l' : 'v' . ( $v + 1 ) );
		$variation->set_sku( sprintf( 'bench-product-%05d-%s', $i, $slot ) );
		// dataset.yaml prices: slot 1 = 19.99, slot 2 = 24.99, base beyond.
		$variation->set_regular_price( 1 === $v ? '24.99' : '19.99' );
		$variation->set_manage_stock( true );
		$variation->set_stock_quantity( $is_hot ? $counts['hot_stock'] : $counts['cold_stock'] );
		$variation->set_stock_status( 'instock' );
		$variation->set_backorders( 'no' );
		$variation->update_meta_data( '_bench_hot', $is_hot ? 'yes' : 'no' );
		$variation_id = $variation->save();
		$wpdb->replace(
			$baseline_table,
			array(
				'variation_id'  => $variation_id,
				'product_id'    => $product_id,
				'initial_stock' => $is_hot ? $counts['hot_stock'] : $counts['cold_stock'],
			)
		);
		$all_variation_ids[] = $variation_id;
		if ( $is_hot ) {
			$hot_variation_ids[] = $variation_id;
		}
	}

	WC_Product_Variable::sync( $product_id );
	unset( $product, $variation );

	if ( 0 === $i % 500 ) {
		bench_log( "Products: {$i}/{$product_count}" );
		bench_release_memory();
	}
}

bench_log( 'Products and variations: ' . $product_count . ' / ' . count( $all_variation_ids ) );

/* ------------------------------------------------------------------ */
/* Customers and two addresses each                                    */
/* ------------------------------------------------------------------ */

$customer_ids = array();
$sample_addresses = array();
for ( $i = 1; $i <= $counts['customers']; $i++ ) {
	$login = sprintf( 'benchcust%05d', $i );
	$email = $login . '@' . $email_domain;
	$user  = get_user_by( 'login', $login );
	if ( $user ) {
		$customer_ids[] = (int) $user->ID;
	} else {
		$user_id = wp_insert_user(
			array(
				'user_login' => $login,
				'user_pass'  => $customer_pw,
				'user_email' => $email,
				'first_name' => 'Bench',
				'last_name'  => sprintf( 'Customer%05d', $i ),
				'role'       => 'customer',
			)
		);
		if ( is_wp_error( $user_id ) ) {
			continue;
		}
		$customer_ids[] = (int) $user_id;
	}
	$user_id = (int) $customer_ids[ count( $customer_ids ) - 1 ];
	// dataset.yaml address_rule: two slots per customer, Mumbai/Maharashtra/IN.
	// WooCommerce stores exactly two address books per user (billing = slot 1
	// Home, shipping = slot 2 Work), so both carry the canonical country shape.
	$billing = array(
		'first_name' => 'Bench',
		'last_name'  => sprintf( 'Customer%05d', $i ),
		'company'    => '',
		'address_1'  => sprintf( 'bench-customer-%05d Bench Street', $i ),
		'address_2'  => '',
		'city'       => 'Mumbai',
		'state'      => 'MH',
		'postcode'   => '400001',
		'country'    => 'IN',
		'email'      => $email,
		'phone'      => '9876543210',
	);
	$shipping = $billing;
	$shipping['address_2'] = 'Apt 3';
	foreach ( $billing as $field => $value ) {
		update_user_meta( $user_id, 'billing_' . $field, $value );
	}
	foreach ( $shipping as $field => $value ) {
		update_user_meta( $user_id, 'shipping_' . $field, $value );
	}
	if ( $i <= 100 ) {
		$sample_addresses[ 'customer-' . $user_id ] = array(
			'billing'  => $billing,
			'shipping' => $shipping,
		);
	}
	if ( 0 === $i % 1000 ) {
		bench_log( "Customers: {$i}/{$counts['customers']}" );
		bench_release_memory();
	}
}

/* ------------------------------------------------------------------ */
/* Staff identities (dataset.yaml staff_rule)                          */
/* ------------------------------------------------------------------ */

// WooCommerce has no TOTP second factor: the identity pool is real (one
// administrator per entry, shared fixture password) but the TOTP field is an
// explicit placeholder. pool n is assigned to admin-capable VU n.
$staff_pw = bench_env( 'BENCH_STAFF_PASSWORD', $customer_pw );
for ( $i = 1; $i <= $counts['staff']; $i++ ) {
	$login = sprintf( 'bench-staff-%04d', $i );
	if ( get_user_by( 'login', $login ) ) {
		continue;
	}
	$staff_id = wp_insert_user(
		array(
			'user_login' => $login,
			'user_pass'  => $staff_pw,
			'user_email' => $login . '@' . $email_domain,
			'first_name' => 'Bench',
			'last_name'  => sprintf( 'Staff%04d', $i ),
			'role'       => 'administrator',
		)
	);
	if ( is_wp_error( $staff_id ) ) {
		fwrite( STDERR, 'Staff identity ' . $login . ' failed: ' . $staff_id->get_error_message() . "\n" );
	}
}

/* ------------------------------------------------------------------ */
/* Shipping, tax                                                       */
/* ------------------------------------------------------------------ */

$zone = new WC_Shipping_Zone();
$zone->set_zone_name( 'Bench Zone' );
$zone->save();
$zone->add_location( 'IN', 'country' );
// dataset.yaml shipping_rule: bench-standard 49.00, bench-express 149.00,
// bench-economy 29.00 in the canonical currency.
$shipping_prices = array( 49, 149, 29 );
$shipping_instance_ids = array();
foreach ( $shipping_prices as $index => $cost ) {
	$instance_id = $zone->add_shipping_method( 'flat_rate' );
	if ( $instance_id ) {
		$shipping_instance_ids[] = $instance_id;
		update_option(
			'woocommerce_flat_rate_' . $instance_id . '_settings',
			array(
				'title'      => array( 49 => 'Bench Standard', 149 => 'Bench Express', 29 => 'Bench Economy' )[ $cost ] ?? ( 'Bench Flat ' . $cost ),
				'tax_status' => 'taxable',
				'cost'       => (string) $cost,
			)
		);
	}
}

$reduced_class = '';
if ( function_exists( 'wc_create_tax_class' ) ) {
	$created = wc_create_tax_class( 'Reduced rate' );
	if ( ! is_wp_error( $created ) ) {
		$reduced_class = $created;
	}
}
global $wpdb;
// dataset.yaml tax.classes: standard 0% (default) and reduced 10%. Prices are
// entered tax-inclusive, so the standard order total is item + shipping.
$wpdb->insert(
	$wpdb->prefix . 'woocommerce_tax_rates',
	array(
		'tax_rate_country'  => 'IN',
		'tax_rate_state'    => '',
		'tax_rate'          => '0.0000',
		'tax_rate_name'     => 'Bench Standard',
		'tax_rate_priority' => 1,
		'tax_rate_compound' => 0,
		'tax_rate_shipping' => 0,
		'tax_rate_order'    => 0,
		'tax_rate_class'    => '',
	)
);
$wpdb->insert(
	$wpdb->prefix . 'woocommerce_tax_rates',
	array(
		'tax_rate_country'  => 'IN',
		'tax_rate_state'    => '',
		'tax_rate'          => '10.0000',
		'tax_rate_name'     => 'Bench Reduced',
		'tax_rate_priority' => 1,
		'tax_rate_compound' => 0,
		'tax_rate_shipping' => 0,
		'tax_rate_order'    => 0,
		'tax_rate_class'    => $reduced_class,
	)
);

/* ------------------------------------------------------------------ */
/* Coupons: 100 active (10 single-use, 80 percent, 10 fixed) + 2 expired */
/* ------------------------------------------------------------------ */

// Canonical coupon groups. Codes are platform handles; the logical
// role/type/value is authoritative. Legacy aliases (BENCH-ONCE, BENCH-PCT10,
// BENCH-FIXED100) map to the first coupon of each group in the handle
// manifest; they are not separate coupons.
$coupon_specs = array();
for ( $i = 1; $i <= 10; $i++ ) {
	$coupon_specs[] = array( 'code' => sprintf( 'BENCH-ONCE-%02d', $i ), 'type' => 'percent', 'amount' => '10', 'usage_limit' => 1, 'group' => 'single_use' );
}
for ( $i = 1; $i <= 80; $i++ ) {
	$coupon_specs[] = array( 'code' => sprintf( 'BENCH-PCT10-%02d', $i ), 'type' => 'percent', 'amount' => '10', 'usage_limit' => 0, 'group' => 'percent' );
}
for ( $i = 1; $i <= 10; $i++ ) {
	$coupon_specs[] = array( 'code' => sprintf( 'BENCH-FIXED100-%02d', $i ), 'type' => 'fixed_cart', 'amount' => '100', 'usage_limit' => 0, 'group' => 'fixed' );
}
$coupon_specs[] = array( 'code' => 'BENCH-EXPIRED-1', 'type' => 'percent', 'amount' => '10', 'usage_limit' => 0, 'expired' => true, 'group' => 'expired' );
$coupon_specs[] = array( 'code' => 'BENCH-EXPIRED-2', 'type' => 'fixed_cart', 'amount' => '50', 'usage_limit' => 0, 'expired' => true, 'group' => 'expired' );

foreach ( $coupon_specs as $spec ) {
	$coupon = new WC_Coupon( $spec['code'] );
	$coupon->set_code( $spec['code'] );
	$coupon->set_discount_type( $spec['type'] );
	$coupon->set_amount( (float) $spec['amount'] );
	$coupon->set_usage_limit( (int) $spec['usage_limit'] );
	$coupon->set_individual_use( false );
	$coupon->set_free_shipping( false );
	if ( ! empty( $spec['expired'] ) ) {
		$coupon->set_date_expires( time() - ( 30 * DAY_IN_SECONDS ) );
	}
	$coupon->save();
}
$counts['coupons']        = count( $coupon_specs );
$counts['coupons_active'] = count( array_filter( $coupon_specs, static fn( $spec ) => empty( $spec['expired'] ) ) );
$counts['coupons_expired'] = count( array_filter( $coupon_specs, static fn( $spec ) => ! empty( $spec['expired'] ) ) );

/* ------------------------------------------------------------------ */
/* Historical orders                                                   */
/* ------------------------------------------------------------------ */

$order_ids = array();
for ( $i = 1; $i <= $counts['orders']; $i++ ) {
	$customer_id = $customer_ids[ ( $i - 1 ) % count( $customer_ids ) ];
	$order       = wc_create_order(
		array(
			'customer_id' => $customer_id,
			'created_via' => 'bench',
		)
	);
	if ( is_wp_error( $order ) ) {
		continue;
	}
	$order->set_customer_id( $customer_id );
	// dataset.yaml historical_order_rule: one item, quantity 1, standard
	// shipping 49.00, total 68.99 (19.99 + 49.00), captured prepaid payment.
	// product index = ((order-1) mod products)+1, first variant (slot 1).
	$variation_id = $all_variation_ids[ ( ( $i - 1 ) % $product_count ) * $counts['variants'] ];
	$variation    = wc_get_product( $variation_id );
	if ( $variation ) {
		$order->add_product( $variation, 1 );
	}
	$shipping_item = new WC_Order_Item_Shipping();
	$shipping_item->set_method_title( 'Bench Standard' );
	$shipping_item->set_method_id( 'flat_rate' );
	$shipping_item->set_total( 49.00 );
	$order->add_item( $shipping_item );
	$billing  = array();
	$shipping = array();
	foreach ( array( 'first_name', 'last_name', 'company', 'address_1', 'address_2', 'city', 'state', 'postcode', 'country', 'email', 'phone' ) as $field ) {
		$billing[ $field ]  = get_user_meta( $customer_id, 'billing_' . $field, true );
		$shipping[ $field ] = get_user_meta( $customer_id, 'shipping_' . $field, true );
	}
	$order->set_address( $billing, 'billing' );
	$order->set_address( $shipping, 'shipping' );
	$order->set_payment_method( 'bench_gateway' );
	$order->set_payment_method_title( 'Bench prepaid' );
	$order->set_transaction_id( sprintf( 'order_bench_hist_%08d', $i ) );
	$order->add_order_note( 'bench_status_event: payment captured (prepaid)' );
	$created = time() - ( 400 * DAY_IN_SECONDS ) + ( $i * 60 );
	$order->set_date_created( gmdate( 'Y-m-d H:i:s', $created ) );
	$order->set_date_paid( gmdate( 'Y-m-d H:i:s', $created + 60 ) );
	// Historical sales must not touch current stock. WooCommerce renamed the
	// order prop setter; support both spellings across pinned versions.
	if ( method_exists( $order, 'set_order_stock_reduced' ) ) {
		$order->set_order_stock_reduced( true );
	} elseif ( method_exists( $order, 'set_stock_reduced' ) ) {
		$order->set_stock_reduced( true );
	}
	$order->calculate_totals( false );
	$order->set_status( 'completed' );
	$order->save();
	$order_ids[] = $order->get_id();
	unset( $order, $variation, $shipping_item );
	if ( 0 === $i % 500 ) {
		bench_release_memory();
	}
	if ( 0 === $i % 1000 ) {
		bench_log( "Orders: {$i}/{$counts['orders']}" );
	}
}
bench_release_memory();

/* ------------------------------------------------------------------ */
/* Store settings                                                      */
/* ------------------------------------------------------------------ */

update_option( 'woocommerce_currency', 'INR' );
update_option( 'woocommerce_default_country', 'IN:MH' );
update_option( 'woocommerce_allowed_countries', 'specific' );
update_option( 'woocommerce_specific_allowed_countries', array( 'IN' ) );
update_option( 'woocommerce_ship_to_countries', '' );
update_option( 'woocommerce_calc_taxes', 'yes' );
update_option( 'woocommerce_prices_include_tax', 'yes' );
update_option( 'woocommerce_enable_coupons', 'yes' );
update_option( 'woocommerce_coupons_enabled', 'yes' );
// Cash-on-delivery is the second payment path the journeys need (no capture).
update_option(
	'woocommerce_cod_settings',
	array(
		'enabled'      => 'yes',
		'title'        => 'Cash on delivery',
		'description'  => 'Pay with cash on delivery.',
		'instructions' => 'Synthetic benchmark gateway: no money moves.',
	)
);
// Benchmark-only mock-gateway bridge (mounted from adapters/woocommerce/payment).
// It calls the shared local gateway for intent + confirm and never reports a
// failed confirm as captured.
update_option(
	'woocommerce_bench_gateway_settings',
	array(
		'enabled'     => 'yes',
		'title'       => 'Bench mock gateway',
		'description' => 'Local deterministic mock gateway (benchmark only).',
	)
);
update_option( 'woocommerce_cart_redirect_after_add', 'no' );
update_option( 'woocommerce_enable_ajax_add_to_cart', 'yes' );
update_option( 'woocommerce_price_num_decimals', 2 );
update_option( 'woocommerce_coming_soon', 'no' );
update_option( 'woocommerce_allow_tracking', 'no' );
update_option( 'woocommerce_onboarding_profile', array( 'skipped' => true ) );
update_option( 'woocommerce_task_list_hidden', 'yes' );
update_option( 'default_role', 'customer' );
update_option( 'blogdescription', 'commerce-bench WooCommerce stack' );

/* ------------------------------------------------------------------ */
/* Manifest for the runner                                             */
/* ------------------------------------------------------------------ */

$manifest_dir = wp_upload_dir()['basedir'] . '/bench';
if ( ! is_dir( $manifest_dir ) ) {
	wp_mkdir_p( $manifest_dir );
}
$first_address_key = array_key_first( $sample_addresses );
$first_address     = $first_address_key !== null ? $sample_addresses[ $first_address_key ] : null;
$handles           = array(
	// Canonical bench-product-00001 is WooCommerce's first product (1-based).
	'product'        => array( 'handle' => (string) ( $hot_product_ids[0] ?? '' ), 'id' => $hot_product_ids[0] ?? null, 'sku' => 'BENCH-000001' ),
	'hotProduct'     => array( 'handle' => (string) ( $hot_product_ids[0] ?? '' ), 'id' => $hot_product_ids[0] ?? null, 'sku' => 'BENCH-000001' ),
	'order'          => array( 'handle' => (string) ( $order_ids[0] ?? '' ), 'id' => $order_ids[0] ?? null ),
	'address'        => array( 'handle' => (string) ( $first_address_key ?? '' ), 'address' => $first_address ),
	'shippingMethod' => array( 'handle' => 'flat_rate', 'instanceIds' => $shipping_instance_ids ),
	'coupon'         => array( 'handle' => 'BENCH-ONCE-01', 'group' => 'single_use', 'aliases' => array( 'BENCH-ONCE' ) ),
	'couponPercent'  => array( 'handle' => 'BENCH-PCT10-01', 'group' => 'percent', 'aliases' => array( 'BENCH-PCT10' ) ),
	'couponFixed'    => array( 'handle' => 'BENCH-FIXED100-01', 'group' => 'fixed', 'aliases' => array( 'BENCH-FIXED100' ) ),
	// Legacy alias handles map to the first coupon of each group; no extra
	// coupon rows exist for them.
	'couponAliases'  => array(
		'BENCH-ONCE'      => 'BENCH-ONCE-01',
		'BENCH-PCT10'     => 'BENCH-PCT10-01',
		'BENCH-FIXED100'  => 'BENCH-FIXED100-01',
	),
);
$manifest = array(
	'platform'             => 'woocommerce',
	'version'              => 1,
	'handles'              => $handles,
	'woocommerce_version'  => WC()->version,
	'wordpress_version'    => get_bloginfo( 'version' ),
	'seed'                 => $seed,
	'counts'               => $counts,
	'sku_prefix'           => 'BENCH-',
	'hot_product_ids'      => $hot_product_ids,
	'hot_variation_ids'    => $hot_variation_ids,
	'customer_ids'         => $customer_ids,
	'historical_order_ids' => $order_ids,
	'coupon_codes'         => wp_list_pluck( $coupon_specs, 'code' ),
	'sample_addresses'     => $sample_addresses,
	'generated_at'         => gmdate( 'c' ),
);
file_put_contents(
	$manifest_dir . '/manifest.json',
	wp_json_encode( $manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES )
);

// seed.sh captures this marker and writes fixtures/handles.json (mode 0600).
echo 'BENCH_HANDLES=' . wp_json_encode( array( 'version' => 1, 'platform' => 'woocommerce', 'handles' => $handles ) ) . "\n";

update_option( 'bench_dataset_marker', $marker );
update_option( 'bench_manifest_path', $manifest_dir . '/manifest.json' );
// Persist the dataset identity in the database so snapshot.sh reports actual
// seeded state (never caller environment defaults).
$bench_profile = bench_env( 'BENCH_DATASET_PROFILE', 'canonical' );
$bench_spec    = array(
	'schema'           => 'commerce-bench/dataset/2',
	'seed'             => $seed,
	'profile'          => $bench_profile,
	'counts'           => $counts,
	'currency'         => 'INR',
	'prices'           => array( 'base' => 19.99, 'second_variant' => 24.99 ),
	'tax'              => array( 'standard' => 0, 'reduced' => 10 ),
);
update_option( 'bench_dataset_seed', $seed );
update_option( 'bench_dataset_profile', $bench_profile );
update_option( 'bench_dataset_spec', wp_json_encode( $bench_spec, JSON_UNESCAPED_SLASHES ) );
update_option( 'bench_dataset_spec_sha256', hash( 'sha256', wp_json_encode( $bench_spec, JSON_UNESCAPED_SLASHES ) ) );

wp_defer_term_counting( false );
wp_defer_comment_counting( false );
wp_cache_flush();
wc_delete_product_transients();

bench_log( 'Done. Manifest: ' . $manifest_dir . '/manifest.json' );
