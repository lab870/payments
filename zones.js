/**
 * Areas, so the tester is not sent from one end of the territory to the other in a single day.
 *
 * Every day starts open to everyone. Once something with an address is on the tester's calendar for a
 * day, that day is only offered to customers in the same area or a neighbouring one. With several things
 * on a day, a new customer has to be near all of them.
 *
 * The first five areas are where customers can book online. The rest exist only so that work the office
 * puts on the calendar by hand (say, a job in Dutchess County) is understood too.
 *
 * To change the grouping: move a ZIP code between lists below, or edit an area's "near" list. Two areas
 * are neighbours if either one lists the other.
 */
const AREAS = {
  'lower-westchester': { name: 'Southern Westchester (Yonkers, White Plains, Rye, Tarrytown)', near: ['upper-westchester', 'lower-fairfield', 'rockland', 'nyc'] },
  'upper-westchester': { name: 'Northern Westchester and Putnam (Bedford, Mount Kisco, Yorktown, Carmel)', near: ['lower-westchester', 'lower-fairfield', 'upper-fairfield', 'hudson-valley', 'rockland'] },
  'lower-fairfield': { name: 'Greenwich to Westport (Stamford, Darien, New Canaan, Norwalk, Wilton)', near: ['lower-westchester', 'upper-westchester', 'east-fairfield', 'upper-fairfield'] },
  'east-fairfield': { name: 'Fairfield to Shelton (Bridgeport, Trumbull, Stratford, Monroe, Easton)', near: ['lower-fairfield', 'upper-fairfield', 'new-haven'] },
  'upper-fairfield': { name: 'Ridgefield, Danbury and Newtown (Redding, Bethel, Brookfield, New Fairfield)', near: ['upper-westchester', 'lower-fairfield', 'east-fairfield', 'litchfield'] },
  // Outside the online booking area: only used to understand what is already on the calendar.
  'hudson-valley': { name: 'Dutchess, Ulster and Orange', near: ['upper-westchester'] },
  rockland: { name: 'Rockland', near: ['lower-westchester', 'upper-westchester'] },
  litchfield: { name: 'Litchfield County', near: ['upper-fairfield'] },
  'new-haven': { name: 'New Haven County', near: ['east-fairfield'] },
  nyc: { name: 'New York City', near: ['lower-westchester'] },
};

const set = (s) => new Set(s.trim().split(/\s+/));
// Northern Westchester and Putnam. Every other ZIP from 10501 to 10805 counts as southern Westchester.
const UPPER_WESTCHESTER = set(`10501 10505 10506 10507 10509 10510 10511 10512 10514 10516 10517 10518 10519 10520 10521 10524 10526 10527
  10535 10536 10537 10540 10541 10542 10545 10546 10547 10548 10549 10560 10562 10566 10567 10576 10578 10579 10587 10588 10589
  10590 10596 10597 10598`);
const EAST_FAIRFIELD = set('06468 06484 06601 06602 06604 06605 06606 06607 06608 06610 06611 06612 06614 06615 06824 06825 06828 06890');
const UPPER_FAIRFIELD = set('06470 06482 06784 06801 06804 06810 06811 06812 06813 06814 06829 06877 06879 06896');

// The area a ZIP code belongs to, or null if it is somewhere this file does not know about.
function areaForZip(zip) {
  const z = String(zip || '').trim().slice(0, 5);
  if (!/^\d{5}$/.test(z)) return null;
  const n = parseInt(z, 10);
  if (n >= 10501 && n <= 10805) return UPPER_WESTCHESTER.has(z) ? 'upper-westchester' : 'lower-westchester';
  if (EAST_FAIRFIELD.has(z)) return 'east-fairfield';
  if (UPPER_FAIRFIELD.has(z)) return 'upper-fairfield';
  if (n >= 6800 && n <= 6999) return 'lower-fairfield';                 // Greenwich, Stamford, Darien, New Canaan, Norwalk, Westport, Weston, Wilton
  if (n >= 6600 && n <= 6699) return 'east-fairfield';                  // Bridgeport
  if (n >= 6700 && n <= 6799) return 'litchfield';
  if (n >= 6400 && n <= 6599) return 'new-haven';
  if (n >= 10900 && n <= 10999) return 'rockland';
  if (n >= 12000 && n <= 12799) return 'hudson-valley';
  if (n >= 10001 && n <= 10499) return 'nyc';
  return null;
}

// Can the tester reasonably do both areas on one day? Somewhere unknown never rules anything out.
function areasCompatible(a, b) {
  if (!a || !b || a === b) return true;
  const A = AREAS[a]; const B = AREAS[b];
  if (!A || !B) return true;
  return A.near.includes(b) || B.near.includes(a);
}

module.exports = { AREAS, areaForZip, areasCompatible };
