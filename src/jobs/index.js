import cron from 'node-cron';
import { logger, logOnce } from '../utils/logger.js';
import { markStaleSessions, closeAbandonedSessions } from '../modules/sessions/sessions.service.js';
import { expireStaleBookings, autoCompleteStaleTrips, expireUnacceptedDrops } from '../modules/bookings/bookings.service.js';
import { reconcileSettlements, reconcileCashCommissions } from '../modules/wallet/wallet.service.js';
import { expireTaxiTrips, autoCompleteStaleTaxiTrips, releaseScheduledTrips } from '../modules/taxi/taxi.service.js';
import { TRIP_MAX_MS } from '../config/constants.js';
import {
  sendCommuteReminders,
  expireCommuteTrips,
  generateAllSchedules,
} from '../modules/commute/commute.service.js';
import { sendEveningReminders } from '../modules/commute/points.js';

let running = false;

export function startJobs() {
  cron.schedule('*/30 * * * * *', async () => {
    if (running) return;
    running = true;
    try {
      await markStaleSessions();
      await expireUnacceptedDrops();
      await expireTaxiTrips();
      await releaseScheduledTrips();
      await autoCompleteStaleTaxiTrips(TRIP_MAX_MS);
      await expireStaleBookings();
      await autoCompleteStaleTrips();
      await sendCommuteReminders();
      await sendEveningReminders();
      await expireCommuteTrips();
      await reconcileSettlements();
      await reconcileCashCommissions();
    } catch (err) {
      logOnce('error', `periodic:${err?.name}`, { err }, 'Periodic job failed (will retry every 30s, shown once a minute)');
    } finally {
      running = false;
    }
  });

  cron.schedule('0 3 * * *', async () => {
    try {
      await closeAbandonedSessions();
      await generateAllSchedules();
    } catch (err) {
      logger.error({ err }, 'Daily cleanup failed');
    }
  });

  // drop-dispatch: each driver only has 30 seconds, so check often (the main job runs every 30s, which is too slow for this)
  let dropBusy = false;
  setInterval(async () => {
    if (dropBusy) return;
    dropBusy = true;
    try { await expireUnacceptedDrops(); } catch { /* the main job reports problems */ } finally { dropBusy = false; }
  }, 5000);

  logger.info('Background jobs started');
}
