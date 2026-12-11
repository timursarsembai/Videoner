import { parseDownloadOptions } from './helper';

it('ВК: качество — по короткой стороне, иначе вертикальный клип приходит мельче', () => {
  const args = parseDownloadOptions({ filter: 'mergevideo', quality: '360p', format: 'mp4' } as any, 'vk');
  expect(args[args.indexOf('-S') + 1]).toBe('res:360');
  expect(args[args.indexOf('-f') + 1]).not.toContain('height');
  expect(args[args.indexOf('-f') + 1]).toMatch(/^b\[protocol\^=m3u8\]\//);
});
