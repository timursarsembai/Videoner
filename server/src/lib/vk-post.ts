// Поле extractor у собранного здесь поста: по нему скачивание берёт готовые
// данные, а не открывает страницу через yt-dlp (download.service.ts).
export const VK_POST_EXTRACTOR = 'vk:post';

// Посты на стене ВК (владелец 10.12.2026): фото и видео одной ссылкой, как
// карусель Instagram. yt-dlp из поста берёт только видео (и музыку, которая
// нам не нужна), фото — никогда. Сами данные поста ВК кладёт на страницу, и
// видны они без входа: "apiPrefetchCache" с ответом wall.getById. Разбираем
// его и отдаём в форме ответа yt-dlp — плейлист (lib/playlist.ts): фото без
// форматов, видео — полный ответ yt-dlp про этот ролик (fetchVideo). Дальше
// всё работает как с каруселью: альбом, слайдшоу, «только звук».

const HOSTS = new Set(['vk.com', 'www.vk.com', 'm.vk.com', 'vk.ru', 'www.vk.ru', 'm.vk.ru']);

// Без обычного браузерного User-Agent ВК уводит на другую страницу.
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// Репост добавляет к своим вложениям чужие — больше двух альбомов не берём.
const MAX_ITEMS = 20;
const PARALLEL = 3;
const PAGE_ATTEMPTS = 4;
const TITLE_LENGTH = 100;

// Тексты узнают бот (bot/src/helpers.ts friendlyError), сайт
// (web/components/common/DownloadErrorToast.tsx) и журнал ошибок
// (lib/error-category.ts). Слов «private», «log in» в них нет нарочно: вход
// человека тут не используется, и предлагать подключить аккаунт незачем.
export const VK_POST_UNAVAILABLE_ERROR =
  'VK post unavailable: it was deleted or only members and friends can see it.';
export const VK_POST_NO_MEDIA_ERROR = 'VK post without media: there are no photos or videos to download.';

// «-123_456» из vk.com/wall-123_456 и из vk.com/группа?w=wall-123_456 (так
// ВК открывает пост поверх страницы группы). null — ссылка не на пост.
export function vkPostId(url: string): string | null {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || !HOSTS.has(u.hostname.toLowerCase())) return null;
    const inPath = /^\/wall(-?\d+_\d+)\/?$/i.exec(u.pathname);
    if (inPath) return inPath[1];
    // Ролик, открытый поверх поста, — это ролик (isVkUrl), а не пост.
    if (/^\/(video|clip)-?\d+_\d+/i.test(u.pathname)) return null;
    return /^wall(-?\d+_\d+)(?!\d)/i.exec(u.searchParams.get('w') ?? '')?.[1] ?? null;
  } catch {
    return null;
  }
}

type VkPhotoSize = { url?: string; width?: number; height?: number };
type VkAttachment = {
  type?: string;
  photo?: { id?: number; owner_id?: number; sizes?: VkPhotoSize[]; orig_photo?: VkPhotoSize };
  video?: VkVideo;
  clip?: VkVideo;
};
type VkVideo = { id?: number; owner_id?: number; access_key?: string; platform?: string };
type VkPost = {
  id?: number;
  owner_id?: number;
  from_id?: number;
  date?: number;
  is_deleted?: boolean;
  text?: string;
  attachments?: VkAttachment[];
  copy_history?: VkPost[];
};
export type VkWallResponse = {
  items?: VkPost[];
  groups?: { id?: number; name?: string; screen_name?: string }[];
  profiles?: { id?: number; first_name?: string; last_name?: string; screen_name?: string }[];
};

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…',
};

// Буквы, которых нет в windows-1251 (казахские, эмодзи), ВК пишет кодами
// «&#1178;». Упоминания «[club1|Группа]» и хэштеги «#тег@группа» — к виду,
// в котором их видно на странице.
export function vkText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (all, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? all;
      const code = dec ? Number(dec) : parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/\[(?:club|public|event|id)\d+(?::[^\]|]*)?\|([^\]]+)\]/g, '$1')
    .replace(/(#[\p{L}\p{M}\p{N}_]+)@[\w.]+/gu, '$1')
    .trim();
}

// Ответ wall.getById со страницы. null — данных на странице нет.
export function vkWallResponse(html: string): VkWallResponse | null {
  const key = '"apiPrefetchCache":';
  const at = html.indexOf(key);
  if (at < 0) return null;
  const json = balancedArray(html, at + key.length);
  if (!json) return null;
  try {
    const calls = JSON.parse(json) as { method?: string; response?: VkWallResponse }[];
    return calls.find((c) => c?.method === 'wall.getById')?.response ?? null;
  } catch {
    return null;
  }
}

// Массив JSON от первой «[» до парной «]»: он лежит посреди скрипта, и где
// кончается, знает только счёт скобок вне строк.
function balancedArray(text: string, from: number): string | null {
  let start = from;
  while (/\s/.test(text[start] ?? '')) start++;
  if (text[start] !== '[') return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

function bestPhoto(photo: VkAttachment['photo']): VkPhotoSize | null {
  const sizes = [...(photo?.sizes ?? []), ...(photo?.orig_photo ? [photo.orig_photo] : [])].filter((s) => /^https:\/\//.test(s?.url ?? ''));
  // Оригинал — последний: при равном размере берём его.
  return sizes.reduce<VkPhotoSize | null>(
    (best, s) => (!best || (s.width ?? 0) * (s.height ?? 0) >= (best.width ?? 0) * (best.height ?? 0) ? s : best),
    null,
  );
}

function ownerOf(id: number | undefined, response: VkWallResponse): { name?: string; url?: string } {
  if (!id) return {};
  if (id < 0) {
    const g = response.groups?.find((x) => x.id === -id);
    return { name: vkText(g?.name) || undefined, url: `https://vk.com/${g?.screen_name || `club${-id}`}` };
  }
  const p = response.profiles?.find((x) => x.id === id);
  const name = vkText([p?.first_name, p?.last_name].filter(Boolean).join(' '));
  return { name: name || undefined, url: `https://vk.com/${p?.screen_name || `id${id}`}` };
}

function titleOf(text: string, author: string | undefined): string {
  const line = text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  if (!line) return author ? `VK · ${author}` : 'VK post';
  const chars = [...line];
  if (chars.length <= TITLE_LENGTH) return line;
  const cut = chars.slice(0, TITLE_LENGTH).join('');
  return `${cut.replace(/\s+\S*$/, '') || cut}…`;
}

// Ролик с другой площадки (YouTube, Rutube), вставленный в пост: ВК его только
// показывает, а качать чужую площадку надо её же ссылкой.
const isExternal = (v: VkVideo | undefined) => Boolean(v?.platform) && !/^vk/i.test(v!.platform!);

// Ответ yt-dlp про отдельный ролик несёт и его прошлую роль: пустой номер в
// плейлисте (файл вышел бы «NA» вместо «01») и уже выбранные форматы. В
// элементе поста этому не место.
function asEntry(info: any): any {
  return Object.fromEntries(Object.entries(info).filter(([key]) => !/^(playlist|n_entries|requested_|_version$|_?filename$)/.test(key)));
}

export async function vkPostInfo(
  postId: string,
  response: VkWallResponse | null,
  fetchVideo: (url: string) => Promise<any>,
): Promise<any> {
  const post = response?.items?.find((p) => `${p.owner_id}_${p.id}` === postId) ?? response?.items?.[0];
  if (!response || !post || post.is_deleted) throw new Error(VK_POST_UNAVAILABLE_ERROR);

  // Репост: свои вложения, за ними — вложения исходной записи.
  const chain = [post, ...(post.copy_history ?? [])];
  const seen = new Set<string>();
  const media = chain
    .flatMap((p) => p.attachments ?? [])
    .map((a) => {
      const photo = a.type === 'photo' ? bestPhoto(a.photo) : null;
      if (photo) return { key: `photo${a.photo!.owner_id}_${a.photo!.id}`, photo };
      const video = a.type === 'video' ? a.video : a.type === 'clip' ? a.clip : undefined;
      if (!video?.id || !video.owner_id || isExternal(video)) return null;
      return { key: `video${video.owner_id}_${video.id}`, video };
    })
    .filter((m) => m !== null && !seen.has(m.key) && Boolean(seen.add(m.key)))
    .slice(0, MAX_ITEMS) as { key: string; photo?: VkPhotoSize; video?: VkVideo }[];
  if (!media.length) throw new Error(VK_POST_NO_MEDIA_ERROR);

  const text = chain.map((p) => vkText(p.text)).filter(Boolean).join('\n\n');
  const author = ownerOf(post.owner_id, response);
  const title = titleOf(text, author.name);

  let firstError: unknown;
  const entryOf = async ({ key, photo, video }: (typeof media)[number]) => {
    if (photo) {
      const thumbnail = { url: photo.url, width: photo.width, height: photo.height };
      return { id: key, title, formats: [], width: photo.width, height: photo.height, thumbnail: photo.url, thumbnails: [thumbnail] };
    }
    // Ключ доступа нужен роликам, которых нет в открытом списке группы.
    const accessKey = /^[\da-f]+$/i.test(video!.access_key ?? '') ? `?list=${video!.access_key}` : '';
    try {
      const info = await fetchVideo(`https://vk.com/${key}${accessKey}`);
      return info?.formats?.length ? info : null;
    } catch (error) {
      // Один закрытый ролик не отменяет остальной пост.
      console.warn(`[vk-post] ${postId}: ${key} не открылся:`, error instanceof Error ? error.message.slice(0, 200) : error);
      firstError ??= error;
      return null;
    }
  };
  // Каждый ролик — отдельный запуск yt-dlp: по три сразу, а не все двадцать.
  const entries: any[] = [];
  for (let i = 0; i < media.length; i += PARALLEL) {
    entries.push(...(await Promise.all(media.slice(i, i + PARALLEL).map(entryOf))).filter(Boolean));
  }
  if (!entries.length) throw firstError ?? new Error(VK_POST_NO_MEDIA_ERROR);

  // Один ролик и больше ничего — это просто видео: со своим id (общий кеш с
  // прямой ссылкой на него), размером и выбором качества.
  if (entries.length === 1 && entries[0].formats.length) {
    return { ...entries[0], description: text || entries[0].description };
  }

  return {
    _type: 'playlist',
    id: `wall${postId}`,
    title,
    description: text,
    extractor: VK_POST_EXTRACTOR,
    extractor_key: 'VKPost',
    webpage_url: `https://vk.com/wall${postId}`,
    uploader: author.name,
    uploader_id: post.owner_id ? String(post.owner_id) : undefined,
    uploader_url: author.url,
    timestamp: post.date,
    thumbnail: entries[0].thumbnail,
    entries: entries.map(asEntry),
  };
}

async function fetchPage(postId: string, fetchImpl: typeof fetch): Promise<string> {
  const response = await fetchImpl(`https://vk.com/wall${postId}`, {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'ru,en;q=0.8' },
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 404) throw new Error(VK_POST_UNAVAILABLE_ERROR);
  if (!response.ok) throw new Error(`ERROR: [vk:post] ${postId}: HTTP Error ${response.status}`);
  const charset = /charset=([\w-]+)/i.exec(response.headers.get('content-type') ?? '')?.[1] ?? 'windows-1251';
  return new TextDecoder(charset).decode(await response.arrayBuffer());
}

export async function fetchVkPostInfo(
  url: string,
  fetchVideo: (url: string) => Promise<any>,
  fetchImpl: typeof fetch = fetch,
): Promise<any> {
  const postId = vkPostId(url);
  if (!postId) throw new Error('Not a VK post URL');
  // Примерно каждый пятый раз ВК отдаёт прежнюю вёрстку, где данных нет
  // (замер 10.12.2026: 3 из 16), — открываем страницу ещё раз.
  for (let attempt = 1; attempt <= PAGE_ATTEMPTS; attempt++) {
    const html = await fetchPage(postId, fetchImpl);
    const response = vkWallResponse(html);
    // Без данных бывает и страница «Пост удалён» — это ответ, а не сбой.
    if (response || /<title>[^<]*(?:удал[её]н|deleted)/i.test(html)) return vkPostInfo(postId, response, fetchVideo);
  }
  // ВК изменил разметку или не пустил: это наша поломка, и в журнале она не
  // должна выглядеть удалённым постом.
  throw new Error(`ERROR: [vk:post] ${postId}: no post data on the page`);
}
