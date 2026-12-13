import { BLOCKED_CONTENT_ERROR, blockedInfo, blockedReason, wouldBlockAdult, wouldBlockReligion } from './blocked-content';
import { categorizeError } from './error-category';

describe('blockedReason — эзотерика', () => {
  it('запрещает по строгим словам', () => {
    for (const title of [
      'Расклад таро на неделю',
      'Как снять порчу и сглаз',
      'Приворот на любовь',
      'Натальная карта: разбор',
      'Астролог о 2027 годе',
      'Матрица судьбы по дате рождения',
      'Daily tarot reading',
      'Бал ашу: не істеу керек',
    ]) {
      expect(blockedReason({ title })).toBe('esoteric');
    }
    expect(blockedReason({ title: 'Видео', hashtags: ['таролог'] })).toBe('esoteric');
  });

  it('запрещённого автора — всегда, даже со словами про ислам', () => {
    expect(blockedReason({ title: 'Video by olga_taro_guru', author: 'olga_taro_guru' })).toBe('author');
    expect(blockedReason({ title: 'Иншаллах всё будет', author: 'Olga_Taro_Guru' })).toBe('author');
  });

  it('слово про ислам разрешает', () => {
    expect(blockedReason({ title: 'Порча и сглаз в исламе — лекция устаза' })).toBeNull();
    expect(blockedReason({ title: 'Гадание запрещено в Коране' })).toBeNull();
  });

  it('спорные слова не запрещают', () => {
    for (const title of [
      'Магия вне Хогвартса',
      'Руны в Skyrim',
      'Медитация для сна',
      'Зодиак (фильм, 2007)',
      'Гороскоп-мем',
      'Тарантино: лучшие сцены',
      'Таророма vlog',
      'Psycho Killer',
      'Испорченный телефон',
      'Сглаживание шрифтов',
      'Я всё порчу — влог',
      'Taro milk tea recipe',
      'Taro Aso interview',
    ]) {
      expect(blockedReason({ title })).toBeNull();
    }
  });
});

describe('blockedInfo — ответ yt-dlp', () => {
  it('Instagram: автор из заголовка «Video by»', () => {
    expect(blockedInfo({ title: 'Video by olga_taro_guru' }, 'instagram', 'https://www.instagram.com/reel/X/')).toBe('author');
  });
  it('хэштеги из описания тоже учитываются', () => {
    expect(blockedInfo({ title: 'Неделя', description: '#таро #расклад' }, 'tiktok', 'https://www.tiktok.com/@a/video/1')).toBe('esoteric');
  });
  it('Instagram: подпись из описания', () => {
    expect(blockedInfo({ title: 'Video by someone', description: 'Расклад таро на неделю' }, 'instagram', 'https://www.instagram.com/reel/X/')).toBe('esoteric');
  });
  it('YouTube: описание не смотрим', () => {
    expect(blockedInfo({ title: 'Обзор фильма', description: 'астрология и всё такое' }, 'youtube', 'https://youtu.be/x')).toBeNull();
  });
  it('обычное видео проходит', () => {
    expect(blockedInfo({ title: 'Рецепт плова' }, 'youtube', 'https://youtu.be/x')).toBeNull();
    expect(blockedInfo(null, 'youtube', 'https://youtu.be/x')).toBeNull();
  });
});

describe('wouldBlockReligion — тихий режим', () => {
  it('другая религия без ислама — было бы запрещено', () => {
    expect(wouldBlockReligion({ title: 'Проповедь пастора о Библии' })).toBe(true);
    expect(wouldBlockReligion({ title: 'Буддизм: основы' })).toBe(true);
  });
  it('ислам или диспут с исламом — нет', () => {
    expect(wouldBlockReligion({ title: 'Коран о пророках' })).toBe(false);
    expect(wouldBlockReligion({ title: 'Диспут: мусульманин и христианин об Иисусе' })).toBe(false);
    expect(wouldBlockReligion({ title: 'Рецепт плова' })).toBe(false);
  });
  it('ошибки, найденные в тихом режиме 13.12.2026, — нет', () => {
    for (const item of [
      { title: 'Еду я в автобусе', author: 'Игорь Иисусов' },
      { title: 'anlaaa', author: 'rabbimaliyev' },
      { title: 'Video by insta.krishnasharma2', author: 'insta.krishnasharma2' },
      { title: 'EPL Bible - That defensive line by Man United', author: 'EPL Bible' },
      { title: '#jesusavgn #новости', hashtags: ['jesusavgn'] },
      { title: 'икона стиля #юморист' },
      { title: 'O Pastor das Ruas', hashtags: ['suspense', 'vingança'] },
      { title: 'Молитвы Монолита', hashtags: ['проповедник', 'молитвенник', 'монолитовец'] },
      { title: 'История Древнего мира. #54. Зарождение христианства', hashtags: ['историядревнегомира', 'христианство'] },
      { title: 'Сегодня рассказываем, как Управление по делам религий заключило договоры' },
      { title: 'Video by cherny_minbar_', hashtags: ['радикализм', 'религиозныйрадикализм'] },
    ]) expect(wouldBlockReligion(item)).toBe(false);
  });
  it('а христианские песни и проповеди — по-прежнему да', () => {
    expect(wouldBlockReligion({ title: 'Святый | Holy | M.Worship', hashtags: ['прославление', 'церковь'] })).toBe(true);
    expect(wouldBlockReligion({ title: 'Video by lakirie_rain_07', hashtags: ['christiantiktok', 'jesuslovesyou'] })).toBe(true);
    expect(wouldBlockReligion({ title: 'Krishna bhajan', hashtags: ['krishna'] })).toBe(true);
  });
});

it('журнал ошибок узнаёт отказ по теме', () => {
  expect(categorizeError(BLOCKED_CONTENT_ERROR)).toBe('BLOCKED_CONTENT');
});

describe('wouldBlockAdult', () => {
  it('ловит слова и значки из подписей откровенных роликов', () => {
    expect(wouldBlockAdult({ title: 'Kiara McKnight - link, get náughty, and make a video worth replaying 😈🎥' })).toBe(true);
    expect(wouldBlockAdult({ title: 'Mia brookes - Damn im so thickkk' })).toBe(true);
    expect(wouldBlockAdult({ title: 'Rate me 1-10' })).toBe(true);
    expect(wouldBlockAdult({ title: 'hey @grok rate the pjs 1-10' })).toBe(true);
    expect(wouldBlockAdult({ title: 'hi', author: 'Sisi💕 (FREE 0F)' })).toBe(true);
    expect(wouldBlockAdult({ title: 'девушка в нижнем белье' })).toBe(true);
    expect(wouldBlockAdult({ title: 'нашли её голой' })).toBe(true);
  });

  it('не трогает обычные ролики', () => {
    expect(wouldBlockAdult({ title: 'EuroFoot - Edwin van der Sar pulling off these great saves at the age of 56!' })).toBe(false);
    expect(wouldBlockAdult({ title: 'Free of charge: how to rate my code' })).toBe(false);
    expect(wouldBlockAdult({ title: 'Top 10 goals of 2026' })).toBe(false);
    expect(wouldBlockAdult({ title: 'Голосование за лучший гол недели' })).toBe(false);
    expect(wouldBlockAdult({ title: 'The thickness of the ice' })).toBe(false);
  });
});

describe('запрет религий (с 13.12.2026)', () => {
  it('религия, кроме ислама, — запрещена', () => {
    expect(blockedReason({ title: 'Проповедь пастора о Библии' })).toBe('religion');
    expect(blockedInfo({ title: 'Video by x', description: '#christiantiktok #jesuslovesyou' }, 'tiktok', 'https://www.tiktok.com/@x/video/1')).toBe('religion');
  });
  it('ислам и обычные видео — нет', () => {
    expect(blockedReason({ title: 'Диспут: мусульманин и христианин об Иисусе' })).toBeNull();
    expect(blockedReason({ title: 'Рецепт плова' })).toBeNull();
  });
  it('новостные авторы из разбора — нет', () => {
    expect(blockedReason({ title: 'Он помогал в монастырях писать иконы', author: 'Meduza' })).toBeNull();
    expect(blockedReason({ title: 'Что ели наши предки: монастырь, патриарх', author: 'reshetnikovsasha' })).toBeNull();
    expect(blockedReason({ title: 'Активіст загасив ханукальну менору', hashtags: ['ханука'], author: 'Жан Новосельцев' })).toBeNull();
    expect(blockedReason({ title: 'Upcoming Event near the church', author: 'Yasmin Brigitte' })).toBeNull();
    expect(blockedInfo({ title: 'Иконы и монастырь', uploader_id: 'meduza' }, 'youtube', 'https://www.youtube.com/watch?v=x')).toBeNull();
  });
  it('эзотерика по-прежнему — esoteric', () => {
    expect(blockedReason({ title: 'Расклад таро' })).toBe('esoteric');
  });
});
