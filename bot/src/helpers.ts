import { createHmac } from "node:crypto";
import { messages, sitePath, redditTimeout, type Lang } from "./i18n.js";
import { VK_POST_TEXTS } from "./vk-post-texts.js";

// Раньше весь bot.ts (494 строки) держал это на одном уровне вместе со всеми
// хендлерами — вынесено в отдельный модуль без побочных эффектов при импорте
// (в отличие от bot.ts, который создаёт Bot и в конце вызывает bot.start()),
// чтобы handlers/*.ts могли использовать эти утилиты, не завися от bot.ts.
export const API_URL = process.env.API_URL ?? "http://localhost:3001";
export const API_KEY = process.env.API_KEY ?? "";
// Кому разрешены /grant и /revoke — свой Telegram ID узнать можно у @userinfobot.
export const ADMIN_TELEGRAM_ID = process.env.ADMIN_TELEGRAM_ID
  ? Number(process.env.ADMIN_TELEGRAM_ID)
  : undefined;
// Адрес локального Bot API сервера (поднимает лимит отправки файлов до 2 ГБ).
// Если не задан — используется облачный api.telegram.org с лимитом 50 МБ.
export const BOT_API_ROOT = process.env.BOT_API_ROOT || undefined;
export const CLOUD_SIZE_LIMIT = 48 * 1024 * 1024;
// Сколько Telegram даёт боту отправить через локальный Bot API. Качества
// тяжелее этого бот не предлагает: скачивать их — заведомо зря. Без
// локального сервера не ограничиваем: там файл больше 50 МБ отдаётся
// ссылкой (см. fileTooBig), и вес до 2 ГБ этому не мешает.
export const BOT_FILE_LIMIT = BOT_API_ROOT ? 2000 * 1024 * 1024 : Infinity;

const SIZE_UNITS: Record<Lang, { locale: string; gb: string; mb: string }> = {
  ru: { locale: "ru-RU", gb: "ГБ", mb: "МБ" },
  uk: { locale: "uk-UA", gb: "ГБ", mb: "МБ" },
  kk: { locale: "kk-KZ", gb: "ГБ", mb: "МБ" },
  en: { locale: "en-US", gb: "GB", mb: "MB" },
  // Цифры латинские (0-9), а не арабские-индийские: так их пишет и Telegram.
  ar: { locale: "ar-u-nu-latn", gb: "GB", mb: "MB" },
  zh: { locale: "zh-CN", gb: "GB", mb: "MB" },
  // Цифры латинские, а не деванагари: так их пишут в интерфейсах.
  hi: { locale: "hi-IN-u-nu-latn", gb: "GB", mb: "MB" },
  id: { locale: "id-ID", gb: "GB", mb: "MB" },
  sw: { locale: "sw-KE", gb: "GB", mb: "MB" },
  de: { locale: "de-DE", gb: "GB", mb: "MB" },
  fr: { locale: "fr-FR", gb: "Go", mb: "Mo" },
  it: { locale: "it-IT", gb: "GB", mb: "MB" },
  pt: { locale: "pt-BR", gb: "GB", mb: "MB" },
  es: { locale: "es-ES", gb: "GB", mb: "MB" },
  uz: { locale: "uz-Latn-UZ", gb: "GB", mb: "MB" },
  tr: { locale: "tr-TR", gb: "GB", mb: "MB" },
  fa: { locale: "fa-IR-u-nu-latn", gb: "GB", mb: "MB" },
  vi: { locale: "vi-VN", gb: "GB", mb: "MB" },
  bn: { locale: "bn-BD-u-nu-latn", gb: "GB", mb: "MB" },
  ur: { locale: "ur-PK-u-nu-latn", gb: "GB", mb: "MB" },
  pl: { locale: "pl-PL", gb: "GB", mb: "MB" },
  ja: { locale: "ja-JP", gb: "GB", mb: "MB" },
  ko: { locale: "ko-KR", gb: "GB", mb: "MB" },
  th: { locale: "th-TH-u-nu-latn", gb: "GB", mb: "MB" },
  tl: { locale: "fil-PH", gb: "GB", mb: "MB" },
  am: { locale: "am-ET", gb: "GB", mb: "MB" },
  om: { locale: "om-ET", gb: "GB", mb: "MB" },
  ha: { locale: "ha-NG", gb: "GB", mb: "MB" },
  so: { locale: "so-SO", gb: "GB", mb: "MB" },
  az: { locale: "az-AZ", gb: "GB", mb: "MB" },
  ky: { locale: "ky-KG", gb: "ГБ", mb: "МБ" },
  tg: { locale: "tg-TJ", gb: "ГБ", mb: "МБ" },
  ms: { locale: "ms-MY", gb: "GB", mb: "MB" },
  nl: { locale: "nl-NL", gb: "GB", mb: "MB" },
  ro: { locale: "ro-RO", gb: "GB", mb: "MB" },
  ps: { locale: "ps-AF-u-nu-latn", gb: "GB", mb: "MB" },
  ckb: { locale: "ckb-IQ-u-nu-latn", gb: "GB", mb: "MB" },
  ku: { locale: "ku-TR", gb: "GB", mb: "MB" },
  ug: { locale: "ug-CN-u-nu-latn", gb: "GB", mb: "MB" },
  tk: { locale: "tk-TM", gb: "GB", mb: "MB" },
  tt: { locale: "tt-RU", gb: "ГБ", mb: "МБ" },
  sq: { locale: "sq-AL", gb: "GB", mb: "MB" },
  bs: { locale: "bs-BA", gb: "GB", mb: "MB" },
  ce: { locale: "ru-RU", gb: "ГБ", mb: "МБ" },
  inh: { locale: "ru-RU", gb: "ГБ", mb: "МБ" },
  av: { locale: "ru-RU", gb: "ГБ", mb: "МБ" },
};

// «850 МБ», «1,2 ГБ» — для подписи на кнопках качества.
export function fmtSize(bytes: number, lang: Lang): string {
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) {
    const value = gb.toLocaleString(SIZE_UNITS[lang].locale, { maximumFractionDigits: 1 });
    return `${value} ${SIZE_UNITS[lang].gb}`;
  }
  const mb = Math.max(1, Math.round(bytes / 1024 ** 2));
  return `${mb} ${SIZE_UNITS[lang].mb}`;
}

// Без таймаута зависший (не 5xx, а именно hang — например под нагрузкой)
// запрос к серверу мог висеть неограниченно, ломая расчётный потолок
// ожидания в performDownload (DOWNLOAD_WAIT_POLLS × 3с) — пользователь
// весь это время видел "⏬ Скачиваю..." без единого сообщения об ошибке.
const API_TIMEOUT_MS = 30_000;
// Разбор ссылки дольше: у Threads сервер может пройти резервный резолвер с
// повторами через несколько прокси (threads-resolver), а при отказе — ещё и
// повтор от подключённого аккаунта. За 30 секунд это не успевало, и человек
// получал «не удалось скачать» вместо настоящей причины (11.11.2026).
const INFO_TIMEOUT_MS = 90_000;

// Подпись «это бот» (server/src/lib/bot-auth.ts): HMAC от токена бота, сам
// токен по сети не ходит. Без неё сервер не даст ни подключённых людьми кук,
// ни путей /user-cookies — ключа API для этого мало, он общий с сайтом.
const BOT_SIGNATURE = process.env.BOT_TOKEN
  ? createHmac("sha256", process.env.BOT_TOKEN).update("videoner-bot-v1").digest("hex")
  : "";

// timeoutMs — для запросов, без которых можно обойтись (язык ответа): бот
// обрабатывает обновления по одному, и зависший сервер не должен держать
// всех по 30 секунд.
export async function api<T = any>(
  path: string,
  body?: unknown,
  { timeoutMs = path === "/info" ?
    (typeof (body as any)?.url === "string" && /https?:\/\/(?:[\w.-]+\.)?reddit\.com\/|https?:\/\/redd\.it\//i.test((body as any).url) ? 175_000 : INFO_TIMEOUT_MS)
    : API_TIMEOUT_MS } = {},
): Promise<T> {
  const redditInfo = path === '/info' && typeof (body as any)?.url === 'string'
    && /https?:\/\/(?:[\w.-]+\.)?reddit\.com\/|https?:\/\/redd\.it\//i.test((body as any).url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", "X-API-Key": API_KEY, "X-Videoner-Bot": BOT_SIGNATURE },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (e: any) {
    clearTimeout(timeout);
    if (e?.name === "AbortError") {
      throw new Error(redditInfo ? 'Reddit request timed out' : "Request to server timed out");
    }
    throw e;
  } finally {
    if (!redditInfo) clearTimeout(timeout);
  }
  // Сервер/прокси иногда отдаёт не-JSON тело (HTML со страницей 502/504) —
  // без этого res.json() бросал бы SyntaxError, которая долетала бы до
  // пользователя как есть ("Unexpected token < in JSON..."), минуя friendlyError().
  let data: any;
  try {
    data = await res.json();
  } catch {
    if (redditInfo && controller.signal.aborted) throw new Error('Reddit request timed out');
    throw new Error(`API error ${res.status}`);
  } finally {
    clearTimeout(timeout);
  }
  if (!res.ok) {
    throw new Error(Array.isArray(data?.message) ? data.message.join("; ") : data?.message || `API error ${res.status}`);
  }
  return data as T;
}

// Бот проксирует /info одним shared API-ключом на всех Telegram-пользователей —
// без этого один пользователь, засыпающий ссылками, мог бы выесть общий лимит
// у сервера (запрос HD/платного скачивания и так гасится квотой/оплатой, а вот
// /info дергается на КАЖДУЮ присланную ссылку без такой защиты).
const USER_RATE_LIMIT = 20; // ссылок в минуту на одного пользователя
const userRequests = new Map<number, { count: number; resetAt: number }>();

export function checkUserRateLimit(telegramId: number): boolean {
  const now = Date.now();
  const entry = userRequests.get(telegramId);

  if (!entry || entry.resetAt < now) {
    userRequests.set(telegramId, { count: 1, resetAt: now + 60_000 });
    return true;
  }

  if (entry.count >= USER_RATE_LIMIT) {
    return false;
  }

  entry.count++;
  return true;
}

// unref: таймер уборки не должен держать процесс — иначе тесты, которые
// импортируют этот модуль ради friendlyError, никогда не завершались бы.
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of userRequests.entries()) {
    if (entry.resetAt < now) userRequests.delete(id);
  }
}, 60_000).unref();

export function fmtDuration(sec?: number): string {
  if (!sec) return "";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

// Сервер отказал по суточному лимиту YouTube на человека — дальше по
// плейлисту качать бессмысленно (handlers/download.ts startDownload).
export function isYoutubeDailyLimitError(raw: string): boolean {
  return (raw || "").toLowerCase().includes("daily youtube limit for your account");
}

// Скачивание упало уже на сервере (статус FAILED): объясняем по категории,
// которую сервер отдаёт в статусе. Площадка не отдала файл нашему серверу
// (403, 10.11.2026 — заблокированный прокси) — не «загрузка не удалась», а
// честное «площадка не отдала, попробуйте позже».
export function failedDownloadText(errorCategory: string | null | undefined, lang: Lang): string {
  const m = messages[lang];
  return errorCategory === "SERVER_BLOCKED" ? m.errorPlatformRefused : m.downloadFailed;
}

// Ссылка на запись Instagram из ошибки плагина Threads (server/ytdlp-plugins/threads). Только
// вида instagram.com/p/<код>/ — в кнопку не попадёт ничего постороннего.
export function instagramAttachmentUrl(raw: string): string | null {
  const m = /instagram attachment of this threads post is unavailable: (https:\/\/www\.instagram\.com\/p\/[A-Za-z0-9_-]+\/)/i.exec(raw || "");
  return m ? m[1] : null;
}

// Запрос /info с подстраховкой для поста Threads с записью Instagram: если
// плагин Threads её не получил (ходит в Instagram без входа), сразу берём
// саму запись Instagram — обычный путь Instagram скачивает её с входом
// сервера (18.11.2026 владелец: «зачем просить ссылку, если она у нас есть»).
// Возвращает и ссылку, по которой в итоге получилось: дальше скачиваем по ней.
export async function infoWithInstagramFallback<T>(
  url: string,
  fetchInfo: (url: string) => Promise<T>,
): Promise<{ info: T; url: string }> {
  try {
    return { info: await fetchInfo(url), url };
  } catch (e: any) {
    const igUrl = instagramAttachmentUrl(e?.message ?? String(e));
    if (!igUrl || igUrl === url) throw e;
    console.log(`Пост Threads ${url}: вложение Instagram не отдалось, беру саму запись ${igUrl}`);
    return { info: await fetchInfo(igUrl), url: igUrl };
  }
}

// Переводит сырые ошибки yt-dlp в понятные пользователю объяснения.
// Instagram/Facebook отдают приватные, возрастные и "чувствительные" ролики
// только залогиненным сессиям — без cookies.txt на сервере такие ссылки не скачать.
export function friendlyError(raw: string, lang: Lang): string {
  const msg = (raw || "").toLowerCase();
  const m = messages[lang];

  // Свои, уже переведённые тексты: бот сам бросает их как ошибки
  // (performDownload), и заменять их общим «не удалось» незачем.
  if (raw === m.downloadFailed || raw === m.downloadTimeout || raw === m.errorPlatformRefused) {
    return raw;
  }

  // Контент для взрослых Videoner не скачивает (server/src/lib/adult-content.ts).
  // Первым: в тексте про скрытый твит есть слова, похожие на «нужен вход», а
  // подключить аккаунт тут предлагать нельзя.
  if (msg.includes("adult content (x age-restricted tweet)")) return m.errorTweetAdultHidden;
  if (msg.includes("adult content")) return m.errorAdultContent;
  // Тема, которую Videoner не скачивает (server/src/lib/blocked-content.ts).
  if (msg.includes("blocked content:")) return m.errorBlockedContent;
  if (msg.includes("tweet without video")) return m.errorTweetNoVideo;
  // Пост ВК (server/src/lib/vk-post.ts).
  if (msg.includes("vk post unavailable")) return VK_POST_TEXTS[lang].unavailable;
  if (msg.includes("vk post without media")) return VK_POST_TEXTS[lang].noMedia;
  if (msg.includes("reddit no media")) return m.errorNoVideoContent;
  if (msg.includes('reddit request timed out')) return redditTimeout[lang];

  // Раньше проверки на вход: при региональной блокировке площадка отвечает
  // отказом, похожим на «нужна авторизация», но вход тут ничего не даёт —
  // ролик не отдают нашему адресу вообще. Сырой код TikTok (10231) ловим
  // тоже: до бота он доходит причёсанным сервером, но при прямом обращении
  // к /download может прийти и как есть.
  if (
    msg.includes("status code 10231") ||
    msg.includes("cross_border_violation") ||
    msg.includes("blocked outside the author's country") ||
    msg.includes("not available in your country") ||
    msg.includes("not available in your region") ||
    msg.includes("not available from your location")
  ) {
    return m.errorRegionBlocked;
  }

  // Threads не показывает медиа поста без входа — или пост и правда текстовый:
  // по данным площадки это не отличить (см. _NO_MEDIA_MESSAGE в плагине
  // server/ytdlp-plugins/threads). Раньше проверки на вход: в тексте есть
  // «signed-in», и его нельзя принять за обычную закрытую запись.
  if (msg.includes("no video or photo is visible in this threads post")) {
    return m.errorThreadsNoMedia;
  }

  // Пост Threads с прикреплённой записью Instagram, а instagram.com не отдал
  // её даже через прокси (плагин server/ytdlp-plugins/threads). Кнопку со
  // ссылкой на саму запись добавляет failureMessage (instagramAttachmentUrl).
  if (msg.includes("instagram attachment of this threads post is unavailable")) {
    return m.errorThreadsInstagramAttachment;
  }

  // Сторис Instagram без входа не отдаёт вовсе (yt-dlp: «[instagram:story] …
  // This content is unreachable. Use --cookies…»). Совет войти тут не годится —
  // входить негде; честно говорим, что бот их не качает, а расширение — да.
  // Ссылка /stories/<ник>/ без номера, а профиль Instagram серверу не отдал
  // (server/src/lib/instagram-story.ts) — просим ссылку на конкретную сторис.
  // Страница звука, а не видео (server/src/validate/url.ts, isInstagramAudioPage).
  if (msg.includes("instagram audio page")) {
    return m.errorInstagramAudioPage;
  }
  if (msg.includes("story link without an id")) {
    return m.errorStoryNeedsId;
  }
  if (msg.includes("[instagram:story]") || msg.includes("this content is unreachable")) {
    return m.errorInstagramStory;
  }

  // Площадка отказала нашему серверу, а не человеку. Instagram пишет «empty
  // media response ... check if this post is accessible without being
  // logged-in» и по публичным роликам, когда временно ограничивает доступ с
  // нашего адреса (поймано 06.10.2026: человек получил этот текст как есть,
  // по-английски). «Запись недоступна без входа» тут была бы неправдой.
  // Сюда же антибот-проверка YouTube: она про наш сервер, а не про ролик.
  // Стоит раньше проверки на вход — в обоих текстах есть «sign in»/«--cookies».
  // С 05.11.2026 Instagram отвечает и так: «The webpage request was redirected
  // to the login page. You have exceeded the rate-limit for accessing posts
  // anonymously» — тоже про наш адрес, а не про ролик.
  if (
    msg.includes("reddit server access unavailable") ||
    msg.includes("empty media response") ||
    msg.includes("without being logged-in") ||
    msg.includes("rate-limit reached") ||
    msg.includes("accessing posts anonymously") ||
    msg.includes("confirm you're not a bot") ||
    msg.includes("confirm you’re not a bot")
  ) {
    return m.errorPlatformRefused;
  }

  if (
    msg.includes("certain audiences") ||
    msg.includes("age-restricted") ||
    msg.includes("age restricted") ||
    msg.includes("sign in") ||
    msg.includes("log in") ||
    msg.includes("login required") ||
    msg.includes("requires authentication") ||
    msg.includes("private") ||
    // См. комментарий в server/src/lib/error-category.ts: у Meta закрытая
    // запись выглядит как ошибка разбора страницы, а не как «нужен вход».
    msg.includes("cannot parse data")
  ) {
    return m.errorLoginRequired;
  }

  if (msg.includes("unsupported platform") || msg.includes("invalid url")) {
    return m.errorUnsupportedPlatform;
  }

  // Сам файл площадка нашему серверу не отдала (10.11.2026: YouTube
  // заблокировал прокси, и каждое скачивание получало 403). Раньше бот писал
  // общее «загрузка завершилась ошибкой». После проверки на вход: 403 у
  // закрытой записи — это про вход.
  if ((msg.includes("http error 403") || msg.includes("403: forbidden")) && !msg.includes("tunnel connection failed")) {
    return m.errorPlatformRefused;
  }

  // Сервер отказал заранее (см. server/src/lib/file-size.ts) или Telegram не
  // принял файл: обоим нужен один совет — качество пониже.
  if (
    msg.includes("file too large") ||
    msg.includes("request entity too large") ||
    msg.includes("file is too big")
  ) {
    return m.errorFileTooLarge;
  }

  if (msg.includes("requested format is not available")) {
    return m.errorFormatUnavailable;
  }

  if (msg.includes("no video formats found") || msg.includes("doesn't contain a downloadable video")) {
    return m.errorNoVideoContent;
  }

  // Предел длительности ролика у API-ключа (DownloadService.checkDurationLimit).
  if (msg.includes("exceeds the allowed limit")) {
    return m.errorTooLong;
  }

  // Суточный лимит трафика YouTube на человека
  // (server download.service.ts enforceYoutubeTrafficForBotUser).
  const daily = /daily youtube limit for your account reached \((\d+) gb/.exec(msg);
  if (daily) {
    return m.errorYoutubeDailyLimit(Number(daily[1]));
  }

  if (msg.includes("rate limit exceeded") || msg.includes("too many requests")) {
    return m.errorRateLimited;
  }

  // Всё нераспознанное — общим понятным текстом на языке человека. Раньше
  // сюда возвращался сырой текст yt-dlp: английский, с флагами вроде
  // --cookies, которые человеку ничего не говорят. Сам текст — в лог, чтобы
  // по нему добавлять новые случаи выше.
  console.error("Ошибка без перевода, показан общий текст:", raw);
  return m.errorUnknown;
}

// Страница расширения для браузера на сайте (web/app/[locale]/extension).
export const EXTENSION_PAGE_BASE = (process.env.EXTENSION_PAGE_BASE ?? "https://videoner.download").replace(/\/+$/, "");

// Площадки, которые расширение качает прямо в браузере, под входом человека
// (extension/page-media.js). Остальные оно качает тем же сервером — там
// предлагать его бессмысленно.
const BROWSER_HOSTS = /(^|\.)(instagram\.com|facebook\.com|fb\.watch|tiktok\.com|threads\.(net|com)|reddit\.com|redd\.it)$/i;

// Файл тяжелее предела Telegram (2 ГБ): у сайта и расширения такого предела
// нет. Ссылки ведут сразу к этому видео: сайт — через ссылку-префикс
// (videoner.download/<ссылка>, web/middleware.ts), расширение — страница
// установки с этим видео (?url=).
export function siteLinkFor(url: string, lang: Lang): string {
  return `${EXTENSION_PAGE_BASE}${lang === "en" ? "" : `/${lang}`}/${url}`;
}

export function extensionPageFor(url: string, lang: Lang): string {
  return `${EXTENSION_PAGE_BASE}${sitePath(lang, "/extension")}?url=${encodeURIComponent(url)}`;
}

/**
 * Ссылка на страницу расширения для ошибки, которую расширение обойдёт:
 * площадка не отдала ролик нашему серверу (нужен вход, закрытая запись,
 * временный отказ нашему адресу). Иначе null. Та же логика на сайте —
 * web/lib/extension-hint.ts.
 */
export function extensionLinkFor(raw: string, url: string, lang: Lang): string | null {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  if (!BROWSER_HOSTS.test(host)) return null;
  const m = messages[lang];
  const text = friendlyError(raw, lang);
  if (
    text !== m.errorLoginRequired &&
    text !== m.errorPlatformRefused &&
    text !== m.errorThreadsNoMedia &&
    text !== m.errorInstagramStory
  ) {
    return null;
  }
  return extensionPageFor(url, lang);
}

// «⬇️ Скачивание №8 097» для подписи к файлу. Номер — порядковый среди всех
// удачных скачиваний (сервер, Download.downloadNumber). Разряды — через
// неразрывный пробел: одинаково читается на всех языках и не переносится.
export function downloadNumberLine(n: unknown, lang: Lang): string | undefined {
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) return undefined;
  return messages[lang].downloadNo(String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " "));
}

// Строка «⬇️ Скачивание №8 097» в подписи — ссылка на страницу «Videoner в
// цифрах» (<сайт>/<язык>/stats). Подпись — простой текст без разметки (в ней
// чужие названия и описания), поэтому ссылку задаём отдельной сущностью
// text_link: адреса в подписи не видно, а ссылки и @-упоминания Telegram
// по-прежнему распознаёт сам (проверено отправкой 16.11.2026). Ищем ровно ту
// строку, что сами добавили, последнюю целиком: обрезанная (подпись группы у
// предела) ссылкой не станет. Смещения Telegram считает в UTF-16, как и
// строки JS; с управляющими символами в подписи (их Telegram вырезает и
// смещения бы съехали) ссылку не ставим — файл важнее.
export type CaptionEntity = { type: "text_link"; offset: number; length: number; url: string };
export type FileCaption = { text: string; entities?: CaptionEntity[] };

export function withNumberLink(text: string, numberLine: string | undefined, lang: Lang): FileCaption {
  if (!numberLine || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) return { text };
  const offset = text.lastIndexOf(numberLine);
  const end = offset + numberLine.length;
  if (offset < 0 || (offset > 0 && text[offset - 1] !== "\n") || (end < text.length && text[end] !== "\n")) return { text };
  return { text, entities: [{ type: "text_link", offset, length: numberLine.length, url: `${EXTENSION_PAGE_BASE}${sitePath(lang, "/stats")}` }] };
}
