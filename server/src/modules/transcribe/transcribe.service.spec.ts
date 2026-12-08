import { BadRequestException } from '@nestjs/common';
import { TranscribeService } from './transcribe.service';

// Расшифровка не обходит запреты /info: ролик 18+ или на запрещённую тему
// отклоняется до скачивания звука.
describe('TranscribeService: content filters', () => {
  it('fails the job without downloading audio when /info refuses the video', async () => {
    const ytdlp = { download: jest.fn() };
    const info = { getVideoInfo: jest.fn().mockRejectedValue(new BadRequestException('Blocked content: Videoner does not download this video.')) };
    const svc = new TranscribeService(ytdlp as any, info as any);
    const { jobId } = svc.start('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 42);
    for (let i = 0; i < 20 && svc.status(jobId, 42).status !== 'failed'; i++) await new Promise((r) => setImmediate(r));
    expect(svc.status(jobId, 42)).toMatchObject({ status: 'failed', error: expect.stringContaining('Blocked content') });
    expect(info.getVideoInfo).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', telegramId: 42, source: 'BOT' }));
    expect(ytdlp.download).not.toHaveBeenCalled();
  });
});
