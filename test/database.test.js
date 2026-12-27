'use strict';
// Runs the real schema and seed in an in-memory Postgres, with Supabase's auth and storage stubbed,
// and checks store logic and access rules as each kind of visitor.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const ADMIN = '11111111-1111-1111-1111-111111111111';
const STRANGER = '22222222-2222-2222-2222-222222222222';
const sql = f => fs.readFileSync(path.join(__dirname, '..', 'supabase', f), 'utf8');
const SHOPPER_A = '33333333-3333-3333-3333-333333333333';
const SHOPPER_B = '44444444-4444-4444-4444-444444444444';
let db;

/** Runs a query as anon (no uid) or as a signed-in user, the way PostgREST would. */
async function as(role, uid, text, params = []) {
  await db.exec(`set role ${role}; select set_config('test.uid', '${uid || ''}', false);`);
  try { return (await db.query(text, params)).rows; }
  finally { await db.exec('reset role;'); }
}
const anon = (t, p) => as('anon', null, t, p);
const admin = (t, p) => as('authenticated', ADMIN, t, p);
const stranger = (t, p) => as('authenticated', STRANGER, t, p);
const one = async p => (await p)[0];
const buyer = { name: 'Test Buyer', phone: '01000000000', email: 'buyer@test.local', city: 'القاهرة', area_name: 'Nasr City', address: '1 Test Street, Apt 2' };
const order = payload => one(anon('select place_order($1::jsonb) r', [JSON.stringify({ ...buyer, ...payload })])).then(x => x.r);

before(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated; grant execute on function auth.uid() to anon, authenticated;
    grant usage on schema public to anon, authenticated;
    -- Supabase's default: new tables and functions are open unless schema.sql locks them down.
    alter default privileges in schema public grant all on tables to anon, authenticated;
    alter default privileges in schema public grant execute on functions to anon, authenticated;
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (bucket_id text, name text);
    alter table storage.objects enable row level security;
    create publication supabase_realtime;
  `);
  await db.exec(sql('schema.sql'));
  await db.exec(sql('seed.sql'));
  await db.query('insert into admins values ($1)', [ADMIN]);
  await db.query("insert into auth.users values ($1,'shopper.a@test.local'),($2,'shopper.b@test.local')", [SHOPPER_A, SHOPPER_B]);
});

test('shoppers see the 8 live products', async () => {
  assert.equal((await anon('select id from products')).length, 8);
  assert.equal((await one(anon('select shipping_fee, free_shipping_over from store_settings'))).shipping_fee, 60);
});

test('anonymous visitors cannot touch private data or call admin functions', async () => {
  for (const t of ['customers', 'orders', 'order_items', 'notifications', 'subscribers', 'admins', 'order_attempts']) {
    await assert.rejects(anon(`select * from ${t}`), /permission denied/, t);
  }
  await assert.rejects(anon("insert into products (name,brand,category,price) values ('Fake','Fake','Hair',1)"), /permission denied/);
  await assert.rejects(anon('update products set price = 1'), /permission denied/);
  await assert.rejects(anon('delete from products'), /permission denied/);
  for (const f of ['admin_analytics()', 'admin_list_orders()', 'admin_list_customers()', 'admin_list_products()', 'admin_get_order(1)', "admin_set_order_status(1,'cancelled')", 'admin_get_customer(1)']) {
    await assert.rejects(anon(`select ${f}`), /permission denied/, f);
  }
  for (const f of ['require_admin()', 'order_number(1)', 'like_pattern(\'x\')']) {
    await assert.rejects(anon(`select ${f}`), /permission denied/, f);
  }
});

test('a signed-in non-admin gets no admin access', async () => {
  for (const t of ['customers', 'orders', 'admins']) await assert.rejects(stranger(`select * from ${t}`), /permission denied/, t);
  assert.equal((await stranger('select * from notifications')).length, 0);
  await assert.rejects(stranger('select admin_analytics()'), /Not authorised/);
  await assert.rejects(stranger('select admin_list_customers()'), /Not authorised/);
  await assert.rejects(stranger("insert into products (name,brand,category,price) values ('Fake','Fake','Hair',1)"), /row-level security/);
  assert.equal((await stranger('update products set price = 1 returning id')).length, 0);
  assert.equal((await stranger('delete from products returning id')).length, 0);
  await assert.rejects(stranger("insert into storage.objects (bucket_id,name) values ('product-images','x.png')"), /permission denied|row-level security/);
});

test('an order uses database prices, reduces stock, and creates client and notification', async () => {
  const before = await one(anon('select * from products order by id limit 1'));
  const r = await order({ items: [{ id: Number(before.id), qty: 2, price: 1 }] });
  assert.equal(r.subtotal, before.price * 2);
  assert.equal(r.shipping, 0); // 1440 is over the free delivery limit
  assert.equal(r.total, r.subtotal);
  assert.equal((await one(anon('select stock from products where id=$1', [before.id]))).stock, before.stock - 2);

  const n = await one(admin('select * from notifications order by id desc limit 1'));
  assert.equal(n.title, `New order ${r.number}`);
  assert.equal(n.read, false);
  assert.match(n.body, /Test Buyer · 2 items · 1,440 EGP/);

  const list = (await one(admin("select admin_list_customers('buyer@test.local') r"))).r;
  assert.equal(list.total, 1);
  assert.equal(list.rows[0].order_count, 1);
  const customer = (await one(admin('select admin_get_customer($1) r', [list.rows[0].id]))).r;
  assert.equal(customer.orders[0].number, r.number);
});

test('small orders pay delivery; repeat clients are not duplicated', async () => {
  const cheap = await one(anon('select * from products order by price limit 1'));
  const r = await order({ name: 'Renamed Buyer', items: [{ id: Number(cheap.id), qty: 1 }] });
  assert.equal(r.shipping, 60);
  const list = (await one(admin("select admin_list_customers('buyer@test.local') r"))).r;
  assert.equal(list.total, 1);
  assert.equal(list.rows[0].name, 'Renamed Buyer');
});

test('bad orders are refused and change nothing', async () => {
  const p = await one(anon('select * from products order by id limit 1'));
  const item = [{ id: Number(p.id), qty: 1 }];
  await assert.rejects(order({ phone: 'abc', items: item }), e => e.message === 'Please check your details' && !!JSON.parse(e.detail).phone);
  await assert.rejects(order({ items: [] }), /cart is empty/);
  await assert.rejects(order({ items: 'nope' }), /cart is empty/);
  await assert.rejects(order({ items: [{ id: Number(p.id), qty: -5 }] }), /Invalid item/);
  await assert.rejects(order({ items: [{ id: Number(p.id), qty: 0 }] }), /Invalid item/);
  await assert.rejects(order({ items: [{ id: "1; drop table products", qty: 1 }] }), /Invalid item/);
  await assert.rejects(order({ items: [{ id: 99999, qty: 1 }] }), /no longer available/);
  await assert.rejects(order({ items: [{ id: Number(p.id), qty: 99 }] }), /Only \d+ left/);
  assert.equal((await one(anon('select stock from products where id=$1', [p.id]))).stock, p.stock);
});

test('cancelling restores stock and revenue; reopening takes them again', async () => {
  const p = await one(anon('select * from products where art=\'pump\''));
  const rev = async () => (await one(admin('select admin_analytics() r'))).r.today.revenue;
  const r0 = await rev();
  const placed = await order({ items: [{ id: Number(p.id), qty: 1 }] });
  const id = Number(placed.number.replace('ALO-', '')) - 10000;
  assert.equal(await rev(), r0 + placed.total);
  await admin("select admin_set_order_status($1,'cancelled')", [id]);
  assert.equal((await one(anon('select stock from products where id=$1', [p.id]))).stock, p.stock);
  assert.equal(await rev(), r0);
  await admin("select admin_set_order_status($1,'pending')", [id]);
  assert.equal((await one(anon('select stock from products where id=$1', [p.id]))).stock, p.stock - 1);
});

test('analytics has full series and the expected shape', async () => {
  const a = (await one(admin('select admin_analytics() r'))).r;
  assert.equal(a.daily.length, 90);
  assert.equal(a.monthly.length, 12);
  assert.ok(a.clients.total > 50);
  assert.ok(a.monthly.reduce((s, m) => s + m.revenue, 0) > 0);
  assert.deepEqual(Object.keys(a.statusCounts).sort(), ['cancelled', 'confirmed', 'delivered', 'pending', 'shipped']);
  assert.ok(a.topProducts.length > 0 && a.topProducts.length <= 5);
  assert.ok(a.recentOrders[0].number.startsWith('ALO-'));
});

test('order search finds by number, name and phone, and treats wildcards literally', async () => {
  const r = (await one(admin("select admin_list_orders('', '', 1) r"))).r;
  assert.equal(r.rows.length, 20);
  const first = r.rows[0];
  assert.equal((await one(admin('select admin_list_orders($1) r', [first.number]))).r.rows[0].id, first.id);
  assert.ok((await one(admin("select admin_list_orders('renamed') r"))).r.total >= 1);
  assert.equal((await one(admin("select admin_list_orders('%') r"))).r.total, 0);
  assert.ok((await one(admin("select admin_list_orders('', 'pending') r"))).r.rows.every(o => o.status === 'pending'));
  assert.equal((await one(admin("select admin_list_orders('', '', 2) r"))).r.page, 2);
});

test('customers can be sorted', async () => {
  for (const s of ['recent', 'spent', 'orders', 'name']) assert.equal((await one(admin("select admin_list_customers('', $1) r", [s]))).r.rows.length, 20);
  const rows = (await one(admin("select admin_list_customers('', 'spent') r"))).r.rows;
  assert.ok(rows[0].total_spent >= rows[1].total_spent);
});

test('admins manage products; hidden ones leave the store; orders survive deletion', async () => {
  const made = await one(admin("insert into products (name,brand,category,price,stock) values ('Test Balm','Alola','Skincare',100,5) returning *"));
  assert.equal((await anon('select id from products where id=$1', [made.id])).length, 1);
  await admin('update products set active=false where id=$1', [made.id]);
  assert.equal((await anon('select id from products where id=$1', [made.id])).length, 0);
  await assert.rejects(order({ items: [{ id: Number(made.id), qty: 1 }] }), /no longer available/);
  await assert.rejects(admin('update products set price=-1 where id=$1', [made.id]), /check constraint/);
  await assert.rejects(admin('update products set compare_at=50 where id=$1', [made.id]), /compare_above_price/);
  await admin('update products set active=true where id=$1', [made.id]);
  const placed = await order({ items: [{ id: Number(made.id), qty: 1 }] });
  assert.equal((await admin('delete from products where id=$1 returning id', [made.id])).length, 1);
  const id = Number(placed.number.replace('ALO-', '')) - 10000;
  const o = (await one(admin('select admin_get_order($1) r', [id]))).r;
  assert.equal(o.items[0].name, 'Test Balm');
  assert.equal(o.items[0].product_id, null);
});

test('notifications can be marked read by admins', async () => {
  await admin('update notifications set read=true where not read');
  assert.equal((await admin('select id from notifications where not read')).length, 0);
});

test('newsletter stores valid emails only', async () => {
  await anon("select subscribe('Glow@Test.local')");
  await anon("select subscribe('glow@test.local')");
  assert.equal((await db.query('select * from subscribers')).rows.length, 1);
  await assert.rejects(anon("select subscribe('nope')"), /valid email/);
});

test('order flood is limited per visitor', async () => {
  const p = await one(anon("select * from products where art='lipstick'"));
  await db.query('delete from order_attempts');
  for (let i = 0; i < 20; i++) await order({ items: [{ id: Number(p.id), qty: 1 }] });
  await assert.rejects(order({ items: [{ id: Number(p.id), qty: 1 }] }), /Too many orders/);
});

test('logged-in orders are saved to the account, use its email, and save details on request', async () => {
  await db.query('delete from order_attempts');
  const a = (t, p) => as('authenticated', SHOPPER_A, t, p);
  const p = await one(anon("select * from products where art='jar'"));
  const payload = { ...buyer, email: 'someone.else@test.local', save: true, items: [{ id: Number(p.id), qty: 1 }] };
  const r = (await one(a('select place_order($1::jsonb) r', [JSON.stringify(payload)]))).r;
  const mine = (await one(a('select my_orders() r'))).r;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].number, r.number);
  assert.equal(mine[0].items[0].name, p.name);
  assert.equal((await db.query('select email from orders where id=$1', [Number(r.number.replace('ALO-', '')) - 10000])).rows[0].email, 'shopper.a@test.local');
  const saved = await one(a('select * from customer_profiles'));
  assert.equal(saved.address, buyer.address);

  // Without "save", saved details stay as they were.
  await a('select place_order($1::jsonb) r', [JSON.stringify({ ...payload, address: 'Another Address 22', save: false })]);
  assert.equal((await one(a('select address from customer_profiles'))).address, buyer.address);
  assert.equal((await one(a('select my_orders() r'))).r.length, 2);
});

test('customers can only reach their own details and orders', async () => {
  const b = (t, p) => as('authenticated', SHOPPER_B, t, p);
  assert.equal((await one(b('select my_orders() r'))).r.length, 0);
  assert.equal((await b('select * from customer_profiles')).length, 0);
  assert.equal((await b('update customer_profiles set address=$1 returning user_id', ['Hacked Street 1'])).length, 0);
  await assert.rejects(b('insert into customer_profiles (user_id,name) values ($1,$2)', [SHOPPER_A, 'Hacked']), /row-level security|duplicate key/);
  await b('insert into customer_profiles (user_id,name) values ($1,$2)', [SHOPPER_B, 'Shopper B']);
  assert.equal((await b('select name from customer_profiles')).length, 1);
  await assert.rejects(b('delete from customer_profiles'), /permission denied/);
  await assert.rejects(anon('select my_orders()'), /permission denied/);
  await assert.rejects(anon('select * from customer_profiles'), /permission denied/);
  await assert.rejects(b('select admin_analytics()'), /Not authorised/);
  await assert.rejects(b('select * from orders'), /permission denied/);
});

test('guest orders are not linked to an account with the same email', async () => {
  await db.query('delete from order_attempts');
  const p = await one(anon("select * from products where art='lipstick'"));
  await order({ email: 'shopper.b@test.local', items: [{ id: Number(p.id), qty: 1 }] });
  assert.equal((await one(as('authenticated', SHOPPER_B, 'select my_orders() r'))).r.length, 0);
});

test('only admins can switch the store theme, and everyone can read it', async () => {
  const read = async () => (await one(anon('select theme from store_settings'))).theme;
  assert.equal(await read(), 'default');
  await assert.rejects(anon("select admin_set_theme('halloween')"), /permission denied/);
  await assert.rejects(stranger("select admin_set_theme('halloween')"), /Not authorised/);
  await assert.rejects(anon("update store_settings set theme='halloween'"), /permission denied/);
  await assert.rejects(stranger("update store_settings set theme='halloween'"), /permission denied/);
  assert.equal(await read(), 'default');
  await admin("select admin_set_theme('halloween')");
  assert.equal(await read(), 'halloween');
  for (const theme of ['newyear', 'ramadan', 'eid']) {
    await admin('select admin_set_theme($1)', [theme]);
    assert.equal(await read(), theme);
  }
  await assert.rejects(admin("select admin_set_theme('nope')"), /Unknown theme/);
  await admin("select admin_set_theme('default')");
  assert.equal(await read(), 'default');
});

test('every update and delete in a function has a where clause, which Supabase requires', () => {
  // Supabase's safeupdate rule rejects these for website requests, and the local test database doesn't enforce it.
  const writes = sql('schema.sql').match(/\b(?:update\s+\w+\s+set|delete\s+from\s+\w+)\b[^;]*;/gi);
  assert.ok(writes.length >= 6, 'expected to find the update and delete statements');
  for (const stmt of writes) assert.match(stmt, /\bwhere\b/i, stmt);
});

test('discount codes: percentage, amount and free delivery', async () => {
  await db.query('delete from order_attempts');
  const p = await one(anon("select * from products where art='lipstick' limit 1")); // 495 EGP
  const item = [{ id: Number(p.id), qty: 2 }]; // 990: pays 60 delivery
  const add = (code, type, value, extra = '') => db.query(`insert into discount_codes (code,type,value${extra ? ',' + extra.split('=')[0] : ''}) values ($1,$2,$3${extra ? ',' + extra.split('=')[1] : ''})`, [code, type, value]);
  await add('TEN', 'percent', 10);
  await add('FIFTY', 'amount', 50);
  await add('HUGE', 'amount', 99999);
  await add('SHIP', 'free_delivery', 0);

  let r = await order({ code: 'ten', items: item, discount: 900, total: 1 }); // lower case works; browser numbers ignored
  assert.deepEqual([r.subtotal, r.discount, r.shipping, r.total, r.discount_code], [990, 99, 60, 951, 'TEN']);
  r = await order({ code: ' FIFTY ', items: item });
  assert.deepEqual([r.discount, r.total], [50, 1000]);
  r = await order({ code: 'HUGE', items: item });
  assert.deepEqual([r.discount, r.total], [990, 60], 'never below zero, delivery still charged');
  r = await order({ code: 'SHIP', items: item });
  assert.deepEqual([r.discount, r.shipping, r.total], [0, 0, 990]);
  assert.equal((await db.query("select uses from discount_codes where code='TEN'")).rows[0].uses, 1);
  const saved = (await one(admin('select admin_get_order($1) r', [Number(r.number.replace('ALO-', '')) - 10000]))).r;
  assert.equal(saved.discount_code, 'SHIP');
});

test('discount codes refuse when they should, and change nothing', async () => {
  await db.query('delete from order_attempts');
  const p = await one(anon("select * from products where art='lipstick' limit 1"));
  const item = [{ id: Number(p.id), qty: 1 }];
  const stock = (await one(anon('select stock from products where id=$1', [p.id]))).stock;
  await db.exec(`insert into discount_codes (code,type,value,active) values ('OFF','percent',10,false);
    insert into discount_codes (code,type,value,expires_on) values ('OLD','percent',10,'2020-01-01');
    insert into discount_codes (code,type,value,min_order) values ('BIG','percent',10,5000);
    insert into discount_codes (code,type,value,max_uses,uses) values ('DONE','percent',10,5,5);`);
  await assert.rejects(order({ code: 'NOPE', items: item }), /isn’t valid/);
  await assert.rejects(order({ code: 'OFF', items: item }), /isn’t valid/);
  await assert.rejects(order({ code: 'OLD', items: item }), /expired/);
  await assert.rejects(order({ code: 'BIG', items: item }), /Spend at least 5,000 EGP/);
  await assert.rejects(order({ code: 'DONE', items: item }), /reached its limit/);
  const big = await one(anon("select * from products order by price desc limit 1"));
  await assert.rejects(order({ code: 'SHIP', items: [{ id: Number(big.id), qty: 2 }] }), /already has free delivery/);
  assert.equal((await one(anon('select stock from products where id=$1', [p.id]))).stock, stock, 'refused orders take no stock');

  const prev = (await one(anon('select preview_discount($1,$2::jsonb) r', ['ten', JSON.stringify(item)]))).r;
  assert.deepEqual([prev.code, prev.subtotal, prev.discount, prev.total], ['TEN', p.price, Math.round(p.price * 0.1), p.price - Math.round(p.price * 0.1) + 60]);
  assert.match((await one(anon('select preview_discount($1,$2::jsonb) r', ['NOPE', JSON.stringify(item)]))).r.error, /isn’t valid/);
  assert.equal((await db.query("select uses from discount_codes where code='DONE'")).rows[0].uses, 5, 'previewing uses nothing');
});

test('code guessing is limited per visitor', async () => {
  await db.query('delete from order_attempts');
  for (let i = 0; i < 30; i++) await anon("select preview_discount('GUESS','[]'::jsonb)");
  assert.match((await one(anon("select preview_discount('TEN','[]'::jsonb) r"))).r.error, /Too many attempts/);
  await db.query('delete from order_attempts');
});

test('cancelling an order gives its discount use back', async () => {
  await db.query('delete from order_attempts');
  const uses = async () => (await db.query("select uses from discount_codes where code='FIFTY'")).rows[0].uses;
  const p = await one(anon("select * from products where art='lipstick' limit 1"));
  const before = await uses();
  const r = await order({ code: 'FIFTY', items: [{ id: Number(p.id), qty: 1 }] });
  const id = Number(r.number.replace('ALO-', '')) - 10000;
  assert.equal(await uses(), before + 1);
  await admin("select admin_set_order_status($1,'cancelled')", [id]);
  assert.equal(await uses(), before);
  await admin("select admin_set_order_status($1,'pending')", [id]);
  assert.equal(await uses(), before + 1);
});

test('only admins can see or manage discount codes', async () => {
  await assert.rejects(anon('select * from discount_codes'), /permission denied/);
  await assert.rejects(anon("insert into discount_codes (code,type,value) values ('HACK','percent',100)"), /permission denied/);
  await assert.rejects(anon("select apply_discount('TEN',100,60,false)"), /permission denied/);
  assert.equal((await stranger('select * from discount_codes')).length, 0);
  assert.equal((await as('authenticated', SHOPPER_A, 'select * from discount_codes')).length, 0);
  await assert.rejects(stranger("insert into discount_codes (code,type,value) values ('HACK','percent',100)"), /row-level security/);
  assert.equal((await stranger("update discount_codes set value=100 returning id")).length, 0);
  assert.equal((await stranger('delete from discount_codes returning id')).length, 0);
  assert.ok((await admin('select * from discount_codes')).length >= 4);
  await assert.rejects(admin("insert into discount_codes (code,type,value) values ('BADPCT','percent',150)"), /discount_value_fits_type/);
  await assert.rejects(admin("insert into discount_codes (code,type,value) values ('a b','amount',10)"), /check constraint/);
  await assert.rejects(admin("insert into discount_codes (code,type,value) values ('TEN','amount',10)"), /duplicate key/);
  const made = await one(admin("insert into discount_codes (code,type,value) values ('TEMP','amount',10) returning id"));
  assert.equal((await admin('update discount_codes set active=false where id=$1 returning active', [made.id]))[0].active, false);
  assert.equal((await admin('delete from discount_codes where id=$1 returning id', [made.id])).length, 1);
});

test('scheduled themes go live on time, in Cairo time, then the store goes back', async () => {
  const live = async () => (await one(anon('select current_theme() t'))).t;
  await admin("select admin_set_theme('default')");
  assert.equal(await live(), 'default');
  const clear = () => db.query('delete from theme_schedule where true');

  await db.query("insert into theme_schedule (theme,starts_at,ends_at) values ('eid', now() + interval '1 hour', now() + interval '2 hours')");
  assert.equal(await live(), 'default', 'not started yet');
  await clear();
  await db.query("insert into theme_schedule (theme,starts_at,ends_at) values ('eid', now() - interval '1 hour', now() + interval '1 hour')");
  assert.equal(await live(), 'eid', 'running');
  await admin("select admin_set_theme('halloween')");
  assert.equal(await live(), 'eid', 'a running schedule wins over the manual choice');
  await clear();
  await db.query("insert into theme_schedule (theme,starts_at,ends_at) values ('eid', now() - interval '2 hours', now() - interval '1 hour')");
  assert.equal(await live(), 'halloween', 'finished: back to the manual choice');
  await clear();
  await admin("select admin_set_theme('default')");

  await admin("select admin_add_theme_schedule('ramadan','2099-03-01T20:00','2099-03-30T23:30')");
  const row = (await db.query("select to_char(starts_at at time zone 'UTC','HH24:MI') s, to_char(ends_at at time zone 'Africa/Cairo','YYYY-MM-DD HH24:MI') e from theme_schedule")).rows[0];
  assert.equal(row.e, '2099-03-30 23:30');
  assert.equal(row.s, '18:00', '20:00 in Cairo is 18:00 UTC in winter');
  assert.equal((await admin('select * from theme_schedule')).length, 1);
});

test('schedules refuse bad or overlapping dates', async () => {
  const add = (t, a, b) => admin('select admin_add_theme_schedule($1,$2,$3)', [t, a, b]);
  await assert.rejects(add('eid', '2099-03-10T00:00', '2099-03-12T00:00'), /overlaps another/);
  await assert.rejects(add('nope', '2099-05-01T00:00', '2099-05-02T00:00'), /Unknown theme/);
  await assert.rejects(add('eid', '2099-05-02T00:00', '2099-05-01T00:00'), /must be after/);
  await assert.rejects(add('eid', '2020-05-01T00:00', '2020-05-02T00:00'), /already passed/);
  await assert.rejects(add('eid', 'tomorrow-ish', 'never'), /valid start and end/);
  await add('eid', '2099-03-30T23:30', '2099-04-03T00:00'); // starts exactly when the last one ends
  assert.equal((await admin('select * from theme_schedule')).length, 2);
});

test('only admins can see or change the schedule, and anyone can read the live theme', async () => {
  await assert.rejects(anon('select * from theme_schedule'), /permission denied/);
  await assert.rejects(anon("select admin_add_theme_schedule('eid','2100-01-01T00:00','2100-01-02T00:00')"), /permission denied/);
  await assert.rejects(anon('delete from theme_schedule'), /permission denied/);
  assert.equal((await stranger('select * from theme_schedule')).length, 0);
  await assert.rejects(stranger("select admin_add_theme_schedule('eid','2100-01-01T00:00','2100-01-02T00:00')"), /Not authorised/);
  await assert.rejects(stranger("insert into theme_schedule (theme,starts_at,ends_at) values ('eid',now(),now()+interval '1 day')"), /permission denied/);
  assert.equal((await stranger('delete from theme_schedule returning id')).length, 0);
  assert.equal((await db.query('select count(*)::int n from theme_schedule')).rows[0].n, 2);
  assert.equal((await admin('delete from theme_schedule returning id')).length, 2);
  assert.ok((await one(anon('select current_theme() t'))).t);
});

test('product codes are unique, and orders show them to admins', async () => {
  await db.query('delete from order_attempts');
  const [a, b] = (await anon('select id from products where stock > 5 order by id limit 2')).map(r => r.id);
  assert.ok(a && b && a !== b);
  await admin("update products set code='ZZ-1' where id=$1", [a]);
  await assert.rejects(admin("update products set code='ZZ-1' where id=$1", [b]), /duplicate key/);
  await assert.rejects(admin("update products set code=$2 where id=$1", [b, 'x'.repeat(41)]), /check constraint/);
  assert.equal((await stranger("update products set code='HACK' where id=$1 returning id", [a])).length, 0);
  const r = await order({ items: [{ id: Number(a), qty: 1 }] });
  const o = (await one(admin('select admin_get_order($1) r', [Number(r.number.replace('ALO-', '')) - 10000]))).r;
  assert.equal(o.items[0].code, 'ZZ-1');
  await admin('update products set code=null where id=$1', [a]);
});

test('the item sheet updates price and stock by product code, for admins only', async () => {
  const [a, b] = (await anon('select id, price, stock from products order by id limit 2'));
  await admin("update products set code='SH-1', compare_at=null where id=$1", [a.id]);
  await admin("update products set code='SH-2', compare_at=$2 where id=$1", [b.id, b.price + 50]);
  const rows = [
    { code: ' SH-1 ', price: 115.43, stock: 7.9 }, // codes are trimmed; prices round, stock rounds down
    { code: 'SH-2', price: b.price + 80, stock: null }, // no stock column: stock stays; sale price above the original is dropped
    { code: 'NOT-OURS', price: 10, stock: 3 },
    { code: '', price: 10, stock: 3 },
  ];
  await assert.rejects(stranger('select admin_import_sheet($1::jsonb)', [JSON.stringify(rows)]), /Not authorised/);
  await assert.rejects(anon('select admin_import_sheet($1::jsonb)', [JSON.stringify(rows)]), /permission denied/);
  await assert.rejects(admin("select admin_import_sheet('[]'::jsonb)"), /no rows/);
  const r = (await one(admin('select admin_import_sheet($1::jsonb) r', [JSON.stringify(rows)]))).r;
  assert.equal(r.updated, 2);
  assert.equal(r.matched, 2);
  const after = await anon('select id, price, stock, compare_at from products where id = any($1) order by id', [[a.id, b.id]]);
  assert.deepEqual(after.map(p => [p.price, p.stock]), [[115, 7], [b.price + 80, b.stock]]);
  assert.equal(after[1].compare_at, null);
  // Same sheet again changes nothing; a negative stock becomes 0; a zero price is ignored.
  assert.equal((await one(admin('select admin_import_sheet($1::jsonb) r', [JSON.stringify(rows)]))).r.updated, 0);
  await admin("select admin_import_sheet('[{\"code\":\"SH-1\",\"price\":0,\"stock\":-4}]'::jsonb)");
  assert.deepEqual(await anon('select price, stock from products where id=$1', [a.id]), [{ price: 115, stock: 0 }]);
  await admin('update products set code=null, price=$2, stock=$3 where id=$1', [a.id, a.price, a.stock]);
  await admin('update products set code=null, price=$2, stock=$3 where id=$1', [b.id, b.price, b.stock]);
});

test('the shop PC syncs stock with its own key, and the key can do nothing else', async () => {
  const [a] = await anon('select id, price, stock from products order by id limit 1');
  await admin("update products set code='SY-1' where id=$1", [a.id]);
  const rows = JSON.stringify([{ code: 'SY-1', stock: 13, price: 9999 }, { code: 'NOT-OURS', stock: 4 }]);
  // No key yet: nothing works.
  await assert.rejects(anon('select sync_stock($1, $2::jsonb)', ['', rows]), /not valid/);
  await assert.rejects(anon('select sync_stock(null, $1::jsonb)', [rows]), /not valid/);
  // Only admins make keys or read the status, and nobody reads the table.
  await assert.rejects(anon('select admin_new_sync_key()'), /permission denied/);
  await assert.rejects(stranger('select admin_new_sync_key()'), /Not authorised/);
  await assert.rejects(stranger('select admin_sync_status()'), /Not authorised/);
  await assert.rejects(anon('select * from stock_sync'), /permission denied/);
  await assert.rejects(anon('select import_item_rows($1::jsonb)', [rows]), /permission denied/);
  const key = (await one(admin('select admin_new_sync_key() k'))).k;
  assert.match(key, /^alola_sync_[0-9a-f]{64}$/);
  assert.equal((await one(admin('select admin_sync_status() s'))).s.on, true);
  await assert.rejects(anon('select sync_stock($1, $2::jsonb)', [key + 'x', rows]), /not valid/);
  const r = (await one(anon('select sync_stock($1, $2::jsonb) r', [key, rows]))).r;
  assert.deepEqual(r, { updated: 1, matched: 1 });
  // Stock changes; the price in the rows is ignored.
  assert.deepEqual(await anon('select price, stock from products where id=$1', [a.id]), [{ price: a.price, stock: 13 }]);
  const st = (await one(admin('select admin_sync_status() s'))).s;
  assert.equal(st.last_rows, 2); assert.equal(st.last_matched, 1); assert.equal(st.last_updated, 1);
  assert.ok(st.last_at);
  // A new key replaces the old one; stopping turns the sync off.
  const key2 = (await one(admin('select admin_new_sync_key() k'))).k;
  await assert.rejects(anon('select sync_stock($1, $2::jsonb)', [key, rows]), /not valid/);
  await anon('select sync_stock($1, $2::jsonb)', [key2, rows]);
  await admin('select admin_stop_sync()');
  await assert.rejects(anon('select sync_stock($1, $2::jsonb)', [key2, rows]), /not valid/);
  assert.equal((await one(admin('select admin_sync_status() s'))).s.on, false);
  await admin('update products set code=null, stock=$2 where id=$1', [a.id, a.stock]);
});

test('the home page hero is set by admins, cleaned, and readable by everyone', async () => {
  const hero = {
    main: { eyebrow: ' Eid sale ', line1: 'Glow', line2: 'brighter.', text: 'Up to 30% off', btn1_label: 'Shop now', btn1_link: 'shop.html?category=Skincare',
      btn2_label: 'Brands', btn2_link: '#brands', image: 'https://x.supabase.co/storage/v1/object/public/product-images/a.webp', image_mode: 'cover', bg: '#3F4F2C', sneaky: 'dropped' },
    t2: { title: '24h', text: 'Cairo delivery', link: 'https://example.com/offer', bg: '' },
    t3: { title: 'COD', title_ar: 'كاش', text: 'Pay on delivery', image_mode: 'weird' },
  };
  await assert.rejects(stranger('select admin_set_hero($1::jsonb)', [JSON.stringify(hero)]), /Not authorised/);
  await assert.rejects(anon('select admin_set_hero($1::jsonb)', [JSON.stringify(hero)]), /permission denied/);
  const saved = (await one(admin('select admin_set_hero($1::jsonb) r', [JSON.stringify(hero)]))).r;
  assert.equal(saved.main.eyebrow, 'Eid sale');
  assert.equal(saved.main.bg, '#3f4f2c');
  assert.equal(saved.main.sneaky, undefined);
  assert.equal(saved.t3.image_mode, 'art');
  assert.equal(saved.t3.title_ar, 'كاش');
  assert.deepEqual((await one(anon('select hero from store_settings'))).hero, saved);
  // Unsafe links, pictures and colours are refused, and nothing changes.
  for (const bad of [{ main: { btn1_link: 'javascript:alert(1)' } }, { main: { btn1_link: '//evil.example' } }, { t2: { link: 'data:text/html,x' } },
    { main: { image: 'http://insecure.example/a.png' } }, { main: { image: 'https://x.example/a.png")' } }, { t2: { bg: 'red;background:url(x)' } },
    { t3: { title: 'x'.repeat(17) } }, { main: [] }]) {
    await assert.rejects(admin('select admin_set_hero($1::jsonb)', [JSON.stringify(bad)]), /./, JSON.stringify(bad));
  }
  assert.deepEqual((await one(anon('select hero from store_settings'))).hero, saved);
  assert.equal(saved.main.mode, 'text');
  // Banner mode: a slideshow of designed pictures, each with an optional Arabic picture and link.
  const pic = n => `https://x.supabase.co/storage/v1/object/public/product-images/${n}.webp`;
  const banners = { ...hero, main: { mode: 'banner', slides: [{ image: pic(1), image_ar: pic(2), link: 'shop.html?brand=Anua', alt: 'Anua 30% off' }, { image: pic(3), extra: 'x' }] } };
  const b = (await one(admin('select admin_set_hero($1::jsonb) r', [JSON.stringify(banners)]))).r;
  assert.equal(b.main.mode, 'banner');
  assert.deepEqual(b.main.slides, [{ image: pic(1), image_ar: pic(2), link: 'shop.html?brand=Anua', alt: 'Anua 30% off' }, { image: pic(3), image_ar: '', link: '', alt: '' }]);
  for (const bad of [{ main: { mode: 'banner', slides: [] } }, { main: { mode: 'banner', slides: [{ image: '' }] } }, { main: { mode: 'banner', slides: [{ image: pic(1), link: 'javascript:x' }] } },
    { main: { mode: 'banner', slides: [{ image: 'http://x.example/a.png' }] } }, { main: { mode: 'banner', slides: Array(9).fill({ image: pic(1) }) } }]) {
    await assert.rejects(admin('select admin_set_hero($1::jsonb)', [JSON.stringify(bad)]), /./, JSON.stringify(bad));
  }
  await admin('select admin_set_hero(null)');
  assert.equal((await one(anon('select hero from store_settings'))).hero, null);
});

test('brand logos: everyone can see them, only admins can change them', async () => {
  const logo = 'https://x.supabase.co/storage/v1/object/public/product-images/anua.png';
  await assert.rejects(anon("insert into brand_logos values ('Anua', $1)", [logo]), /permission denied/);
  await assert.rejects(stranger("insert into brand_logos values ('Anua', $1)", [logo]), /row-level security/);
  await admin("insert into brand_logos (brand, logo) values ('Anua', $1)", [logo]);
  assert.deepEqual(await anon('select brand, logo from brand_logos'), [{ brand: 'Anua', logo }]);
  await assert.rejects(admin("insert into brand_logos (brand, logo) values ('Bad', 'javascript:alert(1)')"), /check constraint/);
  assert.equal((await stranger("delete from brand_logos where brand = 'Anua' returning brand")).length, 0);
  assert.equal((await admin("delete from brand_logos where brand = 'Anua' returning brand")).length, 1);
});

test('analytics: visits are tracked anonymously and reported to admins only', async () => {
  await db.query('delete from order_attempts');
  await db.query('delete from events');
  const pid = Number((await one(anon('select id from products where stock > 3 order by id limit 1'))).id);
  const track = p => anon('select track($1::jsonb)', [JSON.stringify(p)]);
  const fb = { visitor: 'visitor0001', session: 'session0001', source: 'facebook', medium: 'cpc', campaign: 'eid-sale', device: 'mobile', lang: 'ar' };
  const direct = { visitor: 'visitor0002', session: 'session0002', device: 'desktop' };
  await track({ ...fb, type: 'page_view', path: 'index.html' });
  await track({ ...fb, type: 'product_view', product_id: pid });
  await track({ ...fb, type: 'add_to_cart', product_id: pid, qty: 2 });
  await track({ ...fb, type: 'checkout_start' });
  const placed = await order({ items: [{ id: pid, qty: 1 }] });
  await track({ ...fb, type: 'purchase', order: placed.number, value: 999999 }); // the browser's value is ignored
  await track({ ...fb, type: 'purchase', order: placed.number }); // counted once
  await track({ ...fb, type: 'purchase', order: 'ALO-99999' }); // not a real order
  await track({ ...direct, type: 'page_view', path: 'shop.html', referrer: 'www.google.com' });
  await track({ ...direct, type: 'search', query: '  Sunscreen ', results: 0 });
  // Junk is ignored without an error.
  for (const bad of [{ type: 'hack', visitor: 'x', session: 'y' }, { ...direct, type: 'page_view', visitor: 'NOT valid!' }, null, []]) await track(bad);
  await assert.rejects(anon('select * from events'), /permission denied/);
  const ev = (await db.query('select type, value, query, source, medium from events order by id')).rows;
  assert.equal(ev.length, 7);
  assert.equal(ev.find(e => e.type === 'purchase').value, placed.total);
  assert.equal(ev.find(e => e.type === 'search').query, 'sunscreen');

  await assert.rejects(stranger('select admin_marketing(30)'), /Not authorised/);
  await assert.rejects(anon('select admin_marketing(30)'), /permission denied/);
  const r = (await one(admin('select admin_marketing(30) r'))).r;
  assert.equal(r.current.visitors, 2);
  assert.equal(r.current.sessions, 2);
  assert.equal(r.current.purchaseSessions, 1);
  assert.deepEqual(r.funnel.map(f => f.n), [2, 1, 1, 1, 1]);
  const chans = Object.fromEntries(r.channels.map(c => [c.name, c]));
  assert.equal(chans['Facebook Ads'].orders, 1);
  assert.equal(chans['Facebook Ads'].revenue, placed.total);
  assert.equal(chans.Google.sessions, 1);
  assert.equal(r.campaigns[0].name, 'eid-sale');
  assert.deepEqual(r.devices.map(d => d.name).sort(), ['desktop', 'mobile']);
  assert.equal(r.languages.find(l => l.name === 'Arabic').orders, 1);
  const prod = r.products.find(p => p.id === pid);
  assert.equal(prod.views, 1); assert.equal(prod.carts, 2); assert.ok(prod.sold >= 1);
  assert.deepEqual(r.searches[0], { query: 'sunscreen', n: 1, min_results: 0, max_results: 0 });
  assert.equal(r.daily.length, 30);
  assert.equal(r.heatOrders.length, 168); assert.equal(r.heatVisits.length, 168);
  assert.ok(r.cities.length >= 1);
  assert.ok(r.customers.buyers >= 1);
  const exp = (await one(admin('select admin_customers_export() r'))).r;
  assert.ok(exp.length >= 1 && 'phone' in exp[0] && 'spent' in exp[0]);
  await assert.rejects(stranger('select admin_customers_export()'), /Not authorised/);
  // Where visits come from.
  const ch = async (s, m, ref) => (await one(anon('select channel_of($1, $2, $3) c', [s, m, ref])).catch(() => db.query('select channel_of($1, $2, $3) c', [s, m, ref]).then(x => x.rows[0]))).c;
  assert.equal(await ch('ig', 'paid_social', ''), 'Instagram Ads');
  assert.equal(await ch('', '', 'l.instagram.com'), 'Instagram');
  assert.equal(await ch('', '', 'lm.facebook.com'), 'Facebook');
  assert.equal(await ch('', '', ''), 'Direct');
  assert.equal(await ch('tiktok', 'cpc', ''), 'TikTok Ads');
  assert.equal(await ch('', '', 'example.org'), 'Other sites');
  await db.query('delete from events');
});

test('pop-ups: admins set them up, shoppers see only live ones, views and clicks are counted', async () => {
  await db.query('delete from order_attempts');
  const base = { title: 'Eid sale', title_ar: 'عرض العيد', body: '20% off everything', code: 'eid20', button_label: 'Shop now', button_link: 'shop.html',
    pages: ['home', 'shop', 'home'], trigger: 'scroll', trigger_value: 40, frequency: 'days', frequency_days: 2, layout: 'corner', active: true };
  await assert.rejects(stranger('select admin_save_popup($1::jsonb)', [JSON.stringify(base)]), /Not authorised/);
  await assert.rejects(anon('select admin_save_popup($1::jsonb)', [JSON.stringify(base)]), /permission denied/);
  const live = (await one(admin('select admin_save_popup($1::jsonb) r', [JSON.stringify(base)]))).r;
  assert.equal(live.code, 'EID20');
  assert.deepEqual(live.pages.sort(), ['home', 'shop']);
  assert.equal(live.layout, 'corner');
  // Scheduled for next year (Cairo time), and switched off: shoppers see neither.
  const later = (await one(admin('select admin_save_popup($1::jsonb) r', [JSON.stringify({ ...base, title: 'Later', starts_at: '2099-01-01T10:00' })]))).r;
  assert.equal(new Date(later.starts_at).toISOString(), '2099-01-01T08:00:00.000Z');
  const off = (await one(admin('select admin_save_popup($1::jsonb) r', [JSON.stringify({ ...base, title: 'Off', active: false })]))).r;
  assert.deepEqual((await anon('select id from popups order by id')).map(r => Number(r.id)), [Number(live.id)]);
  assert.equal((await admin('select id from popups')).length, 3);
  // Refused: unsafe links and pictures, a button with no link, no pages, an end before the start.
  for (const bad of [{ button_link: 'javascript:alert(1)' }, { image: 'http://x.example/a.png' }, { button_link: '' }, { pages: [] }, { pages: ['checkout'] },
    { starts_at: '2030-01-02T00:00', ends_at: '2030-01-01T00:00' }, { title: '' }, { code: 'no spaces allowed' }]) {
    await assert.rejects(admin('select admin_save_popup($1::jsonb)', [JSON.stringify({ ...base, ...bad })]), /./, JSON.stringify(bad));
  }
  // Editing keeps the id; turning on and off works.
  const edited = (await one(admin('select admin_save_popup($1::jsonb) r', [JSON.stringify({ ...base, id: off.id, title: 'Off, edited' })]))).r;
  assert.equal(edited.id, off.id); assert.equal(edited.active, true);
  await admin('select admin_set_popup_active($1, false)', [off.id]);
  // Views and clicks.
  const v = { visitor: 'visitor0009', session: 'session0009' };
  await anon('select track($1::jsonb)', [JSON.stringify({ ...v, type: 'popup_view', popup_id: Number(live.id) })]);
  await anon('select track($1::jsonb)', [JSON.stringify({ ...v, type: 'popup_click', popup_id: Number(live.id) })]);
  await anon('select track($1::jsonb)', [JSON.stringify({ ...v, type: 'popup_view', popup_id: 999999 })]); // no such pop-up: ignored
  const list = (await one(admin('select admin_list_popups() r'))).r;
  const row = list.find(x => x.id === live.id);
  assert.equal(row.views, 1); assert.equal(row.clicks, 1); assert.equal(row.live, true);
  assert.equal(list.find(x => x.id === later.id).live, false);
  await assert.rejects(stranger('select admin_list_popups()'), /Not authorised/);
  // Sign-ups from a pop-up are credited to it; a made-up pop-up id is ignored; an email already on the list keeps its source.
  await db.query('delete from subscribers');
  await anon('select subscribe($1, $2)', ['Pop@Test.local', live.id]);
  await anon('select subscribe($1, $2)', ['ghost@test.local', 999999]);
  await anon("select subscribe('footer@test.local')");
  await anon('select subscribe($1, $2)', ['footer@test.local', live.id]);
  // A purchase after clicking the pop-up, in the same visit, counts as an order from it.
  const o = (await db.query('select id, total from orders order by id desc limit 1')).rows[0];
  await db.query("insert into events (visitor, session, type, order_id, value, at) values ('visitor0009', 'session0009', 'purchase', $1, $2, now() + interval '1 second')", [o.id, o.total]);
  assert.equal((await one(admin('select admin_list_popups() r'))).r.find(x => x.id === live.id).signups, 1);
  const m = (await one(admin('select admin_marketing(30) r'))).r;
  const pm = m.popups.find(x => x.id === live.id);
  assert.deepEqual([pm.views, pm.clicks, pm.signups, pm.orders, pm.revenue], [1, 1, 1, 1, o.total]);
  assert.equal(m.signups.total, 3); assert.equal(m.signups.fromPopups, 1);
  assert.deepEqual(m.signups.recent.map(r => [r.email, r.popup]), [['pop@test.local', 'Eid sale']]);
  const ex = (await one(admin('select admin_subscribers_export() r'))).r;
  assert.deepEqual(ex.map(r => r.source).sort(), ['Pop-up', 'Website form', 'Website form']);
  await assert.rejects(stranger('select admin_subscribers_export()'), /Not authorised/);
  await assert.rejects(anon('select admin_subscribers_export()'), /permission denied/);
  assert.equal((await stranger('delete from popups where id = $1 returning id', [live.id])).length, 0);
  assert.equal((await admin('delete from popups returning id')).length, 3);
  await db.query('delete from events');
});

test('clearing sample data leaves real clients and products', async () => {
  await db.exec(sql('clear-sample-data.sql'));
  assert.equal((await db.query("select * from customers where email like '%@example.com'")).rows.length, 0);
  assert.equal((await db.query("select * from customers where email = 'buyer@test.local'")).rows.length, 1);
  assert.ok((await db.query('select * from products')).rows.length >= 8);
});

test('the Alola product list loads and passes every product rule', async () => {
  await db.exec(sql('products-alola.sql'));
  const rows = (await db.query("select * from products where stock = 20 and rating is null and created_at > now() - interval '1 minute'")).rows;
  assert.ok(rows.length >= 50);
  assert.equal(new Set(rows.map(r => r.name)).size, rows.length, 'no duplicate names');
  assert.equal(rows.filter(r => r.featured).length, 8);
  assert.ok(rows.every(r => r.price >= 90 && r.price <= 1200));
  await db.exec(sql('products-alola-arabic.sql'));
  await db.exec(sql('products-alola-codes.sql'));
  await db.exec(sql('products-alola-photos.sql'));
  const pictured = (await db.query("select image from products where stock = 20 and rating is null and created_at > now() - interval '1 minute' and image like 'https://%/assets/products/%.webp'")).rows;
  assert.ok(pictured.length >= 50, 'every product has its photo');
  const coded = (await db.query("select name, code from products where stock = 20 and rating is null and created_at > now() - interval '1 minute'")).rows;
  assert.equal(new Set(coded.filter(r => rows.some(x => x.name === r.name)).map(r => r.code)).size, rows.length, 'every product has its own code');
  const named = (await db.query("select name, name_ar from products where stock = 20 and rating is null and created_at > now() - interval '1 minute'")).rows;
  assert.deepEqual(named.filter(r => !r.name_ar).map(r => r.name).filter(n => rows.some(x => x.name === n)), [], 'every product has an Arabic name');
});

test('customers see Arabic product names in their order history', async () => {
  await db.query('delete from order_attempts');
  const a = (t, p) => as('authenticated', SHOPPER_A, t, p);
  const p = await one(anon("select * from products where name = 'Anua Niacinamide Serum' limit 1"));
  await a('select place_order($1::jsonb)', [JSON.stringify({ ...buyer, items: [{ id: Number(p.id), qty: 1 }] })]);
  const newest = (await one(a('select my_orders() r'))).r[0];
  assert.equal(newest.items[0].name, 'Anua Niacinamide Serum');
  assert.equal(newest.items[0].name_ar, 'أنوا سيروم نياسيناميد');
});

test('PostEx areas: admins load them, checkout needs one, and delivery follows its price', async () => {
  await db.query('delete from order_attempts');
  const areas = [
    { id: '105', name: 'الأزبكية', gov_id: '29', gov_name: 'القاهرة', price: '75' },
    { id: '200', name: 'الدقي', gov_id: '30', gov_name: 'الجيزة', price: '' }, // no PostEx price: the store fee
    { id: 'x', name: 'Bad', gov_id: '1', gov_name: 'Bad' },
  ];
  await assert.rejects(anon('select admin_set_ship_areas($1::jsonb)', [JSON.stringify(areas)]));
  await assert.rejects(stranger('select admin_set_ship_areas($1::jsonb)', [JSON.stringify(areas)]), /Not authorised/);
  await assert.rejects(admin("select admin_set_ship_areas('[]'::jsonb)"), /No areas/);
  const r = (await one(admin('select admin_set_ship_areas($1::jsonb) r', [JSON.stringify(areas)]))).r;
  assert.deepEqual(r, { areas: 2, priced: 1, governorates: 2 });
  assert.equal((await anon('select * from ship_areas')).length, 2, 'shoppers can read the areas');
  await assert.rejects(anon("insert into ship_areas values (1, 'x', 1, 'x', 1)"));

  const cheap = await one(anon('select * from products where stock > 5 order by price limit 1'));
  const items = [{ id: Number(cheap.id), qty: 1 }];
  await assert.rejects(order({ items }), e => JSON.parse(e.detail).area === 'Please choose your area');
  await assert.rejects(order({ items, area: '999' }), e => JSON.parse(e.detail).area === 'Please choose your area');

  const o = await order({ items, city: 'Giza', area: '105' });
  assert.equal(o.shipping, 75);
  assert.equal(o.city, 'القاهرة', 'the governorate comes from the area');
  assert.equal(o.area, 'الأزبكية');
  const row = (await db.query('select city, area, area_id, shipping from orders order by id desc limit 1')).rows[0];
  assert.deepEqual({ ...row }, { city: 'القاهرة', area: 'الأزبكية', area_id: 105, shipping: 75 });
  assert.equal((await order({ items, area: '200' })).shipping, 60);
  await db.query('update store_settings set free_shipping_over = 1');
  assert.equal((await order({ items, area: '105' })).shipping, 0, 'free over the limit');
  await db.query('update store_settings set free_shipping_over = 1000');

  const prev = (await one(anon('select preview_discount($1,$2::jsonb,$3) r', ['nope', JSON.stringify(items), 105]))).r;
  assert.ok(prev.error);

  // Areas PostEx no longer lists are removed.
  await admin('select admin_set_ship_areas($1::jsonb)', [JSON.stringify(areas.slice(0, 1))]);
  assert.equal((await anon('select * from ship_areas')).length, 1);
  await db.query('delete from ship_areas');
});

test('offers: buy X get Y, bundles, spend-and-save and gifts, worked out by the database', async () => {
  await db.query('delete from order_attempts');
  await db.query('update store_settings set free_shipping_over = 100000');
  const ps = await anon('select id, price, brand, category, stock from products where active and stock >= 5 order by price desc, id limit 3');
  const [a, b, c] = ps;
  const items = list => JSON.stringify(list.map(([p, qty]) => ({ id: Number(p.id), qty })));
  const offers = async list => (await one(anon('select cart_offers($1::jsonb) r', [items(list)]))).r;
  const save = async o => (await one(admin('select admin_save_offer($1::jsonb) r', [JSON.stringify(o)]))).r.id;

  // Only admins manage offers, and shoppers see live ones only.
  await assert.rejects(anon('select admin_save_offer($1::jsonb)', [JSON.stringify({ type: 'bogo', title: 'Nope' })]));
  await assert.rejects(stranger('select admin_save_offer($1::jsonb)', [JSON.stringify({ type: 'bogo', title: 'Nope' })]), /Not authorised/);
  await assert.rejects(admin('select admin_save_offer($1::jsonb)', [JSON.stringify({ type: 'bogo', title: 'Half', buy_qty: 1, get_qty: 1 })]), /discount from 1 to 100/);
  await assert.rejects(admin('select admin_save_offer($1::jsonb)', [JSON.stringify({ type: 'bogo', title: 'Half', applies_to: 'brands', targets: [], buy_qty: 1, get_qty: 1, percent: 50 })]), /at least one brand/);

  // Buy 1, get the 2nd 50% off: the cheaper item of each pair gets the discount.
  const bogo = await save({ type: 'bogo', title: 'Buy 1, get the 2nd 50% off', buy_qty: 1, get_qty: 1, percent: 50 });
  let r = await offers([[a, 1], [b, 1]]);
  assert.equal(r.discount, Math.round(b.price / 2));
  assert.equal(r.offers[0].title, 'Buy 1, get the 2nd 50% off');
  assert.equal((await offers([[a, 1]])).discount, 0, 'one item alone gets nothing');
  assert.equal((await offers([[a, 2], [c, 1]])).discount, Math.round(a.price / 2), 'pairs most expensive first; the odd one out pays full price');

  // Placing the order charges the same, server-side.
  const o = await order({ items: JSON.parse(items([[a, 1], [b, 1]])) });
  assert.equal(o.offer_discount, Math.round(b.price / 2));
  assert.equal(o.total, a.price + b.price - o.offer_discount + o.shipping);
  const row = (await db.query('select offer_discount, offers from orders order by id desc limit 1')).rows[0];
  assert.equal(row.offer_discount, o.offer_discount);
  assert.equal(row.offers[0].id, Number(bogo));
  const listed = (await one(admin('select admin_list_offers() r'))).r.find(x => x.id === Number(bogo));
  assert.equal(listed.orders, 1);
  assert.equal(listed.given, o.offer_discount);

  // Not combinable with codes: the code is refused while the offer applies.
  await admin("insert into discount_codes (code, type, value) values ('OFFTEST', 'percent', 10)");
  await save({ id: bogo, type: 'bogo', title: 'Buy 1, get the 2nd 50% off', buy_qty: 1, get_qty: 1, percent: 50, combine_codes: false });
  const pv = (await one(anon('select preview_discount($1,$2::jsonb) r', ['OFFTEST', items([[a, 1], [b, 1]])]))).r;
  assert.match(pv.error, /can’t be used with the offer/);
  await assert.rejects(order({ code: 'OFFTEST', items: JSON.parse(items([[a, 1], [b, 1]])) }), /can’t be used with the offer/);
  // Combinable: the code works on what is left after the offer.
  await save({ id: bogo, type: 'bogo', title: 'Buy 1, get the 2nd 50% off', buy_qty: 1, get_qty: 1, percent: 50, combine_codes: true });
  const pv2 = (await one(anon('select preview_discount($1,$2::jsonb) r', ['OFFTEST', items([[a, 1], [b, 1]])]))).r;
  const net = a.price + b.price - Math.round(b.price / 2);
  assert.equal(pv2.discount, Math.round(net / 10));
  assert.equal(pv2.offer_discount, Math.round(b.price / 2));

  // Turned off: no discount, and shoppers no longer see it.
  await admin('select admin_set_offer_active($1, false)', [bogo]);
  assert.equal((await offers([[a, 1], [b, 1]])).discount, 0);
  assert.equal((await anon('select id from offers')).length, 0);

  // Any 2 for a set price, for one brand only.
  const bundle = await save({ type: 'bundle', title: 'Any 2 for less', applies_to: 'brands', targets: [a.brand], buy_qty: 2, amount: a.price });
  r = await offers([[a, 2]]);
  assert.equal(r.discount, a.price, 'two for the price of one');
  await admin('select admin_set_offer_active($1, false)', [bundle]);

  // Spend and save, on one category.
  await save({ type: 'spend', title: 'Spend and save 10%', applies_to: 'categories', targets: [a.category], min_spend: a.price * 2, percent: 10 });
  assert.equal((await offers([[a, 1]])).discount, 0, 'under the minimum');
  assert.equal((await offers([[a, 2]])).discount, Math.round(a.price * 2 / 10));
  await db.query("update offers set active = false where type = 'spend'");

  // A free gift: added at 0 EGP and taken from stock.
  const giftBefore = (await one(anon('select stock from products where id=$1', [c.id]))).stock;
  await save({ type: 'gift', title: 'Free gift with 2 items', buy_qty: 2, gift_product_id: Number(c.id) });
  r = await offers([[a, 1], [b, 1]]);
  assert.equal(r.discount, 0);
  assert.equal(r.gifts[0].id, Number(c.id));
  const g = await order({ items: JSON.parse(items([[a, 1], [b, 1]])) });
  assert.equal(g.total, a.price + b.price + g.shipping);
  assert.equal(g.gifts.length, 1);
  const gift = (await db.query('select price, qty, gift from order_items where gift order by id desc limit 1')).rows[0];
  assert.deepEqual({ ...gift }, { price: 0, qty: 1, gift: true });
  assert.equal((await one(anon('select stock from products where id=$1', [c.id]))).stock, giftBefore - 1);

  await db.query('delete from offers');
  await db.query('update store_settings set free_shipping_over = 1000');
});

test('staff logins: orders, products and contacts, but no sales figures or settings', async () => {
  const STAFF = '55555555-5555-5555-5555-555555555555';
  await db.query("insert into admins (user_id, role) values ($1, 'staff')", [STAFF]);
  const staff = (t, p) => as('authenticated', STAFF, t, p);
  assert.equal((await one(staff('select admin_role() r'))).r, 'staff');
  assert.equal((await one(admin('select admin_role() r'))).r, 'owner');
  assert.equal((await one(stranger('select admin_role() r'))).r, null);

  // Allowed: orders, products, customers.
  const orders = (await one(staff("select admin_list_orders('', '', 1) r"))).r;
  assert.ok(orders.rows.length > 0);
  await staff('select admin_get_order($1)', [orders.rows[0].id]);
  await staff("select admin_set_order_status($1, 'confirmed')", [orders.rows[0].id]);
  assert.ok((await one(staff('select admin_list_products() r'))).r.length > 0);
  const p = await one(anon('select id, price, stock from products order by id limit 1'));
  await staff('update products set stock = stock + 1 where id = $1', [p.id]);
  assert.equal((await one(anon('select stock from products where id=$1', [p.id]))).stock, p.stock + 1);

  // Customers without what they spend, even when sorting by it.
  const cust = (await one(staff("select admin_list_customers('', 'spent', 1) r"))).r;
  assert.ok(cust.rows.length > 0);
  assert.ok(cust.rows.every(c => !('total_spent' in c)));
  assert.ok(!('total_spent' in (await one(staff('select admin_get_customer($1) r', [cust.rows[0].id]))).r));
  assert.ok('total_spent' in (await one(admin("select admin_list_customers('', 'recent', 1) r"))).r.rows[0]);

  // Prices, adding and deleting products, and the item sheet.
  await staff('update products set price = price + 1 where id = $1', [p.id]);
  assert.equal((await one(anon('select price from products where id=$1', [p.id]))).price, p.price + 1, 'staff can change prices');
  await staff('update products set price = $2 where id = $1', [p.id, p.price]);
  const added = await one(staff("insert into products (name, brand, category, price) values ('Staff item', 'Brand', 'Skincare', 10) returning id"));
  await staff('delete from products where id = $1', [added.id]);
  assert.equal((await anon('select id from products where id=$1', [added.id])).length, 0);
  await assert.rejects(staff("select admin_import_sheet('[]'::jsonb)"), /no rows/, 'allowed in, refused only because the sheet is empty');

  // Discount codes, offers and the home page.
  await staff("insert into discount_codes (code, type, value) values ('STAFF10', 'percent', 10)");
  assert.equal((await staff("select code from discount_codes where code = 'STAFF10'")).length, 1);
  await staff("delete from discount_codes where code = 'STAFF10'");
  const off = (await one(staff('select admin_save_offer($1::jsonb) r', [JSON.stringify({ type: 'bogo', title: 'Staff offer', buy_qty: 1, get_qty: 1, percent: 50, active: false })]))).r.id;
  assert.ok((await one(staff('select admin_list_offers() r'))).r.some(o => o.id === Number(off)), 'staff see offers that are off too');
  await staff('delete from offers where id = $1', [off]);
  await staff("insert into brand_logos (brand, logo) values ('StaffBrand', 'https://example.com/x.png')");
  await staff("delete from brand_logos where brand = 'StaffBrand'");

  // Not allowed: sales figures, marketing and settings.
  for (const q of ['select admin_analytics()', 'select admin_marketing(30)', 'select admin_customers_export()', 'select admin_subscribers_export()',
    "select admin_set_theme('default')", 'select admin_list_popups()', 'select admin_new_sync_key()',
    "select admin_set_ship_areas('[]'::jsonb)", 'select admin_sync_status()']) {
    await assert.rejects(staff(q), /Only the store owner/, q);
  }
  await db.query('delete from admins where user_id = $1', [STAFF]);
});

test('J&T: governorate prices, pickup details and shipments', async () => {
  const STAFF = '66666666-6666-6666-6666-666666666666';
  await db.query("insert into admins (user_id, role) values ($1, 'staff')", [STAFF]);
  const staff = (t, p) => as('authenticated', STAFF, t, p);
  const items = [{ id: (await one(anon('select id from products where stock > 5 and price < 300 order by id limit 1'))).id, qty: 1 }];

  // Governorates: public to read, priced by the owner only.
  assert.equal((await anon('select name from ship_govs')).length, 27);
  await assert.rejects(anon("update ship_govs set price = 1"));
  await assert.rejects(staff(`select admin_set_gov_prices('[{"name":"الجيزة","price":"80"}]'::jsonb)`), /Only the store owner/);
  await admin(`select admin_set_gov_prices('[{"name":"الجيزة","price":"80"},{"name":"القاهرة","price":""}]'::jsonb)`);
  assert.equal((await order({ items, city: 'الجيزة' })).shipping, 80, 'the governorate price');
  assert.equal((await order({ items })).shipping, 60, 'no price: the standard fee');
  assert.equal((await one(anon('select preview_discount($1, $2::jsonb, null, $3) r', ['NOPE', JSON.stringify(items), 'الجيزة']))).r.error, 'This code isn’t valid');
  await assert.rejects(order({ items, city: 'Nowhere' }), e => JSON.parse(e.detail).city === 'Please choose your governorate');
  await assert.rejects(order({ items, area_name: '' }), e => JSON.parse(e.detail).area_name === 'Please enter your city or area');
  const old = await one(anon('select place_order($1::jsonb) r', [JSON.stringify({ ...buyer, area_name: undefined, city: 'Giza', items })])).then(x => x.r);
  assert.equal(old.city, 'الجيزة', 'the older checkout (English name, no area) still works');
  const o = await order({ items, area_name: 'Maadi' });
  assert.equal(o.area, 'Maadi');
  await admin(`select admin_set_gov_prices('[{"name":"الجيزة","price":""}]'::jsonb)`);

  // Pickup details: dashboard logins read them, only the owner sets them, and they are checked.
  const sender = { name: 'Alola', phone: '01000000000', prov: 'القاهرة', city: 'مدينة نصر', area: 'الحي السابع', street: '1 Test St' };
  await assert.rejects(anon('select admin_ship_settings()'));
  await assert.rejects(staff('select admin_set_ship_settings($1::jsonb)', [JSON.stringify({ sender, weight: '0.5' })]), /Only the store owner/);
  await assert.rejects(admin('select admin_set_ship_settings($1::jsonb)', [JSON.stringify({ sender: { ...sender, prov: 'Cairo' }, weight: '0.5' })]), /governorate/);
  await assert.rejects(admin('select admin_set_ship_settings($1::jsonb)', [JSON.stringify({ sender, weight: '40' })]), /weight/);
  await admin('select admin_set_ship_settings($1::jsonb)', [JSON.stringify({ sender, weight: '0.75' })]);
  const st = (await one(staff('select admin_ship_settings() r'))).r;
  assert.equal(st.sender.city, 'مدينة نصر');
  assert.equal(Number(st.weight), 0.75);

  // Shipments: any dashboard login records one; the order becomes shipped, and goes back to confirmed if cancelled at J&T.
  const id = Number(o.number.slice(4)) - 10000;
  await assert.rejects(anon("select admin_record_shipment($1, 'R', 'B', 'S')", [id]));
  let r = (await one(staff("select admin_record_shipment($1, 'ALO-1', 'UEG1', '20,J01') r", [id]))).r;
  assert.deepEqual([r.status, r.ship_carrier, r.ship_bill], ['shipped', 'jt', 'UEG1']);
  r = (await one(staff('select admin_clear_shipment($1) r', [id]))).r;
  assert.deepEqual([r.status, r.ship_bill, r.ship_ref], ['confirmed', null, 'ALO-1']);
  await admin("select admin_set_order_status($1, 'cancelled')", [id]);
  await assert.rejects(staff("select admin_record_shipment($1, 'R', 'B', 'S')", [id]), /cancelled/);
  await db.query('delete from admins where user_id = $1', [STAFF]);
});

test('variations: options, own stock and price, checkout and cancelling', async () => {
  const p = (await one(db.query("insert into products (name, brand, category, price, stock) values ('Variant Lipstick', 'Test', 'Makeup', 300, 0) returning id").then(r => r.rows))).id;
  const save = (opts, vars) => admin('select admin_save_variants($1, $2::text[], $3::jsonb) r', [p, opts, JSON.stringify(vars)]).then(x => x[0].r);
  await assert.rejects(anon('select admin_save_variants($1, $2::text[], $3::jsonb)', [p, '{Shade}', '[]']));
  await assert.rejects(save('{Shade}', [{ opts: ['Red'], stock: 2 }, { opts: ['red'], stock: 1 }]), /same options/);
  await assert.rejects(save('{Shade,Size}', [{ opts: ['Red'], stock: 2 }]), /value for every option/);
  await assert.rejects(save('{Shade}', [{ opts: ['Red'], stock: 2, compare_at: 200 }]), /original price/);
  let vs = await save('{Shade}', [{ opts: ['Red'], stock: 2, code: 'VAR-RED' }, { opts: ['Nude'], stock: 5, price: 350 }, { opts: ['Pink'], stock: 9, active: false }]);
  assert.equal(vs.length, 3);
  assert.equal((await one(db.query('select stock from products where id = $1', [p]).then(r => r.rows))).stock, 7, 'product stock = live variations');
  const [red, nude, pink] = vs.map(v => v.id);
  assert.equal((await anon('select id from product_variants where product_id = $1', [p])).length, 2, 'hidden variation not public');

  await assert.rejects(order({ items: [{ id: p, qty: 1 }] }), /choose an option/);
  await assert.rejects(order({ items: [{ id: p, qty: 1, variant: pink }] }), /no longer available/);
  await assert.rejects(order({ items: [{ id: p, qty: 3, variant: red }] }), /Only 2 left of Variant Lipstick \(Red\)/);
  const o = await order({ items: [{ id: p, qty: 2, variant: red }, { id: p, qty: 1, variant: nude }] });
  assert.equal(o.subtotal, 2 * 300 + 350);
  const left = await db.query('select id, stock from product_variants where product_id = $1 order by id', [p]);
  assert.deepEqual(left.rows.map(r => r.stock), [0, 4, 9]);
  assert.equal((await one(db.query('select stock from products where id = $1', [p]).then(r => r.rows))).stock, 4);
  const id = Number(o.number.slice(4)) - 10000;
  const got = (await one(admin('select admin_get_order($1) r', [id]))).r;
  assert.deepEqual(got.items.map(i => [i.variant, i.code, i.price]), [['Red', 'VAR-RED', 300], ['Nude', null, 350]]);
  const prev = (await one(anon("select preview_discount('NOPE', $1::jsonb) r", [JSON.stringify([{ id: p, qty: 1, variant: nude }])]))).r;
  assert.ok(prev.error, 'unknown code still errors');

  await admin("select admin_set_order_status($1, 'cancelled')", [id]);
  assert.deepEqual((await db.query('select stock from product_variants where product_id = $1 order by id', [p])).rows.map(r => r.stock), [2, 5, 9]);
  await admin("select admin_set_order_status($1, 'pending')", [id]);
  assert.deepEqual((await db.query('select stock from product_variants where product_id = $1 order by id', [p])).rows.map(r => r.stock), [0, 4, 9]);

  // The stock sheet matches a variation's own code.
  await db.query('select import_item_rows($1::jsonb)', [JSON.stringify([{ code: 'VAR-RED', stock: 6 }])]);
  assert.equal((await one(db.query('select stock from product_variants where id = $1', [red]).then(r => r.rows))).stock, 6);
  // Removing a variation keeps past orders' names.
  vs = await save('{Shade}', [{ id: nude, opts: ['Nude'], stock: 4, price: 350 }]);
  assert.equal(vs.length, 1);
  assert.equal((await one(db.query("select variant from order_items where order_id = $1 and variant = 'Red'", [id]).then(r => r.rows))).variant, 'Red');
  await save('{}', []);
  await db.query('delete from products where id = $1', [p]);
});

test('Baby care and Accessories products, with up to 8 extra photos', async () => {
  const pic = n => `https://x.supabase.co/storage/v1/object/public/product-images/${n}.webp`;
  for (const category of ['Baby care', 'Accessories']) {
    const made = await one(admin('insert into products (name,brand,category,price,stock,image,images) values ($1,$2,$3,100,5,$4,$5) returning *', [`Test ${category}`, 'Alola', category, pic(1), [pic(2), pic(3)]]));
    assert.equal(made.category, category);
    assert.deepEqual(made.images, [pic(2), pic(3)]);
    assert.equal((await one(anon('select images from products where id = $1', [made.id]))).images.length, 2); // shoppers see them
    await admin('delete from products where id = $1', [made.id]);
  }
  const base = ['Photo test', 'Alola', 'Hair'];
  await assert.rejects(admin("insert into products (name,brand,category,price) values ('Toy','Alola','Toys',100)"), /check/);
  await assert.rejects(admin('insert into products (name,brand,category,price,images) values ($1,$2,$3,100,$4)', [...base, ['http://insecure.example/a.png']]), /check/);
  await assert.rejects(admin('insert into products (name,brand,category,price,images) values ($1,$2,$3,100,$4)', [...base, [pic(1) + '")']]), /check/);
  await assert.rejects(admin('insert into products (name,brand,category,price,images) values ($1,$2,$3,100,$4)', [...base, Array.from({ length: 9 }, (_, i) => pic(i))]), /check/);
  const ok = await one(admin('insert into products (name,brand,category,price,images) values ($1,$2,$3,100,$4) returning id, images', [...base, Array.from({ length: 8 }, (_, i) => pic(i))]));
  assert.equal(ok.images.length, 8);
  await admin('delete from products where id = $1', [ok.id]);
});

test('the top bar text, and the free delivery limit with its on/off switch, are set by admins', async () => {
  const bar = { enabled: true, text: ' Free delivery over {free} ', text_ar: 'توصيل مجاني فوق {free}', sneaky: 'dropped' };
  await assert.rejects(stranger('select admin_set_promo($1::jsonb)', [JSON.stringify(bar)]), /Not authorised/);
  await assert.rejects(anon('select admin_set_promo($1::jsonb)', [JSON.stringify(bar)]), /permission denied/);
  const saved = (await one(admin('select admin_set_promo($1::jsonb) r', [JSON.stringify(bar)]))).r;
  assert.deepEqual(saved, { enabled: true, text: 'Free delivery over {free}', text_ar: 'توصيل مجاني فوق {free}' });
  assert.deepEqual((await one(anon('select promo from store_settings'))).promo, saved); // everyone can read it
  await assert.rejects(admin('select admin_set_promo($1::jsonb)', [JSON.stringify({ text: 'x'.repeat(141) })]), /140/);
  assert.equal((await one(admin("select admin_set_promo('{\"enabled\":false}'::jsonb) r"))).r.enabled, false);
  await admin('select admin_set_promo(null)');
  assert.equal((await one(anon('select promo from store_settings'))).promo, null);

  // Free delivery: the limit can change, and it can be switched off.
  const ship = async n => (await db.query("select shipping_for($1, null, 'Cairo') r", [n])).rows[0].r; // checkout calls it inside place_order
  await assert.rejects(stranger('select admin_set_free_shipping(2000, true)'), /Not authorised/);
  await assert.rejects(anon('select admin_set_free_shipping(2000, true)'), /permission denied/);
  for (const bad of [-1, 1000001]) await assert.rejects(admin('select admin_set_free_shipping($1, true)', [bad]), /between/);
  await admin('select admin_set_free_shipping(2000, true)');
  assert.equal(await ship(1500), 60);
  assert.equal(await ship(2000), 0);
  await admin('select admin_set_free_shipping(2000, false)'); // off: even a big order pays delivery
  assert.equal(await ship(5000), 60);
  const s = await one(anon('select free_shipping_over, free_shipping_on from store_settings'));
  assert.deepEqual([s.free_shipping_over, s.free_shipping_on], [2000, false]); // the amount is kept for when it is switched back on
  await admin('select admin_set_free_shipping(1000, true)');
  assert.equal(await ship(1000), 0);
});

test('a small hero box can be removed from the home page', async () => {
  const saved = (await one(admin('select admin_set_hero($1::jsonb) r', [JSON.stringify({ main: {}, t2: { title: 'A', hidden: true }, t3: { title: 'B' } })]))).r;
  assert.equal(saved.t2.hidden, true);
  assert.equal(saved.t3.hidden, false);
  assert.equal(saved.main.hidden, false);
  await admin('select admin_set_hero(null)');
});

test('each variation can have its own main photo and up to 8 extra photos', async () => {
  const pic = n => `https://x.supabase.co/storage/v1/object/public/product-images/v${n}.webp`;
  const p = (await one(db.query("insert into products (name, brand, category, price, stock) values ('Photo Lipstick', 'Test', 'Makeup', 300, 0) returning id").then(r => r.rows))).id;
  const save = (vars) => admin("select admin_save_variants($1, '{Shade}'::text[], $2::jsonb) r", [p, JSON.stringify(vars)]).then(x => x[0].r);
  await assert.rejects(save([{ opts: ['Red'], stock: 1, images: ['http://insecure.example/a.png'] }]), /invalid list of photos/);
  await assert.rejects(save([{ opts: ['Red'], stock: 1, images: Array.from({ length: 9 }, (_, i) => pic(i)) }]), /invalid list of photos/);
  const vs = await save([
    { opts: ['Red'], stock: 2, image: pic(0), images: [pic(1), pic(2)] },
    { opts: ['Nude'], stock: 3 },
  ]);
  assert.deepEqual(vs[0].images, [pic(1), pic(2)]);
  assert.deepEqual(vs[1].images, []); // no photos of its own: the product's are shown
  const shopper = await anon('select image, images from product_variants where product_id = $1 order by sort', [p]);
  assert.deepEqual(shopper[0], { image: pic(0), images: [pic(1), pic(2)] }); // shoppers can read them
  const again = await save([{ id: vs[0].id, opts: ['Red'], stock: 2, image: pic(0), images: [pic(2)] }, { id: vs[1].id, opts: ['Nude'], stock: 3 }]);
  assert.deepEqual(again[0].images, [pic(2)]);
});

test('a sign-up pop-up hands out its discount code only after the email is given', async () => {
  const save = p => one(admin('select admin_save_popup($1::jsonb) r', [JSON.stringify({ title: 'Join us', pages: ['home'], ...p })])).then(x => x.r);
  const news = await save({ kind: 'newsletter', active: true, code: 'welcome10' });
  assert.equal(news.code, 'WELCOME10'); // the dashboard still sees it as the pop-up's code
  const offer = await save({ kind: 'offer', active: true, code: 'eid20', button_label: 'Shop', button_link: 'shop.html' });
  assert.equal(offer.code, 'EID20');

  // Shoppers can't read the sign-up code, in any way.
  const rows = await anon('select id, kind, code from popups order by id');
  assert.equal(rows.find(r => Number(r.id) === Number(news.id)).code, '');
  assert.equal(rows.find(r => Number(r.id) === Number(offer.id)).code, 'EID20'); // an offer pop-up shows its code right away
  await assert.rejects(anon('select reward_code from popups'), /permission denied/);
  await assert.rejects(anon('select * from popups'), /permission denied/);
  await assert.rejects(stranger('select reward_code from popups'), /permission denied/);
  assert.equal((await one(admin('select admin_list_popups() r'))).r.find(x => x.id === news.id).code, 'WELCOME10');
  assert.equal('reward_code' in (await one(admin('select admin_list_popups() r'))).r[0], false);

  // Subscribing gives the code back.
  assert.equal((await one(anon('select subscribe($1, $2) r', ['new@test.local', news.id]))).r, 'WELCOME10');
  assert.equal((await one(anon('select subscribe($1, $2) r', ['new@test.local', offer.id]))).r, ''); // an offer pop-up has no sign-up code
  assert.equal((await one(anon("select subscribe('footer2@test.local') r"))).r, ''); // the footer form has none either
  await admin("select admin_set_popup_active($1, false)", [news.id]);
  assert.equal((await one(anon('select subscribe($1, $2) r', ['late@test.local', news.id]))).r, ''); // switched off: no code

  // Turning a pop-up into an offer moves the code back to the visible column.
  const moved = await save({ id: news.id, kind: 'offer', active: true, code: 'welcome10', button_label: 'Shop', button_link: 'shop.html' });
  assert.equal(moved.code, 'WELCOME10');
  assert.equal((await anon('select code from popups where id = $1', [news.id]))[0].code, 'WELCOME10');
  await admin('delete from popups');
});
