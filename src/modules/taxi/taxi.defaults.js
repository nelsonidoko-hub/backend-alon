// Starting rates for free-destination Drops. Staff can change all of these in the admin Settings page.
export const TAXI_DEFAULTS = {
  dropBaseFare: 500, // naira charged before distance
  dropPerKm: 150, // naira per km
  dropMinFare: 800, // never suggest less than this
  dropBandLowPercent: 80, // the lowest price anyone may agree = this % of the suggested fare
  dropBandHighPercent: 150, // the highest price anyone may agree = this % of the suggested fare
};
