import { describe, expect, it } from 'vitest';
import { recordedPath, sameRoute } from '../../src/cache/route.ts';
import { expandText } from '../../src/cache/template.ts';

describe('recordedPath', () => {
  it('masks minted path segments, query keys and values on both sides of a hash route', () => {
    const path = 'https://example.test/app/91?from=2026-10-01#/items/742/%38?INV-2041=31&mode=edit';
    const stored = recordedPath(path);
    expect(stored).toBe('https://example.test/app/:id?from=:id#/items/:id/:id?:id=:id&mode=edit');
    for (const live of [
      path, 'https://example.test/items/15/22?from=2027-01-01&INV-85=41&mode=edit',
      '/items/742/8', path.replace('edit', 'view'), path.replace('example.test', 'other.test'),
    ]) expect(sameRoute(stored, live)).toBe(sameRoute(path, live));
    expect(recordedPath(stored)).toBe(stored);
  });

  it('preserves complete slots, their codecs and URL punctuation inside their pointers', () => {
    const slot = '{{param:/groups/42/a?b&#= c|uri}}';
    const path = '/items/17/' + slot + '?q=prefix+' + slot + '&key=192';
    const stored = recordedPath(path);
    expect(stored).toBe('/items/:id/' + slot + '?q=prefix+' + slot + '&key=:id');
    expect(recordedPath('https://{{param:/sites/123/host}}/items/42')).toBe('https://{{param:/sites/123/host}}/items/:id');
    const values = new Map([['/groups/42/a?b&#= c', 'Paper clips']]);
    expect(sameRoute(expandText(stored, values)!, expandText(path, values)!)).toBe(true);
  });

  it('keeps route words, escaped delimiters, query multiplicity and opaque locations', () => {
    for (const path of ['Settings 123', 'about:blank', 'https://invalid host/items/123', '/v2/a%2Fb?view=edit&view=&q=%2B#top', '/a%ZZb']) {
      expect(recordedPath(path)).toBe(path);
    }
    expect(sameRoute(recordedPath('https://example.test/item '), 'https://example.test/item')).toBe(true);
    const path = '/items/Acme%20Corp?title=Two+words&token=eyJhbGciOi.x1.y2&flag&flag=';
    expect(recordedPath(path)).toBe('/items/:id?title=:id&token=:id&flag&flag=');
  });
});
