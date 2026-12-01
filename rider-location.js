// Customer tracking: where the rider is, for the live map and arrival estimate.
// Runs on Vercel as /api/rider-location?ref=11103153
//
// Waiting on the new DriverLocation method in the booking API. Until it exists,
// this simply answers "no location" and the tracking page shows stages only.
// When it arrives, nothing here needs to change if it matches what we asked for.
//
// Passes on only the position, its time, the stops before this delivery and the
// destination: never the rider's identity. The booking API itself only answers
// while the job is on its way.

const BASE = 'https://booking-api.cyclonegroup.ie/click_ext';
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const ref = String((req.query && req.query.ref) || '').replace(/[^0-9]/g, '').slice(0, 12);
  const none = (why) => res.status(200).json({ ok: true, available: false, why });
  if (!ref) { none('no reference'); return; }
  const apiKey = process.env.CYCLONE_API_KEY, trackKey = process.env.CYCLONE_TRACKING_KEY;
  if (!apiKey || !trackKey) { none('not configured'); return; }

  let r;
  try {
    r = await fetch(BASE + '/DriverLocation/' + encodeURIComponent(ref), {
      headers: { 'X-API-Key': apiKey, 'X-Tracking-Key': trackKey, Accept: 'application/json' },
      signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
    });
  } catch (e) { none('unreachable'); return; }
  if (!r.ok || r.status === 204) { none('no location now'); return; }

  let d; try { d = await r.json(); } catch (e) { none('unreadable'); return; }
  const loc = d && d.location;
  if (!loc || num(loc.lat) === null || num(loc.lng) === null) { none('no position'); return; }
  res.status(200).json({
    ok: true, available: true,
    lat: loc.lat, lng: loc.lng, accuracy: num(loc.accuracyMetres),
    recordedAt: d.recordedAt || null,
    leg: d.leg === 'to_collection' ? 'to_collection' : 'to_delivery',
    stopsBefore: Number.isInteger(d.stopsBefore) ? d.stopsBefore : null,
    destination: d.destination && num(d.destination.lat) !== null ? { lat: d.destination.lat, lng: d.destination.lng } : null,
    carrier: d.carrier || 'Cyclone',
  });
};
