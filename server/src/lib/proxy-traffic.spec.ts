import { AttemptBytes, ProxyTrafficTally } from './proxy-traffic';

describe('proxy-traffic', () => {
  it('складывает видео и звук: счётчик второго файла начинается с нуля', () => {
    const b = new AttemptBytes();
    for (const n of [100, 500, 1000, 20, 300, 300]) b.feed(n);
    expect(b.total()).toBe(1300);
    b.feed(NaN);
    expect(b.total()).toBe(1300);
  });

  it('копит по дню и адресу, отдаёт и возвращает при сбое', () => {
    const t = new ProxyTrafficTally();
    const now = new Date('2026-12-01T10:00:00Z');
    t.addDownload('10.0.0.1', 1000, now);
    t.addDownload('10.0.0.1', 500.4, now);
    t.addInfo('10.0.0.1', now);
    t.addInfo('10.0.0.2', new Date('2026-12-02T00:00:01Z'));
    const first = t.drain();
    expect(first).toEqual([
      { day: '2026-12-01', host: '10.0.0.1', bytes: 1500, downloads: 2, infos: 1 },
      { day: '2026-12-02', host: '10.0.0.2', bytes: 0, downloads: 0, infos: 1 },
    ]);
    expect(t.drain()).toEqual([]);
    t.restore(first);
    t.addDownload('10.0.0.1', 1, now);
    expect(t.drain()[0]).toEqual({ day: '2026-12-01', host: '10.0.0.1', bytes: 1501, downloads: 3, infos: 1 });
  });
});
