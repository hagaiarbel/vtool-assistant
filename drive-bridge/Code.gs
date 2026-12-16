// Vtool app: CV bridge. Lets the Vtool team app list and download CVs from three Drive folders only.
// Runs as the account that deploys it. It refuses every file outside the three folders below.
const SECRET = 'PASTE-SECRET-HERE'; // the real value is only in the deployed script and the database
const ROOTS = {
  '1vwIlfQPy44r9MxYCMj9NJV9fBit0lkt_': 'Serbia',
  '1ms_gN7gej0IX4supy1bgso2y4s9rs-oI': 'Greece',
  '1OgUfHCIh-RiNm2y-wdtV2vgFMClFMvrP': 'Shared',
};

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return out({ error: 'bad request' }); }
  if (req.secret !== SECRET) return out({ error: 'forbidden' });
  if (req.op === 'list') return out({ files: listAll() });
  if (req.op === 'get') {
    let f;
    try { f = DriveApp.getFileById(String(req.id)); } catch (err) { return out({ error: 'not found' }); }
    if (!inRoots(f)) return out({ error: 'not allowed' });
    const blob = f.getBlob();
    return out({ name: blob.getName() || f.getName(), mimeType: blob.getContentType(), modified: f.getLastUpdated().toISOString(), data: Utilities.base64Encode(blob.getBytes()) });
  }
  return out({ error: 'unknown op' });
}

function doGet() { return out({ ok: true }); }

function listAll() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('cv-list');
  if (hit) return JSON.parse(hit);
  const res = [];
  Object.keys(ROOTS).forEach(function (id) { walk(DriveApp.getFolderById(id), ROOTS[id], res, 0); });
  try { cache.put('cv-list', JSON.stringify(res), 300); } catch (err) {}
  return res;
}

function walk(folder, area, res, depth) {
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (f.isTrashed()) continue;
    res.push({ id: f.getId(), name: f.getName(), modified: f.getLastUpdated().toISOString(), folder: folder.getName(), area: area, owner: (f.getOwner() && f.getOwner().getEmail()) || '' });
  }
  if (depth >= 3) return;
  const subs = folder.getFolders();
  while (subs.hasNext()) walk(subs.next(), area, res, depth + 1);
}

function inRoots(file) {
  let level = [file];
  for (let i = 0; i < 6 && level.length; i++) {
    const next = [];
    level.forEach(function (x) {
      const it = x.getParents();
      while (it.hasNext()) next.push(it.next());
    });
    if (next.some(function (p) { return ROOTS[p.getId()]; })) return true;
    level = next;
  }
  return false;
}

function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
