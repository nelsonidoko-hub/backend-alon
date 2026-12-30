import { Stop } from './stop.model.js';
import { Route } from './route.model.js';
import { Fare } from './fare.model.js';
import { AppError } from '../../utils/AppError.js';
import { buildPath, project } from '../../utils/geo.js';
import { DriverSession } from '../sessions/session.model.js';
import { CAB_FRESH_MS } from '../../config/constants.js';

const CACHE_TTL_MS = 60 * 1000;
const cache = new Map();

export const clearRouteCache = () => cache.clear();

export async function getRouteGeometry(routeId, { activeOnly = true } = {}) {
  const key = `${routeId}:${activeOnly}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;

  const route = await Route.findById(routeId).lean();
  if (!route || (activeOnly && !route.active)) {
    throw new AppError(404, 'Route not found', 'ROUTE_NOT_FOUND');
  }
  const ordered = [...route.stops].sort((a, b) => a.order - b.order);
  const docs = await Stop.find({ _id: { $in: ordered.map((s) => s.stopId) } }).lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));

  const stops = ordered.map((s) => {
    const d = byId.get(String(s.stopId));
    if (!d) throw new AppError(500, 'Route has a missing stop', 'ROUTE_BROKEN');
    return {
      stopId: String(s.stopId),
      name: d.name,
      order: s.order,
      location: { lat: d.location.coordinates[1], lng: d.location.coordinates[0] },
    };
  });

  const points =
    route.path?.coordinates?.length >= 2
      ? route.path.coordinates.map(([lng, lat]) => ({ lat, lng }))
      : stops.map((s) => s.location);
  const path = buildPath(points);
  for (const s of stops) s.distAlong = project(path, s.location).distAlong;

  const value = { route: { id: String(route._id), name: route.name, active: route.active, orgId: route.orgId ? String(route.orgId) : null }, stops, path };
  cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
  return value;
}

export async function listRoutes(viewer = null) {
  const routes = await Route.find({ active: true }).select('name stops orgId').sort('name').lean();
  const mins = await Fare.aggregate([{ $group: { _id: '$routeId', min: { $min: '$amount' } } }]).catch(() => []);
  const fromFare = new Map(mins.map((m) => [String(m._id), m.min]));
  return routes
    .filter((r) => canSeeRoute(r, viewer))
    .map((r) => ({ id: String(r._id), name: r.name, stopCount: r.stops.length, private: Boolean(r.orgId), fromFare: fromFare.get(String(r._id)) ?? null }));
}

export async function getRouteDetail(routeId) {
  const g = await getRouteGeometry(routeId);
  return {
    id: g.route.id,
    name: g.route.name,
    stops: g.stops.map((s) => ({
      id: s.stopId,
      name: s.name,
      order: s.order,
      lat: s.location.lat,
      lng: s.location.lng,
    })),
    path: g.path.points.map((p) => [p.lng, p.lat]),
  };
}

export async function getFare(routeId, fromStopId, toStopId) {
  const fare = await Fare.findOne({ routeId, fromStopId, toStopId }).lean();
  if (!fare) throw new AppError(404, 'No fare set for these stops', 'FARE_NOT_FOUND');
  return fare.amount;
}

export async function getFareInfo(routeId, fromStopId, toStopId) {
  const fare = await Fare.findOne({ routeId, fromStopId, toStopId }).lean();
  if (!fare) throw new AppError(404, 'No fare set for these stops', 'FARE_NOT_FOUND');
  return { amount: fare.amount, busAmount: fare.busAmount ?? null };
}

function priceFor(g, i, j, base, perStop, opts) {
  if (opts.mode === 'distance') {
    const km = (g.stops[j].distAlong - g.stops[i].distAlong) / 1000;
    const step = opts.roundTo || 50;
    return Math.max(opts.minFare || 0, Math.round((base + (opts.perKm || 0) * km) / step) * step);
  }
  return Math.round((base + perStop * (j - i - 1)) / 10) * 10;
}

// Shows what generateFares would save, without saving anything: route length, each stop's distance, every pair's price.
export async function previewFares(routeId, base, perStop, opts = {}) {
  const g = await getRouteGeometry(routeId, { activeOnly: false });
  const first = g.stops[0]?.distAlong || 0;
  const stops = g.stops.map((s) => ({ stopId: s.stopId, name: s.name, km: Math.round(((s.distAlong - first) / 1000) * 10) / 10 }));
  const pairs = [];
  for (let i = 0; i < g.stops.length; i++) {
    for (let j = i + 1; j < g.stops.length; j++) {
      pairs.push({
        fromStopId: g.stops[i].stopId,
        toStopId: g.stops[j].stopId,
        from: g.stops[i].name,
        to: g.stops[j].name,
        km: Math.round(((g.stops[j].distAlong - g.stops[i].distAlong) / 1000) * 10) / 10,
        amount: priceFor(g, i, j, base, perStop, opts),
      });
    }
  }
  const routeKm = stops.length ? stops[stops.length - 1].km : 0;
  return { routeKm, stops, pairs };
}

export async function generateFares(routeId, base, perStop, opts = {}) {
  const { pairs } = await previewFares(routeId, base, perStop, opts);
  const ops = pairs.map((p) => ({
    updateOne: {
      filter: { routeId, fromStopId: p.fromStopId, toStopId: p.toStopId },
      update: { $set: { amount: p.amount } },
      upsert: true,
    },
  }));
  if (ops.length) await Fare.bulkWrite(ops);
  return ops.length;
}

// A route with an orgId is private. Its staff, drivers and admins can see it; nobody else can.
export function canSeeRoute(route, viewer) {
  if (!route.orgId) return true;
  if (!viewer) return false;
  if (viewer.role === 'driver' || viewer.role === 'admin') return true;
  return Boolean(viewer.organization?.verified) && String(viewer.organization.orgId) === String(route.orgId);
}

// Same as getRouteGeometry, but answers "not found" if this viewer may not see the route.
export async function assertRouteVisible(routeId, viewer) {
  const g = await getRouteGeometry(routeId);
  if (!canSeeRoute(g.route, viewer)) throw new AppError(404, 'Route not found', 'ROUTE_NOT_FOUND');
  return g;
}

// ---------- Pickup-first search ----------
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Stops a rider can start from: by name, or the ones nearest to them. Only stops on routes this viewer may see.
export async function searchPickupStops({ q, lat, lng }, viewer = null) {
  const routes = await Route.find({ active: true }).select('stops orgId').lean();
  const onRoute = new Set();
  for (const r of routes) {
    if (!canSeeRoute(r, viewer)) continue;
    // the last stop of a route is never a pickup (nothing comes after it)
    const ordered = [...r.stops].sort((a, b) => a.order - b.order);
    ordered.slice(0, -1).forEach((s) => onRoute.add(String(s.stopId)));
  }
  if (!onRoute.size) return [];
  const ids = [...onRoute];
  const where = { _id: { $in: ids }, active: true };
  const text = (q || '').trim();
  if (text) where.name = { $regex: escapeRe(text), $options: 'i' };
  const hasPos = Number.isFinite(lat) && Number.isFinite(lng);
  if (hasPos && !text) {
    const near = await Stop.find({
      ...where,
      location: { $near: { $geometry: { type: 'Point', coordinates: [lng, lat] }, $maxDistance: 5000 } },
    }).limit(8).lean();
    return near.map((d) => shapeStop(d, hasPos ? { lat, lng } : null));
  }
  const found = await Stop.find(where).limit(30).lean();
  let out = found.map((d) => shapeStop(d, hasPos ? { lat, lng } : null));
  if (hasPos) out.sort((a, b) => a.distanceM - b.distanceM);
  else out.sort((a, b) => a.name.localeCompare(b.name));
  return out.slice(0, 10);
}

function shapeStop(d, from) {
  const stop = { id: String(d._id), name: d.name, lat: d.location.coordinates[1], lng: d.location.coordinates[0] };
  if (from) {
    const R = 6371000, rad = (x) => (x * Math.PI) / 180;
    const dLat = rad(stop.lat - from.lat), dLng = rad(stop.lng - from.lng);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(from.lat)) * Math.cos(rad(stop.lat)) * Math.sin(dLng / 2) ** 2;
    stop.distanceM = Math.round(2 * R * Math.asin(Math.sqrt(a)));
  }
  return stop;
}

// Everywhere a rider can go from one pickup stop: every route that passes it, every stop after it, with the fare
// and how many cabs are online on that route. Destinations reached by several routes are grouped together.
export async function destinationsFrom(stopId, viewer = null, viewerOrgId = null) {
  const pickup = await Stop.findById(stopId).lean();
  if (!pickup || !pickup.active) throw new AppError(404, 'Stop not found', 'NOT_FOUND');
  const routes = await Route.find({ active: true, 'stops.stopId': stopId }).select('name stops orgId').lean();
  const visible = routes.filter((r) => canSeeRoute(r, viewer));
  const ids = visible.map((r) => r._id);

  const [fares, sessions] = await Promise.all([
    Fare.find({ routeId: { $in: ids }, fromStopId: stopId }).lean(),
    DriverSession.find({ active: true, online: true, routeId: { $in: ids }, lastSeen: { $gte: new Date(Date.now() - CAB_FRESH_MS) } })
      .select('routeId mode orgId').lean(),
  ]);
  const fareOf = new Map(fares.map((f) => [`${f.routeId}:${f.toStopId}`, f.amount]));
  const cabsOn = new Map();
  for (const s of sessions) {
    // staff carpool cabs only count for verified staff of the same organisation
    if (s.mode === 'carpool' && (!viewerOrgId || String(s.orgId) !== String(viewerOrgId))) continue;
    cabsOn.set(String(s.routeId), (cabsOn.get(String(s.routeId)) || 0) + 1);
  }

  const dest = new Map();
  for (const r of visible) {
    const g = await getRouteGeometry(r._id);
    const from = g.stops.find((s) => s.stopId === String(stopId));
    if (!from) continue;
    for (const s of g.stops) {
      if (s.order <= from.order) continue;
      const amount = fareOf.get(`${r._id}:${s.stopId}`);
      if (amount === undefined) continue; // no fare set: it cannot be booked
      const d = dest.get(s.stopId) || { stopId: s.stopId, name: s.name, lat: s.location.lat, lng: s.location.lng, distanceM: Math.round(s.distAlong - from.distAlong), options: [] };
      d.options.push({ routeId: String(r._id), routeName: r.name, amount, cabs: cabsOn.get(String(r._id)) || 0, private: Boolean(r.orgId) });
      dest.set(s.stopId, d);
    }
  }
  const destinations = [...dest.values()].sort((a, b) => a.distanceM - b.distanceM);
  for (const d of destinations) d.options.sort((a, b) => b.cabs - a.cabs || a.amount - b.amount);
  return { pickup: shapeStop(pickup, null), destinations };
}
