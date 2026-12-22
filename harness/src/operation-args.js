/**
 * Workload-aware operation arguments.
 *
 * `session.argsForOperation()` owns the per-VU session/state contract. This
 * module layers the product pool, an optional per-session popularity index,
 * step params and the shared admin page size on top without changing that
 * contract:
 *
 *   - checkout_hot (product_pool: hot) addresses the hot product handle;
 *     the hot pool always wins over popularity;
 *   - catalog/productDetail/cartAdd/checkout carry the selected product;
 *   - a journey step's `params` object is merged into the operation's
 *     argument object (e.g. `payment_method: cod` for checkout);
 *   - admin reads use one logical resource and one page size everywhere.
 */

import { argsForOperation } from './session.js';
import { ADMIN_PAGE_SIZE } from './admin.js';
import { normalizePagination } from './pagination.js';

const PRODUCT_OPERATIONS = Object.freeze(['productDetail', 'cartAdd', 'checkout']);

/**
 * Pick the product handle that belongs to a workload product pool.
 *
 * `popularity` is a per-session index from popularity.js. It only affects the
 * cold pool: the hot pool is authoritative so flash/checkout_hot traffic still
 * contends on hot SKUs. `uniform` is the caller's deterministic draw.
 */
export function productIdForPool(state = {}, productPool = 'cold', { popularity = null, uniform = 0 } = {}) {
  const hot = String(productPool || 'cold').toLowerCase() === 'hot';
  const ids = hot ? state.hotProductIds : state.productIds;
  const fallback = state.productIds;
  const catalogue = Array.isArray(ids) && ids.length ? ids : fallback;
  if (!Array.isArray(catalogue) || catalogue.length === 0) return undefined;
  if (!hot && popularity && typeof popularity.pick === 'function') {
    const index = popularity.pick(uniform);
    if (Number.isInteger(index) && index >= 0 && index < catalogue.length) return catalogue[index];
  }
  return catalogue[0];
}

/**
 * Build adapter arguments with the selected product pool applied.
 *
 * `params` is a generic canonical-argument passthrough: keys are merged into
 * the operation's argument object after the session/handle fields, so an
 * explicit journey choice (payment_method, admin action, ...) wins.
 */
export function argsForOperationPool(operation, state = {}, {
  productPool = 'cold', params = null, popularity = null, uniform = 0,
} = {}) {
  const args = argsForOperation(operation, state);
  if (PRODUCT_OPERATIONS.includes(operation) && args[1] && typeof args[1] === 'object') {
    const productId = productIdForPool(state, productPool, { popularity, uniform });
    args[1] = { ...args[1], productId: productId ?? null };
  }
  if (operation === 'adminRead' && args[1] && typeof args[1] === 'object') {
    args[1] = {
      ...args[1],
      ...normalizePagination({ cursor: args[1].cursor, page: args[1].page, pageSize: ADMIN_PAGE_SIZE }),
    };
  }
  if (params && typeof params === 'object' && args[1] && typeof args[1] === 'object') {
    args[1] = { ...args[1], ...params };
  }
  return args;
}
