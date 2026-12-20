# Alola store

**Live site:** https://alola-store.com (Hostinger, deployed from the `hostinger` branch). The old GitHub Pages address forwards there.

A cosmetics store and admin dashboard. The site is static files hosted on **GitHub Pages**. Data, admin login, photo storage and live order notifications run on **Supabase**.

## What's included

**Store:** landing page, all-products page with search and filters, product pages, cart, and cash-on-delivery checkout.

**Arabic version:** a language button in the header switches the store between English and Arabic, with a right-to-left layout. First-time visitors get Arabic if their browser is set to it. Translations of site text are in `public/js/i18n.js`, and Arabic product text is edited in the dashboard.

**Customer accounts:** sign up and log in, saved name, phone and delivery address filled in at checkout, order history with status, and password change and reset. Guest checkout still works. No card details are collected or stored.

**Dashboard (`/admin/`):**
- Revenue per day and per month, orders, number of clients, top products and low stock
- Analytics for ads: visitors, conversion rate, revenue per visit, the shopping funnel, where visitors come from (Facebook, Instagram, TikTok, Google, ad campaigns), products with many views but few sales, searches with no results, governorates, devices, language, best hours to post, new vs returning clients and discount codes. Includes an ad link builder (UTM links) and CSV downloads of clients for custom audiences. Visits are tracked anonymously by `public/js/track.js`: a random id per browser, no names, emails or IP addresses
- Pop-ups set up in the dashboard: an offer with a button, a discount code with a Copy button, or an email sign-up, as a window in the middle or a card in the corner. Each one chooses its pages (never checkout), when it opens (after some seconds, after scrolling, or when leaving), how often, first-time or returning visitors, phones or computers, start and end times and a priority. English and Arabic text and pictures, a Preview button, and 30-day view, click and sign-up counts. The Analytics tab shows each pop-up's views, clicks, new emails, and the orders and revenue from visits that clicked it, plus email sign-ups (how many came from pop-ups) and a download of the email list with where each email came from. Shown by `public/js/popup.js`
- Delivery prices: checkout asks for the governorate and the city or area, and charges the price set for that governorate (Orders > Shipping; empty uses the standard fee, and orders over the free delivery limit stay free). Orders are handed to the courier by hand; the dashboard has no courier link. The older PostEx link (`supabase/functions/postex`) is not used.
- Offers (dashboard > Offers) apply by themselves in the cart, no code needed: buy X get Y at a % off (100% = free), any N items for a set price, spend-and-save (% or amount off), and a free gift product. Each can be limited to brands, categories or chosen products, scheduled, prioritised, and allowed or refused together with discount codes. The database works out every discount in `compute_offers()`; the cart, checkout, receipts, the order page and the customer's order history show it.
- Dashboard logins have a role in the `admins` table: `owner` (everything) or `staff` (Orders, Products, Customers, Discounts, Offers and Home page, including prices, adding and deleting products and the item sheet: no Overview, Analytics, customer spend, stock-sync setup, pop-ups, themes or settings). The database enforces the same limits. Add a login in Supabase > Authentication > Users, then: `insert into admins (user_id, role) select id, 'staff' from auth.users where email = '...';`
- Orders: search, view details and change status
- Products: add, edit, hide or delete, with photo upload
- Update from sheet: upload the item sheet exported from the shop's stock system (Excel, CSV or PDF). Products are matched by product code (كود الصنف), and their price (سعر البيع) and stock (الرصيد or الكمية) are updated after you check a preview of every change
- Automatic stock sync: the **Alola Stock Sync** program on the shop PC opens E-Stock every 30 minutes, exports the stock and updates it on the website by product code. It uses a sync key made in the dashboard (Products > Update from sheet), which can only change stock. Setup is in `stock-sync/README.md`
- Customers: contact details, total spent and order history
- Live new-order alerts: bell counter, pop-up, sound, tab title count and optional desktop alerts
- Discount codes: a percentage off, an amount off or free delivery, with optional minimum order, usage limit and expiry date
- Brand logos (Home page tab): upload each brand's logo for the home page's "Shop by brand" section, which lists brands under each category they sell in
- Categories: Skincare, Makeup, Hair, Fragrance, Baby care and Accessories (a CHECK on `products.category` in `supabase/schema.sql`; add new ones there, in the dashboard lists in `public/admin/admin.js`, and in `shop.js`, `home.js`, `i18n.js` and the `CAT_AR` list in `common.js`)
- More product photos: up to 8 extra photos per product (Products > edit > More photos), shown as thumbnails under the main photo on the product page, with swipe on phones
- Each variation (Products > edit > Variations) can have its own main photo plus extra photos; the product page switches to them when that variation is chosen (a variation without photos shows the product's)
- Home page tab, besides the boxes: untick **Show this box** to remove a small box (the others grow to fill the space), edit the **Top bar** wording in English and Arabic (`{free}` stands for the free delivery amount), and set the **Free delivery** amount or switch free delivery off
- Search: the header magnifier opens a search panel on every page (live results; Arabic spelling variants and accents are ignored); the shop page has its own always-visible search box
- Home page: edit the three boxes at the top of the home page for offers and ads: text in English and Arabic, buttons and links, a picture (in the drawing's place or filling the box) and a background colour, or full-box banner pictures that play as a slideshow (with Arabic versions and links), with a preview before saving
- Themes: switch the live store between the normal look, New Year, Halloween, Ramadan and Eid, straight away or scheduled for set dates

## How it fits together

```
Shopper's browser ──> GitHub Pages (HTML, CSS, JS)
        │
        └── place order ──> Supabase ──> live notification ──> Dashboard
```

The public key in `public/js/config.js` is safe to publish. Access rules in `supabase/schema.sql` limit shoppers to reading live products, placing orders and joining the newsletter. Prices, stock and totals are checked in the database, not the browser. Client and order data can only be read by accounts listed in the `admins` table.

**Never commit the `service_role` key or a database password.**

## Project layout

```
public/            The website GitHub Pages serves
  js/config.js     Supabase project URL and public key
  admin/           Dashboard
  vendor/          Supabase browser library (v2.118.0)
supabase/          Database schema, sample data and cleanup
test/              Database tests
scripts/serve.js   Local development server
stock-sync/        Windows program that sends E-Stock's stock to the store every 30 minutes
```

## Changing the live site

**Edit the files in this repository, never the files on Hostinger.** Every push to `main` (and a daily run at 01:30 UTC) rebuilds the site and Hostinger replaces everything in `public_html` with it, so changes made directly on the server disappear within a day.

Database changes are applied in Supabase (SQL editor) and kept in `supabase/schema.sql`; `supabase/migration-storefront-extras.sql` adds the categories, extra photos, top bar and free delivery switch to a database that already exists, and `supabase/migration-variant-photos.sql` adds the photos of each variation.
