// Customer tracking: the stage of a job and when each stage was reached.
// Runs on Vercel as /api/track-job?ref=11103153
//
// Shows the stages and a timeline of events. Joe decided (1 Dec 2026) to show the
// rider's first name and who signed, as Clickacourier's own tracking page already
// does for anyone with the job number. Riders' notes to dispatch are never shown,
// and nothing beyond a first name (no surname, phone or rider number).
//
// Needs, in this Vercel project's Environment Variables (the same values as the
// booking tool's project): CYCLONE_API_KEY and CYCLONE_TRACKING_KEY

const BASE = 'https://booking-api.cyclonegroup.ie/click_ext';
const STAGE = { none: 0, onway: 1, collected: 2, atbase: 3, outfor: 4, done: 5, bad: 6 };
const WORD = { 0: 'Booked', 1: 'Rider on the way', 2: 'Collected', 3: 'At our depot', 4: 'Out for delivery', 5: 'Delivered', 6: 'Could not be delivered' };

// type first, where given; the description only to tell collection, depot and failures apart
function reach(ev) {
  const type = String(ev.type || '').toLowerCase().replace(/[^a-z]/g, '');
  if (type === 'delivered') return STAGE.done;
  if (type === 'outfordelivery') return STAGE.outfor;
  if (type === 'collected' || type === 'pickedup') return STAGE.collected;
  const s = String(ev.description || '').toLowerCase();
  // ARRIVAL means the rider reached one end or the other: on its own it never moves the stage on
  if (type === 'arrival' || /^arriv/.test(s)) return null;
  if (type === 'intransit' || type === 'inprogress') return /collect(ed)?\b|picked up/.test(s) ? STAGE.collected : STAGE.onway;
  if (type === 'accepted' || type === 'assigned') return STAGE.onway;
  if (/collection\s+(failed|unsuccessful)|failed\s+to\s+collect/.test(s)) return null;   // another rider goes: not a failed job
  if (/cancel|fail|unable|refus/.test(s)) return STAGE.bad;
  if (/deliver(ed)?|signed by/.test(s)) return STAGE.done;
  if (/returned to base|back to base|depot/.test(s)) return STAGE.atbase;
  if (/collect(ed)?|picked up/.test(s)) return STAGE.collected;
  if (/despatch|dispatch|assigned|accepted|on the way/.test(s)) return STAGE.onway;
  return null;
}

function read(events) {
  const sorted = events.slice().sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  const reached = {};        // stage -> first time it was reached
  let prog = STAGE.none, at = null, seenBase = false, failed = false, failedAt = null;
  for (const e of sorted) {
    let r = reach(e);
    if (r === null) continue;
    if (r === STAGE.bad) { failed = true; failedAt = e.trackingTime || failedAt; continue; }
    if (r === STAGE.collected && seenBase) r = STAGE.outfor;   // collected again after the depot: the second leg
    if (r === STAGE.atbase) seenBase = true;
    if (!reached[r]) reached[r] = e.trackingTime || null;
    // on the way to the customer means it was collected: the platform often labels the collection itself 'out for delivery'
    if (r >= STAGE.outfor && !reached[STAGE.collected]) reached[STAGE.collected] = e.trackingTime || null;
    if (r > prog) { prog = r; at = e.trackingTime || null; failed = false; }   // anything later supersedes a failed attempt
  }
  const stage = failed && prog < STAGE.done ? STAGE.bad : prog;
  return { stage, at: stage === STAGE.bad ? failedAt : at, reached };
}

// an event's wording, made fit for a customer: drivers' notes to dispatch are cut off,
// and anything that looks like a phone number is removed
function clean(text) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  t = t.split(/\[\s*driver\s*note\s*\]|driver note:|note:/i)[0].trim().replace(/[,;:\-]+$/, '').trim();
  t = t.replace(/(\+?\d[\d\s]{6,}\d)/g, '').replace(/\s{2,}/g, ' ').trim();
  return t;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  const ref = String((req.query && req.query.ref) || '').replace(/[^0-9]/g, '').slice(0, 12);
  if (!ref) { res.status(400).json({ ok: false, error: 'Enter your tracking number.' }); return; }
  const apiKey = process.env.CYCLONE_API_KEY, trackKey = process.env.CYCLONE_TRACKING_KEY;
  if (!apiKey || !trackKey) { res.status(500).json({ ok: false, error: 'Tracking is not set up yet.' }); return; }

  let r = null;
  for (let attempt = 0; attempt < 3; attempt++) {         // the platform can be slow: retry server errors and timeouts
    try {
      r = await fetch(BASE + '/BookingStatus/' + encodeURIComponent(ref), {
        headers: { 'X-API-Key': apiKey, 'X-Tracking-Key': trackKey, Accept: 'application/json' },
        signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined,
      });
    } catch (e) { r = null; continue; }
    if (r.ok || r.status < 500) break;
    await new Promise((s) => setTimeout(s, 600 * (attempt + 1)));
  }
  if (r && (r.status === 400 || r.status === 401)) { console.error('BookingStatus: check the API keys (' + r.status + ')'); res.status(200).json({ ok: false, error: 'Tracking isn’t available right now.' }); return; }
  if (!r || !r.ok) { res.status(200).json(r && r.status === 404 ? { ok: false, notFound: true } : { ok: false, error: 'Tracking isn’t available right now. Please try again shortly.' }); return; }

  let d; try { d = await r.json(); } catch (e) { res.status(200).json({ ok: false, notFound: true }); return; }
  const events = [], sources = [];
  for (const j of (d && d.jobs) || []) for (const e of j.tracking || []) { events.push(e); if (e.source) sources.push(String(e.source)); }

  const st = read(events);
  // the job's details, from BookingStatus (added Dec 2026): areas only, never full addresses
  const job = ((d && d.jobs) || [])[0] || {};
  const SERVICES = { STANDARD: 'Standard', PRIORITY: 'Priority', ECONOMY: 'Economy', OVERNIGHT: 'Overnight', INT: 'International' };
  const service = SERVICES[String(job.service || '').toUpperCase()] || null;
  const pretty = (v) => v ? String(v).toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : null;
  const details = {
    pickupArea: job.pickupArea || null,
    dropArea: job.dropArea || null,
    vehicle: pretty(job.vehicle),
    scheduledCollection: job.scheduledCollection || null,
    distanceKm: typeof job.distanceKm === 'number' ? job.distanceKm : null,
  };
  // who is carrying it: a nationwide item handed to DPD is tracked by DPD from then on
  const carrier = sources.some((s) => /dpd/i.test(s)) ? 'DPD' : 'Cyclone';
  const steps = [STAGE.onway, STAGE.collected, STAGE.outfor, STAGE.done].map((s) => ({ stage: s, label: WORD[s], at: st.reached[s] || null }));
  // the timeline, newest first, in the platform's own words (cleaned)
  const timeline = events.slice().sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    // a failed collection is an internal hiccup (another rider goes), not news for the customer
    .filter((e) => !/collection\s+(failed|unsuccessful)|failed\s+to\s+collect/i.test(String(e.description || '')))
    .map((e) => ({ at: e.trackingTime || null, text: clean(e.description) }))
    .filter((e) => e.text);
  res.status(200).json({ ok: true, ref, stage: st.stage, status: WORD[st.stage], at: st.at || null, steps, carrier, service, details, timeline });
};
