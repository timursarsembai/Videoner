import { Injectable, OnModuleInit } from '@nestjs/common';
import { exec, spawn } from 'child_process';
import * as cliProgress from 'cli-progress';
import * as extract from 'extract-zip';
import { https } from 'follow-redirects';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Observable, Subject } from 'rxjs';
import { promisify } from 'util';
import { isRedditCdnBlock } from '../../lib/reddit-cdn';
import { parseDownloadOptions, stringToProgress } from '../../lib/helper';
import { PROGRESS_STRING } from '../../lib/utils';
import { getPlatform } from '../../validate/url';
import { parseProxyPool, pickRandom, proxyAffinityKey, proxyHost } from '../../lib/proxy-pool';
import { AttemptBytes, proxyTraffic } from '../../lib/proxy-traffic';
import { isRegionBlock, RegionMemory } from '../../lib/region-proxy';
import {
  BinPathType,
  DownloadKeyWord,
  DownloadOptions,
  Platform,
  ProgressType,
} from '../../types';
import { DownloadOptionsValidate, parseAndValidateUrl } from '../../validate';
import { OutputTypeSchema } from '../../validate/schema';

const execAsync = promisify(exec);

// Ограничивает число одновременных запросов к YouTube и добавляет случайную
// паузу перед каждым — при наплыве пользователей все запросы идут через один
// и тот же аккаунт/IP, и если бить YouTube пачкой параллельных запросов без
// пауз, это выглядит как бот-трафик и ускоряет блокировку сильнее, чем при
// естественном, растянутом по времени использовании.
class Semaphore {
  private available: number;
  private readonly queue: Array<() => void> = [];

  constructor(limit: number) {
    this.available = limit;
  }

  acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available--;
      return Promise.resolve(() => this.release());
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.available--;
        resolve(() => this.release());
      });
    });
  }

  private release() {
    this.available++;
    this.queue.shift()?.();
  }
}

const YOUTUBE_MAX_CONCURRENT = 2;
const YOUTUBE_DELAY_MIN_MS = 500;
const YOUTUBE_DELAY_MAX_MS = 2000;

// Общий лимит одновременных СКАЧИВАНИЙ по ВСЕМ платформам сразу — защищает
// диск/CPU/сеть VPS от перегрузки при наплыве пользователей (проще и
// достаточно вместо полноценной очереди с видимой позицией — см. память
// bot-monetization). Отдельно от youtubeSemaphore выше: тот решает другую
// задачу (не выглядеть ботом для самого YouTube), а не общую нагрузку сервера.
const GLOBAL_MAX_CONCURRENT_DOWNLOADS =
  Number(process.env.MAX_CONCURRENT_DOWNLOADS) || 6;

const BINARY_URLS = {
  ytdlpWin64:
    'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
  ytdlpWin32:
    'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_x86.exe',
  ytdlpMacos:
    'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos',
  ytdlpLinux:
    'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp',
  ffmpegWin64:
    'https://github.com/iqbal-rashed/ytdlp-nodejs/releases/download/ffmpeg-release/ffmpeg-win64.zip',
  ffmpegWin32:
    'https://github.com/iqbal-rashed/ytdlp-nodejs/releases/download/ffmpeg-release/ffmpeg-win32.zip',
  ffmpegLinux:
    'https://github.com/iqbal-rashed/ytdlp-nodejs/releases/download/ffmpeg-release/ffmpeg-linux64.zip',
  ffmpegMacos:
    'https://github.com/iqbal-rashed/ytdlp-nodejs/releases/download/ffmpeg-release/ffmpeg-macos.zip',
};

// Раньше это был один класс YtdlpService (815 строк, 4-5 разных зон
// ответственности: конкурентность/spawn процессов/загрузка и установка
// бинарников/парсинг форматов). Здесь остаётся всё, что связано с ЗАПУСКОМ
// процессов — семафоры, throttling, spawn, установка/пути бинарников,
// конвертация. Метаданные (info/playlist) — в соседнем YtdlpFormatService,
// который использует этот сервис через DI (см. ytdlp-format.service.ts).
//
// ВАЖНО: этот сервис должен быть ОДНИМ на всё приложение — семафоры внутри
// имеют смысл только как глобальный лимит. До разделения на два сервиса
// DownloadModule и InfoModule каждый объявляли `YtdlpService` в своих
// СОБСТВЕННЫХ providers (а не импортировали YtdlpModule) — из-за этого Nest
// создавал ТРИ независимых инстанса (плюс ещё один в самом YtdlpModule,
// никем не используемый), и youtubeSemaphore/globalDownloadSemaphore
// работали независимо в DownloadModule и InfoModule, а не как единый лимит
// на всё приложение; setupBinaries() в onModuleInit() к тому же выполнялся
// трижды при каждом старте. Исправлено 2026-07-23 вместе с этим разделением
// — см. ytdlp.module.ts и импорты в download.module.ts/info.module.ts.
@Injectable()
export class YtdlpProcessService implements OnModuleInit {
  private ytdlpPath: string;
  private ffmpegPath: string;
  private readonly binariesDir: string;
  private readonly cookiesDir: string;
  private readonly cookiesFilePath: string;
  // Статические ISP-прокси (IPRoyal): YouTube всегда (датацентр-IP VPS он не
  // пускает), остальные площадки — когда упёрлись в блокировку нашего адреса.
  //
  // Прокси несколько (YOUTUBE_PROXY_URLS через запятую; без него — один
  // YOUTUBE_PROXY_URL). С 15.11.2026 (решение владельца) для каждого ролика
  // берём случайный незаблокированный; не пустил — случайный из оставшихся,
  // и так до последнего. Ролик держится за выбранный прокси (proxyForVideo):
  // ссылки на видео YouTube привязаны к адресу, с которого получены
  // метаданные, и скачивание через другой прокси ловит 403.
  // 10.11.2026 YouTube заблокировал единственный прокси (403 на каждом
  // скачивании), и YouTube у бота не работал весь день.
  private readonly proxyPool: string[];
  // Казахстанский адрес для роликов, закрытых для страны сервера
  // (lib/region-proxy.ts). Отдельно от пула: не блокируется, не перебирается.
  private readonly regionProxy: string | undefined;
  private readonly regionVideos = new RegionMemory();
  // «площадка|прокси» -> до какого момента его не берём: на нём площадка
  // ответила 403, а следующий по списку прошёл (blockProxies). Отдельно по
  // площадкам: YouTube 10.11.2026 заблокировал прокси, а Instagram и Threads
  // через него ходили как ни в чём не бывало — выключать его для всех незачем.
  // Блокировки снимают — через PROXY_BLOCK_MS прокси снова в строю.
  private readonly proxyBlockedUntil = new Map<string, number>();
  private readonly PROXY_BLOCK_MS = 6 * 60 * 60 * 1000;
  // Ролик (proxyAffinityKey) -> его прокси. Живёт столько же, сколько ссылки
  // YouTube на видео (около 6 ч); размер ограничен, чтобы не копить память.
  private readonly proxyForVideo = new Map<string, { proxy: string; until: number }>();
  private readonly PROXY_AFFINITY_MS = 6 * 60 * 60 * 1000;
  private readonly PROXY_AFFINITY_MAX = 5000;
  private readonly youtubeSemaphore = new Semaphore(YOUTUBE_MAX_CONCURRENT);
  private readonly globalDownloadSemaphore = new Semaphore(
    GLOBAL_MAX_CONCURRENT_DOWNLOADS,
  );

  constructor() {
    this.binariesDir = path.join(process.cwd(), 'bin');
    // Файл лежит внутри КАТАЛОГА cookies/, и монтируется в compose именно
    // каталог, а не сам файл. Раньше монтировался файл (./server/cookies.txt),
    // и это тихо ломалось: yt-dlp при ротации сессионных токенов не дописывает
    // cookies.txt, а подменяет его новым файлом — inode меняется, а bind-mount
    // одиночного файла привязан именно к inode. Связь с хостом рвалась, дальше
    // контейнер работал с отсоединённой копией: ротированные куки терялись при
    // каждом рестарте, а правки на хосте до контейнера не доходили.
    // Каталог монтируется по пути, поэтому подмена файла внутри него безопасна.
    //
    // Внутри каталога куки разложены по платформам: cookies/youtube.txt,
    // cookies/tiktok.txt и т.д., а cookies/cookies.txt — общий запасной вариант
    // для платформ без своего файла (см. resolveCookiesSource). Раньше всё
    // лежало одной кучей в cookies.txt, и это было неудобно и опасно:
    // переэкспорт кук одной площадки затирал куки всех остальных, а выяснить,
    // чья именно сессия протухла, можно было только разбором файла по доменам.
    this.cookiesDir = path.resolve(process.cwd(), 'cookies');
    this.cookiesFilePath = path.join(this.cookiesDir, 'cookies.txt');
    this.proxyPool = parseProxyPool(process.env.YOUTUBE_PROXY_URLS, process.env.YOUTUBE_PROXY_URL);
    this.regionProxy = parseProxyPool(undefined, process.env.REGION_PROXY_URL)[0];
  }

  private get hasProxy(): boolean {
    return this.proxyPool.length > 0;
  }

  private blockKey(platform: string | null, proxy: string): string {
    return `${platform ?? 'unknown'}|${proxy}`;
  }

  private blockedUntil(platform: string | null, proxy: string): number {
    return this.proxyBlockedUntil.get(this.blockKey(platform, proxy)) ?? 0;
  }

  private isProxyBlocked(platform: string | null, proxy: string): boolean {
    return this.blockedUntil(platform, proxy) > Date.now();
  }

  // Прокси, которые не отвечают вовсе (проверка ProxyHealthService): сбой
  // связи yt-dlp считает разовым и повторяет тем же прокси, поэтому без этого
  // списка каждый запрос, которому выпал мёртвый прокси, висел минутами
  // (19.11.2026: подсеть IPRoyal легла, YouTube зависал у каждого третьего).
  // Пока прокси в списке, его не берём, если есть хоть один другой.
  private readonly downProxies = new Set<string>();

  setProxyDown(proxy: string, down: boolean): void {
    if (!this.proxyPool.includes(proxy) || this.downProxies.has(proxy) === down) return;
    if (down) this.downProxies.add(proxy);
    else this.downProxies.delete(proxy);
    console.warn(`[proxy] ${proxyHost(proxy)}: ${down ? 'не отвечает — не берём' : 'снова отвечает — берём'}`);
  }

  // Прокси, через которые сейчас есть смысл ходить: живые, а если не
  // отвечает ни один — все (вдруг проверка ошиблась, без прокси YouTube не работает).
  private aliveProxies(): string[] {
    const alive = this.proxyPool.filter((p) => !this.downProxies.has(p));
    return alive.length ? alive : this.proxyPool;
  }

  // Прокси для запроса: тот, через который этот ролик уже шёл (если его с
  // тех пор не заблокировали), иначе случайный незаблокированный для этой
  // площадки. Заблокированы все — тот, чья блокировка кончится раньше: без
  // прокси YouTube не работает вовсе.
  private pickProxy(platform: string | null, url?: string): string | undefined {
    const key = url ? proxyAffinityKey(url) : null;
    const held = key ? this.proxyForVideo.get(key) : undefined;
    const alive = this.aliveProxies();
    if (held && held.until > Date.now() && alive.includes(held.proxy) && !this.isProxyBlocked(platform, held.proxy)) {
      return held.proxy;
    }
    const proxy =
      pickRandom(alive.filter((p) => !this.isProxyBlocked(platform, p))) ??
      alive
        .slice()
        .sort((a, b) => this.blockedUntil(platform, a) - this.blockedUntil(platform, b))[0];
    if (proxy) this.holdProxy(url, proxy);
    return proxy;
  }

  // Запомнить прокси ролика: следующие запросы по нему (метаданные, затем
  // скачивание) пойдут тем же адресом.
  private holdProxy(url: string | undefined, proxy: string): void {
    const key = url ? proxyAffinityKey(url) : null;
    if (!key) return;
    this.proxyForVideo.delete(key);
    this.proxyForVideo.set(key, { proxy, until: Date.now() + this.PROXY_AFFINITY_MS });
    // Map хранит порядок вставки: первым идёт самый давний.
    while (this.proxyForVideo.size > this.PROXY_AFFINITY_MAX) {
      const oldest = this.proxyForVideo.keys().next().value as string;
      this.proxyForVideo.delete(oldest);
    }
  }

  // Запасные после отказа (403) на current: незаблокированные и ещё не
  // испробованные в этом запросе. Заведомо заблокированные не перебираем —
  // если 403 про само видео, а не про адрес, это лишние прогоны через прокси.
  private spareProxies(platform: string | null, current: string, refused: readonly string[]): string[] {
    return this.aliveProxies().filter(
      (p) => p !== current && !refused.includes(p) && !this.isProxyBlocked(platform, p),
    );
  }

  // Случайный из запасных; выбранный становится прокси ролика.
  private nextProxy(
    platform: string | null,
    current: string,
    refused: readonly string[],
    url?: string,
  ): string | undefined {
    const next = pickRandom(this.spareProxies(platform, current, refused));
    if (next) this.holdProxy(url, next);
    return next;
  }

  // Запросы, которым площадка отказала (403) на последнем доступном прокси, —
  // запасных не осталось, человек получил ошибку. Блокировкой это не
  // отметить: блокируем прокси, только когда следующий прошёл, а тут его нет.
  private readonly allRefusedAt = new Map<string, number[]>();
  private readonly ALL_REFUSED_WINDOW_MS = 60 * 60 * 1000;
  // Один такой отказ бывает и у самого видео (ссылки протухли), поэтому
  // тревога — только когда их несколько за час.
  private readonly ALL_REFUSED_ALERT_COUNT = 3;

  private noteAllRefused(platform: string | null): void {
    const key = platform ?? 'unknown';
    const since = Date.now() - this.ALL_REFUSED_WINDOW_MS;
    const recent = (this.allRefusedAt.get(key) ?? []).filter((t) => t > since);
    recent.push(Date.now());
    this.allRefusedAt.set(key, recent);
    console.warn(`[proxy] ${key}: отказ на последнем прокси, запасных нет`);
  }

  // Для проверки прокси (ProxyHealthService): площадки, которые за последний
  // час не раз отказали на всех прокси, — их пользователи получают ошибку,
  // пора менять или докупать прокси.
  platformsRefusingAllProxies(): string[] {
    if (!this.hasProxy) return [];
    const since = Date.now() - this.ALL_REFUSED_WINDOW_MS;
    return [...this.allRefusedAt.entries()]
      .filter(([, times]) => times.filter((t) => t > since).length >= this.ALL_REFUSED_ALERT_COUNT)
      .map(([platform]) => platform);
  }

  get proxies(): readonly string[] {
    return this.proxyPool;
  }

  // Отказ, после которого стоит сменить прокси: площадка не пустила адрес.
  // Сбой самого прокси («Tunnel connection failed: 403», 30.10.2026) сюда не
  // относится — он разовый, его повторяют тем же путём (TRANSIENT_PATTERNS),
  // а иначе исправный прокси выбыл бы на несколько часов.
  private refusedByPlatform(message: string, platform: string | null, withCookies: boolean): boolean {
    return this.isBlockError(message, platform, withCookies) && !this.isTransientError(message);
  }

  // Ставим, только когда СЛЕДУЮЩИЙ прокси прошёл: если не прошёл и он, дело не
  // в адресе (ролик удалён, ссылки протухли), и блокировать прокси не за что.
  private blockProxies(platform: string | null, proxies: string[]): void {
    for (const proxy of proxies) {
      this.proxyBlockedUntil.set(this.blockKey(platform, proxy), Date.now() + this.PROXY_BLOCK_MS);
      console.warn(
        `[proxy] ${platform ?? 'unknown'}: ${proxyHost(proxy)} не пускает, ${this.PROXY_BLOCK_MS / 3_600_000} ч берём следующий`,
      );
    }
  }

  private isYoutubeUrl(url: string): boolean {
    return /(^|\.)youtube\.com|youtu\.be/i.test(url);
  }

  // --- Автоматическое включение прокси ------------------------------------
  //
  // Прокси — платный статический ISP-адрес, и гонять через него всё подряд
  // незачем: большинство площадок прекрасно отдаёт видео с IP самого VPS.
  // Поэтому правило такое: сначала пробуем напрямую, а прокси включаем только
  // тогда, когда площадка ответила именно блокировкой.
  //
  // Отдельная предварительная проверка не нужна — она уже есть в потоке:
  // перед каждым скачиванием выполняется --dump-json за метаданными, и
  // блокировка по IP вскрывается именно там (так TikTok и отвечает:
  // "Your IP address is blocked from accessing this post"). Решение,
  // принятое на этом шаге, наследует и само скачивание.
  //
  // YouTube — исключение: с IP дата-центра он требует антибот-проверку
  // практически всегда, и пробовать напрямую значит добавлять заведомо
  // провальную попытку к каждому запросу.
  private readonly alwaysProxyPlatforms: ReadonlySet<string> = new Set([
    'youtube',
  ]);

  // Площадка -> до какого момента ходим через прокси сразу, без пробы напрямую.
  // Память намеренно с истечением, а не навсегда: блокировки снимают, и через
  // несколько часов имеет смысл снова проверить прямой путь, иначе прокси
  // останется включённым по следу давно исчезнувшей проблемы.
  private readonly proxyUntil = new Map<string, number>();
  private readonly PROXY_MEMORY_MS = 6 * 60 * 60 * 1000;

  // Признаки того, что нас блокируют ПО АДРЕСУ, а не что видео не существует.
  // Список намеренно узкий: перезапуск через прокси на удалённом или приватном
  // ролике — это лишние секунды ожидания и лишний трафик там, где повторная
  // попытка всё равно ничего не даст.
  private static readonly BLOCK_PATTERNS: RegExp[] = [
    /ip address is blocked/i,
    /blocked from accessing/i,
    /not available (from|in) your (location|country|region)/i,
    /geo[-\s]?restrict/i,
    /sign in to confirm you.?re not a bot/i,
    /http error 403/i,
    /403:?\s*forbidden/i,
    /access denied/i,
  ];

  // Отказ гостю, который у площадки означает блокировку нашего адреса, хотя
  // звучит как «войдите». Instagram с ноября 2026 время от времени перестаёт
  // пускать IP сервера без входа целиком (08.11.2026: 10 скачиваний за
  // сутки вместо обычных 50): любой публичный Reels уходит на страницу входа. Тот же
  // запрос с другого адреса проходит. Считаем это блокировкой ТОЛЬКО для
  // запроса без кук: с куками такой ответ значит, что вход протух, и прокси
  // тут не поможет.
  private static readonly ANONYMOUS_BLOCK_PATTERNS: Record<string, RegExp[]> = {
    instagram: [
      /redirected to the login page/i,
      /rate-?limit reached or login required/i,
      /accessing posts anonymously/i,
    ],
  };

  private isBlockError(message: string, platform: string | null, withCookies: boolean): boolean {
    if (platform === 'reddit') return isRedditCdnBlock(message);
    if (YtdlpProcessService.BLOCK_PATTERNS.some((re) => re.test(message))) return true;
    if (withCookies || !platform) return false;
    return (YtdlpProcessService.ANONYMOUS_BLOCK_PATTERNS[platform] ?? []).some((re) => re.test(message));
  }

  // Запрос в Instagram с чьим-либо входом (подключённый аккаунт человека или
  // куки сервера) через прокси не пускаем: вход из чужой страны Instagram
  // видит как подозрительный и может заблокировать аккаунт. Такие запросы
  // идут с адреса сервера, как и раньше, — с куками он работает.
  private proxyAllowed(platform: string | null, withCookies: boolean, mediaDownload = false): boolean {
    // Page extraction stays with the residential resolver. Only CDN media can
    // fall back to the ISP pool, after the first direct request is refused.
    if (platform === 'reddit') return mediaDownload;
    return !(withCookies && platform === 'instagram');
  }

  redditMediaProxies(): string[] {
    const remaining = this.proxyPool.filter(proxy => !this.isProxyBlocked('reddit', proxy));
    const ordered: string[] = [];
    while (remaining.length) {
      const proxy = pickRandom(remaining)!;
      ordered.push(proxy); remaining.splice(remaining.indexOf(proxy), 1);
    }
    return ordered;
  }

  // Антибот-заглушки: площадка отдала не страницу видео, а проверку, и
  // экстрактору не из чего достать данные. От блокировки по IP отличается тем,
  // что адрес тут ни при чём — тот же запрос через несколько секунд обычно
  // проходит. Чаще всего это TikTok ("universal data for rehydration"), но
  // формулировки у него со временем меняются, поэтому список по признаку
  // «экстрактор не нашёл данные на странице», а не по имени площадки.
  //
  // Список намеренно узкий: сюда НЕ входят таймауты и сетевые обрывы. Повторять
  // скачивание, которое отвалилось на середине большого файла, — это удвоенный
  // трафик и минуты ожидания, а причина там обычно не разовая.
  private static readonly TRANSIENT_PATTERNS: RegExp[] = [
    /unable to extract universal data for rehydration/i,
    /unable to extract sigi state/i,
    /unable to extract webpage video data/i,
    /unable to extract initial state/i,
    // Rutube периодически отвечает 401 на служебный JSON видео, хотя ролик
    // публичный и метаданные за секунду до этого прочитались нормально
    // (пойман 07.08.2026 на публичном мультфильме; повтор проходит).
    // Шаблон намеренно привязан к download video JSON, а не к «401» вообще:
    // 401 на других шагах вполне может означать, что вход и правда нужен, и
    // повторять такое бессмысленно.
    /unable to download video json.*401/i,
    // Платный прокси для YouTube иногда на мгновение отказывает в
    // соединении («Tunnel connection failed: 403 Forbidden»): до площадки
    // запрос не дошёл, трафика не было, повтор через пару секунд проходит
    // (пойман 30.10.2026 на YouTube Shorts).
    /unable to connect to proxy/i,
    /tunnel connection failed/i,
  ];

  private isTransientError(message: string): boolean {
    return YtdlpProcessService.TRANSIENT_PATTERNS.some((re) => re.test(message));
  }

  // Сетевой сбой ДО первого полученного байта. Выше таймауты исключены из
  // повторов, потому что оборванный на середине файл — это удвоенный трафик;
  // здесь трафика ещё не было вовсе, и повтор ничего не стоит. Применяется
  // только на загрузке и только пока не пришло ни одного события прогресса.
  // Поймано 03.10.2026 на VK: CDN не ответил на первый фрагмент за 20 секунд
  // («vk6-30.vkuser.net: Read timed out»), скачивание упало, а тот же запрос
  // сразу после прошёл дважды подряд.
  private static readonly EARLY_NETWORK_PATTERNS: RegExp[] = [
    /read timed out/i,
    /connection timed out/i,
    /connection reset by peer/i,
    /remote end closed connection/i,
  ];

  private isEarlyNetworkError(message: string): boolean {
    return YtdlpProcessService.EARLY_NETWORK_PATTERNS.some((re) => re.test(message));
  }

  // Сбой самого туннеля в Казахстан (24.11.2026 разово: «SocksHTTPSConnection…»):
  // повтор через секунду проходит.
  private isRegionNetworkError(message: string): boolean {
    return /socks|unable to connect to proxy|connection refused/i.test(message) || this.isEarlyNetworkError(message);
  }

  // Протухшая сессия в cookies/<платформа>.txt. Площадка отвечает отказом
  // авторизации именно ПОТОМУ, что мы пришли с недействительными куками —
  // анонимный запрос при этом проходит нормально. Такой откат уже был для
  // метаданных (info.service), но не для самой загрузки: пользователь видел
  // название ролика и кнопки качества, а после нажатия получал ошибку
  // (поймано на Rutube 07.08.2026, куки от 31.07 протухли).
  //
  // "Sign in to confirm you're not a bot" сюда НЕ входит намеренно: это
  // антибот-проверка YouTube по адресу, лечится прокси, а не отказом от кук.
  private static readonly AUTH_PATTERNS: RegExp[] = [
    /http error 401/i,
    /401:?\s*unauthorized/i,
    /login required/i,
    /requires authentication/i,
    /only available for registered users/i,
  ];

  private isAuthError(message: string): boolean {
    return YtdlpProcessService.AUTH_PATTERNS.some((re) => re.test(message));
  }

  // Пауза растёт между попытками: если площадка сейчас показывает всем
  // антибот-страницу, долбиться в неё каждые полсекунды бессмысленно.
  private transientRetryDelay(attempt: number): number {
    return [1500, 4000][attempt] ?? 4000;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private readonly MAX_TRANSIENT_RETRIES = 2;

  private needsProxy(platform: string | null): boolean {
    if (!this.hasProxy || !platform) {
      return false;
    }
    if (this.alwaysProxyPlatforms.has(platform)) {
      return true;
    }
    return (this.proxyUntil.get(platform) ?? 0) > Date.now();
  }

  private rememberProxyNeeded(platform: string | null): void {
    if (!platform || this.alwaysProxyPlatforms.has(platform)) {
      return;
    }
    this.proxyUntil.set(platform, Date.now() + this.PROXY_MEMORY_MS);
    console.log(
      `[proxy] ${platform}: получена блокировка по IP, ближайшие 6 ч ходим через прокси`,
    );
  }

  // Прокси не помог — снимаем отметку, иначе площадка осталась бы ходить
  // длинным путём шесть часов без всякой пользы.
  private forgetProxyNeeded(platform: string | null): void {
    if (!platform || this.alwaysProxyPlatforms.has(platform)) {
      return;
    }
    if (this.proxyUntil.delete(platform)) {
      console.log(`[proxy] ${platform}: прокси не помог, отметку снял`);
    }
  }

  private async youtubeThrottleDelay(): Promise<void> {
    const ms =
      YOUTUBE_DELAY_MIN_MS +
      Math.random() * (YOUTUBE_DELAY_MAX_MS - YOUTUBE_DELAY_MIN_MS);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async onModuleInit() {
    await this.ensureBinariesDirectory();
    await this.setupBinaries();
  }

  private async ensureBinariesDirectory() {
    try {
      await fs.mkdir(this.binariesDir, { recursive: true });
    } catch (error) {
      throw new Error(`Failed to create binaries directory: ${error.message}`);
    }
  }

  private getUrlsByPlatform() {
    const platform = os.platform();
    const arch = os.arch();

    if (platform === 'win32') {
      if (arch === 'x64') {
        return {
          ffmpeg: BINARY_URLS.ffmpegWin64,
          ytdlp: BINARY_URLS.ytdlpWin64,
        };
      } else if (arch === 'ia32') {
        return {
          ffmpeg: BINARY_URLS.ffmpegWin32,
          ytdlp: BINARY_URLS.ytdlpWin32,
        };
      }
    } else if (platform === 'darwin') {
      return {
        ffmpeg: BINARY_URLS.ffmpegMacos,
        ytdlp: BINARY_URLS.ytdlpMacos,
      };
    } else if (platform === 'linux') {
      return {
        ffmpeg: BINARY_URLS.ffmpegLinux,
        ytdlp: BINARY_URLS.ytdlpLinux,
      };
    }

    throw new Error(`Unsupported platform: ${platform} ${arch}`);
  }

  private async downloadFile(fileUrl: string, savePath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const progressBar = new cliProgress.SingleBar(
        {
          format: `Downloading ${path.basename(savePath)} {bar} {percentage}% | {eta_formatted} remaining...`,
        },
        cliProgress.Presets.shades_classic,
      );

      const file = fsSync.createWriteStream(savePath);
      let receivedBytes = 0;

      https.get(fileUrl, (res) => {
        if (res.statusCode !== 200) {
          fsSync.unlinkSync(savePath);
          return reject(new Error(`Response status was ${res.statusCode}`));
        }

        const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
        progressBar.start(totalBytes || 100, 0);

        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          progressBar.update(receivedBytes);
        });

        res.pipe(file);

        res.on('error', (err) => {
          fsSync.unlinkSync(savePath);
          progressBar.stop();
          reject(new Error(err.message));
        });

        file.on('finish', async () => {
          progressBar.stop();
          if (path.extname(savePath) === '.zip') {
            try {
              await extract(savePath, { dir: path.dirname(savePath) });
              fsSync.unlinkSync(savePath);
            } catch (error) {
              reject(error);
              return;
            }
          }
          file.close();
          resolve();
        });

        file.on('error', (err) => {
          fsSync.unlinkSync(savePath);
          progressBar.stop();
          reject(new Error(err.message));
        });
      });
    });
  }

  private async setupBinaries() {
    console.log('Checking binary files...');
    const platform = os.platform();
    const urls = this.getUrlsByPlatform();

    // Setup yt-dlp
    const ytdlpExt = platform === 'win32' ? '.exe' : '';
    const ytdlpFilename = `yt-dlp${ytdlpExt}`;
    this.ytdlpPath = path.join(this.binariesDir, ytdlpFilename);

    // Setup ffmpeg
    const ffmpegExt = platform === 'win32' ? '.exe' : '';
    const ffmpegFilename = `ffmpeg${ffmpegExt}`;
    this.ffmpegPath = path.join(this.binariesDir, ffmpegFilename);

    try {
      // Check if binaries exist
      await fs.access(this.ytdlpPath);

      // Try system ffmpeg first
      try {
        await execAsync('ffmpeg -version');
        this.ffmpegPath = 'ffmpeg'; // Use system ffmpeg
        console.log('Using system ffmpeg');
      } catch {
        await fs.access(this.ffmpegPath);
      }
    } catch {
      // Download missing binaries
      console.log('Binary files not found, starting download...');

      try {
        await this.downloadFile(urls.ytdlp, this.ytdlpPath);
        await fs.chmod(this.ytdlpPath, 0o755);

        if (this.ffmpegPath !== 'ffmpeg') {
          const ffmpegZip = path.join(this.binariesDir, 'ffmpeg.zip');
          await this.downloadFile(urls.ffmpeg, ffmpegZip);
          // The ZIP extraction is handled in downloadFile
          await fs.chmod(this.ffmpegPath, 0o755);
        }

        console.log('Binary files downloaded successfully');
      } catch (error) {
        throw new Error(`Failed to download binary files: ${error.message}`);
      }
    }
  }

  private getOutputPath(
    output?:
      | string
      | {
          outDir: string;
          fileName?: string | undefined;
        }
      | undefined,
  ): string {
    let outputStr: string = '';
    if (!output || output == 'default') {
      return '%(title)s %(height)sp .%(ext)s';
    }
    const check = OutputTypeSchema.safeParse({ output });
    if (!check.success) {
      const errorObj = check.error.issues[0];
      const errorText = `${errorObj.path} type error, ${errorObj.message}`;
      throw new Error(errorText);
    }

    const extReg =
      /(\.aac|\.flac|\.mp3|\.m4a|\.opus|\.vorbis|\.wav|\.mkv|\.mp4|\.ogg|\.webm|\.flv)$/g;

    if (typeof output === 'string') {
      output = path.resolve(output);
      if (fsSync.lstatSync(output).isDirectory()) {
        outputStr = path.join(output, '%(title)s %(height)sp .%(ext)s');
      } else if (extReg.test(output)) {
        if (!fsSync.existsSync(path.dirname(output))) {
          throw new Error('Output path not valid');
        }
      }
    }

    if (typeof output === 'object') {
      let newObj: { outDir: string; filename: string } = {
        outDir: '',
        filename: '',
      };
      let outDir = path.resolve(output.outDir);

      if (!fsSync.existsSync(outDir)) {
        throw new Error('Output directory not valid');
      } else {
        newObj.outDir = outDir;
      }

      if (output.fileName) {
        // Имя файла — ИМЯ, а не путь. Проверка на расширение это не ловила:
        // «X_../../../../cookies/Y_123.mp4» её проходит, а path.join ниже
        // послушно уводит запись за пределы каталога загрузок. Ровно так на
        // staging 19.08.2026 файл оказался в примонтированном с хоста
        // server/cookies/ — через поле quality, которое подставляется в имя
        // (см. getFileName в lib/utils.ts) и не проверяется ничем: zod берёт
        // его как строку, а декораторы @IsEnum в DTO не работают, потому что
        // глобального ValidationPipe в приложении нет.
        //
        // Здесь запрет стоит намеренно ДО расширения и независимо от того, кто
        // вызвал: getFileName чистит свои куски сам, но это единственное место,
        // через которое имя попадает в -o, и последним рубежом должно быть оно.
        if (
          output.fileName !== path.basename(output.fileName) ||
          output.fileName.includes('\\')
        ) {
          throw new Error('File name not valid');
        }
        if (extReg.test(output.fileName)) {
          newObj.filename = output.fileName;
        } else {
          throw new Error('File name not valid');
        }
      }
      outputStr = path.join(
        newObj.outDir,
        newObj.filename ? newObj.filename : '%(title)s %(height)sp .%(ext)s',
      );
    }

    return outputStr ? outputStr : '%(title)s %(height)sp .%(ext)s';
  }

  // Публичный — YtdlpFormatService зовёт его через DI для получения
  // метаданных (--dump-json), сам процесс/семафоры/куки остаются здесь.
  //
  // cookiesContent — куки, подключённые человеком (UserCookiesService), вместо
  // файлов cookies/. С ними отказ авторизации НЕ повторяется анонимно: его
  // должен увидеть пул, чтобы засчитать отказ этой записи.
  async ytdlp(
    args: string[],
    options?: { skipCookies?: boolean; cookiesContent?: string },
  ): Promise<{ stdout: string; stderr: string }> {
    const isYoutube = args.some((a) => this.isYoutubeUrl(a));
    const releaseSlot = isYoutube ? await this.youtubeSemaphore.acquire() : null;
    let disposableCookies: string | null = null;
    try {
      if (isYoutube) {
        await this.youtubeThrottleDelay();
      }
      // Платформу определяем по url-аргументу — он единственный http(s)
      // элемент массива (остальное это флаги yt-dlp).
      const urlArg = args.find((a) => /^https?:\/\//i.test(a));
      const platform = urlArg ? getPlatform(urlArg) : null;

      const finalArgs = [...args];
      if (platform === 'reddit') {
        // No account cookies or fallback cookie file for Reddit.
      } else if (options?.cookiesContent) {
        disposableCookies = this.makeDisposableCookies(platform, options.cookiesContent);
      } else if (!options?.skipCookies) {
        disposableCookies = this.makeDisposableCookies(platform);
      }
      let useCookies = disposableCookies !== null;
      let cookiesDropped = false;

      // Цикл покрывает два РАЗНЫХ сценария повтора, и их важно не смешивать:
      //   блокировка по адресу -> переключаемся на прокси и пробуем сразу;
      //   антибот-заглушка     -> тот же путь, но после паузы.
      // Первый повтор адреса не тратит попытки второго: смена маршрута и
      // ожидание, пока площадка «отпустит», — разные вещи.
      const proxyAllowed = this.proxyAllowed(platform, disposableCookies !== null);
      let useProxy = proxyAllowed && this.needsProxy(platform);
      let switchedToProxy = false;
      let transientAttempt = 0;
      // Прокси этого запроса и те, что уже отказали (403) — их заблокируем,
      // только если следующий прокси пройдёт.
      let proxy = useProxy ? this.pickProxy(platform, urlArg) : undefined;
      const refusedProxies: string[] = [];
      // Ролик уже открывался через Казахстан — сразу туда.
      let regionTried = false;
      if (this.regionProxy && this.regionVideos.has(urlArg)) {
        useProxy = true;
        proxy = this.regionProxy;
        regionTried = true;
      }
      let regionNetworkRetried = false;

      for (;;) {
        const attemptArgs = [...finalArgs];
        if (useCookies && disposableCookies) {
          attemptArgs.push('--cookies', disposableCookies);
        }
        if (useProxy && proxy) {
          attemptArgs.push('--proxy', proxy);
        }
        // Логин и пароль прокси в лог не пишем: логи читают при разборе
        // ошибок, копируют и пересылают, а это доступ к платному прокси.
        console.log(
          attemptArgs.map((a) => a.replace(/\/\/[^/@\s]+@/, '//***@')),
        );

        // Учёт расхода (lib/proxy-traffic.ts): Казахстан — свой сервер, не платный.
        if (useProxy && proxy && proxy !== this.regionProxy) proxyTraffic.addInfo(proxyHost(proxy));
        try {
          const result = await this.runProcess(this.ytdlpPath, attemptArgs);
          // Запоминаем только после УСПЕШНОГО повтора через прокси: если и
          // через него не вышло, дело не в адресе, и гонять туда следующие
          // запросы незачем.
          if (proxy && proxy === this.regionProxy) {
            this.regionVideos.remember(urlArg);
          } else if (switchedToProxy) {
            this.rememberProxyNeeded(platform);
          }
          // A video working from another country does not prove that the ISP
          // pool is unusable for all YouTube videos (the refusal is partial).
          if (!(platform === 'youtube' && proxy === this.regionProxy)) {
            this.blockProxies(platform, refusedProxies);
          }
          return result;
        } catch (attemptError: any) {
          const message = attemptError?.message ?? '';
          const blocked = this.isBlockError(message, platform, useCookies && disposableCookies !== null);

          // Закрыто для страны сервера — один повтор через Казахстан.
          if (this.regionProxy && !regionTried && isRegionBlock(message, platform)) {
            console.warn(`[region] ${platform}: ролик закрыт для страны сервера, повторяю через Казахстан`);
            useProxy = true;
            proxy = this.regionProxy;
            regionTried = true;
            continue;
          }
          // Туннель в Казахстан разово не ответил — ещё одна попытка.
          if (proxy && proxy === this.regionProxy && !regionNetworkRetried && this.isRegionNetworkError(message)) {
            regionNetworkRetried = true;
            await this.delay(1500);
            continue;
          }

          // Блокировка по адресу — уходим на прокси, если ещё не там.
          if (!useProxy && proxyAllowed && this.hasProxy && blocked) {
            console.warn(
              `[proxy] ${platform ?? 'unknown'}: прямой запрос упёрся в блокировку, повторяю через прокси`,
            );
            useProxy = true;
            switchedToProxy = true;
            proxy = this.pickProxy(platform, urlArg);
            continue;
          }

          // Блокировка уже на прокси — пробуем следующий из списка (кроме
          // Казахстана: он вне пула, и платные прокси за него не перебираем).
          if (
            useProxy &&
            proxy &&
            proxy !== this.regionProxy &&
            this.refusedByPlatform(message, platform, useCookies && disposableCookies !== null)
          ) {
            const next = this.nextProxy(platform, proxy, refusedProxies, urlArg);
            if (next) {
              console.warn(
                `[proxy] ${platform ?? 'unknown'}: ${proxyHost(proxy)} не пустили, повторяю через ${proxyHost(next)}`,
              );
              refusedProxies.push(proxy);
              proxy = next;
              continue;
            }
            if (platform === 'youtube' && this.regionProxy && !regionTried) {
              console.warn('[region] youtube: ISP-прокси не пустили, повторяю через Казахстан');
              useProxy = true;
              proxy = this.regionProxy;
              regionTried = true;
              continue;
            }
            this.noteAllRefused(platform);
          }

          // Протухшие куки — пробуем анонимно тем же маршрутом.
          if (
            useCookies &&
            !cookiesDropped &&
            disposableCookies &&
            !options?.cookiesContent &&
            this.isAuthError(message)
          ) {
            console.warn(
              `[cookies] ${platform ?? 'unknown'}: отказ авторизации, повторяю без кук`,
            );
            useCookies = false;
            cookiesDropped = true;
            continue;
          }

          // Антибот-заглушка — тот же маршрут, но с паузой.
          if (
            this.isTransientError(message) &&
            transientAttempt < this.MAX_TRANSIENT_RETRIES
          ) {
            const wait = this.transientRetryDelay(transientAttempt);
            transientAttempt++;
            console.warn(
              `[retry] ${platform ?? 'unknown'}: антибот-заглушка, попытка ${transientAttempt + 1} из ${this.MAX_TRANSIENT_RETRIES + 1} через ${wait} мс`,
            );
            await this.delay(wait);
            continue;
          }

          throw attemptError;
        }
      }
    } catch (error) {
      throw new Error(`Failed to run yt-dlp command: ${error.message}`);
    } finally {
      this.dropDisposableCookies(disposableCookies);
      releaseSlot?.();
    }
  }

  // Запускает бинарник напрямую (execve, без /bin/sh) — args идут отдельными
  // элементами массива, поэтому пользовательский ввод (например url в /info)
  // не может вырваться из кавычек и инжектировать shell-команды, как это было
  // возможно при сборке команды строкой через exec()/execAsync (см. память
  // security-audit — было реальным RCE через "; touch ...; " в поле url).
  private runProcess(
    bin: string,
    args: string[],
  ): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      // cwd=/tmp: yt-dlp иногда пишет служебные файлы (info.json и т.п.)
      // относительно cwd, а не в -o-путь. Контейнер работает не от root,
      // /app ему не принадлежит, /tmp — единственная writable-директория
      // без дополнительного chown (world-writable, sticky bit).
      const child = spawn(bin, args, { cwd: os.tmpdir() });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(new Error(stderr || stdout || `exit code ${code}`));
        }
      });
    });
  }

  getYtdlpPath(): string {
    return this.ytdlpPath;
  }

  getFfmpegPath(): string {
    return this.ffmpegPath;
  }

  getBinPath(): BinPathType {
    return {
      ytdlpPath: this.ytdlpPath,
      ffmpegPath: this.ffmpegPath,
    };
  }

  // Считаем cookies заданными только если файл существует и непустой —
  // так пустышку-заглушку (удобно монтировать в Docker) yt-dlp не получит.
  private isUsableCookieFile(filePath: string): boolean {
    try {
      return fsSync.existsSync(filePath) && fsSync.statSync(filePath).size > 0;
    } catch {
      return false;
    }
  }

  // Есть ли у сервера свои куки для площадки (cookies/<площадка>.txt или
  // общий cookies.txt). Нет — значит, сервер и так ходит туда анонимно.
  hasServerCookies(platform: string): boolean {
    return this.resolveCookiesSource(platform) !== null;
  }

  // Куки конкретной площадки приоритетнее общего файла: cookies/youtube.txt
  // перекрывает cookies/cookies.txt. Так переэкспорт одной площадки не задевает
  // остальные, а отключить куки площадки можно просто удалив её файл.
  // Имя платформы приходит из getPlatform() и совпадает со слагом в типе
  // Platform ('youtube', 'instagram', 'tiktok', ...).
  private resolveCookiesSource(platform: string | null): string | null {
    if (platform) {
      // Страхуемся от подстановки пути: в имя файла попадает только то, что
      // вернул getPlatform(), но проверка дешёвая, а цена ошибки высокая.
      const safe = /^[a-z0-9_-]+$/i.test(platform) ? platform : null;
      if (safe) {
        const perPlatform = path.join(this.cookiesDir, `${safe}.txt`);
        if (this.isUsableCookieFile(perPlatform)) {
          return perPlatform;
        }
      }
    }
    return this.isUsableCookieFile(this.cookiesFilePath)
      ? this.cookiesFilePath
      : null;
  }

  // yt-dlp с флагом --cookies ВСЕГДА перезаписывает переданный файл своей
  // версией cookie jar после запроса. Для YouTube это разрушительно: сервер в
  // ответ присылает Set-Cookie, разлогинивающий первостороннюю сессию (доступ
  // идёт через ISP-прокси из дата-центра), и yt-dlp послушно сохраняет
  // результат — SID/HSID/SSID/APISID/SAPISID/LOGIN_INFO/__Secure-1P* исчезают
  // из файла. Замеряно 31.07.2026: за два запроса 22 куки YouTube превратились
  // в 12, все авторизационные пропали. То есть экспортированную сессию убивал
  // не YouTube «со временем», а собственный сервис — с первого же ответа.
  //
  // Поэтому эталонные файлы в cookies/ отдаются только на чтение: каждому
  // запуску подсовывается одноразовая копия во временном каталоге, её yt-dlp и
  // портит. Настоящая ротация токенов при этом не сохраняется — но сохранять
  // там, как показали замеры, нечего.
  //
  // content — куки человека (уже Netscape-текст): пишем их, а не копию
  // файла сервера. Права 0600: в /tmp контейнера других пользователей нет, но
  // чужие сессии не должны быть читаемы никем, кроме процесса.
  private makeDisposableCookies(platform: string | null, content?: string): string | null {
    const source = content === undefined ? this.resolveCookiesSource(platform) : null;
    if (content === undefined && !source) {
      return null;
    }
    try {
      const tmpPath = path.join(
        os.tmpdir(),
        `ytdlp-cookies-${process.pid}-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}.txt`,
      );
      if (content !== undefined) {
        fsSync.writeFileSync(tmpPath, content, { mode: 0o600 });
      } else {
        fsSync.copyFileSync(source as string, tmpPath);
      }
      return tmpPath;
    } catch {
      // Не смогли сделать копию — работаем анонимно, это лучше, чем отдать
      // yt-dlp эталонный файл на растерзание.
      return null;
    }
  }

  private dropDisposableCookies(tmpPath: string | null): void {
    if (!tmpPath) {
      return;
    }
    try {
      fsSync.unlinkSync(tmpPath);
    } catch {
      // Файл в /tmp, потеря не критична — не роняем запрос из-за неё.
    }
  }

  // extras.infoJson — уже полученные метаданные ролика (вывод
  // --dump-single-json). С ними yt-dlp не открывает страницу заново, а сразу
  // качает по ссылкам из них: для YouTube это минус одно обращение через
  // прокси с оплатой за гигабайты. Ссылки на видео у YouTube привязаны к IP,
  // с которого получены метаданные, — у нас это тот же статический прокси,
  // и живут они часами, а метаданные в кеше — минуты (YtdlpFormatService).
  async download<T extends DownloadKeyWord>(
    url: string,
    platform: Platform,
    options?: DownloadOptions<T>,
    // cookiesContent — см. ytdlp(): куки человека вместо файлов cookies/.
    // forceInfoJson — качать по готовым метаданным и на других площадках:
    // сторис Instagram, метаданные которых собраны мимо yt-dlp
    // (lib/instagram-story.ts) — сам он их разобрать не может.
    // infoJsonOnly — и не возвращаться к странице, если первая попытка упала:
    // пост ВК (lib/vk-post.ts) yt-dlp прочёл бы иначе — без фото, с другими
    // номерами файлов и с музыкой.
    extras?: { infoJson?: string; cookiesContent?: string; forceInfoJson?: boolean; infoJsonOnly?: boolean },
  ): Promise<Observable<ProgressType | Error>> {
    const subject = new Subject<ProgressType | Error>();
    const parseUrl = parseAndValidateUrl(url, platform);

    if (!parseUrl) {
      subject.error(new Error('Url not valid'));
      return subject.asObservable();
    }

    if (!DownloadOptionsValidate(options).success) {
      subject.error(new Error('Options not validate'));
      return subject.asObservable();
    }

    let parseOptions = parseDownloadOptions(options, platform);

    try {
      const output = this.getOutputPath(options?.output);
      parseOptions = parseOptions.concat(['-o', output]);
    } catch (err: any) {
      subject.error(err);
      return subject.asObservable();
    }

    // Пост из нескольких файлов — по нему решаем, считать ли сбой отдельного
    // элемента фатальным (см. обработчик stderr ниже).
    const isPlaylistDownload = Boolean((options as any)?.playlist);

    const processArgs = [
      ...parseOptions,
      ...(platform === 'reddit' ? ['--continue'] : []),
      '--progress-template',
      PROGRESS_STRING,
    ];

    // Только одиночный ролик YouTube: экономия нужна именно там, а у
    // карусели других площадок своя логика пропуска элементов, которую с
    // готовыми метаданными никто не проверял.
    let infoFile: string | null = null;
    // Сторис по готовым метаданным — и одиночная, и «все сторис человека»
    // (плейлист): yt-dlp сам их разобрать не может (lib/instagram-story.ts).
    if (extras?.infoJson && (((platform === 'youtube' || platform === 'reddit') && !isPlaylistDownload) || extras.forceInfoJson)) {
      try {
        infoFile = path.join(
          os.tmpdir(),
          `ytdlp-info-${process.pid}-${Date.now()}-${Math.random()
            .toString(36)
            .slice(2, 8)}.json`,
        );
        // Без адреса поста yt-dlp не сможет сам вернуться к странице (он это
        // делает внутри одного запуска, мимо наших повторов).
        fsSync.writeFileSync(
          infoFile,
          extras.infoJsonOnly ? JSON.stringify({ ...JSON.parse(extras.infoJson), webpage_url: undefined }) : extras.infoJson,
        );
        // Иначе yt-dlp «чистит» готовые метаданные и выбрасывает из плейлиста
        // сам список элементов.
        if (isPlaylistDownload) processArgs.push('--no-clean-info-json');
      } catch {
        // Не записали — качаем обычным путём, это лишь упущенная экономия.
        infoFile = null;
      }
    }
    // Сбрасывается в false, если попытка с готовыми метаданными упала:
    // повтор идёт уже обычным путём, со свежей страницей ролика.
    let useInfoFile = infoFile !== null;

    // Одноразовая копия, а не эталонный файл — см. makeDisposableCookies().
    // В аргументы НЕ вшивается: от кук может понадобиться отказаться на
    // повторной попытке (протухшая сессия), поэтому флаг добавляется в
    // startAttempt(). Удаляется в finalize() ниже.
    const disposableCookies = platform === 'reddit' ? null : extras?.cookiesContent
      ? this.makeDisposableCookies(platform, extras.cookiesContent)
      : this.makeDisposableCookies(platform);

    // Общий слот — до YouTube-специфичного: если сервер и так забит другими
    // площадками, лишний смысл сначала ждать YouTube-слот, а потом ещё общий.
    const releaseGlobalSlot = await this.globalDownloadSemaphore.acquire();

    const isYoutube = platform === 'youtube';
    let releaseYoutubeSlot: (() => void) | null = null;
    if (isYoutube) {
      releaseYoutubeSlot = await this.youtubeSemaphore.acquire();
      await this.youtubeThrottleDelay();
    }

    // Слоты семафоров и одноразовые куки живут на ВСЕ попытки сразу, поэтому
    // освобождать их можно только один раз и только когда стало окончательно
    // ясно, что повторов больше не будет.
    let finished = false;
    const finalize = () => {
      if (finished) {
        return;
      }
      finished = true;
      this.dropDisposableCookies(disposableCookies);
      if (infoFile) {
        try {
          fsSync.unlinkSync(infoFile);
        } catch {
          // Файл в /tmp, потеря не критична.
        }
      }
      releaseYoutubeSlot?.();
      releaseGlobalSlot();
    };

    // Обычно повторяем только до первого прогресса. Исключение — Reddit:
    // при блокировке отдельной аудиодорожки продолжаем через ISP, сохраняя
    // уже скачанное видео (--continue и прежний info JSON).
    let progressEmitted = false;
    let transientAttempt = 0;
    let proxySwitchTried = false;
    // Живёт между попытками: пометку ставит одна попытка, а снимать её при
    // неудаче приходится уже следующей.
    let proxyMarkedByUs = false;
    let useCookies = disposableCookies !== null;
    let cookiesDropped = false;
    let redditProxyNeeded = false;
    const proxyAllowed = this.proxyAllowed(platform, disposableCookies !== null, true);
    // Прокси скачивания держим одним на все попытки, пока он не отказал (403):
    // повторы по другим причинам (протухшие ссылки, антибот) идут тем же
    // адресом. Отказавшие блокируем, только если следующий прошёл.
    let downloadProxy: string | undefined;
    const refusedProxies: string[] = [];
    // Казахстан (lib/region-proxy.ts): сразу, если сведения о ролике пришли
    // оттуда, или после отказа «закрыто для страны» на этой загрузке.
    let useRegion = !!this.regionProxy && this.regionVideos.has(parseUrl);
    let regionTried = useRegion;
    let regionNetworkRetried = false;

    const startAttempt = () => {
      // Решение о прокси перечитываем на каждой попытке: предыдущая могла
      // наткнуться на блокировку и пометить площадку.
      const useProxyNow =
        useRegion || (proxyAllowed && (platform === 'reddit' ? redditProxyNeeded : this.needsProxy(platform)));
      if (useRegion) downloadProxy = this.regionProxy;
      else if (useProxyNow && !downloadProxy) downloadProxy = this.pickProxy(platform, parseUrl);
      const attemptArgs = [
        ...(useInfoFile ? ['--load-info-json', infoFile as string] : [parseUrl]),
        ...processArgs,
      ];
      if (useCookies && disposableCookies) {
        attemptArgs.push('--cookies', disposableCookies);
      }
      if (useProxyNow && downloadProxy) {
        attemptArgs.push('--proxy', downloadProxy);
      }
      // Расход платного прокси этой попыткой (lib/proxy-traffic.ts): адрес
      // фиксируем сейчас — к выходу процесса повтор может его сменить.
      const meteredProxy = useProxyNow && downloadProxy && downloadProxy !== this.regionProxy ? downloadProxy : null;
      const meter = new AttemptBytes();

      // cwd=/tmp — см. комментарий в runProcess() выше: контейнер не от root,
      // /app не writable, а yt-dlp может писать служебные файлы относительно cwd.
      const childProcess = spawn(this.ytdlpPath, attemptArgs, {
        cwd: os.tmpdir(),
      });

      let hasError = false;
      let errorMessage = '';
      // null — повторов не будет, ошибка окончательная.
      let pendingRetry: 'transient' | 'proxy' | 'nextproxy' | 'nocookies' | 'fresh' | 'region' | 'regionnet' | null =
        null;

      childProcess.stdout.on('data', (data) => {
        const dataStr = Buffer.from(data).toString();
        if (dataStr.includes('Requested format is not available.')) {
          // В посте из нескольких файлов это говорит лишь о том, что под
          // выбранное качество не подошёл ОДИН элемент — обычно фотография,
          // у которой форматов нет вовсе. Остальные файлы поста уже качаются,
          // и ронять всё скачивание из-за одного элемента нельзя: если не
          // выйдет ни один, это заметит сборка файлов в конце.
          if (isPlaylistDownload) {
            return;
          }
          hasError = true;
          errorMessage = 'Requested format is not available.';
          subject.error(new Error(errorMessage));
          return;
        }
        if (dataStr.includes('has already been downloaded') && !(platform === 'reddit' && redditProxyNeeded)) {
          hasError = true;
          errorMessage = 'File already exists.';
          subject.error(new Error(errorMessage));
          return;
        }
        const result = stringToProgress(dataStr);
        if (result) {
          meter.feed(result.downloaded);
          progressEmitted = true;
          subject.next(result);
        }
      });

      childProcess.stderr.on('data', (data) => {
        const dataStr = Buffer.from(data).toString();
        // yt-dlp пишет в stderr и предупреждения — фатальными считаем только строки с ERROR
        if (dataStr.includes('ERROR')) {
          // Пост из нескольких файлов: элемент без форматов — это фотография.
          // yt-dlp ругается на неё и идёт дальше (--ignore-errors), снимок
          // сервер забирает сам. Ронять из-за этого ВЕСЬ пост нельзя: видео
          // из него уже скачано. Поймано на смешанных постах Instagram.
          if (isPlaylistDownload && /no video formats found/i.test(dataStr)) {
            return;
          }

          errorMessage = dataStr.trim();

          // Попытка с готовыми метаданными упала до первого байта — ссылки
          // в них могли протухнуть или не подойти. Повторяем обычным путём,
          // и уже там сработают все остальные повторы ниже: так сбой
          // экономии стоит одной лишней попытки, а не скачивания.
          if (useInfoFile && !extras?.infoJsonOnly && !progressEmitted && !(platform === 'reddit' && isRedditCdnBlock(errorMessage))) {
            pendingRetry = 'fresh';
            return;
          }

          // Закрыто для страны сервера — повтор через Казахстан.
          if (this.regionProxy && !regionTried && !progressEmitted && isRegionBlock(errorMessage, platform)) {
            pendingRetry = 'region';
            return;
          }
          if (useRegion && !regionNetworkRetried && !progressEmitted && this.isRegionNetworkError(errorMessage)) {
            pendingRetry = 'regionnet';
            return;
          }

          // Блокировка по адресу вскрылась уже на загрузке (страница открылась,
          // а CDN отдал 403): уходим на прокси и пробуем ещё раз. Площадку
          // пометим только если через прокси действительно получилось — иначе
          // следующие запросы зря пошли бы в обход.
          const blocked = this.isBlockError(errorMessage, platform, useCookies && disposableCookies !== null);
          if (
            !useProxyNow &&
            !useRegion &&
            proxyAllowed &&
            !proxySwitchTried &&
            (platform === 'reddit' || !progressEmitted) &&
            this.hasProxy &&
            blocked
          ) {
            proxySwitchTried = true;
            pendingRetry = 'proxy';
            return;
          }

          // Отказ уже на прокси (так 10.11.2026 YouTube отвечал 403 на каждое
          // скачивание через заблокированный прокси) — следующий из списка.
          if (
            useProxyNow &&
            !useRegion &&
            downloadProxy &&
            (platform === 'reddit' || !progressEmitted) &&
            this.refusedByPlatform(errorMessage, platform, useCookies && disposableCookies !== null)
          ) {
            if (this.spareProxies(platform, downloadProxy, refusedProxies).length) {
              pendingRetry = 'nextproxy';
              return;
            }
            if (platform === 'youtube' && this.regionProxy && !regionTried) {
              pendingRetry = 'region';
              return;
            }
            this.noteAllRefused(platform);
          }

          // Протухшая сессия в куках — повторяем анонимно. Именно этого не
          // хватало на пути загрузки: метаданные откатывались на анонимный
          // запрос и показывали кнопки качества, а само скачивание падало.
          if (
            useCookies &&
            !cookiesDropped &&
            disposableCookies &&
            !extras?.cookiesContent &&
            !progressEmitted &&
            this.isAuthError(errorMessage)
          ) {
            pendingRetry = 'nocookies';
            return;
          }

          // Антибот-заглушка или сетевой сбой до первого байта — повторяем
          // тем же маршрутом после паузы.
          if (
            !progressEmitted &&
            (this.isTransientError(errorMessage) ||
              this.isEarlyNetworkError(errorMessage)) &&
            transientAttempt < this.MAX_TRANSIENT_RETRIES
          ) {
            pendingRetry = 'transient';
            return;
          }

          hasError = true;
          subject.error(new Error(errorMessage));
        } else {
          errorMessage = dataStr.trim();
          console.warn('yt-dlp stderr:', errorMessage);
        }
      });

      childProcess.stdout.on('error', (err) => {
        hasError = true;
        errorMessage = err.message;
        subject.error(err);
      });

      childProcess.stderr.on('error', (err) => {
        hasError = true;
        errorMessage = err.message;
        subject.error(err);
      });

      // Если spawn() не смог даже запустить процесс (бинарник недоступен и
      // т.п.), 'exit' не произойдёт вообще — без этого обработчика оба слота
      // (и youtube-, и общий) зависли бы навсегда. Было упущено до этой правки
      // и для youtubeSemaphore тоже — чиним заодно, раз уже трогаем этот путь.
      childProcess.on('error', (err) => {
        finalize();
        if (!hasError) {
          hasError = true;
          subject.error(err);
        }
      });

      childProcess.on('exit', (code) => {
        if (meteredProxy) proxyTraffic.addDownload(proxyHost(meteredProxy), meter.total());
        if (code !== 0 && pendingRetry) {
          if (pendingRetry === 'region') {
            useRegion = true;
            regionTried = true;
            if (!extras?.infoJsonOnly) useInfoFile = false;
            console.warn(`[region] ${platform}: основной маршрут не пустил, качаю через Казахстан`);
            startAttempt();
            return;
          }
          if (pendingRetry === 'regionnet') {
            regionNetworkRetried = true;
            setTimeout(startAttempt, 1500);
            return;
          }
          if (pendingRetry === 'fresh') {
            useInfoFile = false;
            console.warn(
              `[info-json] ${platform}: загрузка по готовым метаданным не удалась, повторяю обычным путём: ${errorMessage.slice(0, 200)}`,
            );
            startAttempt();
            return;
          }
          if (pendingRetry === 'proxy') {
            // Пометка нужна прямо сейчас: следующая попытка читает решение
            // через needsProxy(). Если она провалится, отметку снимаем ниже.
            if (platform === 'reddit') redditProxyNeeded = true;
            else { this.rememberProxyNeeded(platform); proxyMarkedByUs = true; }
            console.warn(
              `[proxy] ${platform}: блокировка на этапе загрузки, повторяю через прокси`,
            );
            startAttempt();
            return;
          }
          if (pendingRetry === 'nextproxy' && downloadProxy) {
            const next = this.nextProxy(platform, downloadProxy, refusedProxies, parseUrl);
            if (next) {
              console.warn(
                `[proxy] ${platform}: ${proxyHost(downloadProxy)} не пустили на загрузке, повторяю через ${proxyHost(next)}`,
              );
              refusedProxies.push(downloadProxy);
              downloadProxy = next;
              // Готовые метаданные получены через прежний прокси, и ссылки в
              // них привязаны к его адресу — с нового берём заново.
              if (platform !== 'reddit' && !extras?.infoJsonOnly) useInfoFile = false;
              startAttempt();
              return;
            }
          }
          if (pendingRetry === 'nocookies') {
            useCookies = false;
            cookiesDropped = true;
            console.warn(
              `[cookies] ${platform}: отказ авторизации на загрузке, повторяю без кук`,
            );
            startAttempt();
            return;
          }
          if (pendingRetry === 'transient') {
            const wait = this.transientRetryDelay(transientAttempt);
            transientAttempt++;
            console.warn(
              `[retry] ${platform}: антибот-заглушка или сетевой сбой до первого байта, попытка ${transientAttempt + 1} из ${this.MAX_TRANSIENT_RETRIES + 1} через ${wait} мс`,
            );
            setTimeout(startAttempt, wait);
            return;
          }
          // 'nextproxy', а свободного прокси не осталось, — ошибка окончательная.
        }

        // Скачалось через запасной прокси — прежние и правда не пускают.
        if (code === 0 && !(platform === 'youtube' && useRegion)) this.blockProxies(platform, refusedProxies);
        if (code === 0 && useRegion) this.regionVideos.remember(parseUrl);

        // Через прокси тоже не вышло — значит адрес был ни при чём, снимаем
        // отметку, чтобы следующие запросы снова шли коротким путём.
        if (code !== 0 && useProxyNow && proxyMarkedByUs) {
          this.forgetProxyNeeded(platform);
        }

        finalize();

        // Пост из нескольких файлов: yt-dlp завершается ненулевым кодом, если
        // пропустил хотя бы один элемент (--ignore-errors), а пропускает он
        // ровно то, что мы забираем сами, — фотографии. Судить об успехе тут
        // нельзя: об этом скажет сборка файлов в конце, и она же сообщит,
        // если не скачалось вообще ничего. Иначе пост с видео и фотографией
        // всегда падал бы, хотя видео уже лежит на диске.
        if (code !== 0 && !hasError && isPlaylistDownload) {
          subject.complete();
          return;
        }

        if (code !== 0 && !hasError) {
          subject.error(
            new Error(errorMessage || `Process exited with code ${code}`),
          );
        } else if (!hasError) {
          subject.complete();
        }
      });
    };

    startAttempt();

    return subject.asObservable();
  }

  async convertVideo(
    inputPath: string,
    outputFormat: 'mp4' | 'mkv' | 'webm' | 'flv' | 'ogg',
    outputPath?: string,
  ): Promise<Observable<ProgressType | Error>> {
    const subject = new Subject<ProgressType | Error>();

    try {
      // Validate input file exists
      if (!fsSync.existsSync(inputPath)) {
        subject.error(new Error('Input file does not exist'));
        return subject.asObservable();
      }

      // If no output path specified, create one in the same directory
      if (!outputPath) {
        const dir = path.dirname(inputPath);
        const filename = path.basename(inputPath, path.extname(inputPath));
        outputPath = path.join(dir, `${filename}.${outputFormat}`);
      }

      // Check if output directory exists
      const outputDir = path.dirname(outputPath);
      if (!fsSync.existsSync(outputDir)) {
        subject.error(new Error('Output directory does not exist'));
        return subject.asObservable();
      }

      // Get input format info (ffmpeg -i без выходного файла всегда "падает"
      // с ненулевым кодом — сама информация о формате идёт в stderr, это
      // ожидаемо и ловится в .catch, а не в успешном ветке промиса).
      const { stdout } = await this.runProcess(this.ffmpegPath, [
        '-i',
        inputPath,
      ]).catch((err) => ({ stdout: err.message }));
      const isAV1 = stdout.includes('av1') || stdout.includes('aom');

      // Base ffmpeg arguments
      const ffmpegArgs = [
        '-i',
        inputPath,
        '-y', // Overwrite output file if exists
      ];

      if (outputFormat === 'webm') {
        // For webm, we need specific settings based on input codec
        if (isAV1) {
          // If input is AV1, use VP9 for faster conversion
          ffmpegArgs.push(
            '-c:v',
            'libvpx-vp9',
            '-cpu-used',
            '4',
            '-row-mt',
            '1',
            '-threads',
            '0',
            '-deadline',
            'realtime',
            '-b:v',
            '0',
            '-crf',
            '30', // Adjust quality (0-63, lower is better)
            '-c:a',
            'libopus',
            '-b:a',
            '128k',
          );
        } else {
          // For other inputs, try to copy video if possible
          ffmpegArgs.push(
            '-c:v',
            'libvpx-vp9',
            '-cpu-used',
            '4',
            '-row-mt',
            '1',
            '-threads',
            '0',
            '-deadline',
            'realtime',
            '-b:v',
            '0',
            '-crf',
            '30',
            '-c:a',
            'libopus',
            '-b:a',
            '128k',
          );
        }
      } else if (outputFormat === 'ogg') {
        // For Ogg video (Theora), use specific settings
        ffmpegArgs.push(
          '-c:v',
          'libtheora', // Theora video codec
          '-qscale:v',
          '7', // Video quality (0-10, higher is better)
          '-c:a',
          'libvorbis', // Vorbis audio codec
          '-qscale:a',
          '5', // Audio quality (0-10, higher is better)
          '-threads',
          '0', // Use all available threads
        );
      } else if (outputFormat === 'flv') {
        // For FLV format, we need to use specific codecs
        ffmpegArgs.push(
          '-c:v',
          'h264', // Use H.264 for video
          '-b:v',
          '1500k', // Video bitrate
          '-maxrate',
          '1500k',
          '-bufsize',
          '3000k',
          '-c:a',
          'mp3', // Audio codec (FLV supports MP3)
          '-b:a',
          '128k', // Audio bitrate
          '-ar',
          '44100', // Audio sample rate
          '-threads',
          '0',
          '-f',
          'flv', // Force FLV format
        );
      } else {
        // For other formats, try to copy streams when possible
        ffmpegArgs.push(
          '-c:v',
          'copy',
          '-c:a',
          'copy',
          '-movflags',
          '+faststart',
        );
      }

      // Add progress monitoring and output
      ffmpegArgs.push('-progress', 'pipe:1', '-nostats', outputPath);

      const process = spawn(this.ffmpegPath, ffmpegArgs, { cwd: os.tmpdir() });

      let duration: number | null = null;
      let hasError = false;
      let errorMessage = '';

      process.stderr.on('data', (data) => {
        const dataStr = Buffer.from(data).toString();

        // Extract duration if not already found
        if (!duration) {
          const durationMatch = dataStr.match(
            /Duration: (\d{2}):(\d{2}):(\d{2})/,
          );
          if (durationMatch) {
            const [, hours, minutes, seconds] = durationMatch;
            duration =
              parseInt(hours) * 3600 +
              parseInt(minutes) * 60 +
              parseInt(seconds);
          }
        }

        // Check for errors but ignore certain warnings
        if (
          dataStr.toLowerCase().includes('error') &&
          !dataStr.includes('Error while decoding') &&
          !dataStr.includes(
            'Application provided invalid, non monotonically increasing dts',
          )
        ) {
          hasError = true;
          errorMessage = dataStr.trim();
          subject.error(new Error(errorMessage));
        }
      });

      process.stdout.on('data', (data) => {
        const dataStr = Buffer.from(data).toString();
        const timeMatch = dataStr.match(/time=(\d{2}):(\d{2}):(\d{2})/);

        if (timeMatch && duration) {
          const [, hours, minutes, seconds] = timeMatch;
          const currentTime =
            parseInt(hours) * 3600 + parseInt(minutes) * 60 + parseInt(seconds);
          const progress: ProgressType = {
            status: 'downloading',
            downloaded: currentTime,
            downloaded_str: `${currentTime}s`,
            total: duration,
            total_str: `${duration}s`,
            speed: 0,
            speed_str: '',
            eta: duration - currentTime,
            eta_str: `${duration - currentTime}s`,
            percentage: (currentTime / duration) * 100,
            percentage_str: `${((currentTime / duration) * 100).toFixed(2)}%`,
          };
          subject.next(progress);
        }
      });

      process.stdout.on('error', (err) => {
        hasError = true;
        errorMessage = err.message;
        subject.error(err);
      });

      process.stderr.on('error', (err) => {
        hasError = true;
        errorMessage = err.message;
        subject.error(err);
      });

      process.on('exit', (code) => {
        if (code !== 0 && !hasError) {
          subject.error(
            new Error(errorMessage || `Process exited with code ${code}`),
          );
        } else if (!hasError) {
          subject.complete();
        }
      });

      return subject.asObservable();
    } catch (err) {
      subject.error(err);
      return subject.asObservable();
    }
  }
}
