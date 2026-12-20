// Shared storefront code: API, header/footer, product cards, cart, saved items, reveals.
window.A = (function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = n => Number(n).toLocaleString('en-US') + (T.ar ? ' ج.م' : ' EGP'); // the amount and currency never split across lines
  /** A product's text in the visitor's language, falling back to English. */
  const loc = (p, field) => (T.ar && p[`${field}_ar`]) || p[field] || '';
  const pname = p => loc(p, 'name');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const ICON = {
    user: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.500-6 8-6s8 2 8 6"/></svg>',
    search: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>',
    menu: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
    close: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    arrow: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h16M14 6l6 6-6 6"/></svg>',
    back: '<svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12H4M10 6l-6 6 6 6"/></svg>',
    heart: '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 20s-7.500-4.600-9-9.200C2 7.300 4.200 4.500 7.300 4.500c2 0 3.700 1 4.700 2.800 1-1.800 2.700-2.800 4.700-2.800 3.100 0 5.300 2.800 4.300 6.300C19.500 15.400 12 20 12 20z"/></svg>',
    truck: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.800" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6h12v10H2zM14 10h4l4 4v2h-8z"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="18" r="2"/></svg>',
    gift: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.800" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11h16v10H4zM2 7h20v4H2zM12 7v14M12 7c-1.500-3-6-4-6-1.500S9 7 12 7c3 0 6 .5 6-2S13.500 4 12 7"/></svg>',
    cash: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.800" stroke-linecap="round"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.500"/><path d="M6 10v.01M18 14v.01"/></svg>',
    leaf: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.800" stroke-linecap="round" stroke-linejoin="round"><path d="M5 19C5 10 11 4 20 4c0 9-6 15-15 15zM5 19 14 10"/></svg>',
    check: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5L20 7"/></svg>',
  };

  // ------------------------------------------------ API
  const GOVERNORATES = ['Cairo', 'Giza', 'Alexandria', 'Aswan', 'Asyut', 'Beheira', 'Beni Suef', 'Dakahlia', 'Damietta', 'Faiyum', 'Gharbia', 'Ismailia', 'Kafr El Sheikh', 'Luxor', 'Matrouh', 'Minya', 'Monufia', 'New Valley', 'North Sinai', 'Port Said', 'Qalyubia', 'Qena', 'Red Sea', 'Sharqia', 'Sohag', 'South Sinai', 'Suez'];
  const CFG = window.ALOLA_CONFIG || {};
  async function rest(path, opts = {}) {
    if (!CFG.url) throw new Error('The store isn’t connected to Supabase yet');
    const res = await fetch(`${CFG.url}/rest/v1/${path}`, { ...opts, headers: { apikey: CFG.anonKey, Authorization: `Bearer ${CFG.anonKey}`, 'Content-Type': 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(data.message || 'Something went wrong');
      try { e.fields = JSON.parse(data.details); } catch {} // per-field checkout errors
      throw e;
    }
    return data;
  }
  const rpc = (fn, args) => rest(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
  let productsP, configP;
  // Live offers load with the products, so cards can show them straight away.
  let OFFERS = [];
  const products = () => (productsP ||= Promise.all([
    rest('products?select=*,variants:product_variants(id,opts,code,price,compare_at,stock,image,images,sort)&active=eq.true&order=featured.desc,id&variants.order=sort,id'),
    rest('offers?select=id,type,title,title_ar,applies_to,targets,priority&order=priority.desc,id').catch(() => []), // without offers, the store still works
  ]).then(([list, offers]) => { OFFERS = offers; return list; }));
  /** The live offers a product counts toward, highest priority first. */
  const offersFor = p => OFFERS.filter(o => o.applies_to === 'all' || (o.applies_to === 'brands' && o.targets.includes(p.brand))
    || (o.applies_to === 'categories' && o.targets.includes(p.category)) || (o.applies_to === 'products' && o.targets.includes(String(p.id))));
  const offerBadge = p => { const o = offersFor(p)[0]; return o && p.stock > 0 ? `<div class="ofr">${ICON.gift}<span>${esc(loc(o, 'title'))}</span></div>` : ''; };
  /** What the database gives a cart: {discount, offers, gifts, codes_allowed}. */
  let offerMemo = { key: '', p: null };
  function cartOffers(lines) {
    const items = cartItems(lines);
    const key = JSON.stringify(items);
    if (!items.length || !OFFERS.length) return Promise.resolve({ discount: 0, offers: [], gifts: [], codes_allowed: true });
    if (offerMemo.key !== key) offerMemo = { key, p: rpc('cart_offers', { p_items: items }).catch(() => ({ discount: 0, offers: [], gifts: [], codes_allowed: true })) };
    return offerMemo.p;
  }
  const offerLines = q => q.offers.filter(o => o.discount).map(o => `<div class="tot disc"><span>${esc(loc(o, 'title'))}</span><span>−${fmt(o.discount)}</span></div>`).join('')
    + q.gifts.map(g => `<div class="tot disc"><span>${T.t('Free gift')}: ${esc(loc(g, 'name'))}</span><span>${T.t('Free')}</span></div>`).join('');
  const config = () => (configP ||= rest('store_settings?select=*').then(r => ({ shippingFee: r[0].shipping_fee, freeShippingOver: r[0].free_shipping_on === false ? Infinity : r[0].free_shipping_over, freeShippingOn: r[0].free_shipping_on !== false, hero: r[0].hero || null, promo: r[0].promo || null })));
  const subscribe = (email, popup = null) => rpc('subscribe', { p_email: email, p_popup: popup });
  const brandLogos = () => rest('brand_logos?select=brand,logo').catch(() => []); // without logos, brand names are shown instead

  // PostEx's delivery areas with its price for each. Empty until the dashboard loads them from PostEx;
  // checkout then falls back to the governorate list and the store's own delivery fee.
  let areasP;
  const areas = () => (areasP ||= (async () => {
    const all = [];
    for (let from = 0; ; from += 1000) { // the API returns at most 1000 rows at a time
      const page = await rest(`ship_areas?select=id,name,gov_id,gov_name,price&order=id&offset=${from}&limit=1000`);
      all.push(...page);
      if (page.length < 1000) return all;
    }
  })().catch(() => []));
  // Governorates as J&T spells them, each with its delivery price (empty = the store's standard fee).
  let govsP;
  const govs = () => (govsP ||= rest('ship_govs?select=name,name_en,price&order=sort').catch(() => []));
  const govLabel = g => (window.T?.ar ? g.name : `${g.name_en} · ${g.name}`);
  /** Governorate and city/area fields, used while no area list is loaded. saved: { city, area_name }. */
  function govFields(list, saved = {}) {
    const fld = (id, label, inner) => `<div class="fld" id="f-${id}"><label for="${id}">${label}</label>${inner}<div class="err" id="e-${id}"></div></div>`;
    return `${fld('city', 'Governorate', `<select class="in" id="city" name="city" required autocomplete="address-level1"><option value="">Choose…</option>${list.map(g => `<option value="${esc(g.name)}" ${g.name === saved.city ? 'selected' : ''}>${esc(govLabel(g))}</option>`).join('')}</select>`)}
      ${fld('area_name', 'City / area', `<input class="in" id="area_name" name="area_name" type="text" required maxlength="60" autocomplete="address-level2" placeholder="e.g. Nasr City" value="${esc(saved.area_name || '')}">`)}`;
  }
  /** The chosen governorate, or null. onChange gets it whenever it changes. */
  function wireGovs(list, onChange = () => {}) {
    const city = $('#city');
    const chosen = () => list.find(g => g.name === city.value) || null;
    city.addEventListener('change', () => onChange(chosen()));
    return chosen;
  }
  // The biggest governorates first, then the rest in alphabetical order.
  const TOP_GOVS = ['القاهرة', 'الجيزة', 'الإسكندرية', 'الاسكندرية'];
  function govsOf(list) {
    const m = new Map();
    for (const a of list) if (!m.has(a.gov_id)) m.set(a.gov_id, a.gov_name);
    const rank = n => { const i = TOP_GOVS.indexOf(n); return i < 0 ? 99 : i; };
    return [...m].map(([id, name]) => ({ id, name })).sort((x, y) => rank(x.name) - rank(y.name) || x.name.localeCompare(y.name, 'ar'));
  }
  /** Governorate and area fields for checkout and the account page. saved: { city, area_id }. */
  function areaFields(list, saved = {}) {
    const pick = list.find(a => a.id === saved.area_id);
    const gov = pick ? pick.gov_id : (list.find(a => a.gov_name === saved.city) || {}).gov_id;
    const fld = (id, label, inner) => `<div class="fld" id="f-${id}"><label for="${id}">${label}</label>${inner}<div class="err" id="e-${id}"></div></div>`;
    return `${fld('city', 'Governorate', `<select class="in" id="city" name="city" required autocomplete="address-level1"><option value="">Choose…</option>${govsOf(list).map(g => `<option value="${esc(g.name)}" data-gov="${g.id}" ${g.id === gov ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select>`)}
      ${fld('area', 'Area', `<select class="in" id="area" name="area" required autocomplete="address-level2" ${gov ? '' : 'disabled'}>${areaOptions(list, gov, pick?.id)}</select>`)}`;
  }
  function areaOptions(list, gov, selected) {
    if (!gov) return `<option value="">Choose your governorate first</option>`;
    return `<option value="">Choose…</option>` + list.filter(a => a.gov_id === gov).sort((x, y) => x.name.localeCompare(y.name, 'ar'))
      .map(a => `<option value="${a.id}" ${a.id === selected ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
  }
  /** Fills the area list when the governorate changes. onChange gets the chosen area, or null. */
  function wireAreas(list, onChange = () => {}) {
    const city = $('#city'), area = $('#area');
    const chosen = () => list.find(a => a.id === Number(area.value)) || null;
    city.addEventListener('change', () => {
      const gov = Number(city.selectedOptions[0]?.dataset.gov) || null;
      area.innerHTML = areaOptions(list, gov);
      area.disabled = !gov;
      onChange(null);
      if (gov) area.focus();
    });
    area.addEventListener('change', () => onChange(chosen()));
    return chosen;
  }

  // ------------------------------------------------ storage (the browser may refuse it: never let that break the page)
  const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

  // ------------------------------------------------ product rendering
  const media = p => p.image
    ? `<div class="media photo"><img src="${esc(p.image)}" alt="${esc(p.brand + ' ' + pname(p))}" width="1080" height="1080" loading="lazy" decoding="async"></div>`
    : `<div class="media">${alolaArt(p)}</div>`;
  const starStr = r => { const n = Math.round(r); return '★'.repeat(n) + '☆'.repeat(5 - n); };
  const rating = p => p.rating_count
    ? `<div class="rt"><span class="st" aria-hidden="true">${starStr(p.rating)}</span><span>${p.rating.toFixed(1)}<span class="cnt"> (${p.rating_count})</span></span><span class="sr">out of 5</span></div>`
    : '';
  // ------------------------------------------------ variations (e.g. 50 ml / Red): each has its own stock, and may have its own price and photo
  const hasVars = p => !!(p.options?.length && p.variants?.length);
  const vlabel = v => v.opts.join(' / ');
  const vprice = (p, v) => v?.price ?? p.price;
  const vcompare = (p, v) => (v ? (v.price == null ? v.compare_at ?? p.compare_at : v.compare_at) : p.compare_at);
  /** One price, or "From" the lowest when variations cost different amounts. */
  const price = (p, v) => {
    if (!v && hasVars(p)) {
      const ps = p.variants.map(x => vprice(p, x));
      if (new Set(ps).size > 1) return `<span class="from">From</span> ${fmt(Math.min(...ps))}`;
      v = p.variants[0];
    }
    const c = vcompare(p, v);
    return `${fmt(vprice(p, v))}${c ? `<s>${fmt(c)}</s>` : ''}`;
  };
  /** Cart lines as the database wants them. */
  const cartItems = lines => lines.map(l => (l.v ? { id: l.p.id, qty: l.qty, variant: l.v.id } : { id: l.p.id, qty: l.qty }));
  /** A product's own page, e.g. anua-niacinamide-serum-12.html. scripts/build-seo.mjs builds the same names. */
  const slug = p => {
    const n = p.name.toLowerCase().startsWith(p.brand.toLowerCase()) ? p.name : `${p.brand} ${p.name}`;
    return `${n.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70).replace(/-+$/, '') || 'product'}-${p.id}`;
  };
  const url = p => `${slug(p)}.html`;
  function tagHtml(p) {
    if (p.stock <= 0) return '<span class="tag out">Sold out</span>';
    if (p.compare_at && !hasVars(p)) return `<span class="tag sale">-${Math.round((1 - p.price / p.compare_at) * 100)}%</span>`;
    return p.tag ? `<span class="tag">${esc(p.tag)}</span>` : '';
  }
  const card = (p, i = 0) => `<article class="card" style="--d:${i}" data-id="${p.id}">
    <div class="ph ph-${esc(p.category)}">${tagHtml(p)}
      <button class="heart${saved().includes(p.id) ? ' on' : ''}" data-heart="${p.id}" aria-label="Save ${esc(pname(p))}" aria-pressed="${saved().includes(p.id)}">${ICON.heart}</button>
      ${media(p)}</div>
    <div class="info"><div class="br" translate="no">${esc(p.brand)}</div><h3 class="nm"><a href="${url(p)}">${esc(pname(p))}</a></h3>${rating(p)}${offerBadge(p)}
      <div class="row"><div class="pr">${price(p)}</div>${hasVars(p) && p.stock > 0 ? `<a class="add" href="${url(p)}">Choose</a>` : `<button class="add" data-add="${p.id}" ${p.stock <= 0 ? 'disabled' : ''}>${p.stock <= 0 ? 'Sold out' : 'Add +'}</button>`}</div></div>
  </article>`;

  // ------------------------------------------------ saved items
  const saved = () => load('alola_saved', []);
  function toggleSaved(id) {
    const s = saved(); const i = s.indexOf(id);
    if (i >= 0) s.splice(i, 1); else s.push(id);
    save('alola_saved', s);
    document.dispatchEvent(new CustomEvent('alola:saved'));
    return i < 0;
  }

  // ------------------------------------------------ cart
  const getCart = () => load('alola_cart', {});
  const setCart = c => { save('alola_cart', c); renderCart(); };
  // The cart is {key: qty}; the key is the product id, or "id:variation id" for a product with variations.
  function addToCart(id, qty = 1, vid = null) {
    return products().then(list => {
      const p = list.find(x => x.id === id);
      const v = vid && p ? p.variants?.find(x => x.id === vid) : null;
      if (p && hasVars(p) && !v) { location.href = url(p); return false; } // choose the size or colour on its page first
      const stock = v ? v.stock : p?.stock;
      if (!p || stock <= 0) { toast('This product is sold out'); return false; }
      const c = getCart(), key = v ? `${id}:${v.id}` : String(id);
      const next = (c[key] || 0) + qty;
      if (next > stock) { toast(`Only ${stock} left in stock`); c[key] = stock; setCart(c); return false; }
      c[key] = next; setCart(c);
      window.AlolaTrack?.send('add_to_cart', { product_id: id, qty });
      return true;
    });
  }
  async function cartLines() {
    const list = await products(); const c = getCart();
    const lines = []; let changed = false;
    for (const key of Object.keys(c)) {
      const [id, vid] = key.split(':').map(Number);
      const p = list.find(x => x.id === id);
      const v = p && vid ? p.variants?.find(x => x.id === vid) : null;
      // Removed from the store since it was added, or its options changed.
      if (!p || (vid && !v) || (!vid && hasVars(p))) { delete c[key]; changed = true; continue; }
      lines.push({ p, v, key, qty: c[key], price: vprice(p, v), stock: v ? v.stock : p.stock });
    }
    if (changed) save('alola_cart', c);
    return lines;
  }
  /** area: undefined uses the store's fee; null means PostEx areas exist but none is chosen yet (shipping is then null).
   *  offer: the automatic offers' discount, which comes off before free delivery is checked. */
  const totals = (lines, cfg, area, offer = 0) => {
    const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0), net = subtotal - offer;
    const shipping = !lines.length || net >= cfg.freeShippingOver ? 0
      : area === undefined ? cfg.shippingFee : area === null ? null : (area.price ?? cfg.shippingFee);
    return { subtotal, offer, net, shipping, total: net + (shipping || 0), count: lines.reduce((s, l) => s + l.qty, 0) };
  };
  let cartRun = 0;
  async function renderCart() {
    const box = $('#cartItems'); if (!box) return;
    const run = ++cartRun;
    const [lines, cfg, list, gl] = await Promise.all([cartLines(), config(), areas(), govs()]);
    const q = await cartOffers(lines);
    if (run !== cartRun) return; // a newer update has taken over
    // With an area list or governorate prices, delivery depends on where it goes, chosen at checkout.
    const t = totals(lines, cfg, list.length || gl.some(g => g.price !== null) ? null : undefined, q.discount);
    box.innerHTML = lines.length ? lines.map(({ p, v, key, qty, price: pr }) => `<div class="ci"><a class="thumb ph-${esc(p.category)}" href="${url(p)}" aria-label="${esc(pname(p))}">${media(v?.image ? { ...p, image: v.image } : p)}</a>
      <div class="ci-m"><b>${esc(pname(p))}</b>${v ? `<span class="ci-v" translate="no">${esc(vlabel(v))}</span>` : ''}<small>${esc(p.brand)} · ${fmt(pr)}</small></div>
      <div class="qt"><button data-cq="${esc(key)}" data-d="-1" aria-label="Remove one ${esc(pname(p))}">−</button><span>${qty}</span><button data-cq="${esc(key)}" data-d="1" aria-label="Add one ${esc(pname(p))}">+</button></div></div>`).join('')
      : `<div class="empty"><h3>Your cart is empty</h3><p>Find something you’ll love.</p><p style="margin-top:14px"><a class="btn dk" href="shop.html">Browse products</a></p></div>`;
    $$('.cart-count').forEach(el => el.textContent = t.count);
    $('#cartFoot').hidden = !lines.length;
    $('#cartSub').textContent = fmt(t.subtotal);
    $('#cartOffers').innerHTML = offerLines(q);
    $('#cartShip').textContent = t.shipping === null ? 'At checkout' : t.shipping ? fmt(t.shipping) : 'Free';
    $('#cartTotal').textContent = fmt(t.total);
    const left = cfg.freeShippingOver - t.net;
    $('#shipBar').hidden = !lines.length || !isFinite(cfg.freeShippingOver);
    $('#shipMsg').textContent = left > 0 ? `Add ${fmt(left)} more for free delivery` : 'You’ve unlocked free delivery';
    $('#shipFill').style.width = Math.min(100, (t.net / cfg.freeShippingOver) * 100) + '%';
    document.dispatchEvent(new CustomEvent('alola:cart'));
  }
  let lastFocus;
  /** Keeps Tab and Shift+Tab inside an open dialog. */
  function trapFocus(e, box) {
    const items = $$('a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])', box).filter(el => el.offsetParent !== null);
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  function openCart(on) {
    const dr = $('#cartDrawer');
    dr.classList.toggle('on', on); $('#overlay').classList.toggle('on', on);
    // Wait a frame: the drawer's buttons only become visible, and so focusable, once it starts opening.
    if (on) { lastFocus = document.activeElement; requestAnimationFrame(() => requestAnimationFrame(() => $('#cartClose').focus())); } else if (dr.contains(document.activeElement)) lastFocus?.focus();
  }
  function flyToCart(fromEl) {
    if (reduced || !fromEl) return;
    const target = $('#cartBtn'); if (!target) return;
    const a = fromEl.getBoundingClientRect(), b = target.getBoundingClientRect();
    const f = document.createElement('div'); f.className = 'fly'; f.setAttribute('aria-hidden', 'true');
    f.innerHTML = fromEl.innerHTML; f.style.left = a.left + a.width / 2 - 45 + 'px'; f.style.top = a.top + a.height / 2 - 45 + 'px';
    document.body.append(f);
    const dx = b.left + b.width / 2 - (a.left + a.width / 2), dy = b.top + b.height / 2 - (a.top + a.height / 2);
    f.animate([{ transform: 'none', opacity: 1 }, { transform: `translate(${dx * .6}px,${dy * .45 - 40}px) scale(.8) rotate(-12deg)`, opacity: 1, offset: .55 }, { transform: `translate(${dx}px,${dy}px) scale(.18) rotate(-20deg)`, opacity: .3 }], { duration: 760, easing: 'cubic-bezier(.45,.05,.3,1)' }).onfinish = () => {
      f.remove();
      $$('.cart-count').forEach(c => c.animate([{ transform: 'scale(1.7)' }, { transform: 'scale(1)' }], { duration: 320, easing: 'cubic-bezier(.2,.8,.2,1)' }));
    };
  }

  // ------------------------------------------------ toast
  let toastTimer;
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('on');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 2400);
  }

  // ------------------------------------------------ page chrome
  function mountChrome(active) {
    const home = active === 'home' ? '' : './';
    const head = document.createElement('div');
    const main = $('main');
    if (main) { main.id ||= 'main'; main.tabIndex = -1; }
    head.innerHTML = `<a class="skip" href="#${main ? main.id : 'main'}">Skip to content</a><div class="promo" id="promo">Free delivery on orders over <b>1,000&nbsp;EGP</b> · Cash on delivery across Egypt</div>
    <header class="nav" id="navbar"><div id="bar"></div>
      <a class="logo" href="./" aria-label="Alola home"><img src="assets/logo.png" alt="Alola" width="128" height="46"></a>
      <nav class="links" id="links" aria-label="Main"><span class="ind" id="ind"></span>
        <a href="shop.html"${active === 'shop' ? ' class="cur"' : ''}>All products</a><a href="${home}#featured">Featured</a><a href="${home}#brands">Brands</a><a href="${home}#why">Why Alola</a><a href="#contact">Contact</a></nav>
      <div class="nav-r">
        <button class="icon-btn" id="searchBtn" type="button" aria-label="Search products" aria-haspopup="dialog">${ICON.search}</button>
        <button class="icon-btn lang-btn" id="langBtn" lang="${T.ar ? 'en' : 'ar'}" aria-label="${T.ar ? 'Switch to English' : 'التبديل إلى العربية'}">${T.ar ? 'English' : 'العربية'}</button>
        <a class="icon-btn" href="account.html" aria-label="My account"${active === 'account' ? ' aria-current="page"' : ''}>${ICON.user}</a>
        <button class="cart" id="cartBtn" aria-label="Open cart"><span class="lbl">Cart</span> <i class="cart-count">0</i></button>
        <button class="icon-btn burger" id="burger" aria-label="Menu" aria-expanded="false">${ICON.menu}</button>
      </div></header>`;
    document.body.prepend(...head.children);

    const tail = document.createElement('div');
    tail.innerHTML = `<footer class="ft"><div class="ft-g">
        <div><img src="assets/logo.png" alt="Alola" width="122" height="44"><p>Skincare, makeup, hair and fragrance from brands you trust, delivered across Egypt.</p></div>
        <div><h4>Shop</h4><a href="shop.html">All products</a><a href="shop.html?category=Skincare">Skincare</a><a href="shop.html?category=Makeup">Makeup</a><a href="shop.html?category=Hair">Hair</a><a href="shop.html?category=Fragrance">Fragrance</a></div>
        <div><h4>Help</h4><a href="returns.html">Returns & exchanges</a><a href="privacy.html">Privacy policy</a><a href="account.html">My account</a><a href="./#why">Why Alola</a><a href="./#brands">Brands</a></div>
        <div id="contact"><h4>Contact us</h4><a href="tel:+201040599592" dir="ltr" translate="no">010 4059 9592</a><a href="https://www.instagram.com/al.olastore/" target="_blank" rel="noopener">Instagram</a><a href="https://www.facebook.com/share/SR6L1EzYvHwFtbNG/" target="_blank" rel="noopener">Facebook</a><a href="https://www.tiktok.com/@al.ola_store" target="_blank" rel="noopener">TikTok</a>
          <a href="https://www.google.com/maps?q=31.028670,31.364985" target="_blank" rel="noopener">Taqsim Khattab branch, Mansoura</a><a href="https://www.google.com/maps?q=31.035461,31.366884" target="_blank" rel="noopener">El Teraa branch, Mansoura</a></div>
      </div><div class="ft-b"><span>© ${new Date().getFullYear()} Alola Cosmetics · <a href="admin/">Staff login</a></span><span>Prices include VAT · Cash on delivery · Delivery within Egypt only</span><button class="lang-link" id="langFoot" lang="${T.ar ? 'en' : 'ar'}">${T.ar ? 'English' : 'العربية'}</button></div></footer>
      <div class="ov" id="overlay"></div>
      <aside class="dr" id="cartDrawer" role="dialog" aria-modal="true" aria-labelledby="cartTitle"><div class="dh"><h3 id="cartTitle">Your cart</h3><button class="icon-btn" id="cartClose" aria-label="Close cart">${ICON.close}</button></div>
        <div class="ship" id="shipBar" hidden><span id="shipMsg"></span><i><u id="shipFill" style="width:0"></u></i></div>
        <div id="cartItems"></div>
        <div id="cartFoot" hidden><div style="height:10px"></div><div class="tot"><span>Subtotal</span><span id="cartSub"></span></div><div id="cartOffers"></div><div class="tot"><span>Delivery</span><span id="cartShip"></span></div><div class="tot g"><span>Total</span><span id="cartTotal"></span></div><a class="btn ro" style="width:100%" href="checkout.html">Checkout ${ICON.arrow}</a></div>
      </aside>
      <div class="toast" id="toast" role="status" aria-live="polite"></div>`;
    document.body.append(...tail.children);

    $('#langBtn').onclick = $('#langFoot').onclick = () => T.set(T.ar ? 'en' : 'ar');
    initSearch(); initPromo();

    // nav behaviour
    const ind = $('#ind');
    $$('#links a').forEach(a => a.addEventListener('mouseenter', () => { ind.style.left = a.offsetLeft + 'px'; ind.style.width = a.offsetWidth + 'px'; ind.style.opacity = 1; }));
    $('#links').addEventListener('mouseleave', () => ind.style.opacity = 0);
    const burger = $('#burger'), links = $('#links');
    const setMenu = on => { links.classList.toggle('open', on); burger.innerHTML = on ? ICON.close : ICON.menu; burger.setAttribute('aria-expanded', on); };
    burger.onclick = () => setMenu(!links.classList.contains('open'));
    links.addEventListener('click', () => setMenu(false));
    const nav = $('#navbar'), bar = $('#bar');
    const onScroll = () => {
      const d = document.documentElement;
      nav.classList.toggle('sc', scrollY > 30);
      bar.style.width = (scrollY / Math.max(1, d.scrollHeight - innerHeight)) * 100 + '%';
    };
    addEventListener('scroll', onScroll, { passive: true }); onScroll();

    // cart + delegated product actions
    $('#cartBtn').onclick = () => openCart(true);
    $('#cartClose').onclick = $('#overlay').onclick = () => openCart(false);
    addEventListener('keydown', e => {
      if (e.key === 'Escape') { openCart(false); document.dispatchEvent(new CustomEvent('alola:esc')); }
      if (e.key === 'Tab' && $('#cartDrawer').classList.contains('on')) trapFocus(e, $('#cartDrawer'));
    });
    document.addEventListener('click', async e => {
      const add = e.target.closest('[data-add]');
      if (add) {
        e.preventDefault();
        const from = add.closest('.card')?.querySelector('.media');
        if (await addToCart(Number(add.dataset.add))) { flyToCart(from); toast('Added to cart'); }
        return;
      }
      const heart = e.target.closest('[data-heart]');
      if (heart) {
        e.preventDefault();
        const on = toggleSaved(Number(heart.dataset.heart));
        heart.classList.toggle('on', on); heart.setAttribute('aria-pressed', on);
        toast(on ? 'Saved to your list' : 'Removed from your list');
        return;
      }
      const cq = e.target.closest('[data-cq]');
      if (cq) {
        const key = cq.dataset.cq, d = Number(cq.dataset.d);
        const c = getCart(), line = (await cartLines()).find(l => l.key === key);
        const next = (c[key] || 0) + d;
        if (d > 0 && line && next > line.stock) return toast(`Only ${line.stock} left in stock`);
        if (next <= 0) delete c[key]; else c[key] = next;
        setCart(c);
      }
    });
    renderCart().catch(() => {});
    addEventListener('storage', e => { if (e.key === 'alola_cart') renderCart(); });
  }

  // ------------------------------------------------ search
  /** Lower-cases and flattens spelling, so أ/إ/آ, ى/ي, ة/ه, accents, Arabic digits and punctuation never block a match. */
  const norm = s => String(s ?? '').toLowerCase().normalize('NFKD')
    .replace(/[\u0660-\u0669]/g, d => d.charCodeAt(0) - 0x660)
    .replace(/[\u064B-\u065F\u0670\u0640\u0300-\u036F]/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627').replace(/\u0649/g, '\u064A').replace(/\u0629/g, '\u0647').replace(/\u0624/g, '\u0648').replace(/\u0626/g, '\u064A')
    .replace(/[^a-z0-9\u0621-\u064A]+/g, ' ').trim();
  const CAT_AR = { Skincare: 'العناية بالبشرة بشرة', Makeup: 'مكياج ميك اب', Hair: 'شعر', Fragrance: 'عطر عطور برفان', 'Baby care': 'العناية بالطفل بيبي اطفال طفل مواليد', Accessories: 'اكسسوارات اكسسوار' };
  const hayCache = new WeakMap();
  const hayOf = p => {
    let h = hayCache.get(p);
    if (!h) {
      const all = norm(`${p.name} ${p.name_ar || ''} ${p.brand} ${p.category} ${CAT_AR[p.category] || ''} ${p.tag || ''}`);
      h = { name: norm(`${p.name} ${p.name_ar || ''}`), brand: norm(p.brand), all, flat: all.replace(/ /g, '') };
      hayCache.set(p, h);
    }
    return h;
  };
  /** 0 = no match; higher = better match. Every word typed must be found, in any order. */
  function score(p, query) {
    const q = norm(query);
    if (!q) return 1;
    const h = hayOf(p), words = q.split(' ');
    if (!(words.every(w => h.all.includes(w)) || h.flat.includes(q.replace(/ /g, '')))) return 0;
    let s = 1;
    if (h.name.startsWith(q)) s += 6;
    if (h.brand.startsWith(q)) s += 5;
    for (const w of words) { if ((' ' + h.name).includes(' ' + w)) s += 2; if ((' ' + h.brand).includes(' ' + w)) s += 2; }
    return s + (p.stock > 0 ? .5 : 0);
  }

  /** The search panel behind the header's magnifier: works on every page, on computers and phones. */
  function initSearch() {
    const btn = $('#searchBtn'); if (!btn) return;
    const ar = !!T.ar;
    const txt = {
      ph: ar ? 'ابحثي عن منتج أو ماركة…' : 'Search products or brands…', close: ar ? 'إغلاق البحث' : 'Close search',
      cats: ar ? 'الأقسام' : 'Categories', brands: ar ? 'الماركات' : 'Brands', none: ar ? 'لا توجد نتائج لـ' : 'No results for',
      tryAgain: ar ? 'جرّبي كلمة أخرى أو تصفحي كل المنتجات.' : 'Try another word, or browse everything.',
      all: n => ar ? `عرض كل النتائج (${n})` : `See all ${n} results`, browse: ar ? 'تصفحي كل المنتجات' : 'Browse all products',
      loading: ar ? 'جارٍ التحميل…' : 'Loading…', err: ar ? 'تعذر تحميل المنتجات. يرجى تحديث الصفحة.' : 'Products could not be loaded. Please refresh the page.',
      sold: ar ? 'نفد' : 'Sold out',
    };
    const root = document.createElement('div');
    root.className = 'sx'; root.hidden = true;
    root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', 'Search products');
    root.innerHTML = `<div class="sx-bg" data-sx-close></div><div class="sx-box">
      <form class="sx-form" role="search" action="shop.html" method="get">${ICON.search}
        <input class="sx-in" name="q" type="search" dir="auto" placeholder="${esc(txt.ph)}" aria-label="Search products" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="search" inputmode="search">
        <button class="icon-btn sx-x" type="button" data-sx-close aria-label="${esc(txt.close)}">${ICON.close}</button></form>
      <div class="sx-body" aria-live="polite"></div></div>`;
    document.body.append(root);
    const form = $('.sx-form', root), input = $('.sx-in', root), body = $('.sx-body', root);
    let list = null, failed = false, drawTimer, trackTimer, lastTracked = '';

    const chips = () => {
      const counts = {}; (list || []).forEach(p => { counts[p.brand] = (counts[p.brand] || 0) + 1; });
      const brands = Object.keys(counts).sort((a, b) => counts[b] - counts[a]).slice(0, 10);
      return `<div class="sx-h">${txt.cats}</div><div class="sx-chips">${['Skincare', 'Makeup', 'Hair', 'Fragrance', 'Baby care', 'Accessories'].map(c => `<a class="sx-chip" href="shop.html?category=${encodeURIComponent(c)}">${esc(T.t(c))}</a>`).join('')}</div>`
        + (brands.length ? `<div class="sx-h">${txt.brands}</div><div class="sx-chips">${brands.map(b => `<a class="sx-chip" translate="no" href="shop.html?brand=${encodeURIComponent(b)}">${esc(b)}</a>`).join('')}</div>` : '');
    };
    const row = p => `<a class="sx-r" href="${url(p)}"><div class="sx-t ph-${esc(p.category)}">${media(p)}</div>
      <div class="sx-m"><div class="br" translate="no">${esc(p.brand)}</div><b>${esc(pname(p))}</b></div>
      <div class="sx-p">${p.stock <= 0 ? `<span class="sx-so">${txt.sold}</span>` : price(p)}</div></a>`;
    function track(q, n) {
      clearTimeout(trackTimer);
      if (q.length < 2 || q === lastTracked) return;
      trackTimer = setTimeout(() => { lastTracked = q; window.AlolaTrack?.send('search', { query: q, results: n }); }, 1500);
    }
    function draw() {
      const q = input.value.trim();
      if (failed) { body.innerHTML = `<div class="sx-empty">${txt.err}</div>`; return; }
      if (!list) { body.innerHTML = `<div class="sx-empty">${txt.loading}</div>`; return; }
      if (!q) { body.innerHTML = chips(); return; }
      const hits = list.map(p => [p, score(p, q)]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1] || (b[0].featured ? 1 : 0) - (a[0].featured ? 1 : 0));
      if (!hits.length) {
        body.innerHTML = `<div class="sx-empty"><b>${txt.none} “${esc(q)}”</b><p>${txt.tryAgain}</p><p style="margin-top:14px"><a class="btn dk" href="shop.html">${txt.browse}</a></p></div>`;
        track(q, 0); return;
      }
      body.innerHTML = hits.slice(0, 8).map(([p]) => row(p)).join('')
        + (hits.length > 8 ? `<a class="btn dk sx-all" href="shop.html?q=${encodeURIComponent(q)}">${txt.all(hits.length)}</a>` : '');
      track(q, hits.length);
    }
    function open() {
      root.hidden = false;
      document.documentElement.classList.add('sx-lock');
      input.focus(); // inside the tap itself, so phones open the keyboard
      draw();
    }
    function close() {
      if (root.hidden) return;
      root.hidden = true;
      document.documentElement.classList.remove('sx-lock');
      btn.focus();
    }
    products().then(l => { list = l; if (!root.hidden) draw(); }).catch(() => { failed = true; if (!root.hidden) draw(); });
    btn.addEventListener('click', open);
    root.addEventListener('click', e => { if (e.target.closest('[data-sx-close]')) close(); });
    input.addEventListener('input', () => { clearTimeout(drawTimer); drawTimer = setTimeout(draw, 60); });
    form.addEventListener('submit', e => { if (!input.value.trim()) e.preventDefault(); }); // otherwise the page's own search shows every result
    addEventListener('keydown', e => {
      if (root.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'Tab') { trapFocus(e, $('.sx-box', root)); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const items = $$('.sx-r, .sx-chip, .sx-all', root); if (!items.length) return;
        e.preventDefault();
        const i = items.indexOf(document.activeElement);
        const next = e.key === 'ArrowDown' ? (i + 1) % items.length : i - 1;
        (next < 0 ? input : items[next]).focus();
      }
    });
  }

  // ------------------------------------------------ the thin bar at the very top: its wording is set in the dashboard's Home page tab
  let promoOriginal = null;
  function drawPromo(p, free) {
    const el = $('#promo'); if (!el) return;
    const off = free === false, amount = typeof free === 'number' ? fmt(free) : '';
    if (p && p.enabled === false) { el.hidden = true; return; }
    el.hidden = false;
    const text = p ? ((T.ar && (p.text_ar || '').trim()) || p.text || '').trim() : '';
    if (text) { if (promoOriginal === null) promoOriginal = el.innerHTML; el.textContent = text.replace(/\{free\}/g, amount || fmt(1000)); return; }
    if (promoOriginal !== null) { el.innerHTML = promoOriginal; promoOriginal = null; }
    if (off) { promoOriginal = el.innerHTML; el.textContent = T.ar ? 'الدفع عند الاستلام في كل مصر' : 'Cash on delivery across Egypt'; return; } // free delivery is switched off
    const b = $('b', el); if (b && amount) b.textContent = amount; // the standard wording follows the free delivery amount
  }
  function initPromo() {
    let last = null; try { last = JSON.parse(localStorage.getItem('alola_promo')); } catch {}
    if (last) drawPromo(last.promo, last.free); // the last version, so a returning visitor doesn't see the old wording flash first
    config().then(c => {
      const free = c.freeShippingOn ? c.freeShippingOver : false;
      try { localStorage.setItem('alola_promo', JSON.stringify({ promo: c.promo, free })); } catch {}
      drawPromo(c.promo, free);
    }).catch(() => {});
  }

  // ------------------------------------------------ scroll reveals
  const io = 'IntersectionObserver' in window ? new IntersectionObserver(es => es.forEach(x => {
    if (!x.isIntersecting) return;
    x.target.classList.add('on');
    x.target.querySelectorAll('[data-count]').forEach(countUp);
    io.unobserve(x.target);
  }), { threshold: .12 }) : null;
  function reveal(root = document) {
    $$('.rev:not(.on)', root).forEach(el => {
      if (!el.style.getPropertyValue('--d') && el.parentElement) {
        const sibs = [...el.parentElement.children].filter(c => c.classList.contains('rev'));
        el.style.setProperty('--d', Math.max(0, sibs.indexOf(el)));
      }
      io ? io.observe(el) : el.classList.add('on');
    });
  }
  function countUp(el) {
    const n = Number(el.dataset.count), suf = el.dataset.suffix || '';
    if (reduced) { el.textContent = n.toLocaleString('en-US') + suf; return; }
    const t0 = performance.now();
    const f = t => {
      const k = Math.min((t - t0) / 1400, 1);
      el.textContent = Math.round(n * (1 - Math.pow(1 - k, 3))).toLocaleString('en-US') + suf;
      if (k < 1) requestAnimationFrame(f);
    };
    requestAnimationFrame(f);
  }

  return { $, $$, esc, fmt, norm, score, loc, pname, products, config, subscribe, brandLogos, GOVERNORATES, areas, areaFields, wireAreas, govs, govFields, wireGovs, govLabel, offersFor, offerBadge, cartOffers, cartItems, offerLines, media, card, rating, price, hasVars, vlabel, vprice, vcompare, url, slug, tagHtml, saved, getCart, setCart, addToCart, cartLines, totals, openCart, flyToCart, toast, mountChrome, reveal, renderCart, ICON, reduced };
})();
