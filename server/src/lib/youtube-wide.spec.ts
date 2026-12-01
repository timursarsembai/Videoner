import { parseDownloadOptions } from './helper';
import { estimateVideoSize } from './file-size';
import { VideoFormat } from '../types';

// Ролик шире 16:9 (01.12.2026, K-pop 8K: 256x136 … 3840x2026). Кап длинной
// стороны по 16:9 отсекал каждое качество, а самое низкое падало целиком.
describe('YouTube: качество по короткой стороне у широких роликов', () => {
  it('в селекторе нет капа по ширине, выбор — сортировкой res', () => {
    const args = parseDownloadOptions({ filter: 'mergevideo', quality: '136p' as never, format: VideoFormat.mp4 }, 'youtube');
    const selector = args[args.indexOf('-f') + 1];
    expect(selector).not.toContain('width');
    expect(selector).not.toContain('height');
    expect(args[args.indexOf('-S') + 1]).toMatch(/^res:136,vcodec:avc1/);
  });

  it('оценка размера находит формат 256x136 и 1920x1012', () => {
    const formats = [[256, 136], [1920, 1012], [2560, 1350]].map(([width, height]) => ({
      format_id: `${height}`, width, height, ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: width * 1000,
    }));
    expect(estimateVideoSize({ formats, duration: 273 } as never, '136p', 'youtube')).toBeGreaterThanOrEqual(256000);
    expect(estimateVideoSize({ formats, duration: 273 } as never, '1012p', 'youtube')).toBeGreaterThanOrEqual(1920000);
  });
});
