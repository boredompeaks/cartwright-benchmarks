<?php
/**
 * Emit the per-VU identity pools for fixtures/handles.json.
 *
 * Run inside the WP-CLI container after the dataset exists (seed or snapshot
 * restore):
 *   wp eval-file /bench/fixtures/pools.php
 *
 * The pools are derived from the users already in the database, never created
 * here: restoring a snapshot must not add users. The harness assigns pool
 * entry n to VU n (1-based) and fails closed past the end.
 *
 *   customerPool  {username, email, id}  WordPress customer logins
 *   staffPool     {username, totpSecret} administrators
 *   productPool   {id, slug}             published products, bounded
 *
 * The pools are read from rows that already exist. Products are never created
 * here and media/uploads are never touched: a snapshot restore already has
 * them. productPool is capped at BENCH_PRODUCT_POOL_SIZE (default 1000) so the
 * per-session Zipf product selection is not degenerate, and entries are
 * deduplicated by id and slug.
 *
 * WooCommerce staff authentication is a WordPress cookie login with a
 * password and has no TOTP second factor. The generic manifest shape requires
 * totpSecret, so it carries an explicit placeholder the adapter ignores; the
 * real staff credential is WOO_ADMIN_USER/WOO_ADMIN_PASSWORD from the
 * environment.
 *
 * Output is one marker line (seed.sh/reset.sh capture it):
 *   BENCH_POOLS={"customerPool":[...],"staffPool":[...],"productPool":[...]}
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit( 1 );
}

function bench_pool_limit( $name, $default ) {
	$value = getenv( $name );
	return false === $value || '' === $value ? (int) $default : max( 0, (int) $value );
}

$customer_limit = bench_pool_limit( 'BENCH_CUSTOMER_POOL_SIZE', 512 );
$staff_limit    = bench_pool_limit( 'BENCH_STAFF_POOL_SIZE', 64 );
$product_limit  = bench_pool_limit( 'BENCH_PRODUCT_POOL_SIZE', 1000 );

$customer_pool = array();
if ( $customer_limit > 0 ) {
	foreach ( get_users(
		array(
			'role'    => 'customer',
			'orderby' => 'ID',
			'order'   => 'ASC',
			'number'  => $customer_limit,
		)
	) as $user ) {
		$customer_pool[] = array(
			'username' => $user->user_login,
			'email'    => $user->user_email,
			'id'       => (int) $user->ID,
		);
	}
}

$staff_pool = array();
if ( $staff_limit > 0 ) {
	// Prefer the canonical bench-staff-NNNN identities; fall back to whatever
	// administrators an older snapshot has. Never share one identity.
	$staff_users = get_users(
		array(
			'role'    => 'administrator',
			'orderby' => 'ID',
			'order'   => 'ASC',
			'number'  => $staff_limit,
		)
	);
	$canonical = array_values( array_filter( $staff_users, static function ( $user ) {
		return 0 === strpos( $user->user_login, 'bench-staff-' );
	} ) );
	if ( $canonical ) {
		$staff_users = array_slice( $canonical, 0, $staff_limit );
	}
	foreach ( $staff_users as $user ) {
		$staff_pool[] = array(
			'username'   => $user->user_login,
			'totpSecret' => 'no-totp:' . $user->user_login,
		);
	}
}

// Published products already in the snapshot, in stable ID order. Compact
// {id, slug} entries keep the whole manifest under the runner's 128 KiB cap.
$product_pool = array();
if ( $product_limit > 0 ) {
	$product_ids = get_posts(
		array(
			'post_type'        => 'product',
			'post_status'      => 'publish',
			'orderby'          => 'ID',
			'order'            => 'ASC',
			'numberposts'      => $product_limit,
			'fields'           => 'ids',
			'no_found_rows'    => true,
			'suppress_filters' => true,
		)
	);
	$seen_ids   = array();
	$seen_slugs = array();
	foreach ( $product_ids as $product_id ) {
		$product_id = (int) $product_id;
		$slug       = $product_id > 0 ? (string) get_post_field( 'post_name', $product_id ) : '';
		if ( $product_id <= 0 || '' === $slug ) {
			continue;
		}
		if ( isset( $seen_ids[ $product_id ] ) || isset( $seen_slugs[ $slug ] ) ) {
			continue;
		}
		$seen_ids[ $product_id ]   = true;
		$seen_slugs[ $slug ]       = true;
		$product_pool[]            = array(
			'id'   => $product_id,
			'slug' => $slug,
		);
	}
}

echo 'BENCH_POOLS=' . wp_json_encode(
	array(
		'customerPool' => $customer_pool,
		'staffPool'    => $staff_pool,
		'productPool'  => $product_pool,
	)
) . "\n";
