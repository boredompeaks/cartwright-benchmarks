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

/**
 * Insert many rows with one multi-row statement per chunk.
 *
 * Fixture rows are trusted, but every string is still escaped through
 * esc_sql(). Integers/floats are emitted verbatim and null becomes SQL NULL.
 */
function bench_bulk_insert( $table, array $columns, array $rows, $chunk = 500 ) {
	global $wpdb;
	if ( empty( $rows ) ) {
		return true;
	}
	$column_sql = '`' . implode( '`,`', $columns ) . '`';
	foreach ( array_chunk( $rows, $chunk ) as $batch ) {
		$tuples = array();
		foreach ( $batch as $row ) {
			$values = array();
			foreach ( $columns as $column ) {
				$value = array_key_exists( $column, $row ) ? $row[ $column ] : null;
				if ( null === $value ) {
					$values[] = 'NULL';
				} elseif ( is_int( $value ) || is_float( $value ) ) {
					$values[] = (string) $value;
				} else {
					$values[] = "'" . esc_sql( (string) $value ) . "'";
				}
			}
			$tuples[] = '(' . implode( ',', $values ) . ')';
		}
		$sql = "INSERT INTO `{$table}` ({$column_sql}) VALUES " . implode( ',', $tuples );
		if ( false === $wpdb->query( $sql ) ) {
			fwrite( STDERR, "Bulk insert into {$table} failed: {$wpdb->last_error}\n" );
			return false;
		}
	}
	return true;
}

/** The address index WooCommerce stores is the address values in object order. */
function bench_address_index( array $address, array $keys ) {
	$parts = array();
	foreach ( $keys as $key ) {
		$parts[] = isset( $address[ $key ] ) ? (string) $address[ $key ] : '';
	}
	return implode( ' ', $parts );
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

/* ------------------------------------------------------------------ */
/* Store settings (before any product/order is written)                */
/* ------------------------------------------------------------------ */

// Currency, country and tax settings must exist before products and orders
// are created: WC_Order::save() snapshots the currency into each order row, so
// setting them afterwards produced USD orders in an INR dataset.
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
/* Seed-mode side effects                                             */
/* ------------------------------------------------------------------ */

// Seeding is neither a shopper nor an admin request. Order lifecycle hooks
// send email, queue Action Scheduler analytics imports and touch lookup
// tables for every one of the 50k historical orders. None of that is part of
// the dataset, and the analytics queue alone made the seed slower every hour
// it ran. Mail is already short-circuited by the bench-tools mu-plugin.
if ( function_exists( 'WC' ) && WC()->mailer() ) {
	foreach ( WC()->mailer()->get_emails() as $bench_email ) {
		$bench_email->enabled = 'no';
	}
}
foreach ( array(
	'woocommerce_new_order',
	'woocommerce_update_order',
	'woocommerce_order_status_changed',
	'woocommerce_order_status_pending_to_completed',
	'woocommerce_order_status_pending_to_processing',
	'woocommerce_order_status_pending_to_on-hold',
	'woocommerce_order_status_completed',
	'woocommerce_order_status_processing',
	'woocommerce_order_status_on-hold',
	'woocommerce_payment_complete',
	'woocommerce_order_fully_refunded',
	'woocommerce_order_partially_refunded',
	// Product save hooks are cache invalidation/webhooks only. The seed flushes
	// the caches once at the end, so per-save invalidation of 12k products and
	// variations is pure overhead.
	'woocommerce_new_product',
	'woocommerce_update_product',
	'woocommerce_new_product_variation',
	'woocommerce_update_product_variation',
	'save_post_product',
) as $bench_hook ) {
	remove_all_actions( $bench_hook );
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
$all_product_ids = array();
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
	$all_product_ids[] = $product_id;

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
if ( count( $all_product_ids ) !== $product_count || count( $all_variation_ids ) !== $product_count * $counts['variants'] ) {
	fwrite( STDERR, 'Product creation incomplete: ' . count( $all_product_ids ) . " products, " . count( $all_variation_ids ) . " variations\n" );
	exit( 1 );
}

/* ------------------------------------------------------------------ */
/* Customers and two addresses each                                    */
/* ------------------------------------------------------------------ */

$customer_ids      = array();
$customer_addresses = array();
$sample_addresses  = array();
// wp_insert_user() bcrypt-hashes the shared fixture password for every one of
// the 5k customers and fires registration hooks; the rows it writes are fixed.
// One hash plus direct wp_users/wp_usermeta inserts is the same dataset in
// seconds. BENCH_SEED_BULK_CUSTOMERS=0 keeps the CRUD path available.
$bench_bulk_customers = '0' !== getenv( 'BENCH_SEED_BULK_CUSTOMERS' );
$customer_password_hash = wp_hash_password( $customer_pw );
$customer_registered    = current_time( 'mysql' );
$customer_meta_keys     = array(
	$wpdb->prefix . 'capabilities',
	$wpdb->prefix . 'user_level',
	'nickname',
	'first_name',
	'last_name',
);
foreach ( array( 'billing', 'shipping' ) as $bench_address_type ) {
	foreach ( array( 'first_name', 'last_name', 'company', 'address_1', 'address_2', 'city', 'state', 'postcode', 'country', 'email', 'phone' ) as $bench_field ) {
		$customer_meta_keys[] = $bench_address_type . '_' . $bench_field;
	}
}
$customer_meta_rows = array();
for ( $i = 1; $i <= $counts['customers']; $i++ ) {
	$login = sprintf( 'benchcust%05d', $i );
	$email = $login . '@' . $email_domain;
	$user_id = (int) $wpdb->get_var( $wpdb->prepare( "SELECT ID FROM {$wpdb->users} WHERE user_login = %s", $login ) );
	if ( ! $user_id ) {
		if ( $bench_bulk_customers ) {
			$inserted = $wpdb->insert(
				$wpdb->users,
				array(
					'user_login'         => $login,
					'user_pass'          => $customer_password_hash,
					'user_nicename'      => sanitize_title( $login ),
					'user_email'         => $email,
					'user_url'           => '',
					'user_registered'    => $customer_registered,
					'user_activation_key' => '',
					'user_status'        => 0,
					'display_name'       => $login,
				),
				array( '%s', '%s', '%s', '%s', '%s', '%s', '%s', '%d', '%s' )
			);
			if ( ! $inserted ) {
				fwrite( STDERR, "Customer insert failed for {$login}: {$wpdb->last_error}\n" );
				continue;
			}
			$user_id = (int) $wpdb->insert_id;
		} else {
			$created = wp_insert_user(
				array(
					'user_login' => $login,
					'user_pass'  => $customer_pw,
					'user_email' => $email,
					'first_name' => 'Bench',
					'last_name'  => sprintf( 'Customer%05d', $i ),
					'role'       => 'customer',
				)
			);
			if ( is_wp_error( $created ) ) {
				continue;
			}
			$user_id = (int) $created;
		}
	}
	$customer_ids[] = $user_id;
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
	$customer_addresses[ $user_id ] = array(
		'billing'  => $billing,
		'shipping' => $shipping,
	);
	if ( $bench_bulk_customers ) {
		// Reseed on an existing volume: replace the keys we own instead of
		// accumulating duplicate meta rows.
		$wpdb->query(
			$wpdb->prepare(
				"DELETE FROM {$wpdb->usermeta} WHERE user_id = %d AND meta_key IN ('" . implode( "','", array_map( 'esc_sql', $customer_meta_keys ) ) . "')",
				$user_id
			)
		);
		$customer_meta_rows[] = array( 'user_id' => $user_id, 'meta_key' => $wpdb->prefix . 'capabilities', 'meta_value' => serialize( array( 'customer' => true ) ) );
		$customer_meta_rows[] = array( 'user_id' => $user_id, 'meta_key' => $wpdb->prefix . 'user_level', 'meta_value' => '0' );
		$customer_meta_rows[] = array( 'user_id' => $user_id, 'meta_key' => 'nickname', 'meta_value' => $login );
		$customer_meta_rows[] = array( 'user_id' => $user_id, 'meta_key' => 'first_name', 'meta_value' => 'Bench' );
		$customer_meta_rows[] = array( 'user_id' => $user_id, 'meta_key' => 'last_name', 'meta_value' => sprintf( 'Customer%05d', $i ) );
		foreach ( $billing as $field => $value ) {
			$customer_meta_rows[] = array( 'user_id' => $user_id, 'meta_key' => 'billing_' . $field, 'meta_value' => $value );
		}
		foreach ( $shipping as $field => $value ) {
			$customer_meta_rows[] = array( 'user_id' => $user_id, 'meta_key' => 'shipping_' . $field, 'meta_value' => $value );
		}
	} else {
		foreach ( $billing as $field => $value ) {
			update_user_meta( $user_id, 'billing_' . $field, $value );
		}
		foreach ( $shipping as $field => $value ) {
			update_user_meta( $user_id, 'shipping_' . $field, $value );
		}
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
if ( $bench_bulk_customers && $customer_meta_rows ) {
	if ( ! bench_bulk_insert( $wpdb->usermeta, array( 'user_id', 'meta_key', 'meta_value' ), $customer_meta_rows, 1000 ) ) {
		fwrite( STDERR, "Customer meta bulk insert failed\n" );
		exit( 1 );
	}
	$customer_meta_rows = array();
}
$seeded_customers = (int) $wpdb->get_var( "SELECT COUNT(DISTINCT user_id) FROM {$wpdb->usermeta} WHERE meta_key = '{$wpdb->prefix}capabilities' AND meta_value LIKE '%customer%'" );
if ( count( $customer_ids ) !== $counts['customers'] || $seeded_customers < $counts['customers'] ) {
	fwrite( STDERR, 'Customer creation incomplete: ' . count( $customer_ids ) . " ids, {$seeded_customers} customers with a customer role; expected {$counts['customers']}\n" );
	exit( 1 );
}
bench_log( "Customers with role: {$seeded_customers}" );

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

/**
 * One historical order through the WC CRUD API.
 *
 * Used for the prototype whose rows the bulk path clones, and as the fallback
 * when HPOS is unavailable. The historical shape is fixed: one product line,
 * standard shipping, prepaid capture, completed status, stock already reduced.
 */
function bench_create_historical_order( $i, $customer_id, array $billing, array $shipping, $variation_id ) {
	$order = wc_create_order(
		array(
			'customer_id' => $customer_id,
			'created_via' => 'bench',
		)
	);
	if ( is_wp_error( $order ) ) {
		return null;
	}
	$order->set_customer_id( $customer_id );
	$variation = wc_get_product( $variation_id );
	if ( $variation ) {
		$order->add_product( $variation, 1 );
	}
	$shipping_item = new WC_Order_Item_Shipping();
	$shipping_item->set_method_title( 'Bench Standard' );
	$shipping_item->set_method_id( 'flat_rate' );
	$shipping_item->set_total( 49.00 );
	$order->add_item( $shipping_item );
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
	// false suppresses the automatic status-transition note: the only note in
	// the fixture is the explicit capture event above.
	$order->set_status( 'completed', false );
	$order->save();
	return $order;
}

$order_ids         = array();
$bench_orders_started = microtime( true );
$bench_bulk_orders = '0' !== getenv( 'BENCH_SEED_BULK_ORDERS' );
$orders_table      = $wpdb->prefix . 'wc_orders';
if ( $bench_bulk_orders && $wpdb->get_var( $wpdb->prepare( 'SHOW TABLES LIKE %s', $orders_table ) ) !== $orders_table ) {
	bench_log( 'HPOS orders table not found; using the WC CRUD order path.' );
	$bench_bulk_orders = false;
}

// The prototype is a real WC order: it teaches the bulk path the exact row
// shape (columns, meta keys, item meta) of this pinned WooCommerce version.
$bench_prototype = null;
if ( $bench_bulk_orders && $customer_ids && $all_variation_ids ) {
	$bench_proto_customer = (int) $customer_ids[0];
	$bench_proto_address  = $customer_addresses[ $bench_proto_customer ] ?? array();
	$bench_prototype      = bench_create_historical_order(
		1,
		$bench_proto_customer,
		$bench_proto_address['billing'] ?? array(),
		$bench_proto_address['shipping'] ?? array(),
		(int) $all_variation_ids[0]
	);
	if ( ! $bench_prototype ) {
		bench_log( 'Prototype order could not be created; using the WC CRUD order path.' );
		$bench_bulk_orders = false;
	}
}

if ( $bench_bulk_orders && $bench_prototype ) {
	$proto_id            = (int) $bench_prototype->get_id();
	$order_ids[]         = $proto_id;
	$proto_billing_keys  = array_keys( $bench_prototype->get_address( 'billing' ) );
	$proto_shipping_keys = array_keys( $bench_prototype->get_address( 'shipping' ) );
	$proto_tables        = array(
		'orders'      => $orders_table,
		'operational' => $wpdb->prefix . 'wc_order_operational_data',
		'addresses'   => $wpdb->prefix . 'wc_order_addresses',
		'meta'        => $wpdb->prefix . 'wc_orders_meta',
		'items'       => $wpdb->prefix . 'woocommerce_order_items',
	);
	// HPOS keeps the order id in wc_orders.id; every satellite table links back
	// through order_id. Looking the prototype up by order_id in wc_orders fails
	// with "Unknown column 'order_id'".
	$proto_lookup_keys   = array(
		'orders'      => 'id',
		'operational' => 'order_id',
		'addresses'   => 'order_id',
		'meta'        => 'order_id',
		'items'       => 'order_id',
	);
	$proto = array();
	foreach ( $proto_tables as $bench_key => $bench_table ) {
		$bench_lookup_key    = $proto_lookup_keys[ $bench_key ];
		$proto[ $bench_key ] = $wpdb->get_results( $wpdb->prepare( "SELECT * FROM {$bench_table} WHERE {$bench_lookup_key} = %d", $proto_id ), ARRAY_A );
	}
	if ( ! empty( $proto['items'] ) ) {
		$bench_item_ids    = array_map( 'intval', wp_list_pluck( $proto['items'], 'order_item_id' ) );
		$proto['itemmeta'] = $wpdb->get_results( "SELECT * FROM {$wpdb->prefix}woocommerce_order_itemmeta WHERE order_item_id IN (" . implode( ',', $bench_item_ids ) . ')', ARRAY_A );
	} else {
		$proto['itemmeta'] = array();
	}
	$proto['post']              = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$wpdb->posts} WHERE ID = %d", $proto_id ), ARRAY_A );
	$proto['postmeta']          = $wpdb->get_results( $wpdb->prepare( "SELECT * FROM {$wpdb->postmeta} WHERE post_id = %d", $proto_id ), ARRAY_A );
	$proto['comments']          = $wpdb->get_results( $wpdb->prepare( "SELECT * FROM {$wpdb->comments} WHERE comment_post_ID = %d AND comment_type = 'order_note'", $proto_id ), ARRAY_A );
	$proto['term_relationships'] = $wpdb->get_results( $wpdb->prepare( "SELECT * FROM {$wpdb->term_relationships} WHERE object_id = %d", $proto_id ), ARRAY_A );

	if ( empty( $proto['orders'] ) || empty( $proto['operational'] ) || count( $proto['addresses'] ) < 2 || count( $proto['items'] ) < 2 || ! $proto['post'] ) {
		fwrite( STDERR, "Prototype order {$proto_id} is incomplete (HPOS rows missing)\n" );
		exit( 1 );
	}
	if ( ! empty( $proto['term_relationships'] ) ) {
		fwrite( STDERR, "Unexpected taxonomy rows on order placeholder {$proto_id}; refusing to clone\n" );
		exit( 1 );
	}
	// The cloned orders rebuild these two meta rows from the customer address.
	// If the prototype's stored index does not match our reconstruction, the
	// key order assumption is wrong and the clones would carry a bad index.
	$bench_proto_meta = array();
	foreach ( $proto['meta'] as $bench_meta ) {
		$bench_proto_meta[ $bench_meta['meta_key'] ] = $bench_meta['meta_value'];
	}
	foreach ( array( 'billing' => $proto_billing_keys, 'shipping' => $proto_shipping_keys ) as $bench_address_type => $bench_keys ) {
		$bench_meta_key = "_{$bench_address_type}_address_index";
		if ( isset( $bench_proto_meta[ $bench_meta_key ] )
			&& $bench_proto_meta[ $bench_meta_key ] !== bench_address_index( $bench_prototype->get_address( $bench_address_type ), $bench_keys ) ) {
			fwrite( STDERR, "Prototype {$bench_meta_key} does not match the address reconstruction; refusing to clone\n" );
			exit( 1 );
		}
	}

	$bench_proto_product_name = 'Bench Product 00001';
	$bench_proto_line_name    = '';
	foreach ( $proto['items'] as $bench_item ) {
		if ( 'line_item' === $bench_item['order_item_type'] ) {
			$bench_proto_line_name = $bench_item['order_item_name'];
		}
	}
	$bench_next_item_id = 1 + (int) $wpdb->get_var( "SELECT MAX(order_item_id) FROM {$wpdb->prefix}woocommerce_order_items" );

	$bench_columns = array(
		'orders'      => array_keys( $proto['orders'][0] ),
		'operational' => array_values( array_diff( array_keys( $proto['operational'][0] ), array( 'id' ) ) ),
		'addresses'   => array_values( array_diff( array_keys( $proto['addresses'][0] ), array( 'id' ) ) ),
		'meta'        => $proto['meta'] ? array_values( array_diff( array_keys( $proto['meta'][0] ), array( 'id' ) ) ) : array(),
		'items'       => array_keys( $proto['items'][0] ),
		'itemmeta'    => $proto['itemmeta'] ? array_values( array_diff( array_keys( $proto['itemmeta'][0] ), array( 'meta_id' ) ) ) : array(),
		'comments'    => $proto['comments'] ? array_values( array_diff( array_keys( $proto['comments'][0] ), array( 'comment_ID' ) ) ) : array(),
	);
	if ( $proto['postmeta'] ) {
		$bench_columns['postmeta'] = array_values( array_diff( array_keys( $proto['postmeta'][0] ), array( 'meta_id' ) ) );
	}

	$bench_batch_size = 250;
	$bench_total      = $counts['orders'];
	for ( $bench_start = 2; $bench_start <= $bench_total; $bench_start += $bench_batch_size ) {
		$bench_end = min( $bench_total, $bench_start + $bench_batch_size - 1 );
		$wpdb->query( 'START TRANSACTION' );
		$bench_batch = array(
			'orders'      => array(),
			'operational' => array(),
			'addresses'   => array(),
			'meta'        => array(),
			'items'       => array(),
			'itemmeta'    => array(),
			'comments'    => array(),
			'postmeta'    => array(),
		);
		for ( $i = $bench_start; $i <= $bench_end; $i++ ) {
			$customer_id = (int) $customer_ids[ ( $i - 1 ) % count( $customer_ids ) ];
			$addresses   = $customer_addresses[ $customer_id ] ?? array( 'billing' => array(), 'shipping' => array() );
			$billing     = $addresses['billing'];
			$shipping    = $addresses['shipping'];
			$product_index = ( ( $i - 1 ) % $product_count ) + 1;
			$variation_id  = (int) $all_variation_ids[ ( $product_index - 1 ) * $counts['variants'] ];
			$product_id    = (int) $all_product_ids[ $product_index - 1 ];
			$created       = time() - ( 400 * DAY_IN_SECONDS ) + ( $i * 60 );
			$created_sql   = gmdate( 'Y-m-d H:i:s', $created );
			$paid_sql      = gmdate( 'Y-m-d H:i:s', $created + 60 );

			// HPOS order ids are post ids from the placeholder post.
			$post_row                    = $proto['post'];
			unset( $post_row['ID'] );
			$post_row['post_date']        = $created_sql;
			$post_row['post_date_gmt']    = $created_sql;
			$post_row['post_modified']    = $created_sql;
			$post_row['post_modified_gmt'] = $created_sql;
			$post_row['post_name']       = sprintf( 'bench-order-%08d', $i );
			$post_row['guid']            = home_url( '/?post_type=shop_order_placehold&p=' . $i );
			// Comments are inserted directly below; wp_defer_comment_counting
			// would otherwise leave the placeholder count at zero.
			$post_row['comment_count']   = count( $proto['comments'] );
			if ( ! $wpdb->insert( $wpdb->posts, $post_row ) ) {
				fwrite( STDERR, "Order placeholder insert failed at {$i}: {$wpdb->last_error}\n" );
				exit( 1 );
			}
			$order_id    = (int) $wpdb->insert_id;
			$order_ids[] = $order_id;

			$row                    = $proto['orders'][0];
			$row['id']              = $order_id;
			$row['customer_id']     = $customer_id;
			$row['billing_email']   = $billing['email'] ?? '';
			$row['date_created_gmt'] = $created_sql;
			$row['date_updated_gmt'] = $created_sql;
			$row['transaction_id']  = sprintf( 'order_bench_hist_%08d', $i );
			$bench_batch['orders'][] = $row;

			$row                          = $proto['operational'][0];
			$row['order_id']              = $order_id;
			$row['order_key']             = 'wc_order_' . substr( hash( 'sha256', 'bench-order-' . $i ), 0, 22 );
			$row['date_paid_gmt']         = $paid_sql;
			$row['date_completed_gmt']    = gmdate( 'Y-m-d H:i:s', $created + 120 );
			$bench_batch['operational'][] = $row;

			foreach ( $proto['addresses'] as $row ) {
				unset( $row['id'] );
				$row['order_id'] = $order_id;
				$address         = 'shipping' === $row['address_type'] ? $shipping : $billing;
				foreach ( array( 'first_name', 'last_name', 'company', 'address_1', 'address_2', 'city', 'state', 'postcode', 'country', 'email', 'phone' ) as $field ) {
					if ( array_key_exists( $field, $row ) ) {
						$row[ $field ] = $address[ $field ] ?? '';
					}
				}
				$bench_batch['addresses'][] = $row;
			}

			foreach ( $proto['meta'] as $row ) {
				unset( $row['id'] );
				$row['order_id'] = $order_id;
				if ( '_billing_address_index' === $row['meta_key'] ) {
					$row['meta_value'] = bench_address_index( $billing, $proto_billing_keys );
				} elseif ( '_shipping_address_index' === $row['meta_key'] ) {
					$row['meta_value'] = bench_address_index( $shipping, $proto_shipping_keys );
				} elseif ( '_customer_user' === $row['meta_key'] ) {
					$row['meta_value'] = (string) $customer_id;
				}
				$bench_batch['meta'][] = $row;
			}

			$item_map = array();
			foreach ( $proto['items'] as $item_row ) {
				$old_item_id            = (int) $item_row['order_item_id'];
				$new_item_id            = $bench_next_item_id++;
				$item_map[ $old_item_id ] = $new_item_id;
				$row                    = $item_row;
				$row['order_item_id']   = $new_item_id;
				$row['order_id']        = $order_id;
				if ( 'line_item' === $row['order_item_type'] && '' !== $bench_proto_line_name ) {
					$row['order_item_name'] = str_replace( $bench_proto_product_name, sprintf( 'Bench Product %05d', $product_index ), $bench_proto_line_name );
				}
				$bench_batch['items'][] = $row;
			}
			foreach ( $proto['itemmeta'] as $row ) {
				$old_item_id = (int) $row['order_item_id'];
				if ( ! isset( $item_map[ $old_item_id ] ) ) {
					continue;
				}
				unset( $row['meta_id'] );
				$row['order_item_id'] = $item_map[ $old_item_id ];
				if ( '_product_id' === $row['meta_key'] ) {
					$row['meta_value'] = (string) $product_id;
				} elseif ( '_variation_id' === $row['meta_key'] ) {
					$row['meta_value'] = (string) $variation_id;
				}
				$bench_batch['itemmeta'][] = $row;
			}
			foreach ( $proto['comments'] as $row ) {
				unset( $row['comment_ID'] );
				$row['comment_post_ID']  = $order_id;
				$row['comment_date']     = $created_sql;
				$row['comment_date_gmt'] = $created_sql;
				$bench_batch['comments'][] = $row;
			}
			if ( $proto['postmeta'] ) {
				foreach ( $proto['postmeta'] as $row ) {
					unset( $row['meta_id'] );
					$row['post_id'] = $order_id;
					$bench_batch['postmeta'][] = $row;
				}
			}
		}

		$bench_specs = array(
			'orders'      => array( $orders_table, $bench_columns['orders'] ),
			'operational' => array( $proto_tables['operational'], $bench_columns['operational'] ),
			'addresses'   => array( $proto_tables['addresses'], $bench_columns['addresses'] ),
			'meta'        => array( $proto_tables['meta'], $bench_columns['meta'] ),
			'items'       => array( $proto_tables['items'], $bench_columns['items'] ),
			'itemmeta'    => array( $wpdb->prefix . 'woocommerce_order_itemmeta', $bench_columns['itemmeta'] ),
			'comments'    => array( $wpdb->comments, $bench_columns['comments'] ),
		);
		if ( $proto['postmeta'] ) {
			$bench_specs['postmeta'] = array( $wpdb->postmeta, $bench_columns['postmeta'] );
		}
		$bench_ok = true;
		foreach ( $bench_specs as $bench_key => $bench_spec ) {
			if ( ! $bench_batch[ $bench_key ] ) {
				continue;
			}
			if ( ! bench_bulk_insert( $bench_spec[0], $bench_spec[1], $bench_batch[ $bench_key ], 500 ) ) {
				$bench_ok = false;
				break;
			}
		}
		if ( ! $bench_ok ) {
			$wpdb->query( 'ROLLBACK' );
			exit( 1 );
		}
		$wpdb->query( 'COMMIT' );
		unset( $bench_batch );

		if ( 0 === $bench_end % 5000 || $bench_end === $bench_total ) {
			bench_log( sprintf( 'Orders: %d/%d (%.1fs)', $bench_end, $bench_total, microtime( true ) - $bench_orders_started ) );
			bench_release_memory();
		}
	}

	// Read a sample back through WooCommerce: a malformed clone must fail the
	// seed loudly instead of uploading an unusable snapshot.
	$bench_expected_items = count( $proto['items'] );
	foreach ( array_unique( array( 1, 2, 1234, 25000, $bench_total ) ) as $bench_index ) {
		if ( $bench_index < 1 || $bench_index > $bench_total ) {
			continue;
		}
		$bench_order = wc_get_order( $order_ids[ $bench_index - 1 ] );
		$bench_expected_customer  = (int) $customer_ids[ ( $bench_index - 1 ) % count( $customer_ids ) ];
		$bench_expected_product   = ( ( $bench_index - 1 ) % $product_count ) + 1;
		$bench_expected_variation = (int) $all_variation_ids[ ( $bench_expected_product - 1 ) * $counts['variants'] ];
		$bench_items              = $bench_order ? $bench_order->get_items() : array();
		$bench_item               = $bench_items ? reset( $bench_items ) : null;
		$bench_problem            = '';
		if ( ! $bench_order ) {
			$bench_problem = 'order not readable';
		} elseif ( 'completed' !== $bench_order->get_status() ) {
			$bench_problem = 'status ' . $bench_order->get_status();
		} elseif ( $bench_expected_customer !== $bench_order->get_customer_id() ) {
			$bench_problem = 'customer mismatch';
		} elseif ( isset( $customer_addresses[ $bench_expected_customer ]['billing']['email'] ) && $customer_addresses[ $bench_expected_customer ]['billing']['email'] !== $bench_order->get_billing_email() ) {
			$bench_problem = 'billing email mismatch';
		} elseif ( ! $bench_item || $bench_expected_variation !== $bench_item->get_variation_id() ) {
			$bench_problem = 'variation mismatch';
		} elseif ( $bench_expected_items !== count( $bench_items ) + count( $bench_order->get_items( 'shipping' ) ) ) {
			$bench_problem = 'item count mismatch';
		} elseif ( abs( 68.99 - (float) $bench_order->get_total() ) > 0.001 ) {
			$bench_problem = 'total ' . $bench_order->get_total();
		}
		if ( '' !== $bench_problem ) {
			fwrite( STDERR, "Bulk-seeded order {$bench_index} failed validation: {$bench_problem}\n" );
			exit( 1 );
		}
	}
	$bench_last_id = $order_ids[ count( $order_ids ) - 1 ];
	$bench_count   = (int) $wpdb->get_var( "SELECT COUNT(*) FROM {$orders_table} WHERE id BETWEEN {$proto_id} AND {$bench_last_id}" );
	$bench_item_count = (int) $wpdb->get_var( "SELECT COUNT(*) FROM {$wpdb->prefix}woocommerce_order_items WHERE order_id BETWEEN {$proto_id} AND {$bench_last_id}" );
	if ( $bench_count !== $bench_total || $bench_item_count !== $bench_total * $bench_expected_items ) {
		fwrite( STDERR, "Bulk order counts mismatch: orders {$bench_count}/{$bench_total}, items {$bench_item_count}/" . ( $bench_total * $bench_expected_items ) . "\n" );
		exit( 1 );
	}
	bench_log( sprintf( 'Orders: %d/%d bulk rows in %.1fs', $bench_total, $bench_total, microtime( true ) - $bench_orders_started ) );
	unset( $bench_prototype, $proto, $bench_batch );
} else {
	// Fallback: the per-order CRUD path. Correct but far too slow for the
	// canonical 50k orders; kept for stacks without HPOS.
	for ( $i = 1; $i <= $counts['orders']; $i++ ) {
		$customer_id = $customer_ids[ ( $i - 1 ) % count( $customer_ids ) ];
		$addresses   = $customer_addresses[ $customer_id ] ?? array( 'billing' => array(), 'shipping' => array() );
		$variation_id = $all_variation_ids[ ( ( $i - 1 ) % $product_count ) * $counts['variants'] ];
		$order = bench_create_historical_order( $i, $customer_id, $addresses['billing'], $addresses['shipping'], $variation_id );
		if ( ! $order ) {
			continue;
		}
		$order_ids[] = $order->get_id();
		unset( $order );
		if ( 0 === $i % 500 ) {
			bench_release_memory();
		}
		if ( 0 === $i % 1000 ) {
			bench_log( "Orders: {$i}/{$counts['orders']}" );
		}
	}
	bench_release_memory();
}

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
