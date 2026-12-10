const Database = require('better-sqlite3');
const db = new Database('C:/EixoLink/data/tare.sqlite', { readonly: true });
const exitTime = 1796267838373;
const start = exitTime - 24*3600*1000;
const rows = db.prepare("select id, source, received_at, raw_payload from raw_events where received_at between ? and ? and source = 'camera_entrance' order by received_at").all(start, exitTime);
rows.forEach(r=>{
  const p = JSON.parse(r.raw_payload);
  console.log(r.id, new Date(r.received_at).toISOString(), p.rawPlate||p.readPlate, p.discarded||'', p.confidenceLevel);
});
