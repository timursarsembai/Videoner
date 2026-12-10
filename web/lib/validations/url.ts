import { Platform } from "@/types";

export const isValidUrl = (url: string) => {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
};

export const isYoutubeUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    // Handle all YouTube domains and formats
    const validDomains = [
      "youtube.com",
      "www.youtube.com",
      "youtu.be",
      "m.youtube.com",
      "music.youtube.com",
      "gaming.youtube.com",
    ];

    // Check if it's a valid YouTube domain
    if (!validDomains.includes(hostname)) {
      return false;
    }

    // Handle different URL patterns
    if (hostname === "youtu.be") {
      // Short URLs must have a video ID
      return urlObj.pathname.length > 1;
    } else {
      // Regular YouTube URLs
      const validPaths = ["/watch", "/shorts", "/live", "/playlist", "/embed"];
      const path = urlObj.pathname.toLowerCase();

      // For watch URLs, must have a video ID
      if (path === "/watch") {
        return urlObj.searchParams.has("v");
      }

      // Плейлист: /playlist?list=… — без пути после /playlist.
      if (path === "/playlist" || path === "/playlist/") {
        return urlObj.searchParams.has("list");
      }

      // For other valid paths, must have content after the path
      if (validPaths.some((p) => path.startsWith(p))) {
        return path.length > validPaths.find((p) => path.startsWith(p))!.length;
      }
    }

    return false;
  } catch {
    return false;
  }
};
export const isFacebookUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    // Handle all Facebook domains
    const validDomains = [
      "facebook.com",
      "www.facebook.com",
      "web.facebook.com",
      "m.facebook.com",
      "fb.watch",
    ];

    if (!validDomains.includes(hostname)) {
      return false;
    }

    // Handle different URL patterns
    // /share/... — общий шаринг-редиректор Facebook (/share/v/ для видео,
    // /share/r/ для reels, /share/p/ для постов); реальный тип контента
    // виден только после редиректа, поэтому здесь принимаем весь префикс
    // и оставляем финальную проверку "это вообще видео?" на yt-dlp.
    const validPaths = [
      "/watch",
      "/videos",
      "/reel",
      "/story",
      "/groups",
      "/share/",
    ];
    const path = urlObj.pathname.toLowerCase();

    // For watch URLs
    if (path.startsWith("/watch")) {
      return urlObj.searchParams.has("v");
    }

    // For other valid paths, must have content after the path
    return validPaths.some((p) => path.startsWith(p) && path.length > p.length);
  } catch {
    return false;
  }
};

export const isInstagramUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    // Handle all Instagram domains
    const validDomains = [
      "instagram.com",
      "www.instagram.com",
      "m.instagram.com",
    ];

    if (!validDomains.includes(hostname)) {
      return false;
    }

    // Handle different URL patterns
    // /share/<код> — ссылки «Поделиться» Android-приложения; сервер раскрывает
    // их в ссылку на пост (server/src/lib/instagram-share.ts).
    const validPaths = ["/p/", "/reel/", "/reels/", "/tv/", "/stories/", "/share/"];
    const path = urlObj.pathname.toLowerCase();

    // Must have content after valid paths
    return validPaths.some((p) => path.startsWith(p) && path.length > p.length);
  } catch {
    return false;
  }
};

export const isTikTokUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    // Handle all TikTok domains
    const validDomains = [
      "tiktok.com",
      "www.tiktok.com",
      "m.tiktok.com",
      "vm.tiktok.com",
      "vt.tiktok.com",
    ];

    if (!validDomains.includes(hostname)) {
      return false;
    }

    // Handle different URL patterns
    const path = urlObj.pathname.toLowerCase();

    // Кнопка «Поделиться» в приложении отдаёт короткую ссылку вида
    // vt.tiktok.com/ZSVA5W8ky/ или vm.tiktok.com/ZMxxxxxxx/ — голый код, без
    // /t/ и без имени автора. Такие ссылки мы отвергали как невалидные ещё до
    // сервера: домен vt.tiktok.com в списке отсутствовал вовсе, а путь не
    // подходил ни под один шаблон ниже. То есть самый ходовой способ поделиться
    // видео с телефона у нас не работал (найдено 19.08.2026). yt-dlp такие
    // ссылки разворачивает сам, от нас нужно только не отбросить их на входе.
    const isShortHost =
      hostname === "vm.tiktok.com" || hostname === "vt.tiktok.com";
    if (isShortHost) {
      return /^\/[\w.-]+\/?$/.test(path) && path.length > 1;
    }

    // TikTok video pattern: /@username/video/1234567890
    // Фото-пост: /@username/photo/1234567890 (server/src/lib/tiktok-photo.ts).
    if (path.match(/^\/@[\w.-]+\/(video|photo)\/\d+/)) {
      return true;
    }

    // Short URL pattern: /t/1234567890
    if (path.match(/^\/t\/[\w]+/)) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
};

export const isTwitterUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    // Handle all Twitter domains
    const validDomains = [
      "twitter.com",
      "www.twitter.com",
      "mobile.twitter.com",
      "x.com",
      "www.x.com",
    ];

    if (!validDomains.includes(hostname)) {
      return false;
    }

    // Handle different URL patterns
    const path = urlObj.pathname.toLowerCase();

    // Twitter status pattern: /username/status/1234567890
    return path.match(/^\/[\w]+\/status\/\d+/) !== null;
  } catch {
    return false;
  }
};

export const isVimeoUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    // Handle all Vimeo domains
    const validDomains = ["vimeo.com", "www.vimeo.com", "player.vimeo.com"];

    if (!validDomains.includes(hostname)) {
      return false;
    }

    const path = urlObj.pathname.toLowerCase();

    // player.vimeo.com/video/123456789
    if (hostname === "player.vimeo.com") {
      return /^\/video\/\d+/.test(path);
    }

    // vimeo.com/123456789, vimeo.com/channels/x/123456789,
    // vimeo.com/groups/x/videos/123456789
    return /\/\d+(\/|$)/.test(path);
  } catch {
    return false;
  }
};

export const isVkUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    const validDomains = [
      "vk.com",
      "www.vk.com",
      "m.vk.com",
      "vk.ru",
      "www.vk.ru",
      "m.vk.ru",
      "vkvideo.ru",
      "www.vkvideo.ru",
    ];

    if (!validDomains.includes(hostname)) {
      return false;
    }

    const path = urlObj.pathname.toLowerCase();

    // vk.com/video-12345_67890, vk.com/clip12345_67890
    if (/^\/(video|clip)-?\d+_\d+/.test(path)) return true;

    // Пост на стене: фото и видео (server/src/lib/vk-post.ts) — по своей
    // ссылке или открытый поверх страницы группы (?w=wall-1_2).
    if (hostname.endsWith("vkvideo.ru")) return false;
    return (
      /^\/wall-?\d+_\d+\/?$/.test(path) ||
      /^wall-?\d+_\d+/i.test(urlObj.searchParams.get("w") ?? "")
    );
  } catch {
    return false;
  }
};

export const isRutubeUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    const validDomains = ["rutube.ru", "www.rutube.ru"];

    if (!validDomains.includes(hostname)) {
      return false;
    }

    const path = urlObj.pathname.toLowerCase();

    // rutube.ru/video/<hash>/, rutube.ru/play/embed/<hash>, rutube.ru/shorts/<hash>/
    return /^\/(video|play\/embed|shorts)\/[\w-]+/.test(path);
  } catch {
    return false;
  }
};

export const isOkRuUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    const validDomains = ["ok.ru", "www.ok.ru", "m.ok.ru"];

    if (!validDomains.includes(hostname)) {
      return false;
    }

    const path = urlObj.pathname.toLowerCase();

    // ok.ru/video/1234567890, ok.ru/videoembed/1234567890
    return /^\/video(embed)?\/\d+/.test(path);
  } catch {
    return false;
  }
};

export const isPinterestUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    // pin.it — короткие ссылки, ведут на конкретный пин без /pin/<id> в пути
    if (hostname === "pin.it") {
      return urlObj.pathname.length > 1;
    }

    // pinterest.com и локализованные домены (pinterest.co.uk, pinterest.de, ...)
    if (!/^(www\.)?pinterest\.[a-z.]{2,}$/.test(hostname)) {
      return false;
    }

    const path = urlObj.pathname.toLowerCase();

    // pinterest.com/pin/1234567890/
    return /^\/pin\/\d+/.test(path);
  } catch {
    return false;
  }
};

export const isThreadsUrl = (url: string) => {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();

    const validDomains = [
      "threads.net",
      "www.threads.net",
      "threads.com",
      "www.threads.com",
    ];

    if (!validDomains.includes(hostname)) {
      return false;
    }

    // Путь НЕ приводим к нижнему регистру, в отличие от соседних платформ:
    // код поста регистрозависим (DbwCL-biqRV), и потерять регистр здесь —
    // значит отдать дальше ссылку на несуществующий пост.
    const path = urlObj.pathname;

    // threads.com/@user/post/<code>, короткие threads.net/t/<code> и ссылки
    // «Поделиться» из мобильного приложения threads.com/share/<code> —
    // у последних код свой, не совпадающий с кодом поста (см. плагин yt-dlp).
    return /^\/(@[^/]+\/post|t|share)\/[\w-]+/.test(path);
  } catch {
    return false;
  }
};

// Список площадок здесь, а НЕ через config/downloaders, хотя порядок тот же.
// Причина не в красоте: downloaders импортирует валидаторы отсюда, а detectPlatform
// импортировал downloaders — получался цикл. В сборке страниц он до поры сходил
// с рук, а в edge-бандле middleware (ссылки-префиксы) развалился на инициализации
// модуля: «ReferenceError: Cannot access 'e5' before initialization», 500 на
// каждый запрос. Односторонняя зависимость (downloaders -> url) цикл убирает
// совсем, а не маскирует.
//
// Порядок повторяет config/downloaders — он же порядок проверки на сервере
// (server/src/validate/url.ts getPlatform). Площадки не пересекаются по доменам,
// так что порядок влияет только на скорость, но пусть везде будет одинаковый.
export const isRedditUrl = (url: string) => {
  try {
    const u = new URL(url);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    if (u.hostname === "redd.it") return /^\/[a-z0-9]+\/?$/i.test(u.pathname);
    if (!/^(?:(?:www|old|m|np|new)\.)?reddit\.com$/i.test(u.hostname)) return false;
    return /^\/(?:r\/[^/]+\/|user\/[^/]+\/)?comments\/[a-z0-9]+(?:\/|$)/i.test(u.pathname) ||
      /^\/r\/[^/]+\/s\/[a-z0-9_-]+\/?$/i.test(u.pathname);
  } catch { return false; }
};

const PLATFORM_MATCHERS: readonly [Platform, (url: string) => boolean][] = [
  ["youtube", isYoutubeUrl],
  ["tiktok", isTikTokUrl],
  ["instagram", isInstagramUrl],
  ["threads", isThreadsUrl],
  ["reddit", isRedditUrl],
  ["facebook", isFacebookUrl],
  ["twitter", isTwitterUrl],
  ["pinterest", isPinterestUrl],
  ["vk", isVkUrl],
  ["vimeo", isVimeoUrl],
  ["rutube", isRutubeUrl],
  ["okru", isOkRuUrl],
];

export const detectPlatform = (url: string): Platform | null => {
  if (!isValidUrl(url)) return null;

  const match = PLATFORM_MATCHERS.find(([, isUrlValid]) => isUrlValid(url));
  return match ? match[0] : null;
};
