// J&T Express Egypt shipping link. Only signed-in dashboard logins can call it.
// The J&T keys live only in Supabase secrets, never in the site:
//   JT_API_ACCOUNT, JT_PRIVATE_KEY, JT_CUSTOMER_CODE, JT_PASSWORD, and JT_LIVE=1 for J&T's live server.
// Without them it uses J&T's public sandbox (the test values published on J&T's API docs page),
// so everything can be tried before going live.
// Actions (body: { action, order_id }):
//   test:   checks J&T accepts the keys.
//   send:   creates the J&T shipment for an order (cash on delivery) and marks the order shipped.
//   track:  the shipment's tracking history.
//   label:  the shipping label as a PDF (base64).
//   cancel: cancels the shipment at J&T and puts the order back to confirmed.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { createHash } from 'node:crypto';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

// J&T's published sandbox account (from open.jtjms-eg.com, API docs). Not a secret.
const SANDBOX = { account: '292508153084379141', key: 'a0a1047cce70493c9d5d29704f05d0d9', code: 'J0086024138', password: 'KO6w29g2' };

function keys() {
  const account = Deno.env.get('JT_API_ACCOUNT'), key = Deno.env.get('JT_PRIVATE_KEY');
  const code = Deno.env.get('JT_CUSTOMER_CODE'), password = Deno.env.get('JT_PASSWORD');
  const live = Deno.env.get('JT_LIVE') === '1';
  if (live && !(account && key && code && password)) throw new JtError('JT_LIVE is on but a J&T key is missing from Supabase secrets');
  const k = account && key && code && password ? { account, key, code, password } : SANDBOX;
  return { ...k, live, base: live ? 'https://openapi.jtjms-eg.com/webopenplatformapi/api' : 'https://demoopenapi.jtjms-eg.com/webopenplatformapi/api' };
}

const md5 = (s: string) => createHash('md5').update(s, 'utf8');

class JtError extends Error {}

/** Calls J&T with both signatures. withCustomer adds the customer code and its digest to the request. */
async function jt(path: string, biz: Record<string, unknown>, withCustomer = true) {
  const k = keys();
  if (withCustomer) {
    const pwd = md5(k.password + 'jadada236t2').digest('hex').toUpperCase();
    biz = { customerCode: k.code, digest: md5(k.code + pwd + k.key).digest('base64'), ...biz };
  }
  const body = JSON.stringify(biz);
  const res = await fetch(k.base + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      apiAccount: k.account,
      digest: md5(body + k.key).digest('base64'),
      timestamp: String(Date.now()),
    },
    body: new URLSearchParams({ bizContent: body }),
  });
  const text = await res.text();
  let data: { code?: string; msg?: string; data?: unknown };
  try { data = JSON.parse(text); } catch { throw new JtError(`J&T answered: ${text.slice(0, 160) || res.status}`); }
  return data;
}
const failed = (r: { code?: string; msg?: string }) => new JtError(`J&T: ${r.msg || 'refused'} (${r.code ?? '?'})`);

/** Egyptian mobile as J&T wants it: 11 digits starting 01. */
function phone(p: string) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('20') && d.length === 12) d = '0' + d.slice(2);
  if (d.startsWith('1') && d.length === 10) d = '0' + d;
  return d.slice(0, 11);
}
const cut = (s: unknown, n: number) => String(s ?? '').trim().slice(0, n);

type Sb = ReturnType<typeof createClient>;
async function rpc(sb: Sb, fn: string, args?: Record<string, unknown>) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw new JtError(error.message);
  return data;
}

async function send(sb: Sb, id: number) {
  const o = await rpc(sb, 'admin_get_order', { p_id: id });
  if (o.status === 'cancelled') throw new JtError('This order is cancelled');
  if (o.ship_bill) throw new JtError(`Already sent to J&T: ${o.ship_bill}`);
  const st = await rpc(sb, 'admin_ship_settings');
  const s = st.sender || {};
  if (!s.name || !s.phone || !s.prov || !s.city || !s.area || !s.street) throw new JtError('Add your pickup details first (Orders > Shipping)');
  const area = o.area || o.city;
  const order = (ref: string) => ({
    txlogisticId: ref, expressType: 'EZ', deliveryType: '04', payType: 'PP_PM', goodsType: 'ITN6',
    weight: String(Number(st.weight) || 0.5), totalQuantity: 1, operateType: 1,
    itemsValue: String(o.total), priceCurrency: 'EGP', remark: cut(o.notes, 200),
    pickInfo: cut((o.items || []).map((i: { name: string; qty: number; variant?: string }) => `${i.name}${i.variant ? ` (${i.variant})` : ''} *${i.qty}`).join('; '), 500),
    sender: { name: cut(s.name, 50), mobile: phone(s.phone), phone: phone(s.phone), countryCode: 'EGY', prov: s.prov, city: s.city, area: s.area, street: cut(s.street, 200) },
    receiver: { name: cut(o.customer_name, 50), mobile: phone(o.phone), phone: phone(o.phone), countryCode: 'EGY', prov: o.city, city: cut(area, 60), area: cut(area, 60), street: cut(o.address, 200), mailBox: cut(o.email, 150) },
  });
  // An order sent and cancelled before goes again under a new reference; J&T won't reuse a cancelled one.
  const fresh = () => `${o.number}-${Date.now().toString(36).slice(-4)}`;
  let ref = o.ship_ref ? fresh() : o.number;
  let r = await jt('/order/addOrder', order(ref));
  if (['145003101', '145002001', '145003202'].includes(String(r.code))) {
    ref = fresh();
    r = await jt('/order/addOrder', order(ref));
  }
  if (String(r.code) !== '1') throw failed(r);
  const d = r.data as { billCode?: string; sortingCode?: string };
  if (!d?.billCode) throw new JtError('J&T didn’t return a tracking number');
  const saved = await rpc(sb, 'admin_record_shipment', { p_id: id, p_ref: ref, p_bill: d.billCode, p_sorting: d.sortingCode || '' });
  return { ok: true, bill: d.billCode, order: saved };
}

async function shipped(sb: Sb, id: number) {
  const o = await rpc(sb, 'admin_get_order', { p_id: id });
  if (!o.ship_bill) throw new JtError('This order hasn’t been sent to J&T');
  return o;
}

async function track(sb: Sb, id: number) {
  const o = await shipped(sb, id);
  const r = await jt('/logistics/trace', { billCodes: o.ship_bill }, false);
  if (String(r.code) !== '1') throw failed(r);
  const row = (Array.isArray(r.data) ? r.data[0] : null) as { details?: Record<string, string>[] } | null;
  const steps = (row?.details || []).map((x) => ({ time: x.scanTime, type: x.scanType, desc: x.desc, place: x.scanNetworkCity || x.scanNetworkName || '' }));
  return { ok: true, bill: o.ship_bill, steps };
}

async function label(sb: Sb, id: number) {
  const o = await shipped(sb, id);
  const r = await jt('/order/printOrder', { billCode: o.ship_bill, printSize: 0, printCod: 1, showCustomerOrderId: 1 });
  if (String(r.code) !== '1') throw failed(r);
  const pdf = (r.data as { base64EncodeContent?: string })?.base64EncodeContent;
  if (!pdf) throw new JtError('J&T didn’t return a label');
  return { ok: true, bill: o.ship_bill, pdf };
}

async function cancel(sb: Sb, id: number) {
  const o = await shipped(sb, id);
  const r = await jt('/order/cancelOrder', { orderType: '2', txlogisticId: o.ship_ref, reason: 'Cancelled by the store' });
  if (String(r.code) !== '1') throw failed(r);
  return { ok: true, order: await rpc(sb, 'admin_clear_shipment', { p_id: id }) };
}

async function test() {
  const k = keys();
  // Looking up an order that doesn't exist: any answer except a key or signature error means J&T accepts the keys.
  const r = await jt('/order/getOrders', { command: 1, serialNumber: ['ALO-CHECK'] });
  const ok = !['145003030', '145003031', '145003071', '145003052', '145003053'].includes(String(r.code));
  return { ok, live: k.live, sandbox: k.account === SANDBOX.account, message: ok ? '' : `J&T: ${r.msg} (${r.code})` };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
  });
  const { data: role } = await sb.rpc('admin_role');
  if (!role) return reply({ error: 'Not authorised' }, 401);

  try {
    const { action, order_id } = await req.json().catch(() => ({}));
    if (action === 'test') return reply(await test());
    const id = Number(order_id);
    if (!Number.isInteger(id) || id <= 0) return reply({ ok: false, message: 'Order is missing' }, 400);
    if (action === 'send') return reply(await send(sb, id));
    if (action === 'track') return reply(await track(sb, id));
    if (action === 'label') return reply(await label(sb, id));
    if (action === 'cancel') return reply(await cancel(sb, id));
    return reply({ error: 'Unknown action' }, 400);
  } catch (e) {
    const known = e instanceof JtError;
    if (!known) console.error(e);
    return reply({ ok: false, message: known ? e.message : 'The J&T link failed. Please try again.' }, known ? 200 : 502);
  }
});
