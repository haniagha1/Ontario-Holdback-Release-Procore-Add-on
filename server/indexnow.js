// IndexNow: tells search engines that use it (Bing, Yandex, Seznam, Naver …) when public pages are new or changed.
// The key is public by design: it is served at /<key>.txt (server/app.js) to prove the site is ours.
// On start, server/index.js submits the public pages whose `updated` date (server/public-pages.js) hasn't been
// submitted yet, so bumping a page's date and deploying is all it takes.
export const INDEXNOW_KEY = '118a9c4425354f20bc1b1a50db9c0466';

/** Submits new or changed public pages; remembers what was sent in db.data.indexNow ({ [path]: updated }). */
export async function submitChangedPages({ config, db, pages, fetchImpl = fetch }) {
  if (config.noindex || !config.appUrl.startsWith('https://')) return { skipped: true, submitted: 0 };
  const sent = db.data.indexNow ||= {};
  const changed = pages.filter(p => sent[p.path] !== p.updated);
  if (!changed.length) return { submitted: 0 };
  const res = await fetchImpl(config.indexNowUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host: new URL(config.appUrl).host, key: INDEXNOW_KEY, keyLocation: `${config.appUrl}/${INDEXNOW_KEY}.txt`,
                           urlList: changed.map(p => config.appUrl + p.path) })
  });
  if (res.status !== 200 && res.status !== 202) throw new Error(`IndexNow answered ${res.status}`);
  for (const p of changed) sent[p.path] = p.updated;
  db.save();
  return { submitted: changed.length };
}
