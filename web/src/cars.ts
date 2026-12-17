import type { Car, CompositionSummary } from '@belgiantrain/shared';

/** Seats and facilities per carriage, for the "Train details" dialog. */

// Material names come from iRail: escaped before they reach innerHTML.
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

type Facility = 'toilet' | 'airco' | 'bike' | 'wheelchair' | 'outlets';

const ICON: Record<Facility, string> = {
  toilet: '<text x="12" y="16" text-anchor="middle" font-size="10" font-weight="800" fill="currentColor" stroke="none">WC</text>',
  airco: '<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M9.5 4.5 12 6l2.5-1.5M9.5 19.5 12 18l2.5 1.5"/>',
  bike: '<circle cx="6" cy="16" r="3.5"/><circle cx="18" cy="16" r="3.5"/><path d="M6 16l3.5-7h6.5L18 16M9.5 9 12 16h-6M14 6h2.5l-.5 3"/>',
  wheelchair:
    '<circle cx="10" cy="4.5" r="1.6" fill="currentColor"/><path d="M10 8v5.5h5.5l2.5 5.5M8 10.5a5 5 0 1 0 6.8 6.6"/>',
  outlets: '<path d="M9 3v5M15 3v5M6.5 8h11v3a5.5 5.5 0 0 1-11 0zM12 16.5V21"/>',
};

const LABEL: Record<Facility, string> = {
  toilet: 'Toilet',
  airco: 'Air conditioning',
  bike: 'Bike space',
  wheelchair: 'Wheelchair space',
  outlets: 'Power sockets',
};

const FACILITIES = Object.keys(ICON) as Facility[];

function icon(facility: Facility): string {
  return `<svg class="car-icon" viewBox="0 0 24 24" role="img" aria-label="${LABEL[facility]}"><title>${LABEL[facility]}</title>${ICON[facility]}</svg>`;
}

/** Short summary for the card button: "6 carriages · 1st class · WC · bikes". */
export function carsSummary(composition: CompositionSummary): string {
  const cars = composition.cars ?? [];
  const parts = [`${cars.length} carriage${cars.length === 1 ? '' : 's'}`];
  if (cars.some((car) => car.first > 0)) parts.push('1st class');
  if (cars.some((car) => car.toilet)) parts.push('WC');
  if (cars.some((car) => car.bike)) parts.push('bikes');
  return parts.join(' · ');
}

function carTile(car: Car, index: number, kind: string | undefined): string {
  const nose = kind === 'cabFront' ? ' nose-left' : kind === 'cabRear' ? ' nose-right' : '';
  const loco = kind === 'loco' && car.first + car.second === 0;
  const seats = loco
    ? '<span class="car-seats-none">Locomotive</span>'
    : [
        car.first > 0 ? `<span class="car-class first"><b>1</b>${car.first} seats</span>` : '',
        car.second > 0 ? `<span class="car-class"><b>2</b>${car.second} seats</span>` : '',
      ].join('') || '<span class="car-seats-none">No seats listed</span>';
  const has = FACILITIES.filter((facility) => car[facility]);
  return `<li class="car${loco ? ' is-loco' : ''}${car.first > 0 ? ' has-first' : ''}">
    <span class="car-body${nose}" aria-hidden="true"><span class="car-windows"></span></span>
    <span class="car-name">Carriage ${index + 1}${car.material ? ` <span>${escapeHtml(car.material)}</span>` : ''}</span>
    ${seats}
    <span class="car-icons">${has.map(icon).join('') || (loco ? '' : '<span class="car-seats-none">No facilities listed</span>')}</span>
  </li>`;
}

/** Dialog body: totals, the carriages in iRail's order, and a legend. */
export function renderCars(composition: CompositionSummary): string {
  const cars = composition.cars ?? [];
  const first = cars.reduce((sum, car) => sum + car.first, 0);
  const second = cars.reduce((sum, car) => sum + car.second, 0);
  const totals = [
    `${cars.length} carriage${cars.length === 1 ? '' : 's'}`,
    `${Math.round(composition.totalLengthM)} m`,
    first > 0 ? `${first} first-class seats` : '',
    `${second} second-class seats`,
  ].filter(Boolean);
  return `<p class="cars-totals">${totals.join(' · ')}</p>
    <ol class="cars-train">${cars.map((car, i) => carTile(car, i, composition.kinds?.[i])).join('')}</ol>
    <ul class="cars-legend">
      <li><span class="car-class first"><b>1</b></span>First class</li>
      ${FACILITIES.map((facility) => `<li>${icon(facility)}${LABEL[facility]}</li>`).join('')}
    </ul>`;
}
