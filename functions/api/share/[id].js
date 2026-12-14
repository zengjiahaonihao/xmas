import { ID, json, key } from '../../../lib/gift.js';

/** 按编号取回一份礼物，过期或不存在返回 404 */
export async function onRequestGet({ params, env }) {
  if (!ID.test(params.id)) return json({ error: 'not-found' }, 404);
  const gift = await env.GIFTS.get(key(params.id), { type: 'text' });
  if (!gift) return json({ error: 'not-found' }, 404);
  return new Response(gift, {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
}
