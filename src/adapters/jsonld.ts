import type { ParsedObservation, StockState } from '../types.js';
import { checkProduct, detectBlock, errorObservation, pageTitle, parseDecimal, type Adapter } from './common.js';

interface ShippingRate {
  value?: number | string;
  currency?: string;
}

interface LdOffer {
  availability?: string;
  price?: number | string;
  priceCurrency?: string;
  seller?: { name?: string } | string;
  shippingDetails?: { shippingRate?: ShippingRate } | { shippingRate?: ShippingRate }[];
}

interface LdProduct {
  '@type'?: string | string[];
  name?: string;
  sku?: string | number;
  url?: string;
  offers?: LdOffer | LdOffer[] | { offers?: LdOffer[] };
}

function isProductType(t: unknown): boolean {
  const types = Array.isArray(t) ? t : [t];
  return types.some((x) => x === 'Product' || x === 'ProductGroup');
}

/** Finds every Product/ProductGroup node, also nested ones (BuyAction → ProductGroup → hasVariant). */
function* walk(node: unknown, depth = 0): Generator<LdProduct> {
  if (depth > 8 || node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) yield* walk(n, depth + 1);
    return;
  }
  const o = node as Record<string, unknown>;
  if (isProductType(o['@type'])) yield o as LdProduct;
  for (const [k, v] of Object.entries(o)) {
    if (k === 'review' || k === 'image' || k === 'offers') continue;
    yield* walk(v, depth + 1);
  }
}

export function extractLdProducts(html: string): LdProduct[] {
  const out: LdProduct[] = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    try {
      out.push(...walk(JSON.parse(m[1] ?? '')));
    } catch {
      // Broken third-party JSON is ignored, never interpreted.
    }
  }
  return out;
}

/** Article number at the end of a product URL (`…-1234567.html`). */
export function articleNumber(url: string): string | undefined {
  return url.match(/-(\d{5,9})\.html(?:$|[?#])/)?.[1];
}

function firstOffer(p: LdProduct): LdOffer | undefined {
  const o = p.offers;
  if (!o) return undefined;
  if (Array.isArray(o)) return o[0];
  if ('offers' in o && Array.isArray(o.offers)) return o.offers[0];
  return o as LdOffer;
}

function shippingOf(offer: LdOffer): number | undefined {
  const sd = Array.isArray(offer.shippingDetails) ? offer.shippingDetails[0] : offer.shippingDetails;
  const rate = sd?.shippingRate;
  if (!rate || (rate.currency && rate.currency !== 'EUR')) return undefined;
  const v = parseDecimal(rate.value);
  return v !== undefined && Number.isFinite(v) && v >= 0 && v < 100 ? v : undefined;
}

function mapAvailability(a: string | undefined): StockState | undefined {
  if (!a) return undefined;
  switch (a.replace(/^https?:\/\/schema\.org\//i, '')) {
    case 'InStock':
    case 'LimitedAvailability':
    case 'OnlineOnly':
      return 'SHOP_AVAILABLE';
    case 'PreOrder':
    case 'PreSale':
    case 'BackOrder':
      return 'AVAILABLE_SIGNAL';
    case 'OutOfStock':
    case 'SoldOut':
    case 'Discontinued':
    case 'InStoreOnly':
      return 'UNAVAILABLE';
    default:
      return undefined;
  }
}

/** Generic product page adapter: reads only the public schema.org data (JSON-LD). */
export const jsonLdAdapter: Adapter = (res, source) => {
  const blocked = detectBlock(res, /application\/ld\+json/i);
  if (blocked) return { state: 'ERROR', blocked, detail: blocked };
  if (res.status >= 500) return errorObservation(`HTTP ${res.status}`);
  if (res.status !== 200) return errorObservation(`unexpected status ${res.status}`);

  const products = extractLdProducts(res.body);
  // Pick the wanted article, not just the first product (pages list variants and bundles).
  const wanted = source.article ?? articleNumber(source.url);
  const product = wanted
    ? products.find((p) => String(p.sku ?? '') === wanted || (p.url ? articleNumber(p.url) === wanted : false))
    : (products.find((p) => firstOffer(p)) ?? products[0]);
  if (wanted && !product && products.length > 0) return errorObservation(`article ${wanted} not found in structured data`);
  if (!product) return errorObservation('no schema.org Product in HTML (page structure unknown or changed)');

  const title = product.name ?? pageTitle(res.body);
  const mismatch = checkProduct(title, source);
  const offer = firstOffer(product);
  if (!offer) return { state: 'LISTED_ONLY', productTitle: title, productMismatch: mismatch, detail: 'product listed, no offer' };
  const state = mapAvailability(offer.availability);
  if (!state) return errorObservation(`unknown availability: ${String(offer.availability)}`);

  const priceNum = parseDecimal(offer.price);
  const priceEur =
    priceNum !== undefined && Number.isFinite(priceNum) && (offer.priceCurrency ?? 'EUR') === 'EUR' ? priceNum : undefined;
  const seller = typeof offer.seller === 'string' ? offer.seller : offer.seller?.name;
  const thirdPartySeller = seller && source.sellerPattern ? !new RegExp(source.sellerPattern, 'i').test(seller) : undefined;

  const obs: ParsedObservation = {
    state,
    productTitle: title,
    priceEur,
    priceSource: priceEur !== undefined ? 'page' : 'unknown',
    seller: seller ?? undefined,
    thirdPartySeller,
    productMismatch: mismatch,
    detail: `schema.org availability=${offer.availability}`,
    shippingEur: shippingOf(offer),
  };
  const age = Number(res.headers['age']);
  if (Number.isFinite(age) && age > 120) obs.stale = `CDN cache is ${Math.round(age)} s old`;
  return obs;
};
