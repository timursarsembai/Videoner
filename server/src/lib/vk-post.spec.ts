import { getPlatform } from 'src/validate/url';
import { categorizeError } from './error-category';
import { estimatePostSizes } from './file-size';
import { describeItems, hasVideoEntries, photoTargets } from './playlist';
import { fetchVkPostInfo, VK_POST_EXTRACTOR, VK_POST_NO_MEDIA_ERROR, VK_POST_UNAVAILABLE_ERROR, vkPostId, vkPostInfo, vkText, vkWallResponse } from './vk-post';

const photo = (id: number, w = 720, h = 600) => ({
  type: 'photo',
  photo: { id, owner_id: -1, sizes: [{ url: `https://cdn/${id}s`, width: 75, height: 60 }, { url: `https://cdn/${id}m`, width: w, height: h }], orig_photo: { url: `https://cdn/${id}o`, width: w, height: h } },
});
const video = (id: number, extra = {}) => ({ type: 'video', video: { id, owner_id: -1, ...extra } });
const post = (attachments: any[], extra = {}) => ({
  items: [{ id: 2, owner_id: -1, date: 5, text: 'Первая строка\nВторая', attachments, ...extra }],
  groups: [{ id: 1, name: 'Б&#1256;РІЛІ', screen_name: 'bori' }],
});
const ytdlp = (id: string) => ({ id, title: 'Ролик', extractor: 'vk', webpage_url: `https://vk.com/video${id}`, duration: 10, playlist_index: null, requested_downloads: [], thumbnail: 'https://cdn/t', formats: [{ format_id: 'url480', height: 480, ext: 'mp4' }] });
const fetchVideo = jest.fn(async (url: string) => ytdlp(/video(-?\d+_\d+)/.exec(url)![1]));
const page = (response: unknown) =>
  `<html><title>Пост</title><script>window.x={"apiPrefetchCache":[{"method":"users.get","response":["]}\\"["]},${JSON.stringify({ method: 'wall.getById', response })}],"y":1}</script>`;
const reply = (html: string, status = 200) => jest.fn(async () => new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8' } })) as any;

beforeEach(() => fetchVideo.mockClear());

describe('vkPostId', () => {
  it('узнаёт пост по прямой ссылке и поверх страницы группы', () => {
    for (const u of ['https://vk.ru/wall-1_2', 'https://vk.com/wall-1_2?reply=3', 'https://m.vk.com/wall-1_2', 'https://m.vk.ru/wall-1_2', 'https://vk.com/team?w=wall-1_2', 'https://vk.com/feed?w=wall-1_2%2Fabc']) {
      expect(vkPostId(u)).toBe('-1_2');
      expect(getPlatform(u)).toBe('vk');
    }
    expect(vkPostId('https://vk.com/wall5_6')).toBe('5_6');
  });

  it('ролик, стену целиком и чужой сайт постом не считает', () => {
    for (const u of ['https://vk.com/video-1_2', 'https://vk.com/video-1_2?w=wall-1_3', 'https://vk.com/wall-1', 'https://vk.com/team', 'https://evil.com/wall-1_2', 'https://vkvideo.ru/wall-1_2']) expect(vkPostId(u)).toBeNull();
    expect(getPlatform('https://vk.com/video-1_2')).toBe('vk');
    expect(getPlatform('https://vk.com/team')).toBeNull();
  });
});

describe('vkText', () => {
  it('раскрывает коды букв, упоминания и хэштеги группы', () => {
    expect(vkText('&#1178;аза&#1179; &amp;lt; &quot;[club1|Группа]&quot;<br>#еңбек@bori')).toBe('Қазақ &lt; "Группа"\n#еңбек');
    expect(vkText(undefined)).toBe('');
    expect(vkText('&#99999999999; &#1114112;')).toBe('&#99999999999;');
  });
});

describe('vkWallResponse', () => {
  it('достаёт ответ из середины скрипта, не спотыкаясь о скобки в строках', () => {
    expect(vkWallResponse(page(post([]))!)?.items?.[0].id).toBe(2);
    expect(vkWallResponse('<html>')).toBeNull();
    expect(vkWallResponse('"apiPrefetchCache":[{"method"')).toBeNull();
  });
});

describe('vkPostInfo', () => {
  it('только фото — плейлист из снимков в лучшем размере', async () => {
    const info = await vkPostInfo('-1_2', post([photo(1), photo(2), photo(2)]), fetchVideo);
    expect(info).toMatchObject({ _type: 'playlist', extractor: VK_POST_EXTRACTOR, title: 'Первая строка', description: 'Первая строка\nВторая', uploader: 'БӨРІЛІ', uploader_id: '-1', uploader_url: 'https://vk.com/bori' });
    expect(photoTargets(info)).toEqual([{ position: 1, url: 'https://cdn/1o' }, { position: 2, url: 'https://cdn/2o' }]);
    expect(hasVideoEntries(info)).toBe(false);
    expect(fetchVideo).not.toHaveBeenCalled();
  });

  it('фото и видео — в порядке поста', async () => {
    const info = await vkPostInfo('-1_2', post([photo(1), video(7, { access_key: 'ab12' }), photo(2)]), fetchVideo);
    expect(describeItems(info).map((i) => i.kind)).toEqual(['photo', 'video', 'photo']);
    expect(photoTargets(info).map((p) => p.position)).toEqual([1, 3]);
    expect(info.entries[1]).not.toHaveProperty('playlist_index');
    expect(info.entries[1]).not.toHaveProperty('requested_downloads');
    expect(fetchVideo).toHaveBeenCalledWith('https://vk.com/video-1_7?list=ab12');
  });

  it('один ролик — обычное видео со своим id и текстом поста', async () => {
    const info = await vkPostInfo('-1_2', post([{ type: 'clip', clip: { id: 7, owner_id: -1 } }, { type: 'audio' }]), fetchVideo);
    expect(info).toMatchObject({ id: '-1_7', extractor: 'vk', description: 'Первая строка\nВторая' });
    expect(info._type).toBeUndefined();
  });

  it('репост — вложения и текст исходной записи', async () => {
    const info = await vkPostInfo('-1_2', post(undefined as any, { text: '', copy_history: [{ id: 9, owner_id: -3, text: 'Исходный', attachments: [photo(1), photo(2)] }] }), fetchVideo);
    expect(info.entries).toHaveLength(2);
    expect(info.title).toBe('Исходный');
  });

  it('закрытый ролик не отменяет остальной пост, а единственный — отдаёт свою ошибку', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const broken = jest.fn().mockRejectedValue(new Error('ERROR: [vk] -1_7: Access restricted'));
    expect((await vkPostInfo('-1_2', post([photo(1), video(7)]), broken)).entries).toHaveLength(1);
    await expect(vkPostInfo('-1_2', post([video(7)]), broken)).rejects.toThrow('Access restricted');
    warn.mockRestore();
  });

  it('нечего скачивать или пост недоступен', async () => {
    await expect(vkPostInfo('-1_2', post([{ type: 'audio' }, video(7, { platform: 'YouTube' })]), fetchVideo)).rejects.toThrow(VK_POST_NO_MEDIA_ERROR);
    await expect(vkPostInfo('-1_2', post([], { is_deleted: true }), fetchVideo)).rejects.toThrow(VK_POST_UNAVAILABLE_ERROR);
    await expect(vkPostInfo('-1_2', { items: [] }, fetchVideo)).rejects.toThrow(VK_POST_UNAVAILABLE_ERROR);
    expect(categorizeError(VK_POST_NO_MEDIA_ERROR)).toBe('NO_VIDEO_CONTENT');
    expect(categorizeError(VK_POST_UNAVAILABLE_ERROR)).toBe('LOGIN_REQUIRED');
  });
});

describe('fetchVkPostInfo', () => {
  const url = 'https://vk.ru/wall-1_2';
  it('открывает пост на vk.com и отличает удалённый от непонятной страницы', async () => {
    const ok = reply(page(post([photo(1), photo(2)])));
    expect((await fetchVkPostInfo(url, fetchVideo, ok)).entries).toHaveLength(2);
    expect(ok.mock.calls[0][0]).toBe('https://vk.com/wall-1_2');
    await expect(fetchVkPostInfo(url, fetchVideo, reply('<title>Пост удалён | ВКонтакте</title>'))).rejects.toThrow(VK_POST_UNAVAILABLE_ERROR);
    const empty = reply('<title>VK</title>"apiPrefetchCache":[]');
    await expect(fetchVkPostInfo(url, fetchVideo, empty)).rejects.toThrow('no post data');
    expect(empty).toHaveBeenCalledTimes(4);
    const second = jest.fn().mockImplementationOnce(empty).mockImplementation(ok) as any;
    expect((await fetchVkPostInfo(url, fetchVideo, second)).entries).toHaveLength(2);
    expect(second).toHaveBeenCalledTimes(2);
    await expect(fetchVkPostInfo(url, fetchVideo, reply('', 403))).rejects.toThrow('HTTP Error 403');
  });
});

describe('estimatePostSizes', () => {
  it('складывает ролики, а без оценки хотя бы одного молчит', () => {
    const v = (tbr?: number) => ({ duration: 100, formats: [{ ext: 'mp4', height: 480, vcodec: 'h264', acodec: 'aac', filesize: tbr }] }) as any;
    const q = { video: ['480p'], audio: ['128Kbps'] };
    expect(estimatePostSizes([v(1000), v(500)], 'vk', q)).toEqual({ video: { '480p': 1500 }, audio: { '128Kbps': 2 * 128 * 125 * 100 } });
    expect(estimatePostSizes([v(1000), { formats: [] }], 'vk', q).video).toEqual({});
    expect(estimatePostSizes([], 'vk', q)).toEqual({ video: {}, audio: {} });
  });
});
