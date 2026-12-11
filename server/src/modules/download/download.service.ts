import { ADULT_CONTENT_ERROR, isAdultContent } from 'src/lib/adult-content';
import { BLOCKED_CONTENT_ERROR, blockedInfo, blockedReason } from 'src/lib/blocked-content';
import { fetchRedditPhoto } from 'src/lib/reddit-cdn';
import {
  GALLERY,
  SLIDESHOW,
  addAudioArgs,
  audioSlideshowSeconds,
  isSlideshowQuality,
  postAudio,
  slideshowArgs,
  type PostAudio,
} from 'src/lib/slideshow';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { join, basename, resolve } from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import { createReadStream, statSync } from 'fs';
import { PrismaService } from '../prisma/prisma.service';
import { Response } from 'express';
import { VideoDownload } from '../../classes/VideoDownload';
import {
  DownloadStatus,
  Downloaders,
  DownloadSource,
  ErrorCategory,
} from '@prisma/client';
import {
  DownloadFormatOptions,
  DownloadQualityOptions,
  ProgressType,
  VideoFormat,
} from 'src/types';
import { Observable, Subject } from 'rxjs';
import { YtdlpProcessService } from '../ytdlp/ytdlp-process.service';
import { YtdlpFormatService } from '../ytdlp/ytdlp-format.service';
import { getFileName } from 'src/lib/utils';
import { isAutoTrack, SUBTITLE_LANG_RE } from 'src/lib/subtitles';
import { getPlatform } from 'src/validate/url';
import { BotUserService } from '../analytics/bot-user.service';
import { UserCookiesService } from '../user-cookies/user-cookies.service';
import { userCookieScopes } from 'src/lib/cookie-scope';
import { userCookiesMayHelp } from 'src/lib/user-cookies';
import { categorizeError } from 'src/lib/error-category';
import {
  capYoutubeQuality,
  youtubeDailyLimitPerIpBytes,
  youtubeDailyLimitPerTelegramUserBytes,
} from 'src/lib/youtube-budget';
import { createHash, randomUUID } from 'crypto';
import {
  estimateAudioSize,
  estimateVideoSize,
  formatGigabytes,
  maxFileBytes,
} from 'src/lib/file-size';
import {
  entryKind,
  hasVideoEntries,
  isPhotoExtension,
  isPlaylist,
  longestDuration,
  PHOTO_PLATFORMS,
  photoExtension,
  photoTargets,
  playlistEntries,
} from 'src/lib/playlist';
import { parseUiLang } from 'src/lib/languages';
import { parseCountry } from 'src/lib/countries';
import { ADULT_AUTHOR_ERROR } from 'src/lib/adult-authors';
import { ADULT_WATCH_ERROR } from 'src/lib/adult-watch';
import { AdultAuthorsService } from '../adult-authors/adult-authors.service';
import { errorText } from 'src/lib/error-text';
import { USER_AGENT as TIKTOK_USER_AGENT } from 'src/lib/tiktok-photo';
import { VK_POST_EXTRACTOR, vkPostId } from 'src/lib/vk-post';
import { contentMeta, type ContentMeta } from 'src/lib/content-meta';
import type { YtdlpVideoInfo } from 'src/types/youtube';

export interface DownloadRequestMeta {
  telegramId?: number;
  telegramUsername?: string;
  telegramLanguageCode?: string;
  source?: DownloadSource;
  // Клиент умеет отправить файл по Telegram file_id (бот). Только он: сайт и
  // инлайн-режим ждут файл на диске, а запись из кеша по file_id его не имеет.
  acceptTelegramFileId?: boolean;
  // IP посетителя сайта. Присылает только прокси сайта (web/app/api), сам
  // браузер к серверу не ходит; нужен для суточного лимита YouTube.
  clientIp?: string;
  // Страна посетителя сайта или расширения (заголовок CF-IPCountry, ставит
  // прокси сайта) — только для статистики; проверяется parseCountry.
  clientCountry?: string;
  // Где человек подключил свои куки (только бот, см. lib/cookie-scope.ts).
  cookieScope?: string;
  // В группе — личный вход того, кто прислал ссылку, если у группы своего нет.
  cookieFallbackScope?: string;
  // Язык интерфейса сайта или расширения (только статистика). Проверяется
  // parseUiLang перед записью: не подходит — пишем null. У субтитров в этом
  // же поле приезжает код дорожки, но записи Download они не создают.
  lang?: unknown;
}

// Пределы для отчёта расширения (reportClientDownload). Длина ссылки — как у
// ShareLink: строка индекса в Postgres не длиннее ~2700 байт. Размер — с
// запасом выше любого файла, который браузер реально скачает с площадки.
const MAX_REPORT_URL_BYTES = 2048;
const MAX_REPORT_FILE_BYTES = 20 * 1024 ** 3;

// Адрес храним хешем: для лимита нужно только сравнение «тот же или нет».
function hashClientIp(ip?: string): string | null {
  if (!ip || ip === 'unknown') return null;
  return createHash('sha256').update(ip).digest('hex').slice(0, 32);
}

// Найденная в кеше выдача (см. findCached).
interface CachedFile {
  filename: string;
  onDisk: boolean;
  telegramFileId: string | null;
  fileSize: bigint | null;
  videoWidth: number | null;
  videoHeight: number | null;
  videoDuration: number | null;
}

// Сколько живёт file_id в кеше. Telegram не обещает вечный срок, а битый
// file_id бот переживёт (повторит запрос без кеша), но лишняя попытка — это
// задержка для человека. Месяца хватает с запасом: популярные ролики качают
// в первые дни после выхода.
const TELEGRAM_FILE_ID_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const execFileAsync = promisify(execFile);

// Посты, данные которых собраны мимо yt-dlp: сам он их страницу не разберёт
// (сторис Instagram) или разберёт иначе (пост ВК — без фото и с музыкой).
// Качаем по готовым данным, а пост ВК — только по ним.
function ownInfoJson(info: { extractor?: string }): { forceInfoJson: boolean; infoJsonOnly: boolean } {
  const vkPost = info.extractor === VK_POST_EXTRACTOR;
  return { forceInfoJson: vkPost || info.extractor === 'instagram:story', infoJsonOnly: vkPost };
}

// Пост ВК с одним роликом — это сам ролик: yt-dlp получает его адрес, а не
// адрес поста.
function ytdlpUrl(url: string, info: { extractor?: string; webpage_url?: string }): string {
  return vkPostId(url) && info.extractor !== VK_POST_EXTRACTOR && info.webpage_url ? info.webpage_url : url;
}

// Перекодировка готового mp3 в запрошенный вид — для звука фото-поста,
// который приходит mp3 (downloadAudio). Кодек и контейнер — явно: по одному
// расширению ffmpeg «vorbis» не узнает.
const AUDIO_CODECS: Record<string, string[]> = {
  wav: ['-c:a', 'pcm_s16le', '-f', 'wav'],
  // Файл .m4a, как у yt-dlp (AUDIO_FILE_EXT): в нём тот же AAC.
  aac: ['-c:a', 'aac', '-b:a', '128k', '-f', 'ipod'],
  m4a: ['-c:a', 'aac', '-b:a', '128k', '-f', 'ipod'],
  opus: ['-c:a', 'libopus', '-b:a', '128k', '-f', 'ogg'],
  vorbis: ['-c:a', 'libvorbis', '-q:a', '5', '-f', 'ogg'],
  flac: ['-c:a', 'flac', '-f', 'flac'],
};

// Расширение файла на диске для формата звука. yt-dlp пишет AAC в .m4a, а
// Vorbis — в .ogg; сервер искал .aac/.vorbis (ENOENT), и эти форматы на сайте
// не работали вовсе (найдено 26.11.2026).
export const AUDIO_FILE_EXT: Record<string, string> = { aac: 'm4a', vorbis: 'ogg' };

function convertAudioArgs(input: string, extension: string, output: string): string[] {
  const codec = AUDIO_CODECS[extension];
  if (!codec) throw new Error(`Unsupported audio extension: ${extension}`);
  return ['-v', 'error', '-y', '-i', input, '-vn', ...codec, output];
}

@Injectable()
export class DownloadService {
  private readonly downloadPath: string;

  // TOCTOU-защита суточных лимитов: без неё несколько параллельных вкладок
  // одного пользователя читают ОДИН И ТОТ ЖЕ freeUsed (запись Download ещё не
  // создана ни для одного из запросов), все проходят проверку лимита и создают
  // записи одновременно — дневной лимит можно пробить числом параллельных
  // вкладок. Единственный процесс Node на инстанс — простой promise-based
  // мьютекс по telegramId достаточен, распределённая блокировка не нужна.
  private webLimitLocks = new Map<number, Promise<unknown>>();

  private async withWebLimitLock<T>(telegramId: number, fn: () => Promise<T>): Promise<T> {
    const prior = this.webLimitLocks.get(telegramId) ?? Promise.resolve();
    const chained = prior.then(fn, fn);
    // marker — тот же объект промиса и в Map, и в сравнении ниже: если за
    // время выполнения fn() никто не встал в очередь следом за нами, запись
    // в Map всё ещё указывает ровно на marker, и её можно безопасно убрать.
    const marker = chained.catch(() => undefined);
    this.webLimitLocks.set(telegramId, marker);
    try {
      return await chained;
    } finally {
      if (this.webLimitLocks.get(telegramId) === marker) {
        this.webLimitLocks.delete(telegramId);
      }
    }
  }

  constructor(
    private prisma: PrismaService,
    private ytdlp: YtdlpProcessService,
    private ytdlpFormat: YtdlpFormatService,
    private botUser: BotUserService,
    private userCookies: UserCookiesService,
    private adultAuthors: AdultAuthorsService,
  ) {
    this.downloadPath = join(__dirname, '..', '..', '..', 'downloads');
    // Ensure downloads directory exists
    if (!fs.existsSync(this.downloadPath)) {
      fs.mkdirSync(this.downloadPath, { recursive: true });
    }
  }

  private async checkDurationLimit(url: string, req: Request, cookiesContent?: string) {
    const apiKey = (req as any).apiKey;
    const info = await this.ytdlpFormat.getYtdlpVideoInfo(url, {
      allowPhotos: PHOTO_PLATFORMS.includes((req as any).platform),
      cookiesContent,
    });

    // У карусели собственной длительности нет. Складывать элементы неверно:
    // ограничение задумано на один ролик, а не на суммарный вес поста.
    const duration = info.duration ?? longestDuration(info);

    if (duration > apiKey.maxDuration) {
      throw new BadRequestException(
        `Video duration (${Math.round(duration / 60)} minutes) exceeds the allowed limit (${Math.round(apiKey.maxDuration / 60)} minutes)`,
      );
    }

    return info;
  }

  // Метаданные для скачивания. Не вышло обычным путём, а человек (или его
  // группа) подключил свой вход на этой площадке — пробуем от его аккаунта.
  // userCookies в ответе — значит, ролик виден только вошедшим: качать его
  // тоже с этими куками и мимо общего кеша (см. downloadVideo).
  private async infoForDownload(
    url: string,
    req: Request,
    meta: DownloadRequestMeta,
  ): Promise<{ info: any; userCookies?: string }> {
    const found = await this.infoForDownloadAnyAccount(url, req, meta);
    // Контент для взрослых не скачиваем ни от какого аккаунта (lib/adult-content.ts).
    if (isAdultContent((req as any).platform, found.info)) {
      this.adultAuthors.remember((req as any).platform, found.info, url);
      throw new BadRequestException(ADULT_CONTENT_ERROR);
    }
    // Аккаунт, который площадка уже помечала 18+ (lib/adult-authors.ts).
    if (this.adultAuthors.isBlocked((req as any).platform, found.info, url)) {
      throw new BadRequestException(ADULT_AUTHOR_ERROR);
    }
    // Строже — для человека под наблюдением за поиск 18+ (lib/adult-watch.ts).
    const watchId = meta.source === DownloadSource.BOT && Number.isSafeInteger(meta.telegramId) ? meta.telegramId : undefined;
    if (await this.adultAuthors.isStrictBlocked((req as any).platform, found.info, url, watchId)) {
      throw new BadRequestException(ADULT_WATCH_ERROR);
    }
    // И темы, которые не скачиваем (lib/blocked-content.ts): запрос мог
    // прийти в обход /info, а повтор из кеша — от прошлого раза.
    if (blockedInfo(found.info, (req as any).platform, url)) {
      this.logBlocked((req as any).platform, meta.source ?? DownloadSource.API, url, meta.clientCountry);
      throw new BadRequestException(BLOCKED_CONTENT_ERROR);
    }
    return found;
  }

  private async infoForDownloadAnyAccount(
    url: string,
    req: Request,
    meta: DownloadRequestMeta,
  ): Promise<{ info: any; userCookies?: string }> {
    try {
      return { info: await this.checkDurationLimit(url, req) };
    } catch (error) {
      // Отказ по длительности — не про вход, куки его не изменят. Как и
      // антибот-проверка или сбой сети: личный аккаунт человека — только
      // когда площадка ответила «нужен вход».
      if (error instanceof BadRequestException) throw error;
      if (!userCookiesMayHelp(error instanceof Error ? error.message : String(error))) throw error;
      const platform: string = (req as any).platform;
      const scope = await this.userCookies.pickScope(userCookieScopes(meta), platform);
      if (!scope) throw error;
      const { result } = await this.userCookies.withScopeCookies(scope, platform, async (cookies) => ({
        info: await this.checkDurationLimit(url, req, cookies),
        cookies,
      }));
      console.log(`[user-cookies] ${platform}: метаданные получены от подключённого входа (${scope.split(':')[0]})`);
      return { info: result.info, userCookies: result.cookies };
    }
  }

  // Суточный лимит трафика YouTube с одного IP — для сайта и расширения (см.
  // lib/youtube-budget.ts): у обоих нет входа, и привязать лимит к человеку
  // не к чему. Трафик одного IP с сайта и из расширения считается вместе.
  // Проверяем уже скачанное, а не размер будущего файла: заранее он известен
  // не всегда, а перебор на один ролик сверх лимита не страшен. Выдача из
  // кеша сюда не попадает вовсе.
  private async enforceYoutubeTraffic(
    meta: DownloadRequestMeta,
    platform: string,
  ) {
    if (platform !== 'youtube') return;
    if (meta.source === DownloadSource.BOT) {
      await this.enforceYoutubeTrafficForBotUser(meta);
      return;
    }
    if (meta.source !== DownloadSource.WEB && meta.source !== DownloadSource.EXTENSION) {
      return;
    }
    const ipHash = hashClientIp(meta.clientIp);
    if (!ipHash) return;
    const limit = youtubeDailyLimitPerIpBytes();
    if (!limit) return;

    const result = await this.prisma.download.aggregate({
      _sum: { fileSize: true },
      where: {
        clientIpHash: ipHash,
        downloader: Downloaders.YOUTUBE,
        fromCache: false,
        clientSide: false,
        status: { in: [DownloadStatus.COMPLETED, DownloadStatus.EXPIRED] },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
    if (Number(result._sum.fileSize ?? 0) >= limit) {
      throw new ForbiddenException(
        `Daily YouTube limit for your network reached (${Math.round(limit / 1024 ** 3)} GB per day) — try again tomorrow`,
      );
    }
  }

  // То же для бота, но по Telegram-аккаунту: у бота все запросы с одного
  // адреса (lib/youtube-budget.ts youtubeDailyLimitPerTelegramUserBytes).
  // Текст отказа бот узнаёт по «Daily YouTube limit for your account» и
  // переводит (bot/src/helpers.ts friendlyError) — не менять без него.
  private async enforceYoutubeTrafficForBotUser(meta: DownloadRequestMeta) {
    const limit = youtubeDailyLimitPerTelegramUserBytes();
    if (!limit || !meta.telegramId) return;
    if (String(meta.telegramId) === process.env.ADMIN_TELEGRAM_ID) return;
    const botUser = await this.prisma.botUser.findUnique({
      where: { telegramId: BigInt(meta.telegramId) },
      select: { id: true, isUnlimited: true },
    });
    if (!botUser || botUser.isUnlimited) return;

    const result = await this.prisma.download.aggregate({
      _sum: { fileSize: true },
      where: {
        botUserId: botUser.id,
        downloader: Downloaders.YOUTUBE,
        fromCache: false,
        status: { in: [DownloadStatus.COMPLETED, DownloadStatus.EXPIRED] },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
    if (Number(result._sum.fileSize ?? 0) >= limit) {
      throw new ForbiddenException(
        `Daily YouTube limit for your account reached (${Math.round(limit / 1024 ** 3)} GB per day) — try again later`,
      );
    }
  }

  // Отказ заранее, если файл заведомо больше предела для этого клиента (см.
  // lib/file-size.ts). Без этого бот качал ролик на несколько гигабайт
  // десятки минут, чтобы в конце Telegram отказался его принять. Размер
  // примерный; неизвестен — пропускаем, решит само скачивание.
  private enforceSizeLimit(
    estimated: number | null,
    meta: DownloadRequestMeta,
    platform: string,
  ) {
    const limit = maxFileBytes(meta.source, platform);
    if (estimated !== null && estimated > limit) {
      throw new BadRequestException(
        `File too large: about ${formatGigabytes(estimated)} in this quality, the limit is ${formatGigabytes(limit)}. Choose a lower quality.`,
      );
    }
  }

  // Ключ кеша: площадка, id ролика у неё, тип и качество, контейнер. Пост из
  // нескольких файлов не кешируем — у него нет одного файла, который можно
  // отдать повторно. Уроки GetCourse не кешируем вовсе: урок видит только
  // ученик школы, и файл из кеша достался бы любому, у кого есть адрес.
  private cacheKeyFor(
    platform: string,
    info: { id?: string },
    kind: 'v' | 'a',
    quality: string,
    extension: string,
  ): string | null {
    if (!platform || !info?.id || platform === 'getcourse') return null;
    // vk2 — до 11.12.2026 вертикальные клипы сохранялись мельче, чем написано
    // на кнопке; такие файлы из кеша больше не отдаём. Пометка в начале: части
    // с конца разбирает cardFor.
    const prefix = platform === 'vk' && kind === 'v' ? 'vk2' : platform;
    return `${prefix}:${info.id}:${kind}:${quality}:${extension}`;
  }

  // Ищет, чем ответить на повтор без нового скачивания. Два вида попадания:
  //   файл ещё на диске (живёт 30-60 минут, см. CleanupService) — годится
  //     всем, и сайту, и боту;
  //   Telegram file_id от прошлой отправки ботом — годится только боту, зато
  //     живёт долго и не требует даже загрузки файла в Telegram.
  private async findCached(
    cacheKey: string,
    acceptTelegramFileId: boolean,
  ): Promise<CachedFile | null> {
    const select = {
      filename: true,
      fileSize: true,
      videoWidth: true,
      videoHeight: true,
      videoDuration: true,
      telegramFileId: true,
    };

    const recent = await this.prisma.download.findFirst({
      where: { cacheKey, status: DownloadStatus.COMPLETED },
      orderBy: { createdAt: 'desc' },
      select,
    });
    let onDisk = false;
    if (recent) {
      try {
        const filePath = this.resolveDownloadPath(recent.filename);
        if (fs.existsSync(filePath)) {
          // Продлеваем файлу жизнь: очистка удаляет по mtime, а человек,
          // получивший его из кеша, должен успеть скачать.
          const now = new Date();
          await fs.promises.utimes(filePath, now, now);
          onDisk = true;
        }
      } catch {
        onDisk = false;
      }
    }

    if (acceptTelegramFileId) {
      const sent = await this.prisma.download.findFirst({
        where: {
          cacheKey,
          telegramFileId: { not: null },
          createdAt: { gte: new Date(Date.now() - TELEGRAM_FILE_ID_TTL_MS) },
        },
        orderBy: { createdAt: 'desc' },
        select,
      });
      if (sent) {
        return {
          ...sent,
          filename: onDisk ? recent.filename : sent.filename,
          onDisk,
        };
      }
    }

    if (onDisk) {
      return { ...recent, telegramFileId: null, onDisk: true };
    }
    return null;
  }

  // Отвечает на запрос из кеша, если есть чем. Запись Download создаётся
  // всё равно — для статистики и суточного счётчика скачиваний, — но сразу
  // завершённой и с пометкой fromCache.
  private async serveFromCache(params: {
    cacheKey: string | null;
    url: string;
    req: Request;
    meta: DownloadRequestMeta;
    title?: string;
    content?: ContentMeta;
  }) {
    const { cacheKey, url, req, meta, title, content } = params;
    if (!cacheKey) return null;
    const hit = await this.findCached(cacheKey, !!meta.acceptTelegramFileId);
    if (!hit) return null;

    const createRecord = async () => {
      const botUserId = await this.resolveBotUserId(meta);
      return this.prisma.download.create({
        data: {
          originalUrl: url,
          // Только file_id, файла на диске уже нет — это ровно то, что
          // CleanupService называет EXPIRED: выдано, но с диска удалено.
          status: hit.onDisk ? DownloadStatus.COMPLETED : DownloadStatus.EXPIRED,
          downloader: this.resolveDownloader((req as any).platform),
          filename: hit.filename,
          downloadUrl: hit.onDisk ? `/downloads/${hit.filename}` : null,
          apiKeyId: (req as any).apiKey?.id,
          botUserId,
          source: meta.source ?? DownloadSource.API,
          videoTitle: title,
          ...content,
          videoDuration: hit.videoDuration,
          videoWidth: hit.videoWidth,
          videoHeight: hit.videoHeight,
          fileSize: hit.fileSize,
          cacheKey,
          telegramFileId: hit.telegramFileId,
          fromCache: true,
          clientIpHash: hashClientIp(meta.clientIp),
          lang: parseUiLang(meta.lang),
          country: parseCountry(meta.clientCountry),
        },
      });
    };
    const download = meta.telegramId
      ? await this.withWebLimitLock(meta.telegramId, createRecord)
      : await createRecord();

    console.log('served from cache', {
      cacheKey,
      onDisk: hit.onDisk,
      telegramFileId: !!hit.telegramFileId,
    });

    return {
      message: 'Download started',
      downloadId: download.id,
      fileName: hit.filename,
      itemCount: 1,
      // Номер удачного скачивания (Download.downloadNumber): запись выдачи из
      // кеша создаётся сразу удачной, и база уже его поставила.
      number: download.downloadNumber,
      ...(hit.telegramFileId ? { telegramFileId: hit.telegramFileId } : {}),
    };
  }

  // Данные карточки видео для кнопки «Поделиться» в боте: человек выбирает
  // чат, и бот отправляет туда ту же карточку по file_id (bot handlers/inline.ts).
  // Id скачивания — UUID, угадать чужой нельзя. Нет file_id — делиться нечем.
  async cardFor(downloadId: string) {
    const d = await this.prisma.download.findUnique({
      where: { id: downloadId },
      select: {
        originalUrl: true,
        videoTitle: true,
        fileSize: true,
        downloadNumber: true,
        telegramFileId: true,
        cacheKey: true,
        videoWidth: true,
        videoHeight: true,
        videoDuration: true,
      },
    });
    if (!d || d.downloadNumber === null) throw new NotFoundException('Download not found');
    // Выдача из кеша могла не записать file_id себе — берём у того же ролика.
    let fileId = d.telegramFileId;
    if (!fileId && d.cacheKey) {
      const twin = await this.prisma.download.findFirst({
        where: { cacheKey: d.cacheKey, telegramFileId: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { telegramFileId: true },
      });
      fileId = twin?.telegramFileId ?? null;
    }
    if (!fileId) throw new NotFoundException('Nothing to share');
    // cacheKey: площадка:id:тип:качество:контейнер (id может содержать «:»).
    const parts = d.cacheKey?.split(':') ?? [];
    return {
      url: d.originalUrl,
      title: d.videoTitle ?? '',
      size: d.fileSize === null ? null : Number(d.fileSize),
      number: d.downloadNumber,
      fileId,
      kind: parts.at(-3) ?? null,
      quality: parts.at(-2) ?? null,
      extension: parts.at(-1) ?? null,
      width: d.videoWidth,
      height: d.videoHeight,
      duration: d.videoDuration,
    };
  }

  // Бот сообщает file_id, который Telegram вернул на отправку файла. Пишем в
  // любую запись: кеш повторов ищет только записи с ключом кеша (findCached),
  // а без ключа file_id нужен кнопке «Поделиться» (cardFor) — делится им
  // только тот, у кого карточка с этой кнопкой.
  async setTelegramFileId(downloadId: string, fileId: string) {
    if (!/^[A-Za-z0-9_-]{10,255}$/.test(fileId)) {
      throw new BadRequestException('Invalid file_id');
    }
    const { count } = await this.prisma.download.updateMany({
      where: { id: downloadId },
      data: { telegramFileId: fileId },
    });
    return { saved: count > 0 };
  }

  // filename приходит от клиента (публичный, без API-ключа) роутом — нельзя
  // доверять ему напрямую: `../../../etc/passwd` и т.п. дают чтение произвольных
  // файлов через path.join. basename() отбрасывает любые directory-компоненты,
  // resolve()-проверка — второй рубеж на случай экзотичных обходов basename.
  private resolveDownloadPath(filename: string): string {
    const safeName = basename(filename);
    const filePath = resolve(this.downloadPath, safeName);

    if (
      filePath !== this.downloadPath &&
      !filePath.startsWith(this.downloadPath + '/')
    ) {
      throw new BadRequestException('Invalid filename');
    }

    return filePath;
  }

  async getFile(
    filename: string,
    range?: string,
  ): Promise<{ stream: fs.ReadStream; headers: any }> {
    const filePath = this.resolveDownloadPath(filename);

    if (!fs.existsSync(filePath)) {
      throw new NotFoundException('File not found');
    }

    const stat = statSync(filePath);
    const fileSize = stat.size;
    // RFC 5987: filename* даёт браузеру корректное не-ASCII имя (кириллица,
    // эмодзи в заголовках видео), filename — запасной вариант для старых клиентов.
    const contentDisposition = `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(filename)}`;

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      const chunkSize = end - start + 1;

      const stream = createReadStream(filePath, { start, end });
      const headers = {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': contentDisposition,
      };

      return { stream, headers };
    }

    const stream = createReadStream(filePath);
    const headers = {
      'Content-Length': fileSize,
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Disposition': contentDisposition,
    };

    return { stream, headers };
  }

  // Размеры и длительность видео нужны боту, чтобы передать их в sendVideo.
  // Без width/height Telegram-клиент на iOS показывает вертикальное видео
  // сплющенным в квадрат (Desktop при этом читает поток сам и рисует верно).
  //
  // Вызывается один раз — в completeDownload(), результат ложится в БД. На
  // запросе метаданных ffprobe уже не гоняется (см. getFileMetadata): это и
  // быстрее, и не даёт заблокировать event loop, если метаданные вдруг начнут
  // запрашивать часто или параллельно.
  //
  // Ошибку глотаем: она не повод проваливать саму загрузку — бот просто
  // отправит видео без размеров, как делал до появления этой правки.
  private async probeVideoDimensions(filePath: string): Promise<{
    width?: number;
    height?: number;
    duration?: number;
  }> {
    try {
      const { stdout } = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height:format=duration',
          '-of',
          'json',
          filePath,
        ],
        { encoding: 'utf-8', timeout: 10_000 },
      );
      const parsed = JSON.parse(stdout);
      const stream = parsed?.streams?.[0] ?? {};
      const duration = Number(parsed?.format?.duration);
      return {
        width: Number.isFinite(stream.width) ? stream.width : undefined,
        height: Number.isFinite(stream.height) ? stream.height : undefined,
        duration: Number.isFinite(duration) ? Math.round(duration) : undefined,
      };
    } catch {
      return {};
    }
  }

  async getFileMetadata(filename: string) {
    const filePath = this.resolveDownloadPath(filename);

    if (!fs.existsSync(filePath)) {
      throw new NotFoundException('File not found');
    }

    const stat = statSync(filePath);

    // Размеры берём из БД — их положил туда completeDownload(). Ищем по
    // downloadUrl, а не по filename: downloadUrl строится из фактического
    // имени файла на диске и верен всегда, тогда как у записей, созданных до
    // правки getFileName выше, поле filename могло разойтись с реальным
    // именем на миллисекунду.
    //
    // Записей может не быть у файлов, скачанных до этой правки, и у аудио;
    // тогда просто не отдаём эти поля — для бота они необязательны.
    const download = await this.prisma.download.findFirst({
      where: { downloadUrl: { endsWith: `/${filename}` } },
      orderBy: { createdAt: 'desc' },
      select: { videoWidth: true, videoHeight: true, videoDuration: true },
    });

    return {
      size: stat.size,
      created: stat.birthtime,
      modified: stat.mtime,
      isFile: stat.isFile(),
      isDirectory: stat.isDirectory(),
      ...(download?.videoWidth ? { width: download.videoWidth } : {}),
      ...(download?.videoHeight ? { height: download.videoHeight } : {}),
      ...(download?.videoDuration ? { duration: download.videoDuration } : {}),
    };
  }

  async createDownload(data: {
    originalUrl: string;
    downloader: Downloaders;
    filename: string;
    apiKeyId?: string;
    botUserId?: string;
    source?: DownloadSource;
    videoTitle?: string;
    videoDuration?: number;
    content?: ContentMeta;
    cacheKey?: string | null;
    clientIp?: string;
    clientCountry?: string;
    lang?: unknown;
  }) {
    return this.prisma.download.create({
      data: {
        originalUrl: data.originalUrl,
        status: DownloadStatus.PENDING,
        downloader: data.downloader,
        filename: data.filename,
        apiKeyId: data.apiKeyId,
        botUserId: data.botUserId,
        source: data.source ?? DownloadSource.API,
        videoTitle: data.videoTitle,
        ...data.content,
        videoDuration: data.videoDuration,
        cacheKey: data.cacheKey ?? null,
        clientIpHash: hashClientIp(data.clientIp),
        lang: parseUiLang(data.lang),
        country: parseCountry(data.clientCountry),
      },
    });
  }

  async updateDownloadStatus(
    id: string,
    data: {
      status: DownloadStatus;
      // Имя файла обновляется только у карусели: до скачивания настоящих имён
      // нет, номер к ним подставляет yt-dlp.
      filename?: string;
      downloadUrl?: string | null;
      fileSize?: bigint;
      errorCategory?: ErrorCategory;
      errorMessage?: string;
      videoWidth?: number;
      videoHeight?: number;
      videoDuration?: number;
    },
  ) {
    return this.prisma.download.update({
      where: { id },
      data,
    });
  }

  // Гвард ValidUrlGuard кладёт платформу строкой в нижнем регистре
  // ('youtube'|'facebook'|...), а в Prisma она хранится как enum в верхнем.
  // Раньше при несовпадении platform молча возвращал undefined — Prisma
  // трактует undefined как "поле не передано" и применяет
  // @default(YOUTUBE) из схемы, тихо искажая аналитику по платформам
  // без единой ошибки. Теперь падает явно — если это когда-нибудь
  // произойдёт (новая платформа в getPlatform() без соответствующего
  // значения в enum Downloaders), проблема будет видна сразу, а не через
  // недели в перекошенной статистике.
  // Отчёт расширения о файле, который браузер скачал сам (TikTok, Threads —
  // см. extension/page-media.js): сервер ничего не качал, запись нужна только
  // для статистики. Принимаем лишь от входа расширения — он сам ставит
  // source = EXTENSION (web/lib/api-proxy.ts). Проверки здесь, а не в DTO:
  // DTO валидируются только в режиме наблюдения.
  async reportClientDownload(
    url: string,
    platform: string,
    meta: DownloadRequestMeta & { fileSize?: unknown; title?: unknown; author?: unknown },
  ) {
    if (meta.source !== DownloadSource.EXTENSION) {
      throw new BadRequestException('Reports are accepted from the browser extension only');
    }
    if (Buffer.byteLength(url, 'utf8') > MAX_REPORT_URL_BYTES) {
      throw new BadRequestException('URL is too long');
    }
    const size = Number(meta.fileSize);
    const fileSize =
      Number.isInteger(size) && size > 0 && size <= MAX_REPORT_FILE_BYTES ? BigInt(size) : null;
    const title = typeof meta.title === 'string' ? meta.title.slice(0, 300) : null;

    const created = await this.prisma.download.create({
      data: {
        originalUrl: url,
        status: DownloadStatus.COMPLETED,
        // Файла на сервере нет. Пустое имя не совпадёт ни с одним файлом в
        // папке загрузок, и очистка (CleanupService) такую запись не тронет.
        filename: '',
        downloader: this.resolveDownloader(platform),
        source: DownloadSource.EXTENSION,
        videoTitle: title,
        // У расширения только название и ссылка — автор и хэштеги из них.
        ...contentMeta(
          { title: title ?? undefined, ...(typeof meta.author === 'string' ? { uploader: meta.author.slice(0, 100), channel: meta.author.slice(0, 100) } : {}) },
          platform,
          url,
        ),
        fileSize,
        clientIpHash: hashClientIp(meta.clientIp),
        clientSide: true,
        lang: parseUiLang(meta.lang),
        country: parseCountry(meta.clientCountry),
      },
      select: { downloadNumber: true },
    });
    // Номер — для «Скачивание №…» в окошке расширения.
    return { ok: true, number: created.downloadNumber };
  }

  // Расширение качает TikTok, Instagram, Threads, Facebook и Reddit само, мимо
  // сервера, — и перед этим спрашивает здесь, не запрещена ли тема
  // (lib/blocked-content.ts). Только название и ник со страницы: yt-dlp не
  // зовём, это дёшево. Отказ — в журнал ошибок, как у бота и сайта.
  checkClientContent(url: string, platform: string, meta: { title?: unknown; author?: unknown; clientCountry?: unknown }) {
    const title = typeof meta.title === 'string' ? meta.title.slice(0, 2000) : undefined;
    const author = typeof meta.author === 'string' ? meta.author.slice(0, 100) : undefined;
    const blocked = blockedInfo({ title, uploader: author, channel: author }, platform, url);
    if (blocked) this.logBlocked(platform, DownloadSource.EXTENSION, url, meta.clientCountry);
    return { blocked: !!blocked };
  }

  // Отказ по теме — в журнал ошибок (LinkFailure, «Запрещённая тема»). Одна
  // ссылка — не чаще раза в 10 минут: повторы окошка расширения и прямые
  // запросы не раздувают счётчик в дашборде.
  private readonly blockedLogged = new Map<string, number>();
  private logBlocked(platform: string, source: DownloadSource, url: string, country?: unknown) {
    const now = Date.now();
    if (now - (this.blockedLogged.get(url) ?? 0) < 10 * 60 * 1000) return;
    this.blockedLogged.delete(url);
    this.blockedLogged.set(url, now);
    if (this.blockedLogged.size > 5000) this.blockedLogged.delete(this.blockedLogged.keys().next().value as string);
    this.prisma.linkFailure
      .create({
        data: {
          platform,
          source,
          errorCategory: ErrorCategory.BLOCKED_CONTENT,
          message: BLOCKED_CONTENT_ERROR,
          url: url.slice(0, 2000),
          country: parseCountry(country),
        },
      })
      .catch((e) => console.error('LinkFailure (blocked content) not recorded:', e?.message ?? e));
  }

  private resolveDownloader(platform: string): Downloaders {
    const key = platform?.toUpperCase() as keyof typeof Downloaders;
    const downloader = Downloaders[key];
    if (!downloader) {
      throw new BadRequestException(`Unsupported platform: ${platform}`);
    }
    return downloader;
  }

  private async resolveBotUserId(
    meta?: DownloadRequestMeta,
  ): Promise<string | undefined> {
    if (!meta?.telegramId) return undefined;
    const botUser = await this.botUser.upsertBotUser({
      telegramId: meta.telegramId,
      username: meta.telegramUsername,
      languageCode: meta.telegramLanguageCode,
    });
    return botUser.id;
  }

  // Дневного лимита скачиваний больше нет (с 31.10.2026) — ни у кого.
  // Ответ оставлен в прежней форме для старых клиентов: бесконечный запас.
  async getQuota(telegramId: number) {
    const used = await this.botUser.countDownloadsToday(telegramId);
    return { unlimited: true, used, limit: null, remaining: null };
  }

  async getDownloadStatus(downloadId: string) {
    try {
      const download = await this.prisma.download.findUnique({
        where: { id: downloadId },
      });

      if (!download) {
        throw new BadRequestException('Download not found');
      }

      const items = await this.prisma.downloadItem.findMany({
        where: { downloadId },
        orderBy: { position: 'asc' },
      });

      return {
        status: download.status,
        downloadUrl: download.downloadUrl,
        // Порядковый номер удачного скачивания среди всех — «Скачивание
        // №8 097» в подписи бота и на сайте. null, пока не завершилось.
        number: download.downloadNumber,
        // Причина неудачи — только категория, без текста ошибки: по ней бот
        // объясняет человеку, что случилось (SERVER_BLOCKED — площадка не
        // отдала файл нашему серверу), а раньше писал общее «не получилось».
        errorCategory: download.status === DownloadStatus.FAILED ? download.errorCategory : null,
        // Ход скачивания для бота: он опрашивает статус, а не слушает поток
        // событий, как сайт. null — ещё не началось (ждёт свободного места)
        // или уже закончилось.
        progress: VideoDownload.getLiveProgress(downloadId) ?? null,
        // Пустой список — это обычное скачивание одним файлом: он уже описан
        // полями выше. Старые записи, сделанные до появления таблицы, тоже
        // попадают сюда, и потребители не должны считать их сломанными.
        items: items.map((item) => ({
          position: item.position,
          filename: item.filename,
          kind: item.kind,
          width: item.width,
          height: item.height,
          duration: item.duration,
          fileSize: item.fileSize ? Number(item.fileSize) : undefined,
          downloadUrl: `/downloads/${item.filename}`,
        })),
      };
    } catch (error) {
      console.error(error);
      throw new BadRequestException('Failed to get download status');
    }
  }

  async subscribeToProgress(downloadId: string, res: Response) {
    // Check download status first
    const download = await this.prisma.download.findUnique({
      where: { id: downloadId },
    });

    if (!download) {
      res.write(
        `data: ${JSON.stringify({ type: 'error', message: 'Download not found' })}\n\n`,
      );
      res.end();
      return;
    }

    // If download is already completed or failed, send the final status and end connection
    if (
      download.status === DownloadStatus.COMPLETED ||
      download.status === DownloadStatus.FAILED
    ) {
      const data = {
        type:
          download.status === DownloadStatus.COMPLETED ? 'complete' : 'error',
        // Имя файла в поле data — ровно как в событии complete живого
        // скачивания (VideoDownload): сайт читает именно его. Раньше здесь
        // было только downloadUrl, и сайт, подписавшийся уже после
        // завершения, получал «ссылка не получена». Пока скачивание длилось
        // дольше подписки, это не проявлялось; выдача из кеша завершается
        // мгновенно и попадает сюда всегда.
        ...(download.status === DownloadStatus.COMPLETED
          ? { data: download.filename, downloadUrl: download.downloadUrl }
          : { message: 'Download failed' }),
      };
      res.write(`data: ${JSON.stringify(data)}\n\n`);
      res.end();
      return;
    }

    // For in-progress downloads, set up SSE connection
    VideoDownload.subscribeToProgress(downloadId, res);
  }

  createProgressSubject(
    downloadId: string,
    extension: string,
    filename: string,
  ) {
    return VideoDownload.createProgressSubject(downloadId, extension, filename);
  }

  ensureDownloadDirectory() {
    if (!fs.existsSync(this.downloadPath)) {
      fs.mkdirSync(this.downloadPath, { recursive: true });
    }
    return this.downloadPath;
  }

  // Общий обработчик отказа: раньше был продублирован (с мелкими различиями
  // в тексте лога) в 5+ местах внутри downloadVideo()/downloadAudio() — в
  // каждом RxJS error-хендлере, в catch вокруг convertVideo(), и в catch
  // после финального fs.unlinkSync/statSync (см. критический фикс 2026-07-23:
  // именно рассинхрон одной из этих копий с try/catch и был причиной
  // необработанного reject, ронявшего весь процесс). Один источник истины —
  // один способ сломать все места сразу заметно, а не тихо в одном из пяти.
  private async markDownloadFailed(
    downloadId: string,
    error: unknown,
    progressSubject: Subject<ProgressType | Error>,
  ) {
    console.error('Download failed:', error);
    const message = (error as any)?.message ?? String(error);
    await this.updateDownloadStatus(downloadId, {
      status: DownloadStatus.FAILED,
      downloadUrl: null,
      errorCategory: categorizeError(message),
      errorMessage: errorText(message),
    }).catch((e) => console.error('Failed to mark download as FAILED:', e));
    progressSubject.error(error);
  }

  // Общий "успешный финал" — статус COMPLETED + размер файла + завершение
  // SSE-подписки. Бросает при ошибке (например ENOENT, если CleanupService
  // успел удалить файл) — вызывающий код обязан обернуть в try/catch и
  // передать ошибку в markDownloadFailed, сам этот метод такую логику не
  // содержит, чтобы вызывающий мог сначала сделать что-то ещё (например,
  // удалить промежуточный файл конвертации) в рамках того же try.
  // Шаблон имени для карусели: yt-dlp подставит порядковый номер вместо
  // %(playlist_index)02d и запишет столько файлов, сколько элементов в посте.
  // Без номера все элементы легли бы в ОДНО имя и затёрли друг друга —
  // пользователь получил бы последний ролик вместо всех.
  private playlistTemplate(fileName: string): string {
    const dot = fileName.lastIndexOf('.');
    const base = dot > 0 ? fileName.slice(0, dot) : fileName;
    const ext = dot > 0 ? fileName.slice(dot) : '.mp4';
    return `${base}-%(playlist_index)02d${ext}`;
  }

  // Файлы, которые реально появились на диске. Имя базы содержит метку
  // времени (см. getFileName), поэтому префикс уникален и чужие файлы под
  // выборку не попадут.
  private collectPlaylistFiles(
    downloadDir: string,
    fileName: string,
  ): { name: string; position: number; ext: string }[] {
    const dot = fileName.lastIndexOf('.');
    const base = dot > 0 ? fileName.slice(0, dot) : fileName;
    // Расширение не фиксируем: в одном посте рядом лежат и видео (.mp4), и
    // фотографии (.jpg). Маска строгая — «база-НОМЕР.расширение» и ничего
    // больше: простого startsWith(base + '-') мало, под него попадают
    // промежуточные файлы слияния вида «база-01.f137.mp4», которые yt-dlp
    // иногда оставляет, если элемент не докачался (в них после номера ещё
    // одна точка, поэтому под шаблон они не подходят).
    const pattern = new RegExp(
      `^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)\\.([A-Za-z0-9]+)$`,
    );
    return fs
      .readdirSync(downloadDir)
      .map((name) => ({ name, match: pattern.exec(name) }))
      .filter((entry) => entry.match)
      // Номер берём из имени, а не из порядка в массиве: если какой-то элемент
      // поста не скачался (--ignore-errors), на диске окажутся, например, 01 и
      // 03 — и позиции должны остаться теми же, что у площадки.
      .map((entry) => ({
        name: entry.name,
        position: Number(entry.match![1]),
        ext: entry.match![2].toLowerCase(),
      }))
      .sort((a, b) => a.position - b.position);
  }

  /**
   * Скачивание фотографий поста.
   *
   * Их не умеет yt-dlp: для него это элементы без единого формата, он на них
   * ругается и идёт дальше. Поэтому берём ссылку на полноразмерный снимок и
   * сохраняем сами, под тем же номером, что и место в посте — тогда порядок
   * файлов совпадает с тем, что человек видит на площадке.
   *
   * Сбой одного снимка не отменяет остальной пост: пять фотографий из шести
   * лучше, чем ошибка на весь пост.
   */
  private async downloadPhotos(
    targets: { position: number; url: string }[],
    downloadDir: string,
    fileName: string,
    platform?: string,
  ): Promise<number> {
    const dot = fileName.lastIndexOf('.');
    const base = dot > 0 ? fileName.slice(0, dot) : fileName;
    let saved = 0;

    for (const target of targets) {
      const name = `${base}-${String(target.position).padStart(2, '0')}`;
      try {
        if (platform === 'reddit') {
          const photo = await fetchRedditPhoto(target.url, this.ytdlp.redditMediaProxies());
          await this.savePhoto(photo.bytes, photo.contentType, downloadDir, name);
          saved += 1;
          continue;
        }
        // Разовый обрыв связи не должен стоить снимка — пробуем ещё раз.
        const response = await fetch(target.url).catch(() => fetch(target.url));
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        await this.savePhoto(
          bytes,
          response.headers.get('content-type'),
          downloadDir,
          name,
        );
        saved += 1;
      } catch (error) {
        console.error(`Не удалось скачать фото ${target.position}:`, error);
      }
    }

    return saved;
  }

  /**
   * Слайдшоу из скачанных фото поста (lib/slideshow.ts): видео кладётся
   * первым элементом поста (номер 00), фото — следом, если их оставляем.
   * Снимки, которые ffmpeg не прочитает (не JPEG после неудачной
   * перекодировки), в видео не берём.
   *
   * Есть у поста звук — видео идёт со звуком: сначала немой круг снимков,
   * потом к нему дорожка (addAudioArgs). Звук не скачался или не лёг — отдаём
   * немое слайдшоу, а не ошибку: снимки-то есть.
   */
  private async buildSlideshow(
    downloadDir: string,
    fileName: string,
    { keepPhotos, audio }: { keepPhotos: boolean; audio?: PostAudio | null },
  ) {
    const photos = this.collectPlaylistFiles(downloadDir, fileName).filter((f) => isPhotoExtension(f.ext));
    const usable = photos.filter((f) => ['jpg', 'jpeg', 'png', 'webp'].includes(f.ext));
    if (!usable.length) throw new Error('Не из чего собрать слайдшоу');
    const dot = fileName.lastIndexOf('.');
    const base = dot > 0 ? fileName.slice(0, dot) : fileName;
    const output = join(downloadDir, `${base}-00.mp4`);
    // Временные файлы — без номера: collectPlaylistFiles берёт только
    // «<имя>-NN.<расш.>», и в пост они не попадут, даже если не удалятся.
    const silent = join(downloadDir, `${base}-silent.mp4`);
    const sound = join(downloadDir, `${base}-sound.mp3`);
    // Звук качаем, пока кодируется видео: шаги друг от друга не зависят.
    // Ошибку ловим сразу — иначе, пока ffmpeg работает, отказ стал бы
    // «необработанным»; разбираем её ниже, после видео.
    const soundReady = audio
      ? this.fetchPostAudio(audio, sound).then(
          () => null,
          (error: unknown) => error,
        )
      : null;
    try {
      await execFileAsync(
        'ffmpeg',
        slideshowArgs(
          usable.map((f) => join(downloadDir, f.name)),
          audio ? silent : output,
        ),
        // Минута на десяток снимков с запасом; длиннее — что-то не так.
        { timeout: 180_000 },
      );
      if (audio) {
        try {
          const soundError = await soundReady;
          if (soundError) throw soundError;
          // Длина — по самому файлу: площадка её сообщает не всегда, а файл
          // не врёт. Не прочитали — то, что сказала площадка.
          const seconds = (await this.probeVideoDimensions(sound)).duration ?? audio.duration;
          await execFileAsync(
            'ffmpeg',
            addAudioArgs(silent, sound, audioSlideshowSeconds(usable.length, seconds), output),
            // Видео не перекодируется, звук — да: полчаса AAC — секунды.
            { timeout: 180_000 },
          );
        } catch (error) {
          console.error('Слайдшоу без звука: дорожку добавить не удалось:', error);
          await fs.promises.rename(silent, output);
        }
      }
    } catch (error) {
      await fs.promises.unlink(output).catch(() => {});
      throw error;
    } finally {
      // Видео упало раньше, чем дождались звука, — ждём, чтобы удалить и его.
      await soundReady;
      await fs.promises.unlink(silent).catch(() => {});
      await fs.promises.unlink(sound).catch(() => {});
    }
    if (!keepPhotos) {
      await Promise.all(photos.map((f) => fs.promises.unlink(join(downloadDir, f.name)).catch(() => {})));
    }
  }

  // Звук фото-поста (lib/slideshow.ts postAudio) — готовый mp3 на CDN
  // площадки: забираем как есть, без yt-dlp. Потолок размера — с запасом на
  // полчаса в 320 кбит/с: больше — значит, ссылка ведёт не туда. Пишем на
  // диск по кускам и считаем байты по пути: целиком в память не берём.
  private async fetchPostAudio(audio: PostAudio, path: string): Promise<void> {
    const limit = 80 * 1024 * 1024;
    const response = await fetch(audio.url, {
      headers: { 'User-Agent': TIKTOK_USER_AGENT, Referer: 'https://www.tiktok.com/' },
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok || !response.body) throw new Error(`Post audio: HTTP ${response.status}`);
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body.cancel().catch(() => {});
      throw new Error('Post audio: too large');
    }
    const file = await fs.promises.open(path, 'w');
    let size = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) {
          await reader.cancel().catch(() => {});
          throw new Error('Post audio: too large');
        }
        await file.write(value);
      }
      if (!size) throw new Error('Post audio: empty');
    } catch (error) {
      await file.close();
      await fs.promises.unlink(path).catch(() => {});
      throw error;
    }
    await file.close();
  }

  /**
   * Сохранение снимка настоящим JPEG.
   *
   * CDN Meta отдаёт часть снимков в WebP, не спрашивая Accept, — а имя мы
   * давали .jpg всегда. Получался файл, внутри которого лежит не то, что
   * обещано расширением: такой «джипег» отказываются открывать и просмотрщик
   * Windows, и графические редакторы (поймано 12.08.2026 на смешанной карусели
   * Threads — ffprobe показал webp в файле с расширением .jpg). Смотрим на сами
   * байты, а не на имя в ссылке, и при необходимости перекодируем.
   *
   * Не вышло перекодировать — сохраняем как есть, но под честным расширением:
   * целый файл с непривычным именем лучше битого с привычным.
   */
  private async savePhoto(
    bytes: Buffer,
    contentType: string | null,
    downloadDir: string,
    baseName: string,
  ): Promise<void> {
    const jpegPath = join(downloadDir, `${baseName}.jpg`);

    // Сигнатура JPEG (SOI). Content-Type тут не помощник: CDN проставляет его
    // не всегда, а ошибиться нельзя — от вида файла зависит и то, как его
    // отправит бот.
    if (bytes.length > 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      await fs.promises.writeFile(jpegPath, bytes);
      return;
    }

    // Промежуточный файл нарочно с двумя точками в хвосте: под маску
    // «база-НОМЕР.расширение» он не подходит и в состав поста не попадёт,
    // даже если удалить его не удастся.
    const sourcePath = join(downloadDir, `${baseName}.source.tmp`);
    await fs.promises.writeFile(sourcePath, bytes);
    try {
      await execFileAsync(
        'ffmpeg',
        ['-v', 'error', '-y', '-i', sourcePath, '-frames:v', '1', '-q:v', '2', jpegPath],
        { timeout: 30_000 },
      );
    } catch (error) {
      console.error(`Не удалось перекодировать снимок ${baseName}:`, error);
      // Оборвавшийся ffmpeg оставляет обрубок, и он попал бы в состав поста
      // как полноценная фотография — убираем.
      await fs.promises.unlink(jpegPath).catch(() => {});
      await fs.promises.writeFile(
        join(downloadDir, `${baseName}.${photoExtension(bytes, contentType)}`),
        bytes,
      );
    } finally {
      await fs.promises.unlink(sourcePath).catch(() => {});
    }
  }

  // Завершение скачивания карусели. Первый файл дублируется в поля самого
  // Download — на них рассчитан весь прежний код, который про несколько
  // файлов не знает.
  private async completePlaylistDownload(
    downloadId: string,
    downloadDir: string,
    fileName: string,
    progressSubject: Subject<ProgressType | Error>,
    kind: 'VIDEO' | 'AUDIO' = 'VIDEO',
  ) {
    const files = this.collectPlaylistFiles(downloadDir, fileName);
    if (!files.length) {
      throw new Error('Ни один файл поста не скачался');
    }

    const items = [];
    for (const file of files) {
      const filePath = join(downloadDir, file.name);
      const dims = await this.probeVideoDimensions(filePath);
      items.push({
        position: file.position,
        filename: file.name,
        // Фотография узнаётся по расширению: видео пишет yt-dlp, снимки
        // кладём мы сами — в норме .jpg, а если перекодировать не вышло, то
        // в исходном виде (см. savePhoto).
        kind: isPhotoExtension(file.ext) ? ('PHOTO' as const) : kind,
        width: dims.width ?? null,
        height: dims.height ?? null,
        duration: dims.duration ?? null,
        fileSize: BigInt(statSync(filePath).size),
      });
    }

    await this.prisma.downloadItem.createMany({
      data: items.map((item) => ({ ...item, downloadId })),
    });

    const first = items[0];
    // Событию complete нужно настоящее имя, а не шаблон (см. setFilename).
    VideoDownload.setFilename(downloadId, first.filename);
    await this.updateDownloadStatus(downloadId, {
      status: DownloadStatus.COMPLETED,
      filename: first.filename,
      downloadUrl: `/downloads/${first.filename}`,
      fileSize: first.fileSize,
      ...(first.width ? { videoWidth: first.width } : {}),
      ...(first.height ? { videoHeight: first.height } : {}),
      ...(first.duration ? { videoDuration: first.duration } : {}),
    });
    progressSubject.complete();
  }

  private async completeDownload(
    downloadId: string,
    downloadUrl: string,
    filePath: string,
    progressSubject: Subject<ProgressType | Error>,
  ) {
    // Размеры снимаем здесь, один раз на загрузку — дальше их отдаёт
    // getFileMetadata() из БД. У аудио видеопотока нет, ffprobe вернёт пусто.
    const dims = await this.probeVideoDimensions(filePath);

    await this.updateDownloadStatus(downloadId, {
      status: DownloadStatus.COMPLETED,
      downloadUrl,
      fileSize: BigInt(statSync(filePath).size),
      ...(dims.width ? { videoWidth: dims.width } : {}),
      ...(dims.height ? { videoHeight: dims.height } : {}),
      ...(dims.duration ? { videoDuration: dims.duration } : {}),
    });
    progressSubject.complete();
  }

  // Общая подписка на прогресс скачивания (первый этап — до конвертации,
  // если она вообще нужна) — этот кусок был у downloadVideo() и
  // downloadAudio() идентичным, различался только тем, что происходит на
  // complete. onComplete решает, что делать дальше (конвертировать или сразу
  // финализировать), сам метод отвечает только за next/error.
  private subscribeToDownloadProgress(
    progress$: Observable<ProgressType | Error>,
    downloadId: string,
    progressSubject: Subject<ProgressType | Error>,
    onComplete: () => void | Promise<void>,
  ) {
    progress$.subscribe({
      next: async (progress) => {
        if (progress instanceof Error) {
          await this.markDownloadFailed(downloadId, progress, progressSubject);
        } else {
          progressSubject.next(progress);
        }
      },
      error: async (err) => {
        await this.markDownloadFailed(downloadId, err, progressSubject);
      },
      complete: () => {
        void onComplete();
      },
    });
  }

  // Конвертация после основного скачивания — раньше жила третьим уровнем
  // вложенности прямо внутри downloadVideo(). Отдельный приватный метод, как
  // и предполагалось в плане рефакторинга (downloadVideo() ~200 строк с 3
  // уровнями вложенных callback-подписок).
  private async handleConversion(
    downloadId: string,
    downloadDir: string,
    tempFileName: string,
    finalFileName: string,
    extension: 'mp4' | 'mkv' | 'webm' | 'flv' | 'ogg',
    progressSubject: Subject<ProgressType | Error>,
  ) {
    console.log('Converting video to', extension);
    const inputPath = join(downloadDir, tempFileName);
    const outputPath = join(downloadDir, finalFileName);

    await this.updateDownloadStatus(downloadId, {
      status: DownloadStatus.CONVERTING,
    });

    try {
      const convertProgress$ = await this.ytdlp.convertVideo(inputPath, extension, outputPath);

      convertProgress$.subscribe({
        next: (progress) => {
          if (!(progress instanceof Error)) {
            console.log('Conversion progress:', progress.percentage_str);
            progressSubject.next({ ...progress, status: 'converting' } as ProgressType);
          }
        },
        error: async (err) => {
          await this.markDownloadFailed(downloadId, err, progressSubject);
        },
        complete: async () => {
          console.log('Conversion complete');
          try {
            // Реальный триггер: CleanupService мог удалить inputPath как
            // "старый файл" по mtime, пока конвертация ещё шла — fs.unlinkSync
            // бросает ENOENT (см. критический фикс 2026-07-23).
            fs.unlinkSync(inputPath);
            await this.completeDownload(
              downloadId,
              `/downloads/${finalFileName}`,
              outputPath,
              progressSubject,
            );
          } catch (error) {
            await this.markDownloadFailed(downloadId, error, progressSubject);
          }
        },
      });
    } catch (error) {
      await this.markDownloadFailed(downloadId, error, progressSubject);
    }
  }

  // Субтитры YouTube отдельным файлом .srt — что предлагать, решает
  // lib/subtitles.ts. Файл кладём туда же, где видео: отдаёт его обычный
  // GET /download/:filename, убирает тот же уборщик через полчаса.
  //
  // Без записи Download и без суточного лимита: это несколько килобайт текста,
  // а не скачивание ролика. Вход на сайте при этом обязателен, как у видео, —
  // иначе ручка стала бы анонимным входом в yt-dlp с нашими куками YouTube.
  async downloadSubtitles(
    url: string,
    lang: string,
    title: string | undefined,
    meta: DownloadRequestMeta = {},
  ): Promise<{ fileName: string }> {
    if (getPlatform(url) !== 'youtube') {
      throw new BadRequestException('Subtitles are available for YouTube only');
    }
    // «all» проходит форму, но скачал бы все дорожки разом.
    if (!SUBTITLE_LANG_RE.test(lang) || lang.toLowerCase() === 'all') {
      throw new BadRequestException('Invalid subtitle language');
    }
    // Темы, которые не скачиваем (lib/blocked-content.ts): метаданных тут нет,
    // проверяем по названию, которое прислали сайт и бот.
    if (title && blockedReason({ title })) {
      this.logBlocked('youtube', meta.source ?? DownloadSource.API, url, meta.clientCountry);
      throw new BadRequestException(BLOCKED_CONTENT_ERROR);
    }
    const dir = this.ensureDownloadDirectory();
    // getFileName оставляет в названии только латиницу и цифры; у русского
    // ролика от него остались бы одни подчёркивания.
    const nameSource = title && /[A-Za-z0-9]/.test(title) ? title : 'subtitles';
    const fileName = getFileName(nameSource, lang, 'srt');
    const base = fileName.slice(0, -'.srt'.length);

    try {
      await this.ytdlp.ytdlp([
        '--skip-download',
        '--no-playlist',
        // Ключ выбираем по коду, а не по флагу от клиента: --write-subs берёт
        // только авторские, и машинный перевод им не запросить вовсе.
        isAutoTrack(lang) ? '--write-auto-subs' : '--write-subs',
        '--sub-langs',
        lang,
        '--sub-format',
        'srt/best',
        '--convert-subs',
        'srt',
        '-o',
        join(dir, `${base}.%(ext)s`),
        url,
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Subtitles ${lang} for ${url} failed:`, message);
      if (/HTTP Error 429/i.test(message)) {
        throw new BadRequestException('YouTube is refusing subtitle requests right now — try again in a few minutes');
      }
      throw new BadRequestException('Subtitles could not be downloaded');
    }

    // yt-dlp сам дописывает код языка: <base>.<lang>.srt. Файла нет — значит
    // такой дорожки у ролика нет, а yt-dlp на это не ругается, только молчит.
    const written = join(dir, `${base}.${lang}.srt`);
    if (!fs.existsSync(written)) {
      throw new BadRequestException('No subtitles in this language');
    }
    await fs.promises.rename(written, join(dir, fileName));
    return { fileName };
  }

  async downloadVideo(
    url: string,
    quality: DownloadQualityOptions['mergevideo'],
    extension?: DownloadFormatOptions['mergevideo'],
    req: Request = null,
    meta: DownloadRequestMeta = {},
  ) {
    try {
      // Check duration limit before proceeding
      const { info, userCookies } = await this.infoForDownload(url, req, meta);
      const platform: string = (req as any).platform;

      // Потолок качества YouTube (см. lib/youtube-budget.ts). Режем здесь, а
      // не полагаемся на список из /info: запрос мог прийти в обход него.
      if (platform === 'youtube') {
        quality = capYoutubeQuality(quality, info.duration);
      }

      // Пост из нескольких файлов (карусель) идёт отдельной веткой: имя
      // получает шаблон с номером, конвертация не делается.
      const photos = photoTargets(info);
      const hasVideo = hasVideoEntries(info);
      // Нумерованное имя нужно и одиночному фото: снимки мы сохраняем сами,
      // и делать для них отдельную схему именования — только плодить ветки.
      const multi = isPlaylist(info) || photos.length > 0;

      if (!multi && hasVideo) {
        this.enforceSizeLimit(
          estimateVideoSize(info, quality, platform),
          meta,
          platform,
        );
      } else if (platform === 'vk' && hasVideo) {
        // В посте ВК бывают и фильмы — предел держим по каждому файлу.
        for (const entry of playlistEntries(info).filter((e) => entryKind(e) === 'video')) {
          this.enforceSizeLimit(estimateVideoSize(entry, quality, platform), meta, platform);
        }
      }

      // Скачанное по чужому входу в общий кеш не кладём и из него не берём:
      // иначе закрытый пост достался бы любому, у кого есть ссылка.
      const cacheKey =
        userCookies || multi || !hasVideo
          ? null
          : this.cacheKeyFor(platform, info, 'v', quality, extension || 'mp4');
      const content = contentMeta(info as YtdlpVideoInfo & Record<string, unknown>, platform, url);
      const cached = await this.serveFromCache({
        cacheKey,
        url,
        req,
        meta,
        title: info.title,
        content,
      });
      if (cached) return cached;

      const downloadDir = this.ensureDownloadDirectory();

      // Скачиваем всегда в mp4, а другой контейнер, если он запрошен, получается
      // отдельным проходом ffmpeg уже из готового файла (см. ветку convert ниже).
      //
      // Раньше здесь стояло ветвление, которое во всех достижимых случаях всё
      // равно давало mp4 — кроме одного: запрос без extension (поле в DTO
      // необязательное, бот и сайт его шлют всегда) оставлял значение пустым, имя
      // файла собиралось с хвостом «.undefined», и скачивание падало на проверке
      // имени. Ветвление убрано целиком: оно только маскировало эту дыру.
      //
      // Карусель — тем более mp4: конвертировать каждый файл поста отдельным
      // проходом значит удвоить время ради выбора контейнера, которого для поста
      // из нескольких роликов на сайте всё равно не предлагают.
      const initialExtension = 'mp4';
      // Файлы отдаются по публичной ссылке /download/<имя>. Имя из названия и
      // времени угадать можно («Story by <ник>» + миллисекунды), поэтому
      // скачанное по чужому входу получает случайное имя.
      const nameTitle = userCookies ? randomUUID() : info.title;
      const baseFileName = getFileName(nameTitle, quality, initialExtension);
      const tempFileName = multi
        ? this.playlistTemplate(baseFileName)
        : baseFileName;
      // Когда конвертация не нужна (запрошен mp4, он же и скачивается),
      // временный файл И ЕСТЬ финальный — второе имя генерировать нельзя.
      // getFileName() берёт текущее время в миллисекундах, и два вызова
      // подряд иногда попадают в разные миллисекунды: в БД уезжало имя
      // ...779.mp4, а на диске лежало ...778.mp4. Файл по такому имени не
      // находился никогда — запись Download.filename была фантомной.
      const finalFileName =
        !multi && extension && extension !== 'mp4'
          ? getFileName(nameTitle, quality, extension)
          : baseFileName;

      // Проверка дневного лимита и создание записи Download должны быть
      // атомарны относительно ДРУГИХ запросов того же telegramId — иначе
      // несколько параллельных вкладок читают один и тот же freeUsed (ни
      // одна запись ещё не создана) и все проходят проверку разом (TOCTOU).
      const createDownloadRecord = async () => {
        await this.enforceYoutubeTraffic(meta, platform);
        const botUserId = await this.resolveBotUserId(meta);
        return this.createDownload({
          originalUrl: url,
          downloader: this.resolveDownloader(platform),
          filename: finalFileName,
          apiKeyId: (req as any).apiKey?.id,
          botUserId,
          source: meta.source,
          videoTitle: info.title,
          videoDuration: info.duration,
          content,
          cacheKey,
          clientIp: meta.clientIp,
          clientCountry: meta.clientCountry,
          lang: meta.lang,
        });
      };
      const download = meta.telegramId
        ? await this.withWebLimitLock(meta.telegramId, createDownloadRecord)
        : await createDownloadRecord();

      // Create progress subject
      const progressSubject = this.createProgressSubject(
        download.id,
        multi ? 'mp4' : extension || 'mp4',
        // Не tempFileName: у карусели это шаблон с %(playlist_index)02d, и в
        // событиях прогресса он выглядел бы как мусор.
        !multi && extension && extension !== 'mp4' ? finalFileName : baseFileName,
      );

      console.log('start download', {
        quality,
        extension: initialExtension,
        fileName: tempFileName,
      });

      // Update status to DOWNLOADING
      await this.updateDownloadStatus(download.id, {
        status: DownloadStatus.DOWNLOADING,
      });

      // Пост без единого видео (только фотографии) через yt-dlp не проходит
      // вовсе: там нет ни одного формата, и он честно скажет «нет видео».
      // Снимки забираем сами и сразу завершаем скачивание.
      if (!hasVideo) {
        void (async () => {
          try {
            const saved = await this.downloadPhotos(photos, downloadDir, baseFileName, platform);
            if (!saved) {
              throw new Error('Ни одну фотографию поста скачать не удалось');
            }
            if (isSlideshowQuality(quality)) {
              await this.buildSlideshow(downloadDir, baseFileName, {
                keepPhotos: (quality as string) === GALLERY,
                audio: postAudio(info),
              });
            }
            await this.completePlaylistDownload(
              download.id,
              downloadDir,
              baseFileName,
              progressSubject,
            );
          } catch (error) {
            await this.markDownloadFailed(download.id, error, progressSubject);
          }
        })();

        return {
          message: 'Download started',
          // Скачано от подключённого входа (см. infoForDownload): бот такое не
          // публикует в канале — это может быть чужое закрытое.
          ...(userCookies ? { viaUserCookies: true } : {}),
          downloadId: download.id,
          fileName: baseFileName,
          // Слайдшоу — одно видео; «галерея» — видео и все фото.
          itemCount:
            (quality as string) === SLIDESHOW
              ? 1
              : playlistEntries(info).length + ((quality as string) === GALLERY ? 1 : 0),
        };
      }

      // Start video download
      this.ytdlp
        .download(
          ytdlpUrl(url, info),
          (req as any).platform,
          {
            filter: 'mergevideo',
            quality: quality,
            format: initialExtension as VideoFormat,
            playlist: multi,
            output: {
              outDir: downloadDir,
              fileName: tempFileName,
            },
          } as any,
          // Метаданные уже есть — yt-dlp не будет открывать ролик заново.
          {
            infoJson: JSON.stringify(info),
            cookiesContent: userCookies,
            ...ownInfoJson(info),
          },
        )
        .then((progress$) => {
          this.subscribeToDownloadProgress(progress$, download.id, progressSubject, async () => {
            console.log('Download complete');
            if (multi) {
              try {
                // Фотографии добираем после видео — они лежат в том же посте
                // и должны попасть в ту же выдачу, с теми же номерами.
                if (photos.length) {
                  await this.downloadPhotos(photos, downloadDir, baseFileName, platform);
                }
                await this.completePlaylistDownload(
                  download.id,
                  downloadDir,
                  baseFileName,
                  progressSubject,
                );
              } catch (error) {
                await this.markDownloadFailed(download.id, error, progressSubject);
              }
            } else if (extension && extension !== 'mp4') {
              await this.handleConversion(
                download.id,
                downloadDir,
                tempFileName,
                finalFileName,
                extension,
                progressSubject,
              );
            } else {
              try {
                await this.completeDownload(
                  download.id,
                  `/downloads/${tempFileName}`,
                  join(downloadDir, tempFileName),
                  progressSubject,
                );
              } catch (error) {
                await this.markDownloadFailed(download.id, error, progressSubject);
              }
            }
          });
        })
        .catch((error) => this.markDownloadFailed(download.id, error, progressSubject));

      return {
        message: 'Download started',
        // Скачано от подключённого входа (см. infoForDownload): бот такое не
        // публикует в канале — это может быть чужое закрытое.
        ...(userCookies ? { viaUserCookies: true } : {}),
        downloadId: download.id,
        // У карусели настоящие имена файлов известны только после скачивания
        // (номер подставляет yt-dlp) — потребитель берёт их из items в
        // /download/:id/status. Здесь отдаём базовое имя и число элементов.
        fileName:
          !multi && extension && extension !== 'mp4' ? finalFileName : baseFileName,
        itemCount: playlistEntries(info).length,
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException
      ) {
        throw error;
      }
      throw new BadRequestException(
        error.message || 'Failed to start download',
      );
    }
  }

  async downloadAudio(
    url: string,
    quality: DownloadQualityOptions['audioonly'],
    extension?: DownloadFormatOptions['audioonly'],
    req: Request = null,
    meta: DownloadRequestMeta = {},
  ) {
    try {
      // Check duration limit before proceeding
      const { info, userCookies } = await this.infoForDownload(url, req, meta);

      const downloadDir = this.ensureDownloadDirectory();
      // Фото-пост со своим звуком (TikTok): yt-dlp его не умеет, дорожку
      // забираем сами (fetchPostAudio) — одним файлом.
      const postSound = hasVideoEntries(info) ? null : postAudio(info);
      // Пост из нескольких файлов и в аудио остаётся несколькими файлами.
      // Без шаблона с номером yt-dlp писал бы все дорожки в ОДНО имя, и от
      // карусели оставалась бы последняя — молча, без всякой ошибки.
      const multi = isPlaylist(info) && !postSound;
      // Значение по умолчанию обязательно: поле extension необязательное, и без
      // него имя файла собиралось с пустым хвостом («...123.»), а проверка
      // имени такое отвергает — запрос падал с «File name not valid» вместо
      // скачивания. У видео эту же дыру закрыли раньше жёстким 'mp4' (см.
      // downloadVideo), аудио-путь остался с ней; поймано ревью 19.08.2026.
      // 'mp3' — ровно то, во что yt-dlp конвертирует по умолчанию
      // (parseDownloadOptions: format ? format : 'mp3'), так что имя и файл
      // совпадают.
      const audioExtension = extension || 'mp3';
      const platform: string = (req as any).platform;

      if (!multi) {
        this.enforceSizeLimit(estimateAudioSize(info, quality), meta, platform);
      }

      // Повтор той же дорожки — из кеша, см. downloadVideo().
      const cacheKey = userCookies || multi
        ? null
        : this.cacheKeyFor(platform, info, 'a', quality, audioExtension);
      const content = contentMeta(info as YtdlpVideoInfo & Record<string, unknown>, platform, url);
      const cached = await this.serveFromCache({
        cacheKey,
        url,
        req,
        meta,
        title: info.title,
        content,
      });
      if (cached) return cached;

      // Случайное имя — как в downloadVideo.
      // yt-dlp получает имя с запрошенным форматом (.aac, .vorbis) и сам
      // меняет его на настоящее (.m4a, .ogg); с настоящим он дописал бы
      // расширение второй раз («.m4a.m4a»). baseFileName — файл на диске.
      const ytdlpFileName = getFileName(userCookies ? randomUUID() : info.title, quality, audioExtension);
      const realExt = AUDIO_FILE_EXT[audioExtension];
      const baseFileName = realExt ? ytdlpFileName.replace(/\.[^.]+$/, `.${realExt}`) : ytdlpFileName;
      const fileName = multi
        ? this.playlistTemplate(ytdlpFileName)
        : ytdlpFileName;

      // См. downloadVideo() — та же TOCTOU-защита дневного лимита.
      const createDownloadRecord = async () => {
        await this.enforceYoutubeTraffic(meta, platform);
        const botUserId = await this.resolveBotUserId(meta);
        return this.createDownload({
          originalUrl: url,
          downloader: this.resolveDownloader(platform),
          filename: baseFileName,
          apiKeyId: (req as any).apiKey?.id,
          botUserId,
          source: meta.source,
          videoTitle: info.title,
          videoDuration: info.duration,
          content,
          cacheKey,
          clientIp: meta.clientIp,
          clientCountry: meta.clientCountry,
          lang: meta.lang,
        });
      };
      const download = meta.telegramId
        ? await this.withWebLimitLock(meta.telegramId, createDownloadRecord)
        : await createDownloadRecord();

      // Create progress subject
      const progressSubject = this.createProgressSubject(
        download.id,
        audioExtension,
        // Не fileName: у карусели это шаблон с %(playlist_index)02d.
        // Настоящее имя первого файла подставит completePlaylistDownload.
        baseFileName,
      );

      console.log('start download', {
        quality,
        extension: audioExtension,
        fileName,
      });

      // Update status to DOWNLOADING
      await this.updateDownloadStatus(download.id, {
        status: DownloadStatus.DOWNLOADING,
      });

      if (postSound) {
        void (async () => {
          const target = join(downloadDir, baseFileName);
          try {
            if (audioExtension === 'mp3') {
              await this.fetchPostAudio(postSound, target);
            } else {
              const source = join(downloadDir, `${baseFileName}.source.mp3`);
              try {
                await this.fetchPostAudio(postSound, source);
                await execFileAsync('ffmpeg', convertAudioArgs(source, audioExtension, target), { timeout: 180_000 });
              } finally {
                await fs.promises.unlink(source).catch(() => {});
              }
            }
            await this.completeDownload(download.id, `/downloads/${baseFileName}`, target, progressSubject);
          } catch (error) {
            await fs.promises.unlink(target).catch(() => {});
            await this.markDownloadFailed(download.id, error, progressSubject);
          }
        })();
        return {
          message: 'Download started',
          ...(userCookies ? { viaUserCookies: true } : {}),
          downloadId: download.id,
          fileName: baseFileName,
          itemCount: 1,
        };
      }

      // Audio download
      const progress$ = await this.ytdlp.download(ytdlpUrl(url, info), (req as any).platform, {
        filter: 'audioonly',
        quality: quality,
        // Тот же audioExtension, что и в имени файла: иначе имя и реальный
        // формат могли бы разойтись (yt-dlp по умолчанию делает mp3, а имя
        // собиралось бы из пустого значения).
        format: audioExtension,
        playlist: multi,
        output: {
          outDir: downloadDir,
          fileName: fileName,
        },
      } as any, {
        infoJson: JSON.stringify(info),
        cookiesContent: userCookies,
        ...ownInfoJson(info),
      });

      this.subscribeToDownloadProgress(progress$, download.id, progressSubject, async () => {
        console.log('Download complete');
        try {
          if (multi) {
            await this.completePlaylistDownload(
              download.id,
              downloadDir,
              baseFileName,
              progressSubject,
              'AUDIO',
            );
          } else {
            await this.completeDownload(
              download.id,
              `/downloads/${baseFileName}`,
              join(downloadDir, baseFileName),
              progressSubject,
            );
          }
        } catch (error) {
          await this.markDownloadFailed(download.id, error, progressSubject);
        }
      });

      return {
        message: 'Download started',
        // Скачано от подключённого входа (см. infoForDownload): бот такое не
        // публикует в канале — это может быть чужое закрытое.
        ...(userCookies ? { viaUserCookies: true } : {}),
        downloadId: download.id,
        // Базовое имя, а не шаблон: настоящие имена файлов карусели
        // потребитель берёт из items в /download/:id/status.
        fileName: baseFileName,
        itemCount: playlistEntries(info).length,
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException
      ) {
        throw error;
      }
      throw new BadRequestException('Failed to download audio');
    }
  }
}
