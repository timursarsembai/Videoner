import { EventEmitter } from 'events';
import * as cp from 'child_process';
import { YtdlpProcessService } from './ytdlp-process.service';
import { VideoFormat, VideoQuality } from '../../types';

const URL = 'https://www.youtube.com/watch?v=VjVqwYTeYdE';
const ISP = ['http://a.test:1234', 'http://b.test:1234', 'http://c.test:1234'];
const REGION = 'socks5://region.test:1080';
const BOT = 'ERROR: Sign in to confirm you’re not a bot';
const proxyOf = (args: string[]) => args[args.indexOf('--proxy') + 1];

describe('YouTube reserve after ISP refusal', () => {
  let service: any;
  beforeEach(() => {
    service = new YtdlpProcessService() as any;
    service.proxyPool = ISP;
    service.regionProxy = REGION;
    service.youtubeThrottleDelay = jest.fn().mockResolvedValue(undefined);
    service.makeDisposableCookies = jest.fn().mockReturnValue(null);
    service.pickProxy = jest.fn(() => ISP[0]);
    service.nextProxy = jest.fn((platform, current, refused) => service.spareProxies(platform, current, refused)[0]);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('tries all ISP first, remembers a successful reserve for this video only', async () => {
    const calls: string[][] = [];
    service.runProcess = jest.fn(async (_bin, args) => {
      calls.push(args);
      if (proxyOf(args) !== REGION) throw new Error(BOT);
      return { stdout: '{}', stderr: '' };
    });
    await service.ytdlp([URL, '--dump-json'], { skipCookies: true });
    expect(calls.map(proxyOf)).toEqual([...ISP, REGION]);
    expect(service.regionVideos.has(URL)).toBe(true);
    expect(service.regionVideos.has('https://youtu.be/dQw4w9WgXcQ')).toBe(false);
    expect(service.proxyBlockedUntil.size).toBe(0);
    expect(service.allRefusedAt.size).toBe(0);
    calls.length = 0;
    await service.ytdlp([URL, '--dump-json'], { skipCookies: true });
    expect(calls.map(proxyOf)).toEqual([REGION]);
  });

  it.each(['ERROR: Private video', 'ERROR: Video unavailable'])('does not use reserve for %s', async message => {
    service.runProcess = jest.fn().mockRejectedValue(new Error(message));
    await expect(service.ytdlp([URL], { skipCookies: true })).rejects.toThrow(message);
    expect(service.runProcess).toHaveBeenCalledTimes(1);
  });

  it('does not remember a failed reserve or loop through it again', async () => {
    const calls: string[][] = [];
    service.runProcess = jest.fn(async (_bin, args) => { calls.push(args); throw new Error(BOT); });
    await expect(service.ytdlp([URL], { skipCookies: true })).rejects.toThrow();
    expect(calls.map(proxyOf)).toEqual([...ISP, REGION]);
    expect(service.regionVideos.has(URL)).toBe(false);
  });

  it('uses the reserve on download after all ISP fail, then preserves it for metadata', async () => {
    service.ytdlpPath = '/test/yt-dlp';
    jest.spyOn(service, 'getOutputPath').mockReturnValue('/tmp/youtube-reserve-test.mp4');
    const calls: string[][] = [];
    jest.spyOn(cp, 'spawn').mockImplementation((_cmd: any, args: any) => {
      calls.push([...args]);
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      const ok = proxyOf(args) === REGION;
      setImmediate(() => {
        if (!ok) child.stderr.emit('data', Buffer.from(BOT));
        child.emit('exit', ok ? 0 : 1);
      });
      return child;
    });
    const result = await service.download(URL, 'youtube', {
      filter: 'mergevideo', quality: VideoQuality['480p'], format: VideoFormat.mp4,
    });
    await new Promise<void>((resolve, reject) => result.subscribe({ complete: resolve, error: reject }));
    expect(calls.map(proxyOf)).toEqual([...ISP, REGION]);
    expect(service.regionVideos.has(URL)).toBe(true);
    expect(service.proxyBlockedUntil.size).toBe(0);
    expect(service.allRefusedAt.size).toBe(0);
  });
});
