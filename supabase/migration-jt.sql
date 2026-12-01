-- J&T Express shipping: delivery price per governorate, the store's pickup details,
-- and a J&T shipment (tracking number) on each order. The J&T keys live only in Supabase
-- secrets and are used by the `jt` Edge Function.

-- Governorates, spelled the way J&T expects (Arabic). price: delivery for that governorate,
-- empty = the store's standard fee.
create table ship_govs (
  name text primary key,
  name_en text not null,
  price integer check (price is null or price >= 0),
  sort integer not null default 0
);
insert into ship_govs (name, name_en, sort) values
  ('القاهرة', 'Cairo', 1), ('الجيزة', 'Giza', 2), ('الإسكندرية', 'Alexandria', 3), ('القليوبية', 'Qalyubia', 4),
  ('الشرقية', 'Sharqia', 5), ('الدقهلية', 'Dakahlia', 6), ('الغربية', 'Gharbia', 7), ('المنوفية', 'Monufia', 8),
  ('البحيرة', 'Beheira', 9), ('كفر الشيخ', 'Kafr El Sheikh', 10), ('دمياط', 'Damietta', 11), ('بورسعيد', 'Port Said', 12),
  ('الإسماعيلية', 'Ismailia', 13), ('السويس', 'Suez', 14), ('الفيوم', 'Faiyum', 15), ('بني سويف', 'Beni Suef', 16),
  ('المنيا', 'Minya', 17), ('أسيوط', 'Asyut', 18), ('سوهاج', 'Sohag', 19), ('قنا', 'Qena', 20),
  ('الأقصر', 'Luxor', 21), ('أسوان', 'Aswan', 22), ('البحر الأحمر', 'Red Sea', 23), ('الوادي الجديد', 'New Valley', 24),
  ('مطروح', 'Matrouh', 25), ('شمال سيناء', 'North Sinai', 26), ('جنوب سيناء', 'South Sinai', 27);

-- The store's pickup details for J&T: one row, readable by dashboard logins only.
create table ship_settings (
  id boolean primary key default true check (id),
  sender jsonb not null default '{}', -- {name, phone, prov, city, area, street}
  weight numeric(5,2) not null default 0.5 check (weight between 0.01 and 30) -- parcel weight in kg
);
insert into ship_settings default values;

alter table orders
  add column ship_carrier text,           -- 'jt' once sent to J&T
  add column ship_ref text,               -- the order reference J&T knows it by
  add column ship_bill text,              -- J&T tracking number
  add column ship_sorting text,
  add column ship_sent_at timestamptz;
alter table customer_profiles add column area_name text not null default '' check (char_length(area_name) <= 60);

-- Delivery for an order: free over the store's limit, otherwise the area's price,
-- then the governorate's price, then the standard fee.
drop function if exists preview_discount(text, jsonb, integer);
drop function if exists shipping_for(integer, integer);
create function shipping_for(p_subtotal integer, p_area integer, p_gov text default null) returns integer language sql stable set search_path = public as $$
  select case when p_subtotal >= s.free_shipping_over then 0
    else coalesce((select a.price from ship_areas a where a.id = p_area),
      (select g.price from ship_govs g where g.name = coalesce((select a.gov_name from ship_areas a where a.id = p_area), p_gov)),
      s.shipping_fee) end
  from store_settings s
$$;

create or replace function place_order(payload jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_name text := left(btrim(coalesce(payload->>'name', '')), 80);
  v_phone text := left(btrim(coalesce(payload->>'phone', '')), 20);
  v_email text := lower(left(btrim(coalesce(payload->>'email', '')), 120));
  v_city text := left(btrim(coalesce(payload->>'city', '')), 60);
  v_address text := left(btrim(coalesce(payload->>'address', '')), 300);
  v_notes text := left(btrim(coalesce(payload->>'notes', '')), 500);
  v_area_name text := left(btrim(coalesce(payload->>'area_name', '')), 60);
  v_fields jsonb := '{}';
  v_ip text;
  v_item jsonb;
  v_line record;
  v_product products;
  v_lines jsonb := '[]';
  v_subtotal integer := 0;
  v_count integer := 0;
  v_shipping integer;
  v_total integer;
  v_customer bigint;
  v_order bigint;
  v_user uuid := auth.uid();
  v_code text := upper(btrim(coalesce(payload->>'code', '')));
  v_applied jsonb;
  v_discount integer := 0;
  v_area_id text := btrim(coalesce(payload->>'area', ''));
  v_area ship_areas;
  v_offer jsonb;
  v_offer_disc integer := 0;
  v_gift jsonb;
  v_gifts jsonb := '[]';
begin
  -- Logged-in orders always use the account's own email.
  if v_user is not null then select lower(email) into v_email from auth.users where id = v_user; end if;

  -- A simple per-visitor limit, so a script can't flood the store with orders.
  v_ip := md5(coalesce(split_part(nullif(current_setting('request.headers', true), '')::json->>'x-forwarded-for', ',', 1), 'unknown'));
  delete from order_attempts where at < now() - interval '1 minute';
  if (select count(*) from order_attempts where ip_hash = v_ip) >= 20 then
    raise exception 'Too many orders. Please wait a minute and try again.';
  end if;
  insert into order_attempts (ip_hash) values (v_ip);

  if char_length(v_name) < 2 then v_fields := v_fields || '{"name":"Please enter your full name"}'; end if;
  if v_phone !~ '^\+?[0-9][0-9 ()-]{6,18}$' then v_fields := v_fields || '{"phone":"Please enter a valid phone number"}'; end if;
  if v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then v_fields := v_fields || '{"email":"Please enter a valid email"}'; end if;
  if exists (select 1 from ship_areas) then
    -- With an area list loaded, the area is required and sets the governorate.
    if v_area_id ~ '^[0-9]{1,9}$' then select * into v_area from ship_areas where id = v_area_id::int; end if;
    if v_area.id is null then v_fields := v_fields || '{"area":"Please choose your area"}';
    else v_city := v_area.gov_name; end if;
  else
    -- Otherwise one of the governorates, plus the city or area typed in, which J&T needs.
    -- The older checkout sent the English name and no city or area: accept it.
    if not exists (select 1 from ship_govs where name = v_city) then v_city := coalesce((select name from ship_govs where lower(name_en) = lower(v_city)), ''); end if;
    if payload ? 'area_name' and char_length(v_area_name) < 2 then v_fields := v_fields || '{"area_name":"Please enter your city or area"}'; end if;
  end if;
  if char_length(v_city) < 2 then v_fields := v_fields || '{"city":"Please choose your governorate"}'; end if;
  if char_length(v_address) < 5 then v_fields := v_fields || '{"address":"Please enter your full address"}'; end if;
  if v_fields <> '{}' then raise exception 'Please check your details' using detail = v_fields::text; end if;

  if jsonb_typeof(payload->'items') <> 'array' or jsonb_array_length(payload->'items') not between 1 and 50 then
    raise exception 'Your cart is empty';
  end if;
  for v_item in select value from jsonb_array_elements(payload->'items') loop
    if coalesce(v_item->>'id', '') !~ '^[0-9]{1,15}$' or coalesce(v_item->>'qty', '') !~ '^[0-9]{1,2}$' or (v_item->>'qty')::int < 1 then
      raise exception 'Invalid item in cart';
    end if;
  end loop;

  -- Always the database's prices, never the browser's. Rows are locked so two
  -- customers can't both buy the last unit.
  for v_line in
    select (value->>'id')::bigint as id, sum((value->>'qty')::int)::int as qty
    from jsonb_array_elements(payload->'items') group by 1 order by 1
  loop
    select * into v_product from products where id = v_line.id and active for update;
    if not found then raise exception 'An item in your cart is no longer available'; end if;
    if v_product.stock < v_line.qty then
      if v_product.stock > 0 then raise exception 'Only % left of %', v_product.stock, v_product.name;
      else raise exception '% just sold out', v_product.name; end if;
    end if;
    v_subtotal := v_subtotal + v_product.price * v_line.qty;
    v_count := v_count + v_line.qty;
    v_lines := v_lines || jsonb_build_object('id', v_product.id, 'name', v_product.name, 'brand', v_product.brand, 'price', v_product.price, 'qty', v_line.qty);
    update products set stock = stock - v_line.qty where id = v_line.id;
  end loop;

  -- Automatic offers come off first. A free gift is given only while it's in stock.
  v_offer := compute_offers(payload->'items');
  v_offer_disc := (v_offer->>'discount')::int;
  for v_gift in select value from jsonb_array_elements(v_offer->'gifts') loop
    update products set stock = stock - 1 where id = (v_gift->>'id')::bigint and stock > 0;
    if found then v_gifts := v_gifts || v_gift; end if;
  end loop;

  v_shipping := shipping_for(v_subtotal - v_offer_disc, v_area.id, v_city);

  -- The code is checked here, with the row locked, so its limit can't be passed by two orders at once.
  if v_code <> '' then
    if not (v_offer->>'codes_allowed')::boolean then raise exception 'Discount codes can’t be used with the offer in your cart'; end if;
    v_applied := apply_discount(v_code, v_subtotal - v_offer_disc, v_shipping, true);
    if v_applied ? 'error' then raise exception '%', v_applied->>'error'; end if;
    v_discount := (v_applied->>'discount')::int;
    v_shipping := (v_applied->>'shipping')::int;
    update discount_codes set uses = uses + 1 where code = v_code;
  end if;
  v_total := v_subtotal - v_offer_disc - v_discount + v_shipping;
  v_area_name := coalesce(v_area.name, v_area_name);

  insert into customers (name, email, phone, city, address) values (v_name, v_email, v_phone, v_city, v_address)
  on conflict (email) do update set name = excluded.name, phone = excluded.phone, city = excluded.city, address = excluded.address
  returning id into v_customer;

  insert into orders (customer_id, customer_name, email, phone, city, address, notes, subtotal, shipping, total, user_id, discount, discount_code, area_id, area, offer_discount, offers)
  values (v_customer, v_name, v_email, v_phone, v_city, v_address, v_notes, v_subtotal, v_shipping, v_total, v_user, v_discount, nullif(v_code, ''), v_area.id, v_area_name, v_offer_disc, v_offer->'offers')
  returning id into v_order;

  insert into order_items (order_id, product_id, name, brand, price, qty)
  select v_order, (l->>'id')::bigint, l->>'name', l->>'brand', (l->>'price')::int, (l->>'qty')::int from jsonb_array_elements(v_lines) l;
  insert into order_items (order_id, product_id, name, brand, price, qty, gift)
  select v_order, (g->>'id')::bigint, g->>'name', g->>'brand', 0, 1, true from jsonb_array_elements(v_gifts) g;

  -- The dashboard listens for new rows here through Supabase Realtime.
  insert into notifications (type, title, body, order_id)
  values ('order', 'New order ' || order_number(v_order),
    v_name || ' · ' || v_count || case when v_count = 1 then ' item' else ' items' end || ' · ' || to_char(v_total, 'FM999,999,990') || ' EGP', v_order);

  if v_user is not null and payload->>'save' = 'true' then
    insert into customer_profiles (user_id, name, phone, city, address, area_id, area_name) values (v_user, v_name, v_phone, v_city, v_address, v_area.id, v_area_name)
    on conflict (user_id) do update set name = excluded.name, phone = excluded.phone, city = excluded.city, address = excluded.address, area_id = excluded.area_id, area_name = excluded.area_name, updated_at = now();
  end if;

  return jsonb_build_object('number', order_number(v_order), 'total', v_total, 'subtotal', v_subtotal, 'shipping', v_shipping, 'discount', v_discount, 'discount_code', nullif(v_code, ''),
    'offer_discount', v_offer_disc, 'offers', v_offer->'offers', 'gifts', v_gifts,
    'name', v_name, 'city', v_city, 'area', v_area_name, 'items', v_lines);
end $$;

-- Lets checkout show the discount before the order is placed. place_order checks it again.
create function preview_discount(p_code text, p_items jsonb, p_area integer default null, p_gov text default null) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_ip text := md5('code:' || coalesce(split_part(nullif(current_setting('request.headers', true), '')::json->>'x-forwarded-for', ',', 1), 'unknown'));
  v_subtotal integer;
  v_shipping integer;
  v_applied jsonb;
  v_offer jsonb;
  v_net integer;
begin
  -- A limit per visitor, so codes can't be guessed by trying thousands of them.
  delete from order_attempts where at < now() - interval '1 minute';
  if (select count(*) from order_attempts where ip_hash = v_ip) >= 30 then
    return jsonb_build_object('error', 'Too many attempts. Please wait a few minutes and try again.');
  end if;
  insert into order_attempts (ip_hash) values (v_ip);

  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 50 or exists (select 1 from jsonb_array_elements(p_items) i
      where coalesce(i->>'id', '') !~ '^[0-9]{1,15}$' or coalesce(i->>'qty', '') !~ '^[0-9]{1,2}$') then
    return jsonb_build_object('error', 'Invalid item in cart');
  end if;
  select coalesce(sum(p.price * (i->>'qty')::int), 0)::int into v_subtotal
    from jsonb_array_elements(p_items) i join products p on p.id = (i->>'id')::bigint and p.active;
  v_offer := compute_offers(p_items);
  v_net := v_subtotal - (v_offer->>'discount')::int;
  if not (v_offer->>'codes_allowed')::boolean then return jsonb_build_object('error', 'Discount codes can’t be used with the offer in your cart'); end if;
  v_shipping := shipping_for(v_net, p_area, p_gov);
  v_applied := apply_discount(v_code, v_net, v_shipping, false);
  if v_applied ? 'error' then return v_applied; end if;
  return v_applied || jsonb_build_object('subtotal', v_subtotal, 'offer_discount', (v_offer->>'discount')::int,
    'total', v_net - (v_applied->>'discount')::int + (v_applied->>'shipping')::int);
end $$;

-- Delivery price per governorate. p: [{name, price}], price empty = the standard fee.
create function admin_set_gov_prices(p jsonb) returns void language plpgsql security definer set search_path = public as $$
begin
  perform require_owner();
  if jsonb_typeof(p) <> 'array' then raise exception 'No prices received'; end if;
  update ship_govs g set price = case when x->>'price' ~ '^[0-9]{1,6}$' then (x->>'price')::int end
  from jsonb_array_elements(p) x where g.name = x->>'name';
end $$;

-- The pickup details J&T collects from. Any dashboard login can read them (to send shipments); only the owner changes them.
create function admin_ship_settings() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_admin();
  return (select jsonb_build_object('sender', sender, 'weight', weight) from ship_settings);
end $$;
create function admin_set_ship_settings(p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s jsonb := p->'sender';
  k text;
  v_sender jsonb := '{}';
begin
  perform require_owner();
  if jsonb_typeof(s) <> 'object' then raise exception 'Pickup details are missing'; end if;
  foreach k in array array['name','phone','prov','city','area','street'] loop
    v_sender := v_sender || jsonb_build_object(k, left(btrim(coalesce(s->>k, '')), case when k = 'street' then 200 else 50 end));
  end loop;
  if char_length(v_sender->>'name') < 2 then raise exception 'Enter the sender name'; end if;
  if (v_sender->>'phone') !~ '^\+?[0-9][0-9 ()-]{6,18}$' then raise exception 'Enter a valid pickup phone number'; end if;
  if not exists (select 1 from ship_govs where name = v_sender->>'prov') then raise exception 'Choose the pickup governorate'; end if;
  if char_length(v_sender->>'city') < 2 or char_length(v_sender->>'area') < 2 then raise exception 'Enter the pickup city and area'; end if;
  if char_length(v_sender->>'street') < 3 then raise exception 'Enter the pickup street address'; end if;
  if coalesce(p->>'weight', '') !~ '^[0-9]{1,2}(\.[0-9]{1,2})?$' or (p->>'weight')::numeric not between 0.01 and 30 then
    raise exception 'Parcel weight must be between 0.01 and 30 kg';
  end if;
  update ship_settings set sender = v_sender, weight = (p->>'weight')::numeric where id;
  return admin_ship_settings();
end $$;

-- Records the J&T shipment the `jt` function just created, and marks the order shipped.
create function admin_record_shipment(p_id bigint, p_ref text, p_bill text, p_sorting text) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform require_admin();
  update orders set ship_carrier = 'jt', ship_ref = left(p_ref, 50), ship_bill = left(p_bill, 50), ship_sorting = left(coalesce(p_sorting, ''), 50), ship_sent_at = now(),
    status = case when status in ('pending', 'confirmed') then 'shipped' else status end
  where id = p_id and status <> 'cancelled';
  if not found then raise exception 'Order not found or cancelled'; end if;
  return admin_get_order(p_id);
end $$;
-- After the shipment is cancelled at J&T: forget it and put a shipped order back to confirmed.
create function admin_clear_shipment(p_id bigint) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform require_admin();
  update orders set ship_carrier = null, ship_bill = null, ship_sorting = null, ship_sent_at = null,
    status = case when status = 'shipped' then 'confirmed' else status end
  where id = p_id;
  if not found then raise exception 'Order not found'; end if;
  return admin_get_order(p_id);
end $$;

alter table ship_govs enable row level security;
alter table ship_settings enable row level security; -- no policies: functions only
create policy "Governorates are public" on ship_govs for select to anon, authenticated using (true);
revoke all on ship_govs, ship_settings from anon, authenticated;
grant select on ship_govs to anon, authenticated;
revoke all on function shipping_for(integer, integer, text), preview_discount(text, jsonb, integer, text), admin_set_gov_prices(jsonb), admin_ship_settings(),
  admin_set_ship_settings(jsonb), admin_record_shipment(bigint, text, text, text), admin_clear_shipment(bigint) from public, anon, authenticated;
grant execute on function preview_discount(text, jsonb, integer, text) to anon, authenticated;
grant execute on function admin_set_gov_prices(jsonb), admin_ship_settings(), admin_set_ship_settings(jsonb),
  admin_record_shipment(bigint, text, text, text), admin_clear_shipment(bigint) to authenticated;
