// Builds the pages search engines and link previews need, from the live product list:
//   - one HTML page per product (e.g. anua-niacinamide-serum-12.html) with its own title,
//     description, share tags and Product structured data
//   - sitemap.xml and robots.txt
// Run before deploying: node scripts/build-seo.mjs   (the deploy workflow does this)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SITE = 'https://alola-store.com';
const ROOT = path.join(import.meta.dirname, '..', 'public');
const config = fs.readFileSync(path.join(ROOT, 'js', 'config.js'), 'utf8');
const SB = config.match(/url:\s*'([^']+)'/)[1], KEY = config.match(/anonKey:\s*'([^']+)'/)[1];

const res = await fetch(`${SB}/rest/v1/products?select=*,variants:product_variants(price,stock)&active=eq.true&order=featured.desc,id`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
if (!res.ok) throw new Error(`Could not load products: ${res.status} ${await res.text()}`);
const products = await res.json();
if (!products.length) throw new Error('No products came back; refusing to publish an empty sitemap.');

// Must match A.slug in public/js/common.js.
const slug = p => {
  const n = p.name.toLowerCase().startsWith(p.brand.toLowerCase()) ? p.name : `${p.brand} ${p.name}`;
  return `${n.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70).replace(/-+$/, '') || 'product'}-${p.id}`;
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…'; };
const fmt = n => n.toLocaleString('en-US');

// A 1200x630 JPEG of each local product photo makes the best WhatsApp/Facebook preview.
// Needs ImageMagick (present on GitHub's Ubuntu runners); without it the square WebP is used.
const magick = (() => { for (const c of ['magick', 'convert']) { try { execFileSync(c, ['-version'], { stdio: 'ignore' }); return c; } catch {} } return null; })();
const shareDir = path.join(ROOT, 'assets', 'share');
fs.mkdirSync(shareDir, { recursive: true });
function shareImage(p) {
  const local = p.image && p.image.startsWith(`${SITE}/assets/`) ? path.join(ROOT, decodeURIComponent(p.image.slice(SITE.length + 1))) : null;
  if (!magick || !local || !fs.existsSync(local)) return { url: p.image || `${SITE}/assets/og.jpg`, w: p.image ? 1080 : 1200, h: p.image ? 1080 : 630 };
  const name = `${p.id}.jpg`;
  execFileSync(magick, [local, '-resize', '600x600', '-background', '#f6f2e9', '-gravity', 'center', '-extent', '1200x630', '-quality', '82', path.join(shareDir, name)]);
  return { url: `${SITE}/assets/share/${name}`, w: 1200, h: 630 };
}

const template = fs.readFileSync(path.join(ROOT, 'product.html'), 'utf8');
for (const old of fs.readdirSync(ROOT)) if (/-\d+\.html$/.test(old)) fs.unlinkSync(path.join(ROOT, old));

for (const p of products) {
  const page = `${slug(p)}.html`, url = `${SITE}/${page}`;
  const inStock = p.stock > 0;
  // A product with variations that cost different amounts is listed with its lowest and highest price.
  const prices = [...new Set((p.variants || []).map(v => v.price ?? p.price))];
  const low = prices.length ? Math.min(...prices) : p.price, high = prices.length ? Math.max(...prices) : p.price;
  const shown = low === high ? fmt(low) : `From ${fmt(low)}`;
  const title = `${p.name} | ${p.brand} in Egypt | Alola`;
  const desc = clip(p.description, 120)
    ? `${clip(p.description, 110)} ${shown} EGP, cash on delivery across Egypt.`
    : `Buy ${p.name} by ${p.brand} in Egypt for ${low === high ? '' : 'from '}${fmt(low)} EGP. 100% authentic, cash on delivery, delivery in 3–4 days.`;
  const img = shareImage(p);
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: p.name,
    sku: p.code || String(p.id),
    brand: { '@type': 'Brand', name: p.brand },
    category: p.category,
    url,
    ...(p.image ? { image: [p.image, ...(p.images || [])] } : {}),
    ...(p.description ? { description: clip(p.description, 5000) } : {}),
    offers: {
      '@type': low === high ? 'Offer' : 'AggregateOffer',
      url,
      priceCurrency: 'EGP',
      ...(low === high ? { price: String(low) } : { lowPrice: String(low), highPrice: String(high), offerCount: p.variants.length }),
      availability: inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      itemCondition: 'https://schema.org/NewCondition',
      seller: { '@type': 'Organization', name: 'Alola' },
    },
  };
  const head = [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(desc)}">`,
    `<link rel="canonical" href="${url}">`,
    `<meta property="og:type" content="product">`,
    `<meta property="og:site_name" content="Alola">`,
    `<meta property="og:title" content="${esc(`${p.name} | ${shown} EGP`)}">`,
    `<meta property="og:description" content="${esc(desc)}">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:image" content="${img.url}">`,
    `<meta property="og:image:width" content="${img.w}">`,
    `<meta property="og:image:height" content="${img.h}">`,
    `<meta property="og:image:alt" content="${esc(`${p.brand} ${p.name}`)}">`,
    `<meta property="product:price:amount" content="${low}">`,
    `<meta property="product:price:currency" content="EGP">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`,
  ].join('\n');
  // Plain content for crawlers and link previews; product.js replaces it with the full page.
  const body = `<main class="wrap" id="pd" style="padding-top:28px;min-height:70vh"><div class="pd-static">`
    + `<a href="shop.html">All products</a>`
    + (p.image ? `<img src="${esc(p.image)}" alt="${esc(`${p.brand} ${p.name}`)}" width="300" height="300">` : '')
    + `<p>${esc(p.brand)} · ${esc(p.category)}</p><h1>${esc(p.name)}</h1>`
    + `<p>${shown} EGP · ${inStock ? 'In stock' : 'Sold out'} · Cash on delivery across Egypt</p>`
    + (p.description ? `<p>${esc(p.description)}</p>` : '')
    + `</div></main>`;
  let html = template.replace(/<title>[^<]*<\/title>/, head).replace(/<main class="wrap" id="pd"[^>]*><\/main>/, body);
  if (html === template || !html.includes('application/ld+json') || !html.includes('pd-static')) throw new Error('product.html no longer matches what this script expects.');
  fs.writeFileSync(path.join(ROOT, page), html);
}

const today = new Date().toISOString().slice(0, 10);
const urls = [`${SITE}/`, `${SITE}/shop.html`, `${SITE}/returns.html`, `${SITE}/privacy.html`, ...products.map(p => `${SITE}/${slug(p)}.html`)];
fs.writeFileSync(path.join(ROOT, 'sitemap.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`
  + urls.map(u => `  <url><loc>${u}</loc><lastmod>${today}</lastmod></url>`).join('\n') + `\n</urlset>\n`);
fs.writeFileSync(path.join(ROOT, 'robots.txt'),
  `User-agent: *\nDisallow: /admin/\nDisallow: /checkout.html\nDisallow: /account.html\n\nSitemap: ${SITE}/sitemap.xml\n`);

console.log(`Built ${products.length} product pages, sitemap.xml (${urls.length} URLs) and robots.txt${magick ? '' : ' (no ImageMagick: share images use the square photos)'}.`);
