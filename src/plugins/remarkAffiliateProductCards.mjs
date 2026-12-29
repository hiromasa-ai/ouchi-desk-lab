import fs from 'node:fs';
import path from 'node:path';

/**
 * 記事 Markdown 内の `[[product: 検索キーワード | ひとこと特徴]]` を
 * ポチップ風の 3 モール（楽天・Amazon・Yahoo!）商品カード HTML へ自動変換する Remark プラグイン。
 *
 * - 2026年 楽天新 API（openapi.rakuten.co.jp / applicationId + accessKey）対応
 * - 商品画像は楽天公式 API 経由の URL のみ参照（無断転用ゼロ・規約準拠）
 * - API キー未設定時や一時障害時もビルドを落とさず、綺麗なカード枠＋3モール検索リンクへ自動フォールバック
 * - 後からもしもアフィリエイト ID や Amazon タグを環境変数へ追加するだけで、全記事のボタンが一斉に収益化リンクへ切替
 */

const SITE_ORIGIN = 'https://ouchi-desk-lab.craft-press.workers.dev';
const RAKUTEN_NEW_ENDPOINT =
	'https://openapi.rakuten.co.jp/ichibams/api/IchibaItem/Search/20220601';
const YAHOO_ITEM_SEARCH_V3_ENDPOINT =
	'https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24時間キャッシュ

let envLoaded = false;
let lastRakutenFetchAt = 0;
let lastYahooFetchAt = 0;

function loadLocalEnvOnce() {
	if (envLoaded) return;
	envLoaded = true;
	const envPath = path.resolve(process.cwd(), '.env');
	if (!fs.existsSync(envPath)) return;
	try {
		const raw = fs.readFileSync(envPath, 'utf-8');
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith('#')) continue;
			const eq = trimmed.indexOf('=');
			if (eq <= 0) continue;
			const key = trimmed.slice(0, eq).trim();
			let val = trimmed.slice(eq + 1).trim();
			if (
				(val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'"))
			) {
				val = val.slice(1, -1);
			}
			if (key && !process.env[key]) {
				process.env[key] = val;
			}
		}
	} catch {
		// ignore .env read errors
	}
}

function getCachePath() {
	return path.resolve(process.cwd(), '.cache', 'rakuten-products.json');
}

function readProductCache() {
	const cachePath = getCachePath();
	if (!fs.existsSync(cachePath)) return {};
	try {
		const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
		return parsed && typeof parsed === 'object' ? parsed : {};
	} catch {
		return {};
	}
}

function writeProductCache(cacheObj) {
	try {
		const cachePath = getCachePath();
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(cachePath, JSON.stringify(cacheObj, null, 2), 'utf-8');
	} catch {
		// Cloudflare ビルド環境等で書込不可でも無視
	}
}

function escapeHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function upgradeRakutenImageSize(url) {
	if (!url || typeof url !== 'string') return '';
	const httpsUrl = url.replace(/^http:\/\//i, 'https://');
	if (httpsUrl.includes('_ex=')) {
		return httpsUrl.replace(/_ex=\d+x\d+/i, '_ex=320x320');
	}
	return httpsUrl;
}

/**
 * 2026年 楽天新 API（IchibaItem/Search）から 1 件の商品公式データを取得する。
 */
async function fetchRakutenItem(keyword) {
	loadLocalEnvOnce();
	const appId = (process.env.RAKUTEN_APP_ID ?? '').trim();
	const accessKey = (process.env.RAKUTEN_ACCESS_KEY ?? '').trim();
	const affiliateId = (process.env.RAKUTEN_AFFILIATE_ID ?? '').trim();
	const siteOrigin = (process.env.PUBLIC_SITE_ORIGIN ?? SITE_ORIGIN).trim().replace(/\/+$/, '');

	if (!appId || !accessKey) {
		return null;
	}

	const cacheKey = `${keyword}::${affiliateId ? 'aff' : 'noaff'}`;
	const cache = readProductCache();
	const hit = cache[cacheKey];
	if (hit && typeof hit.fetchedAt === 'number' && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
		return hit.data;
	}

	// 楽天 API の 1 秒 1 リクエスト制限を順守
	const elapsed = Date.now() - lastRakutenFetchAt;
	if (elapsed < 1100) {
		await new Promise((r) => setTimeout(r, 1100 - elapsed));
	}
	lastRakutenFetchAt = Date.now();

	const params = new URLSearchParams({
		applicationId: appId,
		accessKey,
		keyword,
		hits: '1',
		imageFlag: '1',
		format: 'json',
		formatVersion: '2',
	});
	if (affiliateId) {
		params.set('affiliateId', affiliateId);
	}

	try {
		const res = await fetch(`${RAKUTEN_NEW_ENDPOINT}?${params.toString()}`, {
			headers: {
				Origin: siteOrigin,
				Referer: `${siteOrigin}/`,
				Accept: 'application/json',
			},
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) {
			console.warn(
				`[affiliate-card] Rakuten API HTTP ${res.status} for "${keyword}" — falling back to search card`
			);
			return null;
		}
		const json = await res.json();
		const first = Array.isArray(json?.Items) ? json.Items[0] : null;
		const item = first?.Item ?? first;
		if (!item || typeof item !== 'object') return null;

		const rawImg =
			(Array.isArray(item.mediumImageUrls)
				? typeof item.mediumImageUrls[0] === 'string'
					? item.mediumImageUrls[0]
					: item.mediumImageUrls[0]?.imageUrl
				: '') || '';

		const data = {
			source: 'rakuten',
			itemName: typeof item.itemName === 'string' ? item.itemName : keyword,
			itemPrice: typeof item.itemPrice === 'number' ? item.itemPrice : null,
			imageUrl: upgradeRakutenImageSize(rawImg),
			rakutenUrl:
				typeof item.affiliateUrl === 'string' && item.affiliateUrl
					? item.affiliateUrl
					: typeof item.itemUrl === 'string'
						? item.itemUrl
						: '',
			yahooUrl: '',
			shopName: typeof item.shopName === 'string' ? item.shopName : '',
			reviewAverage:
				typeof item.reviewAverage === 'number' && item.reviewAverage > 0
					? item.reviewAverage
					: null,
			reviewCount:
				typeof item.reviewCount === 'number' && item.reviewCount > 0
					? item.reviewCount
					: null,
		};

		cache[cacheKey] = { fetchedAt: Date.now(), data };
		writeProductCache(cache);
		return data;
	} catch (err) {
		console.warn(
			`[affiliate-card] Rakuten API error for "${keyword}": ${err instanceof Error ? err.message : String(err)}`
		);
		return null;
	}
}

/**
 * Yahoo!ショッピング 商品検索 API (v3) から 1 件の商品公式データを取得する（無料・審査なし）。
 */
async function fetchYahooItem(keyword) {
	loadLocalEnvOnce();
	const clientId = (process.env.YAHOO_CLIENT_ID ?? '').trim();
	const vcAffiliateId = (process.env.YAHOO_VC_AFFILIATE_ID ?? '').trim();

	if (!clientId) {
		return null;
	}

	const cacheKey = `yahoo::${keyword}::${vcAffiliateId ? 'vc' : 'plain'}`;
	const cache = readProductCache();
	const hit = cache[cacheKey];
	if (hit && typeof hit.fetchedAt === 'number' && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
		return hit.data;
	}

	// API レート配慮（600ms 間隔）
	const elapsed = Date.now() - lastYahooFetchAt;
	if (elapsed < 600) {
		await new Promise((r) => setTimeout(r, 600 - elapsed));
	}
	lastYahooFetchAt = Date.now();

	const params = new URLSearchParams({
		appid: clientId,
		query: keyword,
		results: '1',
		image_size: '300',
		in_stock: 'true',
	});
	if (vcAffiliateId) {
		params.set('affiliate_type', 'vc');
		params.set('affiliate_id', vcAffiliateId);
	}

	try {
		const res = await fetch(`${YAHOO_ITEM_SEARCH_V3_ENDPOINT}?${params.toString()}`, {
			headers: { Accept: 'application/json' },
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) {
			console.warn(
				`[affiliate-card] Yahoo API HTTP ${res.status} for "${keyword}" — falling back to search card`
			);
			return null;
		}
		const json = await res.json();
		const item = Array.isArray(json?.hits) ? json.hits[0] : null;
		if (!item || typeof item !== 'object') return null;

		const rawImg =
			(typeof item.exImage?.url === 'string' && item.exImage.url) ||
			(typeof item.image?.medium === 'string' && item.image.medium) ||
			(typeof item.image?.small === 'string' && item.image.small) ||
			'';

		const data = {
			source: 'yahoo',
			itemName: typeof item.name === 'string' ? item.name : keyword,
			itemPrice: typeof item.price === 'number' ? item.price : null,
			imageUrl: rawImg.replace(/^http:\/\//i, 'https://'),
			rakutenUrl: '',
			yahooUrl: typeof item.url === 'string' ? item.url : '',
			shopName: typeof item.seller?.name === 'string' ? item.seller.name : '',
			reviewAverage:
				typeof item.review?.rate === 'number' && item.review.rate > 0
					? item.review.rate
					: null,
			reviewCount:
				typeof item.review?.count === 'number' && item.review.count > 0
					? item.review.count
					: null,
		};

		cache[cacheKey] = { fetchedAt: Date.now(), data };
		writeProductCache(cache);
		return data;
	} catch (err) {
		console.warn(
			`[affiliate-card] Yahoo API error for "${keyword}": ${err instanceof Error ? err.message : String(err)}`
		);
		return null;
	}
}

/**
 * 楽天新 API → Yahoo!ショッピング API v3 の順で公式商品データを自動取得する。
 */
async function resolveProductMetadata(keyword) {
	const rakuten = await fetchRakutenItem(keyword);
	if (rakuten) return rakuten;
	const yahoo = await fetchYahooItem(keyword);
	if (yahoo) return yahoo;
	return null;
}

function buildAmazonUrl(keyword) {
	const moshimoAid = (process.env.MOSHIMO_AMAZON_AID ?? '').trim();
	const amazonTag = (process.env.AMAZON_ASSOCIATE_TAG ?? '').trim();
	const rawSearch = `https://www.amazon.co.jp/s?k=${encodeURIComponent(keyword)}${
		amazonTag ? `&tag=${encodeURIComponent(amazonTag)}` : ''
	}`;
	if (moshimoAid) {
		return `https://af.moshimo.com/af/c/click?a_id=${encodeURIComponent(
			moshimoAid
		)}&p_id=170&pc_id=185&pl_id=4062&url=${encodeURIComponent(rawSearch)}`;
	}
	return rawSearch;
}

function buildRakutenUrl(keyword, apiAffiliateUrl) {
	if (apiAffiliateUrl) return apiAffiliateUrl;
	const moshimoAid = (process.env.MOSHIMO_RAKUTEN_AID ?? '').trim();
	const rawSearch = `https://search.rakuten.co.jp/search/mall/${encodeURIComponent(keyword)}/`;
	if (moshimoAid) {
		return `https://af.moshimo.com/af/c/click?a_id=${encodeURIComponent(
			moshimoAid
		)}&p_id=54&pc_id=54&pl_id=616&url=${encodeURIComponent(rawSearch)}`;
	}
	const rakutenAffId = (process.env.RAKUTEN_AFFILIATE_ID ?? '').trim();
	if (rakutenAffId) {
		return `https://hb.afl.rakuten.co.jp/hgc/${encodeURIComponent(
			rakutenAffId
		)}/?pc=${encodeURIComponent(rawSearch)}`;
	}
	return rawSearch;
}

function buildYahooUrl(keyword, apiProductUrl) {
	const moshimoAid = (process.env.MOSHIMO_YAHOO_AID ?? '').trim();
	const vcAffiliateId = (process.env.YAHOO_VC_AFFILIATE_ID ?? '').trim();
	// バリューコマース直発行のアフィリエイト URL が返っていれば優先
	if (vcAffiliateId && apiProductUrl) {
		return apiProductUrl;
	}
	const targetUrl =
		apiProductUrl ||
		`https://shopping.yahoo.co.jp/search?p=${encodeURIComponent(keyword)}`;
	if (moshimoAid) {
		return `https://af.moshimo.com/af/c/click?a_id=${encodeURIComponent(
			moshimoAid
		)}&p_id=1225&pc_id=1925&pl_id=18502&url=${encodeURIComponent(targetUrl)}`;
	}
	return targetUrl;
}

function renderProductCardHtml({ keyword, note, productData }) {
	const displayTitle = keyword;
	const rakutenUrl = buildRakutenUrl(keyword, productData?.rakutenUrl || '');
	const amazonUrl = buildAmazonUrl(keyword);
	const yahooUrl = buildYahooUrl(keyword, productData?.yahooUrl || '');

	const sourceLabel =
		productData?.source === 'yahoo' ? 'Yahoo!ショッピング' : '楽天市場';
	const priceText =
		productData?.itemPrice !== null && productData?.itemPrice !== undefined
			? `参考価格: ¥${productData.itemPrice.toLocaleString('ja-JP')}（${sourceLabel}・取得時点）`
			: '最新価格・在庫・レビューは各ショップページでご確認ください';

	const reviewHtml =
		productData?.reviewAverage && productData?.reviewCount
			? `<span class="aff-card-rating">★ ${productData.reviewAverage.toFixed(1)}（${productData.reviewCount.toLocaleString('ja-JP')}件）</span>`
			: '';

	const imageLinkUrl =
		productData?.source === 'yahoo' ? yahooUrl : rakutenUrl;
	const imageHtml = productData?.imageUrl
		? `<a href="${escapeHtml(imageLinkUrl)}" target="_blank" rel="nofollow sponsored noopener noreferrer" class="aff-card-thumb-link">
        <img src="${escapeHtml(productData.imageUrl)}" alt="${escapeHtml(displayTitle)}" loading="lazy" decoding="async" class="aff-card-img" />
      </a>`
		: `<a href="${escapeHtml(amazonUrl)}" target="_blank" rel="nofollow sponsored noopener noreferrer" class="aff-card-thumb-placeholder" aria-label="${escapeHtml(displayTitle)} の商品画像を見る">
        <span class="aff-card-placeholder-badge">PR</span>
        <span class="aff-card-placeholder-title">${escapeHtml(displayTitle.slice(0, 26))}</span>
        <span class="aff-card-placeholder-sub">各モールで写真・価格を見る</span>
      </a>`;

	const noteHtml = note
		? `<p class="aff-card-note">${escapeHtml(note)}</p>`
		: '';

	const shopHtml = productData?.shopName
		? `<span class="aff-card-shop">${escapeHtml(productData.shopName)}</span>`
		: '';

	return `<div class="aff-product-card" data-product-query="${escapeHtml(keyword)}">
  <div class="aff-card-media">
    ${imageHtml}
  </div>
  <div class="aff-card-body">
    <div class="aff-card-header">
      <span class="aff-card-pr">PR</span>
      ${reviewHtml}
      ${shopHtml}
    </div>
    <p class="aff-card-title">${escapeHtml(displayTitle)}</p>
    ${noteHtml}
    <p class="aff-card-price">${escapeHtml(priceText)}</p>
    <div class="aff-card-buttons">
      <a href="${escapeHtml(amazonUrl)}" target="_blank" rel="nofollow sponsored noopener noreferrer" class="aff-btn aff-btn-amazon">Amazonで見る</a>
      <a href="${escapeHtml(rakutenUrl)}" target="_blank" rel="nofollow sponsored noopener noreferrer" class="aff-btn aff-btn-rakuten">楽天市場で見る</a>
      <a href="${escapeHtml(yahooUrl)}" target="_blank" rel="nofollow sponsored noopener noreferrer" class="aff-btn aff-btn-yahoo">Yahoo!で見る</a>
    </div>
  </div>
</div>`;
}

function extractParagraphPlainText(node) {
	if (!node || node.type !== 'paragraph' || !Array.isArray(node.children)) {
		return null;
	}
	if (node.children.every((c) => c.type === 'text')) {
		return node.children.map((c) => c.value).join('').trim();
	}
	return null;
}

const PRODUCT_SHORTCODE_RE = /^\[\[product:\s*([^\]|]+?)(?:\s*\|\s*([^\]]+))?\s*\]\]$/i;

function unescapeHtml(str) {
	return String(str ?? '')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&');
}

const HTML_PRODUCT_SHORTCODE_RE =
	/<p>\s*\[\[product:\s*([^\]|<]+?)(?:\s*\|\s*([^\]<]+))?\s*\]\]\s*<\/p>/gi;

/**
 * Astro 7 の既定 Markdown プロセッサ（Sätteri）でレンダリングされた HTML から
 * `<p>[[product: キーワード | 特徴]]</p>` を検出し、ビルド時に商品カード HTML へ一括変換する。
 */
export async function replaceProductShortcodesInHtml(rawHtml) {
	if (!rawHtml || !rawHtml.includes('[[product:')) {
		return rawHtml;
	}
	loadLocalEnvOnce();

	const matches = Array.from(rawHtml.matchAll(HTML_PRODUCT_SHORTCODE_RE));
	if (matches.length === 0) return rawHtml;

	let result = '';
	let lastIndex = 0;

	for (const match of matches) {
		const full = match[0];
		const start = match.index ?? 0;
		const keyword = unescapeHtml(match[1]).trim();
		const note = unescapeHtml(match[2] ?? '').trim();

		const productData = await resolveProductMetadata(keyword);
		const cardHtml = renderProductCardHtml({
			keyword,
			note,
			productData,
		});

		result += rawHtml.slice(lastIndex, start) + cardHtml;
		lastIndex = start + full.length;
	}

	result += rawHtml.slice(lastIndex);
	return result;
}

export function remarkAffiliateProductCards() {
	return async (tree) => {
		loadLocalEnvOnce();
		const targets = [];

		function walk(node, parent) {
			if (!node || typeof node !== 'object') return;
			if (parent && Array.isArray(parent.children) && node.type === 'paragraph') {
				const text = extractParagraphPlainText(node);
				if (text) {
					const m = text.match(PRODUCT_SHORTCODE_RE);
					if (m) {
						targets.push({
							parent,
							node,
							keyword: m[1].trim(),
							note: (m[2] ?? '').trim(),
						});
						return;
					}
				}
			}
			if (Array.isArray(node.children)) {
				for (const child of node.children) {
					walk(child, node);
				}
			}
		}

		walk(tree, null);

		for (const item of targets) {
			const productData = await resolveProductMetadata(item.keyword);
			const html = renderProductCardHtml({
				keyword: item.keyword,
				note: item.note,
				productData,
			});
			const idx = item.parent.children.indexOf(item.node);
			if (idx !== -1) {
				item.parent.children[idx] = {
					type: 'html',
					value: html,
				};
			}
		}
	};
}
