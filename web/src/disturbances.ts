import type { Disturbance } from '@belgiantrain/shared';

// iRail text is untrusted: everything is set through textContent, never innerHTML.

const published = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Brussels',
});

/** Unplanned disruptions first, then the newest. */
export function sortDisturbances(list: readonly Disturbance[]): Disturbance[] {
  return [...list].sort(
    (a, b) => Number(a.type === 'planned') - Number(b.type === 'planned') || b.timestampMs - a.timestampMs,
  );
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function item(d: Disturbance): HTMLElement {
  const planned = d.type === 'planned';
  const details = element('details', `disturbance ${planned ? 'is-planned' : 'is-live'}`);
  const summary = element('summary', '');
  summary.append(element('span', 'disturbance-tag', planned ? 'Works' : 'Disruption'), element('span', 'disturbance-title', d.title));
  details.append(summary, element('p', 'disturbance-text', d.description));
  const meta = element('p', 'disturbance-meta', d.timestampMs ? `Published ${published.format(d.timestampMs)}` : '');
  if (d.link?.startsWith('https://')) {
    const link = element('a', '', 'More info');
    link.href = d.link;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    meta.append(d.timestampMs ? ' · ' : '', link);
  }
  details.append(meta);
  return details;
}

/** Re-renders only when the set changes, so an expanded item stays open across refreshes. */
export function renderDisturbances(container: HTMLElement, list: readonly Disturbance[]): void {
  const sorted = sortDisturbances(list);
  const key = sorted.map((d) => `${d.id}:${d.timestampMs}:${d.title}`).join('|');
  if (container.dataset.key === key) return;
  container.dataset.key = key;
  container.replaceChildren(...sorted.map(item));
}
