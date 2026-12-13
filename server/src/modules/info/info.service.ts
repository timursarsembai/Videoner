import { BLOCKED_CONTENT_ERROR, blockedInfo } from 'src/lib/blocked-content';
import { photoQualities, postAudio } from 'src/lib/slideshow';
import { DownloadSource } from '@prisma/client';
import { BadRequestException, Injectable } from '@nestjs/common';
import { AdultAuthorsService } from '../adult-authors/adult-authors.service';
import {
  FACEBOOK_LOGIN_ERROR,
  REGION_BLOCKED_ERROR,
  isFacebookLoginRedirect,
  rutubeRegionBlocked,
} from 'src/lib/refine-errors';

const THREADS_IG_ATTACHMENT = /instagram attachment of this threads post is unavailable/i;
// Ответы Threads, после которых повтор ничего не меняет.
const THREADS_FINAL_ERRORS =
  /instagram attachment of this threads post is unavailable|certain audiences|no video or photo is visible in this threads post|нет ни видео, ни фотографий/i;
import { ADULT_AUTHOR_ERROR } from 'src/lib/adult-authors';
import { ADULT_WATCH_ERROR } from 'src/lib/adult-watch';
import { PrismaService } from '../prisma/prisma.service';
import { categorizeError } from 'src/lib/error-category';
import { errorText } from 'src/lib/error-text';
import { parseCountry } from 'src/lib/countries';
import {
  audioExtensionLabel,
  audioQualityLabel,
  videoExtensionLabel,
} from 'src/lib/config';
import { YtdlpFormatService } from '../ytdlp/ytdlp-format.service';
import { INSTAGRAM_AUDIO_PAGE_ERROR, getPlatform, isInstagramAudioPage } from 'src/validate/url';
import { VideoInfoResponse } from 'src/types/youtube';
import { FacebookVideoQuality } from 'src/types/facebook';
import { getVideoFormats } from 'src/lib/helper';
import { AlertService } from '../alert/alert.service';
import { BotUserService } from '../analytics/bot-user.service';
import { UserCookiesService } from '../user-cookies/user-cookies.service';
import { userCookieScopes } from 'src/lib/cookie-scope';
import { userCookiesMayHelp } from 'src/lib/user-cookies';
import { GetVideoInfoDto } from './dto/get-video-info.dto';
import { listSubtitles } from 'src/lib/subtitles';
import {
  ADULT_CONTENT_ERROR,
  ADULT_TWEET_ERROR,
  TWEET_NO_VIDEO_ERROR,
  isAdultContent,
  tweetHiddenFromGuests,
} from 'src/lib/adult-content';
import { capYoutubeQualities } from 'src/lib/youtube-budget';
import { estimatePostSizes, estimateSizes } from 'src/lib/file-size';
import {
  describeItems,
  entryKind,
  longestDuration,
  PHOTO_PLATFORMS,
  playlistEntries,
} from 'src/lib/playlist';

// Платформы, где cookies нужны только для приватного/залогиненного контента —
// публичное видео и так скачивается анонимно, поэтому при признаках "нужен
// логин" (протухшие cookies) имеет смысл фолбэк без cookies. YouTube сюда
// не входит: там "Sign in to confirm you're not a bot" — это анти-бот защита
// по IP дата-центра, а не про приватность конкретного видео, без cookies
// с этого сервера не работает вообще ничего.
const COOKIE_FALLBACK_PLATFORMS = [
  'instagram',
  'facebook',
  'vimeo',
  'tiktok',
  'twitter',
  'vk',
  'rutube',
  'okru',
  // Threads работает полностью анонимно, cookies ему не нужны вовсе — но если
  // в общий cookies.txt когда-нибудь попадут записи для threads.net, повтор
  // без них должен остаться доступен.
  'threads',
];

@Injectable()
export class InfoService {
  constructor(
    private ytdlp: YtdlpFormatService,
    private alert: AlertService,
    private botUser: BotUserService,
    private userCookies: UserCookiesService,
    private prisma: PrismaService,
    private adultAuthors: AdultAuthorsService,
  ) {}

  async getVideoInfo(dto: GetVideoInfoDto): Promise<VideoInfoResponse> {
    const { url, telegramId, telegramUsername, telegramLanguageCode } = dto;
    // Алерты о куках — только по запросам сайта и бота. Окошко расширения
    // спрашивает /info на каждой открытой странице видео, и случайные сбои
    // первой попытки (удачный повтор без кук) слали админу ложные «куки
    // протухли» (29.10.2026). Протухнут куки по-настоящему — это увидят и
    // запросы сайта с ботом.
    const alerts = dto.source !== DownloadSource.EXTENSION;
    const platform = getPlatform(url);
    if (!platform) {
      throw new BadRequestException('Unsupported platform or invalid URL');
    }
    // Не отказ площадки, а не та ссылка — в статистику ошибок не пишем.
    if (isInstagramAudioPage(url)) {
      throw new BadRequestException(INSTAGRAM_AUDIO_PAGE_ERROR);
    }

    if (telegramId) {
      // Fire-and-forget: не блокируем ответ /info на апсерт BotUser. Без
      // .catch() отклонённый промис ловил бы только глобальный
      // unhandledRejection-хендлер в main.ts (страховка, не диагностика) —
      // здесь же сразу видно, что именно и для какого telegramId не удалось.
      this.botUser
        .upsertBotUser({ telegramId, username: telegramUsername, languageCode: telegramLanguageCode })
        .catch((e) => console.error(`Failed to upsert BotUser ${telegramId}:`, e));
    }

    let info: any;
    try {
      info = await this.fetchInfoWithUserCookies(url, platform, alerts, userCookieScopes(dto));
    } catch (error) {
      // В статистику — только отказ площадки (сам запрос за данными), а не
      // наши ошибки в обработке ответа ниже. Категория — по исходному тексту
      // yt-dlp: handleError его переписывает для людей.
      const refined = await this.refineRutubeError(url, platform, await this.refineTweetError(url, platform, error));
      // X скрыл твит как 18+ — запоминаем аккаунт (lib/adult-authors.ts).
      if (refined instanceof Error && refined.message === ADULT_TWEET_ERROR) this.adultAuthors.remember(platform, null, url);
      this.recordFailure(platform, dto, refined);
      throw new BadRequestException(this.handleError(refined, platform, alerts));
    }

    // Контент для взрослых не отдаём, даже если он открылся (например, от
    // подключённого аккаунта человека) — см. lib/adult-content.ts.
    if (isAdultContent(platform, info)) {
      this.adultAuthors.remember(platform, info, url);
      const adult = new Error(ADULT_CONTENT_ERROR);
      this.recordFailure(platform, dto, adult);
      throw new BadRequestException(adult.message);
    }

    // Пост без пометки, но от аккаунта, который X уже помечал 18+.
    if (this.adultAuthors.isBlocked(platform, info, url)) {
      const adult = new Error(ADULT_AUTHOR_ERROR);
      this.recordFailure(platform, dto, adult);
      throw new BadRequestException(adult.message);
    }

    // Человек под наблюдением за поиск 18+ — для него посты X строже
    // (lib/adult-watch.ts). telegramId верим только от бота.
    const watchId = dto.source === DownloadSource.BOT && Number.isSafeInteger(dto.telegramId) ? dto.telegramId : undefined;
    if (await this.adultAuthors.isStrictBlocked(platform, info, url, watchId)) {
      const adult = new Error(ADULT_WATCH_ERROR);
      this.recordFailure(platform, dto, adult);
      throw new BadRequestException(adult.message);
    }

    // Темы, которые Videoner не скачивает (эзотерика, религии кроме ислама) — lib/blocked-content.ts.
    if (blockedInfo(info, platform, url)) {
      const blocked = new Error(BLOCKED_CONTENT_ERROR);
      this.recordFailure(platform, dto, blocked);
      throw new BadRequestException(blocked.message);
    }

    try {
      const { allFormats, allExtensions } = this.getPlatformFormats(
        info,
        platform,
      );
      // YouTube идёт через прокси с оплатой за трафик — качества выше потолка
      // не предлагаем вовсе (см. lib/youtube-budget.ts). Сервер всё равно
      // режет качество и при скачивании, здесь — чтобы не показывать кнопку,
      // которая отдаст не то, что на ней написано.
      if (platform === 'youtube') {
        allFormats.video = capYoutubeQualities(allFormats.video, info.duration);
      }

      // У плейлиста собственных thumbnail/duration нет — берём у первого
      // элемента, иначе карточка поста на сайте окажется пустой.
      const entries = playlistEntries(info);
      const first = entries[0] ?? info;

      const videoInfo: VideoInfoResponse = {
        id: info.id,
        title: this.getTitle(info, platform),
        itemCount: entries.length,
        items: describeItems(info),
        thumbnail: info.thumbnail ?? first.thumbnail,
        description: info.description || '',
        duration: info.duration ?? longestDuration(info),
        viewCount: info.view_count,
        uploader: info.uploader,
        uploaderUrl: info.uploader_url,
        timestamp: info.timestamp,
        categories: info.categories || [],
        qualities: allFormats,
        // Примерный вес каждого качества — подпись на кнопках, чтобы человек
        // видел, что выбирает, ещё до скачивания (см. lib/file-size.ts). У
        // поста из нескольких файлов размер на кнопке ничего бы не значил.
        sizes:
          entries.length > 1
            ? // В посте ВК бывают и фильмы: без веса бот предложил бы качество,
              // которое Telegram не примет.
              platform === 'vk'
              ? estimatePostSizes(entries.filter((e) => entryKind(e) === 'video'), platform, allFormats)
              : { video: {}, audio: {} }
            : estimateSizes(info, platform, allFormats),
        extensions: allExtensions,
        tags: info.tags || [],
        likeCount: info.like_count,
        commentCount: info.comment_count,
        // Пока только YouTube: у остальных площадок субтитры не проверены,
        // а Vimeo, где они бывают, сейчас не скачивается вовсе.
        subtitles: platform === 'youtube' ? listSubtitles(info) : [],
      };

      return videoInfo;
    } catch (error) {
      const errorMessage = this.handleError(error, platform, alerts);
      throw new BadRequestException(errorMessage);
    }
  }

  // Отказ при разборе ссылки — в статистику ошибок (модель LinkFailure).
  // Не ждём записи и не роняем ответ, если она не удалась. Расширение не
  // пишем: оно спрашивает /info на каждой открытой странице с видео (сторис,
  // закрытые, вовсе не видео), и этот шум заглушил бы всплеск блокировки, ради
  // которого таблица заведена, — по той же причине ему не шлются алерты.
  //
  // Для журнала ошибок — ещё ссылка, кто (пользователь бота) и откуда (страна
  // посетителя сайта). Пользователя ищем по telegramId: создаёт его тот же
  // запрос параллельно (upsertBotUser выше), и на самой первой ссылке нового
  // человека запись может ещё не успеть появиться — тогда без него.
  // yt-dlp на твит без видимого ролика отвечает одинаково — «No video could
  // be found». За этим стоит либо твит без видео, либо твит, который X прячет
  // от тех, кто не вошёл (обычно 18+). Различаем отдельным запросом к X; не
  // вышло — ошибка остаётся как была.
  // Rutube: 404 на «options JSON» — обычно видео открыто только для
  // некоторых стран (lib/refine-errors.ts). Говорим об этом прямо.
  private async refineRutubeError(url: string, platform: string, error: unknown): Promise<unknown> {
    const message = error instanceof Error ? error.message : String(error);
    if (platform !== 'rutube' || !/options json: http error 404/i.test(message)) return error;
    return (await rutubeRegionBlocked(url)) ? new Error(REGION_BLOCKED_ERROR) : error;
  }

  private async refineTweetError(url: string, platform: string, error: unknown): Promise<unknown> {
    const message = error instanceof Error ? error.message : String(error);
    if (platform !== 'twitter' || !/no video could be found/i.test(message)) return error;
    const hidden = await tweetHiddenFromGuests(url);
    if (hidden === null) return error;
    return new Error(hidden ? ADULT_TWEET_ERROR : TWEET_NO_VIDEO_ERROR);
  }

  private recordFailure(platform: string, dto: GetVideoInfoDto, error: unknown) {
    const source = dto.source ?? DownloadSource.API;
    if (source === DownloadSource.EXTENSION) return;
    const message = error instanceof Error ? error.message : String(error);
    // Вложение Instagram в посте Threads не отдалось — бот сразу скачивает саму
    // запись Instagram (bot/src/handlers/download.ts), и если не выйдет и
    // там, в журнал попадёт уже её отказ. Иначе удачное скачивание числилось
    // бы ошибкой (журнал 21.11.2026).
    if (source === DownloadSource.BOT && THREADS_IG_ATTACHMENT.test(message)) return;
    void (async () => {
      // telegramId верим только от бота: сайт и расширение могут прислать
      // любой, и чужие ошибки легли бы в журнал на настоящего человека.
      const telegramId =
        source === DownloadSource.BOT && Number.isSafeInteger(dto.telegramId) ? dto.telegramId : undefined;
      const botUser = telegramId
        ? await this.prisma.botUser.findUnique({
            where: { telegramId: BigInt(telegramId) },
            select: { id: true },
          })
        : null;
      await this.prisma.linkFailure.create({
        data: {
          platform,
          source,
          errorCategory: categorizeError(message),
          message: errorText(message),
          url: dto.url.slice(0, 2000),
          botUserId: botUser?.id ?? null,
          country: parseCountry(dto.clientCountry),
        },
      });
    })().catch((e) => console.error('Не удалось записать отказ разбора ссылки:', e));
  }

  // Обычный путь не дал метаданных, а человек (или его группа) подключил свой
  // вход на этой площадке — пробуем от его аккаунта (сторис, закрытые
  // записи). Ответ в общий кеш не попадает (YtdlpFormatService).
  private async fetchInfoWithUserCookies(
    url: string,
    platform: string,
    alerts: boolean,
    scopes: string[],
  ) {
    try {
      return await this.fetchInfoWithCookieFallback(url, platform, alerts);
    } catch (error) {
      if (!scopes.length || !userCookiesMayHelp(error instanceof Error ? error.message : String(error))) throw error;
      const scope = await this.userCookies.pickScope(scopes, platform);
      if (!scope) throw error;
      const allowPhotos = PHOTO_PLATFORMS.includes(platform);
      const { result } = await this.userCookies.withScopeCookies(scope, platform, (cookies) =>
        this.ytdlp.getYtdlpVideoInfo(url, { allowPhotos, cookiesContent: cookies }),
      );
      return result;
    }
  }

  private async fetchInfoWithCookieFallback(
    url: string,
    platform: string,
    alerts: boolean,
  ) {
    const allowPhotos = PHOTO_PLATFORMS.includes(platform);

    if (!COOKIE_FALLBACK_PLATFORMS.includes(platform)) {
      return this.ytdlp.getYtdlpVideoInfo(url, { allowPhotos });
    }

    try {
      return await this.ytdlp.getYtdlpVideoInfo(url, { allowPhotos });
    } catch (error) {
      // Раньше фолбэк срабатывал только на паттерн "нужен логин" в тексте
      // ошибки — но протухшая/залогиненная Facebook-сессия в cookies.txt
      // может сломать парсинг extractor'а совсем другим, непредсказуемым
      // сообщением ("Cannot parse data"), а не только явным auth-текстом.
      // Поэтому теперь просто пробуем без cookies при ЛЮБОЙ ошибке для этих
      // платформ — если сработало, значит дело было в cookies (и стоит
      // уведомить админа), если нет — показываем исходную ошибку, она
      // информативнее, чем ошибка повторной попытки.
      const message = error instanceof Error ? error.message : String(error);
      // Threads: куки ему не нужны, и на этих ответах повтор — тот же круг
      // через Chromium и Instagram ещё на 20–30 секунд с тем же итогом
      // (21.11.2026). Вложение Instagram бот потом берёт сам, по ссылке на запись.
      if (platform === 'threads' && THREADS_FINAL_ERRORS.test(message)) throw error;
      // Своих кук Instagram у сервера нет (общий аккаунт отклонён): первая
      // попытка и так была без кук, повтор «без кук» — тот же запрос, а с
      // ноября и тот же круг через прокси. Не гоняем его дважды.
      if (platform === 'instagram' && !this.ytdlp.hasServerCookies(platform)) throw error;
      try {
        const result = await this.ytdlp.getYtdlpVideoInfo(url, {
          skipCookies: true,
          allowPhotos,
        });
        // Threads куки не нужны вовсе: удачный повтор там — просто повтор
        // после случайного сбоя, а не признак протухших кук. То же, если
        // своих кук для площадки у сервера нет (Instagram с 31.10.2026 —
        // общий аккаунт отклонён): первая попытка и так была анонимной, и
        // «куки протухли» приходило владельцу каждый раз, когда Instagram
        // разово отказывал анонимному запросу.
        if (alerts && platform !== 'threads' && this.ytdlp.hasServerCookies(platform)) {
          void this.alert.notifyCookiesExpired(platform, message);
        }
        return result;
      } catch {
        throw error;
      }
    }
  }

  private getPlatformFormats(info: any, platform: string) {
    const audioFormats = Object.keys(audioQualityLabel);
    const allExtensions = {
      video: Object.keys(videoExtensionLabel),
      audio: Object.keys(audioExtensionLabel),
    };

    let videoFormats: string[];
    switch (platform) {
      case 'facebook':
        videoFormats = [FacebookVideoQuality.hd, FacebookVideoQuality.sd];
        break;
      default: {
        // У карусели форматы лежат у каждого элемента отдельно. Собираем
        // объединение в порядке первого появления: сортировать нельзя —
        // для одиночного поста это изменило бы порядок качеств, который
        // сайт использует как выбор по умолчанию.
        const videoEntries = playlistEntries(info).filter(
          (entry) => entryKind(entry) === 'video',
        );
        videoFormats = videoEntries.flatMap((entry) => getVideoFormats(entry));
        // Старые ролики ВК: известна только высота (ширины нет), а бывает и
        // одно 144p. Без качеств пост с фото и видео сошёл бы за «только фото».
        if (platform === 'vk' && !videoFormats.length) {
          videoFormats = videoEntries.flatMap((entry) => entry.formats.filter((f) => f.height).map((f) => `${f.height}p`));
        }
        // У карусели элементы разного размера, и объединение выходит вперемешку
        // (720p, 1080p, 360p...). Сортируем по убыванию — но ТОЛЬКО для
        // карусели: у одиночного поста порядок задаёт yt-dlp, и сайт берёт из
        // него качество по умолчанию, менять его нельзя.
        if (videoEntries.length > 1) {
          videoFormats = [...new Set(videoFormats)].sort(
            (a, b) => (parseInt(b, 10) || 0) - (parseInt(a, 10) || 0),
          );
        }
        break;
      }
    }

    // Пост без единого видео (только фотографии) не имеет качеств вовсе, и
    // на сайте с ботом становилось нечего нажать. Отдаём один вариант
    // «original» — он же метка того, что забирается снимок в исходном
    // размере. До yt-dlp это значение не доходит: фотографии скачиваются
    // отдельным путём, минуя выбор формата.
    const photoOnly =
      videoFormats.length === 0 && playlistEntries(info).length > 0;

    // Своя звуковая дорожка фото-поста (TikTok): слайдшоу со звуком и
    // «только звук» в 128 кбит/с — в таком виде TikTok её и отдаёт.
    const hasAudio = photoOnly && postAudio(info) !== null;

    const allFormats = {
      // У поста из нескольких фото или со звуком — ещё слайдшоу (lib/slideshow.ts).
      video: photoOnly ? photoQualities(playlistEntries(info).length, hasAudio) : [...new Set(videoFormats)],
      audio: photoOnly ? (hasAudio ? ['128Kbps'] : []) :
        platform === 'reddit' && !playlistEntries(info).some(entry => entry.formats?.some(f => f.acodec && f.acodec !== 'none'))
          ? [] : [...new Set(audioFormats)],
    };

    return { allFormats, allExtensions };
  }

  private getTitle(info: any, platform: string): string {
    switch (platform) {
      case 'instagram':
        return info.title || 'Instagram Video';
      case 'tiktok':
        return info.title || 'TikTok Video';
      case 'twitter':
        return info.title || 'Twitter Video';
      case 'getcourse':
        // yt-dlp знает только адрес потока, и названием стал бы его кусок.
        // Расширение подставляет название урока со страницы школы.
        return 'GetCourse';
      default:
        return info.title;
    }
  }

  private handleError(
    error: unknown,
    platform: string,
    alerts: boolean,
  ): string {
    let errorMessage = `Invalid ${platform || ''} URL`;
    if (error instanceof Error) {
      errorMessage = error.message;
    }

    if (errorMessage.includes('ERROR:')) {
      // Берём всё после первого "ERROR:" (а не split(':').pop(), который рубил
      // сообщение по последнему двоеточию — например по "https:" в ссылке).
      let msg = errorMessage
        .slice(errorMessage.indexOf('ERROR:') + 'ERROR:'.length)
        .trim();
      // Отрезаем хвост со служебными ссылками yt-dlp ("See https://…", "Also see …"),
      // сохраняя суть (в т.ч. "Sign in to confirm…", по которой бот распознаёт нужность cookies).
      msg = msg.split(/\s*(?:See|Also see)\s+https?:\/\//i)[0].trim();
      // Второй служебный хвост yt-dlp — просьба завести issue на GitHub с
      // инструкцией обновиться. Он приезжает не только на настоящих поломках
      // экстрактора, но и на обычных отказах площадки (так TikTok отвечает на
      // региональную блокировку, поймано 14.09.2026), и пользователь бота
      // видел его целиком. Оставляем только суть — первую фразу.
      msg = msg.split(/[;,.]?\s*please report this issue/i)[0].trim();
      errorMessage = msg || errorMessage;
    }

    // Только антибот-проверка: «Sign in to confirm your age» приходит на любое
    // видео 18+ — это не поломка, и админу о нём писать незачем (11.11.2026
    // такое сообщение приняли за блокировку прокси).
    if (alerts && /confirm you.?re not a bot/i.test(errorMessage)) {
      // Не ждём отправки — не задерживаем ответ пользователю алертом в Telegram.
      void this.alert.notifyYoutubeAuthRequired(errorMessage);
    }

    if (/no video formats? found/i.test(errorMessage)) {
      // yt-dlp отдаёт тут техническое сообщение с просьбой завести issue на GitHub —
      // на деле это почти всегда пост без видео (например, пин с одними фото).
      errorMessage =
        "This link doesn't contain a downloadable video — the post appears to be photo-only content.";
    }

    // Ссылка «Поделиться» Facebook увела на страницу входа (lib/refine-errors.ts).
    if (platform === 'facebook' && isFacebookLoginRedirect(errorMessage)) return FACEBOOK_LOGIN_ERROR;

    if (platform === 'reddit') {
      if (errorMessage.includes('Adult content:')) return ADULT_CONTENT_ERROR;
      if (errorMessage.includes('Reddit request timed out')) return 'Reddit request timed out';
      if (errorMessage.includes('Reddit server access unavailable')) return 'Reddit server access unavailable';
      if (/no video formats? found|doesn't contain a downloadable video/i.test(errorMessage)) return 'Reddit no media';
    }

    // TikTok, статус 10231 — на странице он подписан "cross_border_violation":
    // ролик закрыт для просмотра за пределами страны автора. С 24.11.2026
    // такой отказ сначала повторяется через казахстанский адрес
    // (lib/region-proxy.ts), и сюда текст доходит, только если не помог и он:
    // автор из другой страны или туннель недоступен. В тексте yt-dlp это
    // "Video not available, status code 10231", по которому пользователю не
    // понять ничего.
    if (/status code 10231/i.test(errorMessage)) {
      errorMessage =
        "This video is blocked outside the author's country — the platform refuses to serve it to our region.";
    }

    return errorMessage;
  }
}
