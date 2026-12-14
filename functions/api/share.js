import { clean, json, key, LIMIT, newId } from '../../lib/gift.js';

/** 收下一棵树的照片、视频和音乐，存成一份礼物，返回它的编号 */
export async function onRequestPost({ request, env }) {
  const declared = Number(request.headers.get('content-length'));
  if (declared > LIMIT) return json({ error: 'too-large' }, 413);
  const text = await request.text();
  if (text.length > LIMIT) return json({ error: 'too-large' }, 413);

  let input;
  try {
    input = JSON.parse(text);
  } catch {
    return json({ error: 'bad-request' }, 400);
  }
  const id = newId();
  const gift = clean(input, id);
  if (!gift) return json({ error: 'bad-request' }, 400);

  await env.GIFTS.put(key(id), JSON.stringify(gift));
  return json({ id }, 201);
}
