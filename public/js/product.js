// Product detail page.
(async function () {
  const { $, $$, esc, card, media } = A;
  A.mountChrome('shop');
  const root = $('#pd');
  // Product pages are /<name>-<id>.html; the older product.html?id= links still work.
  const id = Number(new URLSearchParams(location.search).get('id') || (location.pathname.match(/-(\d+)\.html$/) || [])[1]);
  const notFound = () => { root.innerHTML = `<div class="empty"><h3>Product not found</h3><p>It may have been removed from the store.</p><p style="margin-top:14px"><a class="btn dk" href="shop.html">Browse all products</a></p></div>`; };

  let products;
  try { products = await A.products(); } catch { return notFound(); }
  const p = products.find(x => x.id === id);
  if (!p) return notFound();
  document.title = `${A.pname(p)} | ${T.ar ? 'العلا' : 'Alola'}`;
  const canon = document.querySelector('link[rel=canonical]') || document.head.appendChild(Object.assign(document.createElement('link'), { rel: 'canonical' }));
  canon.href = `https://alola-store.com/${A.slug(p)}.html`;
  window.AlolaTrack?.send('product_view', { product_id: p.id });
  const description = A.loc(p, 'description'), howTo = A.loc(p, 'how_to');

  const related = products.filter(x => x.id !== p.id).sort((a, b) => (b.category === p.category) - (a.category === p.category)).slice(0, 4);
  const stockOf = n => n <= 0 ? ['out', 'Sold out'] : n <= 10 ? ['low', `Only ${n} left`] : ['', 'In stock'];
  const stock = stockOf(p.stock);
  // A product with variations: one row of choices per option (e.g. Size, then Colour).
  const multi = A.hasVars(p);
  const optVals = multi ? p.options.map((_, k) => [...new Set(p.variants.map(v => v.opts[k]))]) : [];
  const askedV = Number(new URLSearchParams(location.search).get('v'));
  let cur = multi ? (p.variants.find(v => v.id === askedV) || p.variants.find(v => v.stock > 0) || p.variants[0]) : null;
  const pick = multi ? `<div class="vpick">${p.options.map((o, k) => `<div class="vp-row" role="group" aria-label="${esc(o)}">
      <div class="vp-l"><span>${esc(o)}</span>: <b id="vpv${k}" translate="no"></b></div>
      <div class="vp-b">${optVals[k].map(x => `<button type="button" class="vbtn" data-vo="${k}" data-vv="${esc(x)}" translate="no">${esc(x)}</button>`).join('')}</div></div>`).join('')}</div>` : '';
  const tabs = [];
  if (description) tabs.push(['Description', `<p>${esc(description)}</p>`]);
  if (howTo) tabs.push(['How to use', `<p>${esc(howTo)}</p>`]);
  if (p.ingredients) tabs.push(['Ingredients', `<p>${esc(p.ingredients)}</p><p style="color:var(--mute);margin-top:10px;font-size:13px">Always check the packaging for the most up-to-date ingredient list.</p>`]);

  root.innerHTML = `<a class="crumb" href="shop.html">${A.ICON.back} All products</a>
    <div class="pdg">
      <div class="gcol"><div class="gm ph-${esc(p.category)}" id="gallery">${A.tagHtml(p)}<button class="heart${A.saved().includes(p.id) ? ' on' : ''}" data-heart="${p.id}" aria-label="Save ${esc(A.pname(p))}" aria-pressed="${A.saved().includes(p.id)}">${A.ICON.heart}</button>${media(p)}</div><div class="gthumbs" id="gthumbs" hidden></div></div>
      <div class="pdi">
        <div class="br"><a href="shop.html?brand=${encodeURIComponent(p.brand)}">${esc(p.brand)}</a> · <a href="shop.html?category=${encodeURIComponent(p.category)}">${esc(p.category)}</a></div>
        <h1>${esc(A.pname(p))}</h1>
        ${A.rating(p)}
        <div class="pp" id="pp">${A.price(p, cur)}</div>
        ${A.offersFor(p).length && p.stock > 0 ? `<div class="ofr-list">${A.offersFor(p).map(o => `<div class="ofr big">${A.ICON.gift}<span>${esc((T.ar && o.title_ar) || o.title)}</span></div>`).join('')}</div>` : ''}
        <div class="stk ${stock[0]}" id="stk"><i></i>${stock[1]} · VAT included</div>
        ${pick}
        ${description ? `<p style="color:var(--mute);max-width:520px">${esc(description)}</p>` : ''}
        <div class="buy">
          <div class="qs" role="group" aria-label="Quantity"><button id="qMinus" aria-label="Decrease quantity">−</button><b id="qVal" aria-live="polite">1</b><button id="qPlus" aria-label="Increase quantity">+</button></div>
          <button class="btn ro" id="addBtn" style="padding:14px 34px" ${p.stock <= 0 ? 'disabled' : ''}>${p.stock <= 0 ? 'Sold out' : 'Add to cart'}</button>
        </div>
        <div class="ben"><div>${A.ICON.check}Live stock</div><div>${A.ICON.truck}Delivery in 3–4 days across Egypt</div><div>${A.ICON.cash}Cash on delivery</div><div>${A.ICON.leaf}100% authentic</div></div>
      </div>
    </div>
    ${tabs.length ? `<div class="tabs" role="tablist">` : '<div hidden>'}${tabs.map(([t], i) => `<button role="tab" id="tab${i}" aria-controls="panel${i}" aria-selected="${!i}">${t}</button>`).join('')}</div>
    ${tabs.map(([, h], i) => `<div class="tp" role="tabpanel" id="panel${i}" aria-labelledby="tab${i}" ${i ? 'hidden' : ''}>${h}</div>`).join('')}
    ${related.length ? `<section style="padding-top:30px"><div class="sh"><h2 style="font-size:34px">You may also like</h2></div><div class="grid">${related.map(card).join('')}</div></section>` : ''}`;

  let qty = 1;
  const left = () => (cur ? cur.stock : p.stock);
  const setQty = n => { qty = Math.max(1, Math.min(n, Math.max(1, left()))); $('#qVal').textContent = qty; };
  $('#qMinus').onclick = () => setQty(qty - 1);
  $('#qPlus').onclick = () => { if (qty >= left()) A.toast(`Only ${left()} in stock`); setQty(qty + 1); };
  $('#addBtn').onclick = async () => {
    if (await A.addToCart(p.id, qty, cur?.id)) { A.flyToCart($('#gallery .media')); A.toast('Added to cart'); setTimeout(() => A.openCart(true), 620); }
  };
  // More photos: the main photo (or the chosen variation's) first, then the extra ones.
  let pic = 0;
  // A variation with its own extra photos shows those; otherwise the product's.
  const pics = () => [cur?.image || p.image, ...(cur?.images?.length ? cur.images : p.images || [])].filter(Boolean);
  function showPic(i) {
    const list = pics(); pic = Math.max(0, Math.min(i, list.length - 1));
    const img = list[pic] || p.image;
    $('#gallery .media')?.replaceWith(Object.assign(document.createElement('div'), { innerHTML: media({ ...p, image: img }) }).firstElementChild);
    drawThumbs();
  }
  function drawThumbs() {
    const list = pics(), box = $('#gthumbs');
    box.hidden = list.length < 2;
    box.innerHTML = list.length < 2 ? '' : list.map((src, i) => `<button type="button" class="gt${i === pic ? ' on' : ''}" data-gt="${i}" aria-label="Photo ${i + 1} of ${list.length}" aria-current="${i === pic}"><img src="${esc(src)}" alt="" width="72" height="72" loading="lazy" decoding="async"></button>`).join('');
    $$('[data-gt]', box).forEach(b => b.onclick = () => showPic(Number(b.dataset.gt)));
  }
  function showVariant() {
    p.options.forEach((_, k) => { $(`#vpv${k}`).textContent = cur.opts[k]; });
    $$('.vbtn').forEach(b => {
      const k = Number(b.dataset.vo), want = cur.opts.map((x, j) => (j === k ? b.dataset.vv : x));
      const v = p.variants.find(x => x.opts.every((y, j) => y === want[j]));
      b.setAttribute('aria-pressed', cur.opts[k] === b.dataset.vv);
      b.classList.toggle('out', !v || v.stock <= 0);
    });
    $('#pp').innerHTML = A.price(p, cur);
    const s = stockOf(cur.stock);
    $('#stk').className = `stk ${s[0]}`; $('#stk').innerHTML = `<i></i>${s[1]} · VAT included`;
    $('#addBtn').disabled = cur.stock <= 0; $('#addBtn').textContent = cur.stock <= 0 ? 'Sold out' : 'Add to cart';
    showPic(0);
    setQty(qty);
    const u = new URL(location.href); u.searchParams.set('v', cur.id); history.replaceState(null, '', u);
  }
  if (multi) {
    $$('.vbtn').forEach(b => b.onclick = () => {
      const k = Number(b.dataset.vo), want = cur.opts.map((x, j) => (j === k ? b.dataset.vv : x));
      cur = p.variants.find(x => x.opts.every((y, j) => y === want[j]))
        || p.variants.find(x => x.opts[k] === b.dataset.vv && x.stock > 0) || p.variants.find(x => x.opts[k] === b.dataset.vv);
      showVariant();
    });
    showVariant();
  }
  drawThumbs();

  $$('[role=tab]').forEach((t, i) => t.onclick = () => {
    $$('[role=tab]').forEach((x, j) => x.setAttribute('aria-selected', i === j));
    $$('[role=tabpanel]').forEach((x, j) => x.hidden = i !== j);
  });

  // Hover zoom follows the cursor
  const g = $('#gallery'), m = () => $('.media', g);
  if (!A.reduced && matchMedia('(hover:hover)').matches) {
    g.addEventListener('mousemove', e => { const r = g.getBoundingClientRect(); m().style.transformOrigin = `${((e.clientX - r.left) / r.width) * 100}% ${((e.clientY - r.top) / r.height) * 100}%`; m().style.transform = 'scale(1.45)'; });
    g.addEventListener('mouseleave', () => { m().style.transform = ''; });
  }
  // Swipe through the photos on a phone.
  let sx = null;
  g.addEventListener('touchstart', e => { sx = e.touches[0].clientX; }, { passive: true });
  g.addEventListener('touchend', e => {
    if (sx === null) return;
    const dx = e.changedTouches[0].clientX - sx; sx = null;
    const n = pics().length;
    if (n > 1 && Math.abs(dx) > 40) showPic((pic + (dx < 0 ? 1 : -1) + n) % n);
  });
})();
