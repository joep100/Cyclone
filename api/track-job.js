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
const WORD = { 0: 'Booked', 1: 'Rider on the way', 2: 'Collected', 3: 'At our hub', 4: 'Out for delivery', 5: 'Delivered', 6: 'Could not be delivered' };
// a rider can mark a job finished when he couldn't deliver (4 Dec 2026: 11124017, 'no answer from delivery contact').
// Read the whole description, notes included, and treat it as a missed attempt, never as delivered
const MISSED = /no answer|no reply|no one (home|there|in)|nobody (home|there|in|answer)|(office|premises|shop|business) (was )?closed|\bclosed\b|not (home|in|available|there)|refused|couldn?[’']?t deliver|could not deliver|unable to deliver|not delivered|returned to (base|depot|sender|office)|\brtb\b|failed (delivery|drop)|delivery failed|attempted/i;
const DONE_ANYWAY = /received by|signed (for|by)|left (with|at|in|on|behind|outside)|handed to|given to|safe ?place/i;
const isMissedDrop = (ev) => {
  const type = String(ev.type || '').toLowerCase().replace(/[^a-z]/g, '');
  const d = String(ev.description || '');
  return (type === 'delivered' || type === 'completed' || type === 'finished' || /deliver|finish|complet/i.test(d)) && MISSED.test(d) && !DONE_ANYWAY.test(d) && !/hub|depot/i.test(d.split(/note/i)[0]);
};
// a stop along the way (a return job's first leg, or one drop of a multi-drop): 'Stop at Harcourt Ter Ln completed'
// (4 Dec 2026: 11124608). It moves the job on, but it is never the delivery
const stopPlace = (ev) => { const m = String(ev.description || '').match(/^\s*stop at (.+?) (completed|complete|done)\b/i); return m ? m[1].trim() : null; };
const isStopDone = (ev) => !!stopPlace(ev) || /^stop(completed|complete|done)$/.test(String(ev.type || '').toLowerCase().replace(/[^a-z]/g, ''));
// a failed collection (4 Dec 2026: 11123360, a set call with 'nothing today'). Often another rider goes, so on its own it isn't
// shown; the page decides from what happens next (until BookingStatus says whether the job was closed)
const isCollectionFail = (ev) => {
  const type = String(ev.type || '').toLowerCase().replace(/[^a-z]/g, '');
  const d = String(ev.description || '');
  return /collection\s+(failed|unsuccessful)|failed\s+to\s+collect|collection_failed|nothing (today|to collect|to go)/i.test(d) || type === 'collectionfailed';
};
const isCarrier = (ev) => /dpd|dhl/i.test(String(ev.source || '')) || /statuschange/i.test(String(ev.type || '').replace(/[^a-z]/gi, ''));

// type first, where given; the description only to tell collection, depot and failures apart
function reach(ev) {
  const type = String(ev.type || '').toLowerCase().replace(/[^a-z]/g, '');
  const d = String(ev.description || '').toLowerCase();
  // DPD and DHL events (typed STATUS_CHANGE): only 'out for delivery' and the final delivery move the stage on.
  // Failed attempts and 'returned to depot' are shown in the timeline but never end the job
  if (isCarrier(ev)) {
    if (/tried to deliver|could ?n[o’']t|unable|attempt|not delivered|returned/.test(d)) return null;
    if (/out for delivery|with (the|our|your) driver|on (its|the) way to you/.test(d)) return STAGE.outfor;
    if (/\bdelivered\b|signed/.test(d)) return STAGE.done;
    return null;
  }
  if (isStopDone(ev)) return STAGE.outfor;      // a stop along the way, not the delivery
  if (isMissedDrop(ev)) return STAGE.outfor;   // it was out with the rider; the attempt is flagged separately
  // overnight: our hub drop-off is typed 'delivered', but it isn't the final delivery
  if (type === 'delivered' && /hub|depot/.test(d)) return STAGE.atbase;
  if (type === 'delivered') return STAGE.done;
  if (type === 'outfordelivery') return STAGE.outfor;
  if (type === 'collected' || type === 'pickedup') return STAGE.collected;
  const s = String(ev.description || '').toLowerCase();
  // ARRIVAL means the rider reached one end or the other: on its own it never moves the stage on
  if (type === 'arrival' || /^arriv/.test(s)) return null;
  if (type === 'intransit' || type === 'inprogress') return /collect(ed)?\b|picked up/.test(s) ? STAGE.collected : STAGE.onway;
  if (type === 'accepted' || type === 'assigned') return STAGE.onway;
  if (/collection\s+(failed|unsuccessful)|failed\s+to\s+collect/.test(s)) return null;   // another rider goes: not a failed job
  if (/cancel|fail|unable|refus/.test(s)) return STAGE.bad;   // our own events only: carrier events never reach here
  if (/returned to base|back to base|\bhub\b|depot/.test(s)) return STAGE.atbase;   // before 'delivered': 'delivered to hub' isn't the delivery
  if (/deliver(ed)?|signed by/.test(s)) return STAGE.done;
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
    // back at base after it was out for delivery (RTB after a missed drop): the stage steps back to 'at our depot'
    if (r === STAGE.atbase && prog === STAGE.outfor) { prog = r; at = e.trackingTime || null; failed = false; continue; }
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
  // a plain 'failed' before anything was collected is a failed collection, never 'could not be delivered'
  const collectedYet = events.some((e) => { const r = reach(e); return r !== null && r >= STAGE.collected && r !== STAGE.bad; });
  const lastFail = events.filter((e) => isCollectionFail(e) || (!collectedYet && String(e.type || '').toLowerCase() === 'failed')).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))[0];
  const newest = events.slice().sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))[0];
  const collectionFailedAt = (lastFail && !collectedYet && newest === lastFail) ? (lastFail.trackingTime || null) : null;
  if (!collectedYet && st.stage === STAGE.bad) { st.stage = STAGE.onway; }
  // the newest event, for the page's 'nothing has happened for an hour' check
  const lastEvent = newest ? { at: newest.trackingTime || null, arrival: /arriv/i.test(String(newest.type || '') + ' ' + String(newest.description || '')) } : null;
  // the job's details, from BookingStatus (added Dec 2026): areas only, never full addresses
  const job = ((d && d.jobs) || [])[0] || {};
  const pretty = (v) => v ? String(v).toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : null;
  const SERVICES = { STANDARD: 'Standard', PRIORITY: 'Priority', ECONOMY: 'Economy', OVERNIGHT: 'Overnight', INTERNATIONAL: 'International', INT: 'International' };
  // a value we don't know yet is passed on as it comes, so it can be seen and added (the page treats it as neutral)
  const service = SERVICES[String(job.service || '').toUpperCase()] || pretty(job.service) || null;
  const serviceCode = job.service || null;
  // the booking system's vehicle codes (BIKE is a motorbike; push bikes are PUSHBIKE), named so a customer can't mix them up
  const VEHICLES = { BIKE: 'Motorbike', MOTORBIKE: 'Motorbike', TOPBOXBIKE: 'Motorbike with top box', PUSHBIKE: 'Push bike', CARGOBIKE: 'Cargo bike', CARGOBIKEMAX: 'Large cargo bike', CAR: 'Car', SMALLVAN: 'Small van', LARGEVAN: 'Large van', VAN: 'Van' };
  const vehicleCode = job.vehicle ? String(job.vehicle).toUpperCase().replace(/[^A-Z]/g, '') : null;
  const legs = ((d && d.jobs) || []).filter(Boolean);
  const last = legs[legs.length - 1] || job;
  const finalDrop = last.dropArea || job.dropArea || null;
  const details = {
    pickupArea: job.pickupArea || null,
    dropArea: finalDrop,
    // places in between (multi-drop or a return's turning point), and whether it comes back to where it started
    via: legs.length > 1 ? legs.slice(0, -1).map((l) => l.dropArea).filter(Boolean) : [],
    returnTrip: !!(legs.length > 1 && finalDrop && job.pickupArea && String(finalDrop).toLowerCase() === String(job.pickupArea).toLowerCase()),
    vehicle: (vehicleCode && VEHICLES[vehicleCode]) || (job.vehicle ? pretty(String(job.vehicle).replace(/-/g, '_')) : null),
    vehicleCode,
    scheduledCollection: job.scheduledCollection || null,
    distanceKm: typeof job.distanceKm === 'number' ? job.distanceKm : null,
    // DPD's or DHL's current delivery window, once they have the parcel (window is Irish local time, shown as text)
    carrierDelivery: job.carrierDelivery && job.carrierDelivery.window
      ? { window: String(job.carrierDelivery.window), depot: job.carrierDelivery.depot || null, date: job.carrierDelivery.date || null, updatedAt: job.carrierDelivery.updatedAt || null }
      : null,
  };
  // who is carrying it: a nationwide item handed to DPD or DHL is tracked through their events from then on
  const carrierSrc = events.slice().sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).map((e) => String(e.source || '')).find((s) => /dpd|dhl/i.test(s)) || '';
  const carrier = /dhl/i.test(carrierSrc) ? 'DHL' : /dpd/i.test(carrierSrc) ? 'DPD' : 'Cyclone';
  const steps = [STAGE.onway, STAGE.collected, STAGE.outfor, STAGE.done].map((s) => ({ stage: s, label: WORD[s], at: st.reached[s] || null }));
  // the timeline, newest first, in the platform's own words (cleaned)
  const timeline = events.slice().sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    // a failed collection is an internal hiccup (another rider goes), not news for the customer
    .filter((e) => !/collection\s+(failed|unsuccessful)|failed\s+to\s+collect/i.test(String(e.description || '')))
    .map((e) => ({ at: e.trackingTime || null, text: clean(e.description), carrier: isCarrier(e) || undefined }))
    .filter((e) => e.text)
    // carriers sometimes record the same event several times in a row: keep one
    .filter((e, i, all) => i === 0 || e.text !== all[i - 1].text);
  // what to call the stage: at our hub, or already with the carrier
  let status = WORD[st.stage];
  if (st.stage === STAGE.atbase && carrier !== 'Cyclone') status = 'With ' + carrier;
  // a Dublin job at our depot: back after a missed delivery (RTB), or a split job waiting for the rider who delivers it
  const returned = st.stage === STAGE.atbase && events.some(isMissedDrop);
  if (st.stage === STAGE.atbase && carrier === 'Cyclone' && !/overnight|international/i.test(service || '')) {
    // a split job (one rider collects and drops at our depot, another delivers) is an ordinary same-day job to the customer (Joe, 4 Dec 2026)
    if (returned) status = 'Back at our depot';
    else { st.stage = STAGE.outfor; status = WORD[STAGE.outfor]; }
  }
  // the carrier's latest word is a failed attempt or a return to their depot: say so, rather than 'out for delivery'
  const carrierMissed = (e) => isCarrier(e) && /tried to deliver|could ?n[o’']t|unable|attempt|not delivered|returned/i.test(String(e.description || ''));
  const latest = events.filter((e) => isCarrier(e) || isMissedDrop(e) || reach(e) !== null).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))[0];
  const attempted = !!(latest && st.stage < STAGE.done && (carrierMissed(latest) || isMissedDrop(latest)));
  const attemptedAt = attempted ? (latest.trackingTime || null) : null;
  if (attempted) status = 'Delivery attempted';
  // the latest stop along the way, if nothing has been delivered since: the page says so, and keeps tracking to the final drop
  const lastStop = st.stage < STAGE.done ? events.filter(isStopDone).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))[0] : null;
  const stopDone = lastStop ? { place: stopPlace(lastStop), at: lastStop.trackingTime || null } : null;
  if (stopDone && stopDone.place && !details.via.length) details.via = [stopDone.place];   // one job with stops inside it: we learn the stop from its event
  res.status(200).json({ ok: true, ref, stage: st.stage, status, stopDone, collectionFailedAt, lastEvent, collectedYet, at: attemptedAt || st.at || null, steps, carrier, attempted, returned, service, serviceCode, details, timeline });
};
