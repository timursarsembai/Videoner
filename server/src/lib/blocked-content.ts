import { contentMeta } from './content-meta';
import { mentionsIslam, topicText, topicsOf, wordsPattern, type TopicItem } from './sensitive-topics';
import type { YtdlpVideoInfo } from '../types/youtube';

// Темы, которые Videoner не скачивает (решение владельца 18.11.2026):
//   эзотерика — запрещена сразу, по строгому списку слов и авторов;
//   прочие религии, кроме ислама, — запрещены с 13.12.2026 (wouldBlockReligion),
//   до этого месяц были в тихом режиме, ошибки разобраны с владельцем.
// Слово про ислам в названии, хэштегах или имени автора разрешает видео
// всегда: так проходят исламские лекции о порче и сглазе, о других верованиях
// и диспуты с христианами. Запрещённый автор — запрещён всегда.
//
// Список слов для запрета нарочно уже, чем для подсчёта (sensitive-topics.ts):
// «магия», «руны», «медитация», «зодиак», «чакры», «гороскоп», «аффирмации»,
// «амулет», «полнолуние» встречаются в играх, фильмах и видео для сна — их
// только считаем. Слова и авторов согласовал владелец 18.11.2026.
//
// Текст ошибки — английский, бот (friendlyError), сайт (DownloadErrorToast),
// расширение (shared.js friendlyError) и журнал ошибок (error-category.ts)
// узнают его по началу «Blocked content». О теме видео человеку не говорим.
export const BLOCKED_CONTENT_ERROR = 'Blocked content: Videoner does not download this video.';

// Ники в нижнем регистре.
const BLOCKED_AUTHORS = new Set(['olga_taro_guru']);

const ESOTERIC_BLOCK = wordsPattern([
  'таро=', 'таролог', 'расклад таро', 'гадани', 'гадалк', 'гадаю=', 'погадаю', 'приворот', 'отворот', 'порча=', 'порчи=', 'порчей=',
  // «порчу» само по себе — ещё и «я всё порчу», поэтому только в сочетаниях.
  'снять порчу', 'снятие порчи', 'навести порчу', 'навели порчу', 'на порчу', 'сглаз', 'натальн', 'астролог', 'нумеролог', 'матрица судьбы', 'матрицы судьбы',
  'матрице судьбы', 'дизайн человека', 'экстрасенс', 'ясновид', 'ченнелинг', 'хиромант', 'бал ашу', 'балгер',
  // «taro» без «t» не берём: это и клубень таро, и японское имя Таро.
  'tarot', 'astrolog', 'numerolog', 'natal chart', 'human design', 'psychic', 'palmistry', 'witchcraft',
]);

export function isBlockedAuthor(...names: (string | null | undefined)[]): boolean {
  return names.some((n) => !!n && BLOCKED_AUTHORS.has(n.trim().replace(/^@/, '').toLowerCase()));
}

// null — можно качать; иначе — почему нельзя (для журнала).
export type BlockedReason = 'author' | 'esoteric' | 'religion';

export function blockedReason(item: TopicItem & { authorId?: string | null }): BlockedReason | null {
  if (isBlockedAuthor(item.author, item.authorId)) return 'author';
  const text = topicText(item);
  if (mentionsIslam(text)) return null;
  if (ESOTERIC_BLOCK.test(text)) return 'esoteric';
  return wouldBlockReligion(item) ? 'religion' : null;
}

// Не религия, хотя слово совпало (разбор тихого режима с владельцем
// 13.12.2026): фамилия Иисусов, стример Jesus AVGN, футбольный канал
// EPL Bible, «икона стиля», боевик «O Pastor das Ruas», «Монолит» из
// S.T.A.L.K.E.R. («Молитвы Монолита»), курс «История Древнего мира».
const RELIGION_EXCEPT = wordsPattern([
  'иисусов', 'jesusavgn', 'epl bible', 'икона стиля', 'иконы стиля', 'иконой стиля', 'o pastor das ruas',
  'монолит', 'stalker', 'сталкер', 'историядревнегомира', 'история древнего мира',
]);
// Авторы новостей и роликов не о вере, у которых слова совпали (владелец
// 13.12.2026): Meduza, «reshetnikovsasha» (забытая кухня), Жан Новосельцев
// (новость про менору на Майдане), Yasmin Brigitte (афиша во Флориде).
// Имя или ник в нижнем регистре.
const RELIGION_EXCEPT_AUTHORS = new Set(['meduza', 'reshetnikovsasha', 'жан новосельцев', 'yasmin brigitte']);

function religionExceptAuthor(...names: (string | null | undefined)[]): boolean {
  return names.some((n) => !!n && RELIGION_EXCEPT_AUTHORS.has(n.trim().replace(/^@/, '').toLowerCase()));
}

// Религия, кроме ислама, — запрещена (раньше был тихий режим, отсюда имя).
// Только по словам конкретных конфессий: общие «религия», «молитва»,
// «духовный» встречаются в новостях («Управление по делам религий»),
// лекциях по истории и роликах против радикализма — их только считаем.
export function wouldBlockReligion(item: TopicItem & { authorId?: string | null }): boolean {
  if (isBlockedAuthor(item.author)) return false;
  if (religionExceptAuthor(item.author, item.authorId)) return false;
  const topics = topicsOf(item);
  if (topics.includes('islam')) return false;
  if (!topics.some((t) => t === 'christianity' || t === 'judaism' || t === 'eastern')) return false;
  return !RELIGION_EXCEPT.test(topicText(item));
}

// Площадки, где описание — это подпись к посту (у Instagram название из
// yt-dlp — «Video by <ник>», а сам текст лежит в описании). У YouTube
// описание длинное и со ссылками на что угодно — его не смотрим.
const CAPTION_PLATFORMS = new Set(['instagram', 'tiktok', 'threads', 'facebook', 'twitter', 'reddit', 'pinterest', 'vk']);

// Ответ yt-dlp (одно видео или пост из нескольких) → запрещено ли.
export function blockedInfo(info: unknown, platform: string | null, url: string): BlockedReason | null {
  if (!info || typeof info !== 'object') return null;
  const meta = contentMeta(info as Partial<YtdlpVideoInfo> & Record<string, unknown>, platform, url);
  const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 3000) : '');
  const { title, description } = info as { title?: unknown; description?: unknown };
  return blockedReason({
    title: [str(title), platform && CAPTION_PLATFORMS.has(platform) ? str(description) : ''].join('\n'),
    hashtags: meta.hashtags,
    author: meta.authorName,
    authorId: meta.authorId,
  });
}

// Тихий режим для откровенного контента без пометки 18+ (владелец
// 19.11.2026): ничего не запрещаем, в дашборде видно, что было бы запрещено.
// Слова — из подписей таких роликов на X; надстрочные знаки снимаем, чтобы
// «náughty» читалось как «naughty». Значки — отдельно: перед ними часто стоит
// буква без пробела («hi😈»), а граница слова в wordsPattern это не пропустит.
const ADULT_HINT_WORDS = wordsPattern([
  'onlyfans', 'only fans', '0nlyfans', 'onlyfan=', 'fansly', 'free 0f', 'nsfw', '18+', 'twerk', 'thick=', 'thickk', 'boob', 'tits=',
  'titties', 'rackattack', 'naughty', 'horny', 'sexy', 'nude=', 'nudes', 'lingerie', 'rate me=', 'rate my outfit', 'tight fit', 'goth mommy', 'wataa',
  'эротик', 'сексуальн', 'онлифанс', 'голая', 'голой=', 'без белья', 'нижнем белье', 'нижнее белье',
]);
const ADULT_HINT_EMOJI = /😈|💦|🍑|🍆|🥵|👅|💋|🍒/u;
// «Rate my outfit 1-10», «rate the pjs 1-10» — просьба оценить себя.
const ADULT_HINT_RATE = /(?<![\p{L}\p{N}])rate(?![\p{L}\p{N}]).{0,40}(?<![\p{N}])1\s*[-–/]\s*10(?![\p{N}])/u;

export function wouldBlockAdult(item: TopicItem): boolean {
  const text = topicText(item);
  if (ADULT_HINT_EMOJI.test(text) || ADULT_HINT_RATE.test(text)) return true;
  // Знаки снимаем только с латиницы: у кириллицы «й» распалось бы в «и».
  return ADULT_HINT_WORDS.test(text.normalize('NFD').replace(/([a-z])\p{M}+/gu, '$1').normalize('NFC'));
}
