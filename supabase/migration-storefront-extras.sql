-- Adds to an existing database: Baby care and Accessories categories, extra product photos, removable hero boxes,
-- the editable top bar, and the free delivery limit with an on/off switch. Safe to run more than once.

alter table products drop constraint if exists products_category_check;
alter table products add constraint products_category_check
  check (category in ('Skincare','Makeup','Hair','Fragrance','Baby care','Accessories'));

create or replace function valid_image_urls(u text[]) returns boolean language sql immutable as $$
  select coalesce(bool_and(x ~ '^https://[^\s"''<>()\\]+$'), true) from unnest(u) x
$$;
alter table products add column if not exists images text[] not null default '{}';
alter table products drop constraint if exists products_images_check;
alter table products add constraint products_images_check check (cardinality(images) <= 8 and valid_image_urls(images));

alter table store_settings add column if not exists free_shipping_on boolean not null default true;
alter table store_settings add column if not exists promo jsonb;

create or replace function shipping_for(p_subtotal integer, p_area integer, p_gov text default null) returns integer language sql stable set search_path = public as $$
  select case when s.free_shipping_on and p_subtotal >= s.free_shipping_over then 0
    else coalesce((select a.price from ship_areas a where a.id = p_area),
      (select g.price from ship_govs g where g.name = coalesce((select a.gov_name from ship_areas a where a.id = p_area), p_gov)),
      s.shipping_fee) end
  from store_settings s
$$;
create or replace function hero_box(b jsonb, keys text[], lims integer[]) returns jsonb language plpgsql immutable set search_path = public as $$
declare
  o jsonb := '{}';
  v text;
  s jsonb;
  v_slides jsonb := '[]';
begin
  for i in 1 .. array_length(keys, 1) loop
    v := btrim(coalesce(b->>keys[i], ''));
    if char_length(v) > lims[i] then raise exception 'Some text is too long (% characters at most)', lims[i]; end if;
    if keys[i] like '%link' then v := hero_link(v); end if;
    o := o || jsonb_build_object(keys[i], v);
  end loop;
  o := o || jsonb_build_object('image', hero_image(b->>'image'));
  v := coalesce(b->>'image_mode', 'art');
  o := o || jsonb_build_object('image_mode', case when v in ('art', 'cover') then v else 'art' end);
  v := lower(btrim(coalesce(b->>'bg', '')));
  if v <> '' and v !~ '^#[0-9a-f]{6}$' then raise exception 'Colours must look like #66794a'; end if;
  o := o || jsonb_build_object('bg', v);
  o := o || jsonb_build_object('hidden', coalesce(b->>'hidden', '') = 'true'); -- a small box removed from the home page
  -- Banner mode: the box shows only designed pictures (an ad slideshow), each with an optional Arabic version and link.
  if jsonb_typeof(b->'slides') = 'array' then
    if jsonb_array_length(b->'slides') > 8 then raise exception 'A box can have 8 banners at most'; end if;
    for s in select value from jsonb_array_elements(b->'slides') loop
      if jsonb_typeof(s) <> 'object' or hero_image(s->>'image') = '' then raise exception 'Every banner needs a picture'; end if;
      if char_length(btrim(coalesce(s->>'alt', ''))) > 120 then raise exception 'Banner descriptions can be 120 characters at most'; end if;
      v_slides := v_slides || jsonb_build_array(jsonb_build_object('image', hero_image(s->>'image'), 'image_ar', hero_image(s->>'image_ar'),
        'link', hero_link(s->>'link'), 'alt', btrim(coalesce(s->>'alt', ''))));
    end loop;
  end if;
  v := case when b->>'mode' = 'banner' then 'banner' else 'text' end;
  if v = 'banner' and jsonb_array_length(v_slides) = 0 then raise exception 'Add at least one banner picture, or switch the box back to text'; end if;
  return o || jsonb_build_object('mode', v, 'slides', v_slides);
end $$;
create or replace function admin_set_promo(p_promo jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_en text;
  v_ar text;
  v_out jsonb;
begin
  perform require_admin();
  if p_promo is null or jsonb_typeof(p_promo) = 'null' then
    update store_settings set promo = null where id;
    return null;
  end if;
  if jsonb_typeof(p_promo) <> 'object' then raise exception 'Invalid top bar'; end if;
  v_en := btrim(coalesce(p_promo->>'text', ''));
  v_ar := btrim(coalesce(p_promo->>'text_ar', ''));
  if char_length(v_en) > 140 or char_length(v_ar) > 140 then raise exception 'The top bar text can be 140 characters at most'; end if;
  v_out := jsonb_build_object('enabled', coalesce(p_promo->>'enabled', 'true') <> 'false', 'text', v_en, 'text_ar', v_ar);
  update store_settings set promo = v_out where id;
  return v_out;
end $$;

create or replace function admin_set_free_shipping(p_amount integer, p_on boolean default true) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform require_admin();
  if p_amount is null or p_amount < 0 or p_amount > 1000000 then
    raise exception 'The free delivery amount must be between 0 and 1,000,000 EGP';
  end if;
  update store_settings set free_shipping_over = p_amount, free_shipping_on = coalesce(p_on, true) where id;
  return jsonb_build_object('over', p_amount, 'on', coalesce(p_on, true));
end $$;

revoke all on function admin_set_promo(jsonb), admin_set_free_shipping(integer, boolean) from public, anon;
grant execute on function admin_set_promo(jsonb), admin_set_free_shipping(integer, boolean) to authenticated;
grant execute on function valid_image_urls(text[]) to anon, authenticated;
