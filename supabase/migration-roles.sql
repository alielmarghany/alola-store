-- Owner and staff dashboard logins.

alter table admins add column role text not null default 'owner' check (role in ('owner','staff'));

create or replace function is_owner() returns boolean language sql stable security definer set search_path = public as
$$ select exists (select 1 from admins where user_id = auth.uid() and role = 'owner') $$;

create or replace function require_owner() returns void language plpgsql stable security definer set search_path = public as $$
begin
  perform require_admin();
  if not is_owner() then raise exception 'Only the store owner can do this'; end if;
end $$;

create or replace function admin_role() returns text language sql stable security definer set search_path = public as
$$ select role from admins where user_id = auth.uid() $$;

create or replace function guard_staff_prices() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if is_admin() and not is_owner() and (new.price is distinct from old.price or new.compare_at is distinct from old.compare_at) then
    raise exception 'Only the store owner can change prices';
  end if;
  return new;
end $$;

create or replace function admin_marketing(p_days integer default 30) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_days integer := least(greatest(coalesce(p_days, 30), 1), 365);
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_from timestamptz := ((v_today - (v_days - 1))::timestamp at time zone 'Africa/Cairo');
  v_to timestamptz := ((v_today + 1)::timestamp at time zone 'Africa/Cairo');
  v_prev timestamptz := v_from - make_interval(days => v_days);
begin
  perform require_owner();
  return jsonb_build_object(
    'days', v_days, 'from', v_from, 'to', v_to,
    'trackingSince', (select min(at) from events),
    'current', marketing_kpis(v_from, v_to),
    'previous', marketing_kpis(v_prev, v_from),
    'daily', (select jsonb_agg(jsonb_build_object('key', to_char(d, 'YYYY-MM-DD'),
        'visitors', (select count(distinct visitor) from events where (at at time zone 'Africa/Cairo')::date = d::date),
        'orders', (select count(*) from orders where status <> 'cancelled' and local_day = d::date),
        'revenue', (select coalesce(sum(total), 0) from orders where status <> 'cancelled' and local_day = d::date)) order by d)
      from generate_series(v_today - (v_days - 1), v_today, interval '1 day') d),
    'channels', coalesce((select jsonb_agg(x order by x.sessions desc) from (
        select channel name, count(*) sessions, count(distinct visitor) visitors, sum(orders) orders, sum(revenue) revenue
        from session_rows(v_from, v_to) group by channel) x), '[]'),
    'campaigns', coalesce((select jsonb_agg(x order by x.sessions desc) from (
        select campaign name, min(channel) channel, count(*) sessions, sum(orders) orders, sum(revenue) revenue
        from session_rows(v_from, v_to) where campaign <> '' group by campaign order by count(*) desc limit 20) x), '[]'),
    'devices', coalesce((select jsonb_agg(x order by x.sessions desc) from (
        select device name, count(*) sessions, sum(orders) orders, sum(revenue) revenue from session_rows(v_from, v_to) group by device) x), '[]'),
    'languages', coalesce((select jsonb_agg(x order by x.sessions desc) from (
        select case lang when 'ar' then 'Arabic' else 'English' end name, count(*) sessions, sum(orders) orders, sum(revenue) revenue
        from session_rows(v_from, v_to) group by lang) x), '[]'),
    'funnel', (select jsonb_build_array(
        jsonb_build_object('step', 'Visited the store', 'n', count(*)),
        jsonb_build_object('step', 'Viewed a product', 'n', count(*) filter (where viewed)),
        jsonb_build_object('step', 'Added to cart', 'n', count(*) filter (where carted)),
        jsonb_build_object('step', 'Started checkout', 'n', count(*) filter (where checked_out)),
        jsonb_build_object('step', 'Ordered', 'n', count(*) filter (where purchased)))
      from session_rows(v_from, v_to)),
    'products', coalesce((select jsonb_agg(x order by x.views desc, x.sold desc) from (
        select p.id, p.name, p.brand, p.code,
          (select count(*) from events e where e.type = 'product_view' and e.product_id = p.id and e.at >= v_from and e.at < v_to) views,
          (select coalesce(sum(coalesce(e.qty, 1)), 0) from events e where e.type = 'add_to_cart' and e.product_id = p.id and e.at >= v_from and e.at < v_to) carts,
          (select coalesce(sum(i.qty), 0) from order_items i join orders o on o.id = i.order_id
            where i.product_id = p.id and o.status <> 'cancelled' and o.created_at >= v_from and o.created_at < v_to) sold,
          (select coalesce(sum(i.qty * i.price), 0) from order_items i join orders o on o.id = i.order_id
            where i.product_id = p.id and o.status <> 'cancelled' and o.created_at >= v_from and o.created_at < v_to) revenue
        from products p) x where x.views + x.carts + x.sold > 0), '[]'),
    'searches', coalesce((select jsonb_agg(x order by x.n desc) from (
        select query, count(*) n, min(results) min_results, max(results) max_results from events
        where type = 'search' and query is not null and at >= v_from and at < v_to group by query order by count(*) desc limit 25) x), '[]'),
    'cities', coalesce((select jsonb_agg(x order by x.revenue desc) from (
        select city name, count(*) orders, sum(total) revenue, count(distinct customer_id) customers from orders
        where status <> 'cancelled' and created_at >= v_from and created_at < v_to group by city) x), '[]'),
    'customers', (with c as (
        select o.customer_id, count(*) n, sum(o.total) spent,
          exists (select 1 from orders e where e.customer_id = o.customer_id and e.status <> 'cancelled' and e.created_at < v_from) is_returning
        from orders o where o.status <> 'cancelled' and o.created_at >= v_from and o.created_at < v_to group by o.customer_id)
      select jsonb_build_object(
        'buyers', (select count(*) from c),
        'new', (select count(*) from c where not is_returning),
        'returning', (select count(*) from c where is_returning),
        'repeatRateAllTime', (select case when count(*) > 0 then round(100.0 * count(*) filter (where n > 1) / count(*), 1) else 0 end
          from (select customer_id, count(*) n from orders where status <> 'cancelled' group by customer_id) a),
        'top', coalesce((select jsonb_agg(x order by x.spent desc) from (
          select cu.id, cu.name, cu.city, c.n orders, c.spent from c join customers cu on cu.id = c.customer_id order by c.spent desc limit 10) x), '[]'))),
    'heatOrders', (select jsonb_agg(coalesce(n, 0) order by k) from generate_series(0, 167) k left join (
        select (extract(isodow from created_at at time zone 'Africa/Cairo')::int - 1) * 24 + extract(hour from created_at at time zone 'Africa/Cairo')::int k2, count(*) n
        from orders where status <> 'cancelled' and created_at >= v_from and created_at < v_to group by 1) h on h.k2 = k),
    'heatVisits', (select jsonb_agg(coalesce(n, 0) order by k) from generate_series(0, 167) k left join (
        select (extract(isodow from started at time zone 'Africa/Cairo')::int - 1) * 24 + extract(hour from started at time zone 'Africa/Cairo')::int k2, count(*) n
        from session_rows(v_from, v_to) group by 1) h on h.k2 = k),
    'discounts', coalesce((select jsonb_agg(x order by x.orders desc) from (
        select discount_code code, count(*) orders, sum(total) revenue, sum(discount) discount from orders
        where status <> 'cancelled' and discount_code is not null and created_at >= v_from and created_at < v_to group by discount_code) x), '[]'),
    -- Orders: purchases in a visit where the pop-up was clicked (or signed up to) before buying.
    'popups', coalesce((select jsonb_agg(x order by x.views desc, x.signups desc) from (
        select p.id, p.title, p.kind, p.active,
          (select count(*) from events e where e.popup_id = p.id and e.type = 'popup_view' and e.at >= v_from and e.at < v_to) views,
          (select count(*) from events e where e.popup_id = p.id and e.type = 'popup_click' and e.at >= v_from and e.at < v_to) clicks,
          (select count(*) from subscribers s where s.popup_id = p.id and s.created_at >= v_from and s.created_at < v_to) signups,
          b.orders, b.revenue
        from popups p cross join lateral (
          select count(*) orders, coalesce(sum(e.value), 0) revenue from events e
          where e.type = 'purchase' and e.at >= v_from and e.at < v_to
            and exists (select 1 from events c where c.session = e.session and c.popup_id = p.id and c.type = 'popup_click' and c.at <= e.at)) b) x
      where x.views + x.clicks + x.signups > 0), '[]'),
    'signups', jsonb_build_object(
      'total', (select count(*) from subscribers where created_at >= v_from and created_at < v_to),
      'fromPopups', (select count(*) from subscribers where from_popup and created_at >= v_from and created_at < v_to),
      'previousTotal', (select count(*) from subscribers where created_at >= v_prev and created_at < v_from),
      'previousFromPopups', (select count(*) from subscribers where from_popup and created_at >= v_prev and created_at < v_from),
      'allTime', (select count(*) from subscribers),
      'recent', coalesce((select jsonb_agg(x order by x.created_at desc) from (
        select s.email, s.created_at, p.title popup from subscribers s left join popups p on p.id = s.popup_id
        where s.from_popup order by s.created_at desc limit 8) x), '[]'))
  );
end $$;

create or replace function admin_customers_export() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_owner();
  return coalesce((select jsonb_agg(x order by x.spent desc) from (
    select c.name, c.email, c.phone, c.city, count(o.id) filter (where o.status <> 'cancelled') orders,
      coalesce(sum(o.total) filter (where o.status <> 'cancelled'), 0) spent,
      min(o.created_at) filter (where o.status <> 'cancelled') first_order, max(o.created_at) filter (where o.status <> 'cancelled') last_order
    from customers c left join orders o on o.customer_id = c.id group by c.id) x), '[]');
end $$;

create or replace function admin_subscribers_export() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_owner();
  return coalesce((select jsonb_agg(jsonb_build_object('email', s.email, 'created_at', s.created_at,
      'source', case when s.from_popup then 'Pop-up' else 'Website form' end, 'popup', coalesce(p.title, case when s.from_popup then 'Deleted pop-up' end))
    order by s.created_at desc) from subscribers s left join popups p on p.id = s.popup_id), '[]');
end $$;

create or replace function admin_analytics() returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Africa/Cairo')::date;
  v_month date := date_trunc('month', v_today)::date;
  v_last date := (v_month - interval '1 month')::date;
  v_last_same date := least(v_last + (extract(day from v_today)::int - 1), v_month - 1);
  v_avg numeric;
  t record; y record; m record; lm record;
begin
  perform require_owner();
  select coalesce(sum(total), 0) revenue, count(*) orders into t from orders where status <> 'cancelled' and local_day = v_today;
  select coalesce(sum(total), 0) revenue into y from orders where status <> 'cancelled' and local_day = v_today - 1;
  select coalesce(sum(total), 0) revenue, count(*) orders into m from orders where status <> 'cancelled' and local_day between v_month and v_today;
  select coalesce(sum(total), 0) revenue into lm from orders where status <> 'cancelled' and local_day between v_last and v_last_same;
  v_avg := case when m.orders > 0 then round(m.revenue::numeric / m.orders) else 0 end;

  return jsonb_build_object(
    'today', jsonb_build_object('revenue', t.revenue, 'orders', t.orders, 'yesterdayRevenue', y.revenue),
    'month', jsonb_build_object('revenue', m.revenue, 'orders', m.orders, 'lastMonthSamePeriod', lm.revenue, 'aov', v_avg),
    'clients', jsonb_build_object('total', (select count(*) from customers), 'newThisMonth', (select count(*) from customers where local_day >= v_month)),
    'daily', (select jsonb_agg(jsonb_build_object('key', to_char(d, 'YYYY-MM-DD'), 'revenue', coalesce(r.revenue, 0), 'orders', coalesce(r.orders, 0)) order by d)
      from generate_series(v_today - 89, v_today, interval '1 day') d
      left join (select local_day, sum(total) revenue, count(*) orders from orders where status <> 'cancelled' group by 1) r on r.local_day = d::date),
    'monthly', (select jsonb_agg(jsonb_build_object('key', to_char(d, 'YYYY-MM'), 'revenue', coalesce(r.revenue, 0), 'orders', coalesce(r.orders, 0)) order by d)
      from generate_series(v_month - interval '11 months', v_month, interval '1 month') d
      left join (select date_trunc('month', local_day::timestamp) mth, sum(total) revenue, count(*) orders from orders where status <> 'cancelled' group by 1) r on r.mth = d),
    'statusCounts', (select jsonb_object_agg(s, (select count(*) from orders o where o.status = s)) from unnest(array['pending','confirmed','shipped','delivered','cancelled']) s),
    'topProducts', coalesce((select jsonb_agg(x order by x.revenue desc) from (
      select i.name, i.brand, sum(i.qty) qty, sum(i.qty * i.price) revenue from order_items i join orders o on o.id = i.order_id
      where o.status <> 'cancelled' and o.local_day >= v_today - 29 group by i.name, i.brand order by 4 desc limit 5) x), '[]'),
    'lowStock', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'stock', stock) order by stock) from products where active and stock <= 10), '[]'),
    'recentOrders', coalesce((select jsonb_agg(order_json(o) order by o.id desc) from (select * from orders order by id desc limit 6) o), '[]')
  );
end $$;

create or replace function admin_set_theme(p_theme text) returns text language plpgsql security definer set search_path = public as $$
begin
  perform require_owner();
  if p_theme not in ('default','newyear','halloween','ramadan','eid') then raise exception 'Unknown theme'; end if;
  update store_settings set theme = p_theme where id; -- Supabase refuses updates without a where clause
  return p_theme;
end $$;

create or replace function admin_set_hero(p_hero jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_main constant text[] := array['eyebrow','eyebrow_ar','line1','line1_ar','line2','line2_ar','text','text_ar','btn1_label','btn1_label_ar','btn1_link','btn2_label','btn2_label_ar','btn2_link'];
  v_main_lim constant integer[] := array[40,40,24,24,24,24,220,220,30,30,300,30,30,300];
  v_side constant text[] := array['title','title_ar','text','text_ar','link'];
  v_side_lim constant integer[] := array[16,16,80,80,300];
  v_box jsonb;
  v_out jsonb;
begin
  perform require_owner();
  if p_hero is null or jsonb_typeof(p_hero) = 'null' then
    update store_settings set hero = null where id;
    return null;
  end if;
  if jsonb_typeof(p_hero) <> 'object' then raise exception 'Invalid home page content'; end if;
  foreach v_box in array array[coalesce(p_hero->'main', '{}'), coalesce(p_hero->'t2', '{}'), coalesce(p_hero->'t3', '{}')] loop
    if jsonb_typeof(v_box) <> 'object' then raise exception 'Invalid home page content'; end if;
  end loop;
  v_out := jsonb_build_object(
    'main', hero_box(coalesce(p_hero->'main', '{}'), v_main, v_main_lim),
    't2', hero_box(coalesce(p_hero->'t2', '{}'), v_side, v_side_lim),
    't3', hero_box(coalesce(p_hero->'t3', '{}'), v_side, v_side_lim));
  update store_settings set hero = v_out where id;
  return v_out;
end $$;

create or replace function admin_save_popup(p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v popups;
  v_id bigint;
  v_pages text[];
  v_starts timestamptz;
  v_ends timestamptz;
  t text;
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then raise exception 'Invalid pop-up'; end if;
  if btrim(coalesce(p->>'title', '')) = '' then raise exception 'Give the pop-up a title'; end if;
  if coalesce(p->>'kind', 'offer') <> 'newsletter' and btrim(coalesce(p->>'button_label', '')) <> '' and btrim(coalesce(p->>'button_link', '')) = '' then
    raise exception 'Add a link for the button, or leave the button text empty';
  end if;
  select coalesce(array_agg(distinct x), '{}') into v_pages from jsonb_array_elements_text(coalesce(p->'pages', '[]')) x;
  if cardinality(v_pages) = 0 then raise exception 'Choose at least one page to show the pop-up on'; end if;
  begin
    t := nullif(btrim(coalesce(p->>'starts_at', '')), ''); v_starts := t::timestamp at time zone 'Africa/Cairo';
    t := nullif(btrim(coalesce(p->>'ends_at', '')), ''); v_ends := t::timestamp at time zone 'Africa/Cairo';
  exception when others then raise exception 'Please enter valid start and end times';
  end;
  if v_ends is not null and v_starts is not null and v_ends <= v_starts then raise exception 'The end must be after the start'; end if;

  v_id := case when coalesce(p->>'id', '') ~ '^[0-9]{1,15}$' then (p->>'id')::bigint end;
  if v_id is null then insert into popups (title) values (btrim(p->>'title')) returning id into v_id; end if;
  update popups set
    active = coalesce((p->>'active')::boolean, false),
    layout = case when p->>'layout' = 'corner' then 'corner' else 'center' end,
    kind = case when p->>'kind' = 'newsletter' then 'newsletter' else 'offer' end,
    title = left(btrim(p->>'title'), 80), title_ar = left(btrim(coalesce(p->>'title_ar', '')), 80),
    body = left(btrim(coalesce(p->>'body', '')), 300), body_ar = left(btrim(coalesce(p->>'body_ar', '')), 300),
    image = hero_image(p->>'image'), image_ar = hero_image(p->>'image_ar'),
    code = upper(btrim(coalesce(p->>'code', ''))),
    button_label = left(btrim(coalesce(p->>'button_label', '')), 30), button_label_ar = left(btrim(coalesce(p->>'button_label_ar', '')), 30),
    button_link = hero_link(p->>'button_link'),
    trigger = case when p->>'trigger' in ('delay','scroll','exit') then p->>'trigger' else 'delay' end,
    trigger_value = least(greatest(coalesce((p->>'trigger_value')::int, 5), 0), 120),
    frequency = case when p->>'frequency' in ('once','session','days') then p->>'frequency' else 'days' end,
    frequency_days = least(greatest(coalesce((p->>'frequency_days')::int, 3), 1), 60),
    pages = v_pages,
    audience = case when p->>'audience' in ('all','new','returning') then p->>'audience' else 'all' end,
    device = case when p->>'device' in ('all','mobile','desktop') then p->>'device' else 'all' end,
    starts_at = v_starts, ends_at = v_ends,
    priority = least(greatest(coalesce((p->>'priority')::int, 0), -100), 100),
    updated_at = now()
  where id = v_id returning * into v;
  if not found then raise exception 'Pop-up not found'; end if;
  return to_jsonb(v);
end $$;

create or replace function admin_set_popup_active(p_id bigint, p_active boolean) returns void language plpgsql security definer set search_path = public as $$
begin
  perform require_owner();
  update popups set active = p_active, updated_at = now() where id = p_id;
end $$;

create or replace function admin_list_popups() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_owner();
  return coalesce((select jsonb_agg(to_jsonb(p) || jsonb_build_object(
      'views', (select count(*) from events e where e.popup_id = p.id and e.type = 'popup_view' and e.at > now() - interval '30 days'),
      'clicks', (select count(*) from events e where e.popup_id = p.id and e.type = 'popup_click' and e.at > now() - interval '30 days'),
      'signups', (select count(*) from subscribers s where s.popup_id = p.id and s.created_at > now() - interval '30 days'),
      'live', p.active and (p.starts_at is null or p.starts_at <= now()) and (p.ends_at is null or p.ends_at > now()))
    order by p.priority desc, p.id desc) from popups p), '[]');
end $$;

create or replace function admin_import_sheet(p_rows jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform require_owner();
  return import_item_rows(p_rows);
end $$;

create or replace function admin_new_sync_key() returns text language plpgsql security definer set search_path = public as $$
declare
  v_key text := 'alola_sync_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
begin
  perform require_owner();
  update stock_sync set key_hash = sync_key_hash(v_key), key_made_at = now() where id = 1;
  return v_key;
end $$;

create or replace function admin_stop_sync() returns void language plpgsql security definer set search_path = public as $$
begin
  perform require_owner();
  update stock_sync set key_hash = null where id = 1;
end $$;

create or replace function admin_sync_status() returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform require_owner();
  return (select jsonb_build_object('on', key_hash is not null, 'key_made_at', key_made_at, 'last_at', last_at,
    'last_rows', last_rows, 'last_matched', last_matched, 'last_updated', last_updated) from stock_sync where id = 1);
end $$;

create or replace function admin_add_theme_schedule(p_theme text, p_starts text, p_ends text) returns void language plpgsql security definer set search_path = public as $$
declare
  v_starts timestamptz;
  v_ends timestamptz;
begin
  perform require_owner();
  if p_theme not in ('default','newyear','halloween','ramadan','eid') then raise exception 'Unknown theme'; end if;
  begin
    v_starts := p_starts::timestamp at time zone 'Africa/Cairo';
    v_ends := p_ends::timestamp at time zone 'Africa/Cairo';
  exception when others then raise exception 'Please enter a valid start and end time';
  end;
  if v_ends <= v_starts then raise exception 'The end must be after the start'; end if;
  if v_ends <= now() then raise exception 'The end time has already passed'; end if;
  insert into theme_schedule (theme, starts_at, ends_at) values (p_theme, v_starts, v_ends);
exception when exclusion_violation then
  raise exception 'That overlaps another scheduled theme. Change the dates or delete the other one first.';
end $$;

create or replace function admin_list_offers() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_owner();
  return coalesce((select jsonb_agg(to_jsonb(f) || jsonb_build_object(
      'gift_name', (select p.name from products p where p.id = f.gift_product_id),
      'orders', (select count(*) from orders o, jsonb_array_elements(o.offers) x where o.status <> 'cancelled' and x->>'id' = f.id::text),
      'given', (select coalesce(sum((x->>'discount')::int), 0) from orders o, jsonb_array_elements(o.offers) x where o.status <> 'cancelled' and x->>'id' = f.id::text),
      'live', f.active and (f.starts_at is null or f.starts_at <= now()) and (f.ends_at is null or f.ends_at > now()))
    order by f.priority desc, f.id desc) from offers f), '[]');
end $$;

create or replace function admin_save_offer(p jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_id bigint;
  v_type text := coalesce(p->>'type', '');
  v_applies text := coalesce(p->>'applies_to', 'all');
  v_targets text[];
  v_buy integer; v_get integer; v_percent integer; v_amount integer; v_min integer; v_gift bigint;
  v_starts timestamptz; v_ends timestamptz;
  t text;
  num constant text := '^[0-9]{1,7}$';
begin
  perform require_owner();
  if jsonb_typeof(p) is distinct from 'object' then raise exception 'Invalid offer'; end if;
  if v_type not in ('bogo','bundle','spend','gift') then raise exception 'Choose the kind of offer'; end if;
  if char_length(btrim(coalesce(p->>'title', ''))) < 3 then raise exception 'Give the offer a title customers will see'; end if;
  if v_applies not in ('all','brands','categories','products') then raise exception 'Choose which products the offer is for'; end if;
  select coalesce(array_agg(distinct left(btrim(x), 80)) filter (where btrim(x) <> ''), '{}') into v_targets
    from jsonb_array_elements_text(case when jsonb_typeof(p->'targets') = 'array' then p->'targets' else '[]' end) x;
  if v_applies = 'all' then v_targets := '{}';
  elsif cardinality(v_targets) = 0 then raise exception 'Choose at least one % for the offer', case v_applies when 'brands' then 'brand' when 'categories' then 'category' else 'product' end;
  elsif cardinality(v_targets) > 300 then raise exception 'Too many choices';
  end if;

  v_buy := case when coalesce(p->>'buy_qty', '') ~ num then (p->>'buy_qty')::int end;
  v_get := case when coalesce(p->>'get_qty', '') ~ num then (p->>'get_qty')::int end;
  v_percent := case when coalesce(p->>'percent', '') ~ num then (p->>'percent')::int end;
  v_amount := case when coalesce(p->>'amount', '') ~ num then (p->>'amount')::int end;
  v_min := case when coalesce(p->>'min_spend', '') ~ num then (p->>'min_spend')::int else 0 end;
  v_gift := case when coalesce(p->>'gift_product_id', '') ~ '^[0-9]{1,15}$' then (p->>'gift_product_id')::bigint end;

  if v_type = 'bogo' then
    if v_buy is null or v_buy not between 1 and 20 then raise exception 'How many must they buy? Enter 1 to 20'; end if;
    if v_get is null or v_get not between 1 and 20 then raise exception 'How many get the discount? Enter 1 to 20'; end if;
    if v_percent is null or v_percent not between 1 and 100 then raise exception 'Enter the discount from 1 to 100%% (100%% = free)'; end if;
    v_amount := null; v_min := 0; v_gift := null;
  elsif v_type = 'bundle' then
    if v_buy is null or v_buy not between 2 and 20 then raise exception 'How many items in the bundle? Enter 2 to 20'; end if;
    if v_amount is null or v_amount < 1 then raise exception 'Enter the bundle price'; end if;
    v_get := 1; v_percent := null; v_min := 0; v_gift := null;
  elsif v_type = 'spend' then
    if v_min < 1 then raise exception 'Enter how much they must spend'; end if;
    if (v_percent is null) = (v_amount is null) then raise exception 'Enter either a percentage or an amount off'; end if;
    if v_percent is not null and v_percent not between 1 and 100 then raise exception 'Enter a percentage from 1 to 100'; end if;
    if v_amount is not null and v_amount < 1 then raise exception 'Enter the amount off'; end if;
    v_buy := 1; v_get := 1; v_gift := null;
  else
    if v_gift is null or not exists (select 1 from products where id = v_gift) then raise exception 'Choose the free gift'; end if;
    if v_buy is null or v_buy not between 1 and 20 then raise exception 'How many must they buy? Enter 1 to 20'; end if;
    v_get := 1; v_percent := null; v_amount := null;
  end if;

  begin
    t := nullif(btrim(coalesce(p->>'starts_at', '')), ''); v_starts := t::timestamp at time zone 'Africa/Cairo';
    t := nullif(btrim(coalesce(p->>'ends_at', '')), ''); v_ends := t::timestamp at time zone 'Africa/Cairo';
  exception when others then raise exception 'Please enter valid start and end times';
  end;
  if v_ends is not null and v_starts is not null and v_ends <= v_starts then raise exception 'The end must be after the start'; end if;

  v_id := case when coalesce(p->>'id', '') ~ '^[0-9]{1,15}$' then (p->>'id')::bigint end;
  if v_id is null then
    insert into offers (type, title) values (v_type, left(btrim(p->>'title'), 80)) returning id into v_id;
  elsif not exists (select 1 from offers where id = v_id) then raise exception 'Offer not found';
  end if;
  update offers set
    type = v_type, title = left(btrim(p->>'title'), 80), title_ar = left(btrim(coalesce(p->>'title_ar', '')), 80),
    applies_to = v_applies, targets = v_targets,
    buy_qty = v_buy, get_qty = v_get, percent = v_percent, amount = v_amount, min_spend = v_min, gift_product_id = v_gift,
    combine_codes = coalesce((p->>'combine_codes')::boolean, true),
    active = coalesce((p->>'active')::boolean, true),
    starts_at = v_starts, ends_at = v_ends,
    priority = least(greatest(coalesce(case when coalesce(p->>'priority', '') ~ '^-?[0-9]{1,3}$' then (p->>'priority')::int end, 0), -100), 100)
  where id = v_id;
  return jsonb_build_object('id', v_id);
end $$;

create or replace function admin_set_offer_active(p_id bigint, p_active boolean) returns void language plpgsql security definer set search_path = public as $$
begin
  perform require_owner();
  update offers set active = p_active where id = p_id;
end $$;

create or replace function admin_set_ship_areas(p_areas jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform require_owner();
  if jsonb_typeof(p_areas) <> 'array' then raise exception 'No areas received from PostEx'; end if;
  if not exists (select 1 from jsonb_array_elements(p_areas) a where a->>'id' ~ '^[0-9]{1,9}$' and coalesce(a->>'gov_id', '') ~ '^[0-9]{1,9}$'
      and btrim(coalesce(a->>'name', '')) <> '' and btrim(coalesce(a->>'gov_name', '')) <> '') then
    raise exception 'No areas received from PostEx';
  end if;
  with n as (
    select distinct on ((a->>'id')::int) (a->>'id')::int id, left(btrim(a->>'name'), 120) name, (a->>'gov_id')::int gov_id, left(btrim(a->>'gov_name'), 60) gov_name,
      case when a->>'price' ~ '^[0-9]{1,6}$' then (a->>'price')::int end price
    from jsonb_array_elements(p_areas) a
    where a->>'id' ~ '^[0-9]{1,9}$' and coalesce(a->>'gov_id', '') ~ '^[0-9]{1,9}$'
      and btrim(coalesce(a->>'name', '')) <> '' and btrim(coalesce(a->>'gov_name', '')) <> ''
    order by (a->>'id')::int
  ), gone as (
    delete from ship_areas where id not in (select id from n) returning id
  )
  insert into ship_areas (id, name, gov_id, gov_name, price, updated_at)
  select id, name, gov_id, gov_name, price, now() from n
  on conflict (id) do update set name = excluded.name, gov_id = excluded.gov_id, gov_name = excluded.gov_name, price = excluded.price, updated_at = now();
  return jsonb_build_object('areas', (select count(*) from ship_areas), 'priced', (select count(*) from ship_areas where price is not null),
    'governorates', (select count(distinct gov_id) from ship_areas));
end $$;

create or replace function admin_list_customers(p_q text default '', p_sort text default 'recent', p_page integer default 1) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_size constant integer := 20;
  v_q text := left(btrim(coalesce(p_q, '')), 80);
  v_like text := like_pattern(v_q);
  v_total bigint;
  v_rows jsonb;
begin
  perform require_admin();
  if not is_owner() and p_sort = 'spent' then p_sort := 'recent'; end if; -- staff don't see what customers spend
  select count(*) into v_total from customers c
  where v_q = '' or c.name ilike v_like or c.email ilike v_like or c.phone ilike v_like or c.city ilike v_like;

  select coalesce(jsonb_agg(to_jsonb(x)), '[]') into v_rows from (
    select c.*, count(o.id) filter (where o.status <> 'cancelled') order_count,
      coalesce(sum(o.total) filter (where o.status <> 'cancelled'), 0) total_spent, max(o.created_at) last_order
    from customers c left join orders o on o.customer_id = c.id
    where v_q = '' or c.name ilike v_like or c.email ilike v_like or c.phone ilike v_like or c.city ilike v_like
    group by c.id
    order by
      case when p_sort = 'spent' then coalesce(sum(o.total) filter (where o.status <> 'cancelled'), 0) end desc nulls last,
      case when p_sort = 'orders' then count(o.id) filter (where o.status <> 'cancelled') end desc nulls last,
      case when p_sort = 'name' then lower(c.name) end asc nulls last,
      max(o.created_at) desc nulls last, c.id desc
    limit v_size offset (greatest(p_page, 1) - 1) * v_size) x;

  if not is_owner() then select coalesce(jsonb_agg(r - 'total_spent'), '[]') into v_rows from jsonb_array_elements(v_rows) r; end if;
  return jsonb_build_object('total', v_total, 'page', greatest(p_page, 1), 'size', v_size, 'rows', v_rows);
end $$;

create or replace function admin_get_customer(p_id bigint) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare c record;
begin
  perform require_admin();
  select cu.*, count(o.id) filter (where o.status <> 'cancelled') order_count,
    coalesce(sum(o.total) filter (where o.status <> 'cancelled'), 0) total_spent, max(o.created_at) last_order
  into c from customers cu left join orders o on o.customer_id = cu.id where cu.id = p_id group by cu.id;
  if not found then raise exception 'Customer not found'; end if;
  return (case when is_owner() then to_jsonb(c) else to_jsonb(c) - 'total_spent' end) || jsonb_build_object('orders', coalesce((select jsonb_agg(order_json(o) || jsonb_build_object('item_count', (select sum(qty) from order_items where order_id = o.id)) order by o.id desc) from orders o where o.customer_id = p_id), '[]'));
end $$;

drop policy "Admins add products" on products;
create policy "Owners add products" on products for insert to authenticated with check (is_owner());
drop policy "Admins delete products" on products;
create policy "Owners delete products" on products for delete to authenticated using (is_owner());
create trigger products_staff_prices before update on products for each row execute function guard_staff_prices();
alter policy "Admins read discount codes" on discount_codes using (is_owner());
alter policy "Admins add discount codes" on discount_codes with check (is_owner());
alter policy "Admins edit discount codes" on discount_codes using (is_owner()) with check (is_owner());
alter policy "Admins delete discount codes" on discount_codes using (is_owner());
alter policy "Admins read theme schedule" on theme_schedule using (is_owner());
alter policy "Admins delete theme schedule" on theme_schedule using (is_owner());
alter policy "Admins delete pop-ups" on popups using (is_owner());
alter policy "Admins add brand logos" on brand_logos with check (is_owner());
alter policy "Admins change brand logos" on brand_logos using (is_owner()) with check (is_owner());
alter policy "Admins remove brand logos" on brand_logos using (is_owner());
alter policy "Admins delete offers" on offers using (is_owner());
alter policy "Live offers are public" on offers using (is_owner() or (active and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())));
alter policy "Live pop-ups are public" on popups using (is_owner() or (active and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())));
revoke all on function is_owner(), require_owner(), admin_role(), guard_staff_prices() from public, anon, authenticated;
grant execute on function is_owner() to anon, authenticated;
grant execute on function admin_role() to authenticated;
