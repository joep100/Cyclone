// Customer tracking: where the rider is, for the live map and arrival estimate.
// Runs on Vercel as /api/rider-location?ref=11103153
//
// Reads the booking API's DriverLocation method, built to Cyclone's spec (Dec 2026):
// - a position only while this booking is the rider's current stop, and only if recent
// - otherwise the status and how many stops come before this one
// - 204 when there is nothing to show (not yet with a rider, delivered, failed, cancelled)
// Passes on only what the tracking page needs: never the rider's identity, never stored.
//
// Needs CYCLONE_API_KEY and CYCLONE_TRACKING_KEY in this project's Environment Variables.

const BASE = 'https://booking-api.cyclonegroup.ie/click_ext';
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
const point = (p) => (p && num(p.lat) !== null && num(p.lng) !== null ? { lat: p.lat, lng: p.lng } : null);

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ref = String((req.query && req.query.ref) || '').replace(/[^0-9]/g, '').slice(0, 12);
  const reply = (o) => res.status(200).json(Object.assign({ ok: true, available: false }, o));
  if (!ref) { reply({ why: 'no reference' }); return; }
  const apiKey = process.env.CYCLONE_API_KEY, trackKey = process.env.CYCLONE_TRACKING_KEY;
  if (!apiKey || !trackKey) { reply({ why: 'not configured' }); return; }

  let r;
  try {
    r = await fetch(BASE + '/DriverLocation/' + encodeURIComponent(ref), {
      headers: { 'X-API-Key': apiKey, 'X-Tracking-Key': trackKey, Accept: 'application/json' },
      signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
    });
  } catch (e) { reply({ why: 'unreachable', retry: true }); return; }

  if (r.status === 204 || r.status === 404) { reply({ finished: true }); return; }   // nothing to show: stop asking
  if (r.status === 401 || r.status === 400) { console.error('DriverLocation: check the API keys (' + r.status + ')'); reply({ why: 'configuration' }); return; }
  if (!r.ok) { reply({ why: 'temporarily unavailable', retry: true }); return; }      // 503 and the like: try on the next check

  let d; try { d = await r.json(); } catch (e) { reply({ why: 'unreadable', retry: true }); return; }
  const loc = point(d && d.location);
  const base = {
    status: d.status || null,
    leg: d.leg || null,                                   // to_collection, to_depot, to_delivery, or null with another carrier
    stopsBefore: Number.isInteger(d.stopsBefore) ? d.stopsBefore : null,
    carrier: d.carrier || 'Cyclone',
    carrierReference: d.carrierReference || null,
    // when this leg was last given to a different rider (reassigned by dispatch); no rider details
    driverChangedAt: d.driverChangedAt || null,
    // the dispatch system's own arrival estimate, when the API provides it (preferred over our rough calculation)
    eta: (() => { const v = d.estimatedArrival || d.eta || null; return v && !isNaN(new Date(v)) ? new Date(v).toISOString() : null; })(),
  };
  if (!loc) { reply(base); return; }                      // on board, other stops first: no position yet
  reply(Object.assign(base, {
    available: true,
    lat: loc.lat, lng: loc.lng, accuracy: num(d.location.accuracyMetres),
    recordedAt: d.recordedAt || null,
    destination: point(d.destination),
  }));
};
