-- More photos per variation (a variation with its own photos shows those on the product page; otherwise the product's).
-- Needs migration-storefront-extras.sql first (valid_image_urls). Safe to run more than once.

alter table product_variants add column if not exists images text[] not null default '{}';
alter table product_variants drop constraint if exists product_variants_images_check;
alter table product_variants add constraint product_variants_images_check check (cardinality(images) <= 8 and valid_image_urls(images));

create or replace function admin_save_variants(p_product bigint, p_options text[], p_variants jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_base integer;
  v_opts_names text[];
  v_n integer;
  v jsonb;
  v_opts text[];
  v_id bigint;
  v_keep bigint[] := '{}';
  v_price integer;
  v_compare integer;
  v_stock integer;
  v_code text;
  v_image text;
  v_images text[];
  i integer := 0;
begin
  perform require_admin();
  select price into v_base from products where id = p_product for update;
  if not found then raise exception 'Product not found'; end if;
  select coalesce(array_agg(btrim(o) order by ord), '{}') into v_opts_names from unnest(coalesce(p_options, '{}')) with ordinality t(o, ord);
  v_n := cardinality(v_opts_names);
  if v_n > 3 then raise exception 'A product can have up to 3 options'; end if;
  if exists (select 1 from unnest(v_opts_names) o where char_length(o) not between 1 and 20) then raise exception 'Each option needs a name of up to 20 characters, like Size or Colour'; end if;
  if (select count(distinct lower(o)) from unnest(v_opts_names) o) <> v_n then raise exception 'Two options have the same name'; end if;
  if jsonb_typeof(p_variants) is distinct from 'array' then raise exception 'Invalid variations'; end if;
  if jsonb_array_length(p_variants) > 100 then raise exception 'A product can have up to 100 variations'; end if;
  if v_n = 0 and jsonb_array_length(p_variants) > 0 then raise exception 'Give the option a name, like Size or Colour'; end if;
  if v_n > 0 and jsonb_array_length(p_variants) = 0 then raise exception 'Add at least one variation, or remove the options'; end if;

  update products set options = v_opts_names where id = p_product;
  for v in select value from jsonb_array_elements(p_variants) loop
    i := i + 1;
    select coalesce(array_agg(left(btrim(x), 40) order by ord), '{}') into v_opts
      from jsonb_array_elements_text(case when jsonb_typeof(v->'opts') = 'array' then v->'opts' else '[]' end) with ordinality t(x, ord);
    if cardinality(v_opts) <> v_n or exists (select 1 from unnest(v_opts) x where x = '') then
      raise exception 'Variation % needs a value for every option', i;
    end if;
    if coalesce(v->>'stock', '') !~ '^[0-9]{1,7}$' then raise exception 'Variation % (%) needs its stock as a whole number, 0 or more', i, array_to_string(v_opts, ' / '); end if;
    v_stock := (v->>'stock')::int;
    v_price := null; v_compare := null;
    if nullif(v->>'price', '') is not null then
      if v->>'price' !~ '^[0-9]{1,7}$' or (v->>'price')::int < 1 then raise exception 'Variation % (%) has an invalid price', i, array_to_string(v_opts, ' / '); end if;
      v_price := (v->>'price')::int;
    end if;
    if nullif(v->>'compare_at', '') is not null then
      if v->>'compare_at' !~ '^[0-9]{1,7}$' or (v->>'compare_at')::int <= coalesce(v_price, v_base) then
        raise exception 'Variation % (%): the original price must be higher than its selling price', i, array_to_string(v_opts, ' / ');
      end if;
      v_compare := (v->>'compare_at')::int;
    end if;
    v_code := nullif(left(btrim(coalesce(v->>'code', '')), 40), '');
    v_image := nullif(v->>'image', '');
    if v_image is not null and v_image !~ '^https://' then raise exception 'Variation % has an invalid photo', i; end if;
    v_images := '{}';
    if jsonb_typeof(v->'images') = 'array' then
      select coalesce(array_agg(x order by ord), '{}') into v_images from jsonb_array_elements_text(v->'images') with ordinality t(x, ord);
      if cardinality(v_images) > 8 or not valid_image_urls(v_images) then raise exception 'Variation % has an invalid list of photos (8 at most)', i; end if;
    end if;
    v_id := null;
    if v->>'id' ~ '^[0-9]{1,15}$' then
      update product_variants set opts = v_opts, code = v_code, price = v_price, compare_at = v_compare, stock = v_stock, image = v_image, images = v_images, sort = i,
        active = coalesce((v->>'active')::boolean, true)
      where id = (v->>'id')::bigint and product_id = p_product returning id into v_id;
    end if;
    if v_id is null then
      insert into product_variants (product_id, opts, code, price, compare_at, stock, image, images, sort, active)
      values (p_product, v_opts, v_code, v_price, v_compare, v_stock, v_image, v_images, i, coalesce((v->>'active')::boolean, true)) returning id into v_id;
    end if;
    v_keep := v_keep || v_id;
  end loop;
  if exists (select 1 from product_variants where id = any(v_keep) group by lower(opts::text) having count(*) > 1) then
    raise exception 'Two variations have the same options';
  end if;
  delete from product_variants where product_id = p_product and not (id = any(v_keep));
  return coalesce((select jsonb_agg(to_jsonb(x) order by x.sort, x.id) from product_variants x where x.product_id = p_product), '[]');
end $$;
