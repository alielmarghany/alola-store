-- Sign-up pop-ups: the discount code is only handed out after the email has been given (it is no longer readable by shoppers).
-- Safe to run more than once.

alter table popups add column if not exists reward_code text not null default '';
alter table popups drop constraint if exists popups_reward_code_check;
alter table popups add constraint popups_reward_code_check check (reward_code ~ '^[A-Z0-9_-]{0,30}$');
update popups set reward_code = code, code = '' where kind = 'newsletter' and code <> '' and reward_code = '';

revoke select on popups from anon, authenticated;
grant select (id, active, layout, kind, title, title_ar, body, body_ar, image, image_ar, code, button_label, button_label_ar, button_link, trigger, trigger_value, frequency, frequency_days, pages, audience, device, starts_at, ends_at, priority, created_at, updated_at) on popups to anon, authenticated;
grant delete on popups to authenticated;

drop function if exists subscribe(text, bigint);
create function subscribe(p_email text, p_popup bigint default null) returns text language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(left(btrim(coalesce(p_email, '')), 120));
  v_popup bigint;
begin
  if v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then raise exception 'Please enter a valid email'; end if;
  if p_popup is not null then select id into v_popup from popups where id = p_popup; end if;
  insert into subscribers (email, popup_id, from_popup) values (v_email, v_popup, v_popup is not null) on conflict do nothing;
  -- The discount code of a live sign-up pop-up is shown only now, after the email has been given.
  return coalesce((select reward_code from popups where id = v_popup and kind = 'newsletter' and active
    and (starts_at is null or starts_at <= now()) and (ends_at is null or ends_at > now())), '');
end $$;

grant execute on function subscribe(text, bigint) to anon, authenticated;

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
    code = case when p->>'kind' = 'newsletter' then '' else upper(btrim(coalesce(p->>'code', ''))) end,
    reward_code = case when p->>'kind' = 'newsletter' then upper(btrim(coalesce(p->>'code', ''))) else '' end,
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
  return (to_jsonb(v) - 'reward_code') || jsonb_build_object('code', case when v.kind = 'newsletter' then v.reward_code else v.code end);
end $$;

create or replace function admin_list_popups() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_owner();
  return coalesce((select jsonb_agg((to_jsonb(p) - 'reward_code') || jsonb_build_object(
      'code', case when p.kind = 'newsletter' then p.reward_code else p.code end,
      'views', (select count(*) from events e where e.popup_id = p.id and e.type = 'popup_view' and e.at > now() - interval '30 days'),
      'clicks', (select count(*) from events e where e.popup_id = p.id and e.type = 'popup_click' and e.at > now() - interval '30 days'),
      'signups', (select count(*) from subscribers s where s.popup_id = p.id and s.created_at > now() - interval '30 days'),
      'live', p.active and (p.starts_at is null or p.starts_at <= now()) and (p.ends_at is null or p.ends_at > now()))
    order by p.priority desc, p.id desc) from popups p), '[]');
end $$;
