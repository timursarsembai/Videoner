'use strict';

/**
 * Резервный резолвер Threads.
 *
 * Основной путь (плагин yt-dlp, server/ytdlp-plugins/threads) берёт данные из
 * server-side рендера, который Meta отдаёт по UA поискового робота. Путь живой,
 * но держится на том, что Meta не сверяет этот UA с reverse DNS. Начнёт сверять —
 * он умрёт без предупреждения, и тогда работает этот контейнер.
 *
 * Здесь важны два замера от 10.08.2026.
 *
 * Настоящему браузеру с IP дата-центра Threads отдаёт заглушку «The link's not
 * working or the page is gone» — пустую страницу вместо поста. Через резидентный
 * прокси тот же Chromium открывает пост нормально. Поэтому прокси тут не опция,
 * а условие работы: без него резерв бесполезен.
 *
 * И тогда данные лежат прямо в HTML страницы, теми же блоками data-sjs, что и в
 * SSR для робота, — перехватывать GraphQL не нужно. Читаем блоки из готового DOM
 * и отдаём плагину узел поста, который он разбирает тем же кодом, что и SSR.
 *
 * Два пути ломаются по разным причинам (один — от сверки UA робота, другой — от
 * репутации IP), в этом и смысл резерва: общей точки отказа у них нет.
 *
 * Сюда же уходят короткие ссылки /t/CODE: их SSR не отдаёт ни при каком UA.
 *
 * Chromium поднимается только по требованию и гасится после простоя — держать
 * браузер в памяти ради резерва, который в норме не нужен, незачем.
 */

const http = require('http');
const { chromium } = require('playwright');

const PORT = Number(process.env.PORT || 4417);
const NAV_TIMEOUT_MS = Number(process.env.NAV_TIMEOUT_MS || 45000);
// Отдельный, более короткий срок на появление данных в DOM. Живой пост
// отдаётся за 2–4 секунды, так что ждать дольше смысла нет: если данных не
// появилось, помогает не терпение, а новая попытка с чистого контекста.
const EXTRACT_TIMEOUT_MS = Number(process.env.EXTRACT_TIMEOUT_MS || 12000);
// Неудачная попытка теперь обрывается на заглушке за пару секунд, а не
// досиживает таймаут, поэтому попыток можно позволить больше.
const ATTEMPTS = Number(process.env.ATTEMPTS || 5);
const IDLE_SHUTDOWN_MS = Number(process.env.IDLE_SHUTDOWN_MS || 5 * 60 * 1000);
// Прокси несколько (THREADS_PROXY_URLS через запятую — тот же список, что у
// сервера; без него один THREADS_PROXY_URL). Работаем через текущий, а после
// неудачной попытки следующая идёт уже через другой: 10.11.2026 YouTube
// заблокировал единственный прокси, и держать резолвер на одном адресе —
// та же уязвимость. Удачный прокси остаётся текущим.
// Разбор — как у сервера (server/src/lib/proxy-pool.ts): кавычки срезаем,
// повторы убираем, а если список после чистки пуст — берём одиночный адрес.
function parseProxies(list, single) {
  const clean = (value) => value.trim().replace(/^['"]|['"]$/g, '').trim();
  const fromList = (list || '').split(',').map(clean).filter(Boolean);
  const all = fromList.length ? fromList : [clean(single || '')].filter(Boolean);
  return [...new Set(all)];
}
const PROXIES = parseProxies(process.env.THREADS_PROXY_URLS, process.env.THREADS_PROXY_URL);
const PROXY_URL = PROXIES[0] || '';
let proxyIndex = 0;

// Три формы адреса: канонический пост, короткая ссылка /t/ и ссылка
// «Поделиться» /share/ из мобильного приложения. У последней код СВОЙ и с
// кодом поста не совпадает — настоящий берётся из og:url уже на странице.
const POST_RE = /^\/(?:@([^/?#]+)\/post|t|share)\/([A-Za-z0-9_-]+)/;
const SHARE_RE = /^\/share\//;

// Обычный браузерный UA: здесь мы и есть браузер, притворяться роботом не нужно
// (и вредно — роботам Meta отдаёт другую страницу).
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

let browser = null;
let idleTimer = null;

function proxyConfig() {
  if (!PROXIES.length) return undefined;
  const u = new URL(PROXIES[proxyIndex % PROXIES.length]);
  return {
    server: `${u.protocol}//${u.hostname}:${u.port}`,
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  browser = await chromium.launch({
    // Chromium в контейнере без своего пользователя и без большого /dev/shm:
    // без этих флагов он падает на старте.
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    proxy: proxyConfig(),
  });
  return browser;
}

async function closeBrowser() {
  if (!browser) return;
  const b = browser;
  browser = null;
  await b.close().catch(() => {});
}

function touchIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (browser) {
      await closeBrowser();
      console.log('Chromium закрыт после простоя');
    }
  }, IDLE_SHUTDOWN_MS);
  idleTimer.unref();
}

/**
 * Достаём узел поста из блоков data-sjs готовой страницы.
 *
 * Выполняется внутри вкладки: textContent отдаёт уже раскодированный JSON, так
 * что возни с HTML-сущностями (из-за которых иначе ломаются ссылки CDN с &amp;
 * в параметрах) здесь просто нет.
 *
 * Сверка по code обязательна. На несуществующий или удалённый пост Threads не
 * отдаёт 404, а молча показывает посторонние — без сверки резолвер вернул бы
 * чужое видео. На странице поста рядом лежат ещё и «похожие треды», так что
 * взять первое попавшееся видео тем более нельзя.
 *
 * Совпадений по коду в разметке несколько, и они разной полноты: у карусели
 * рядом лежит «худой» двойник с одной обложкой. Первый попавшийся брать нельзя —
 * отдали бы одну картинку вместо шести файлов, поэтому выбираем содержательного.
 */
function extractInPage(code) {
  // Заглушка, которую Threads показывает вместо поста, когда решил нам его не
  // отдавать. Отличить её важно: без этого каждая неудачная попытка досиживала
  // весь таймаут, и три попытки складывались в минуту с лишним, хотя ответ был
  // ясен на второй секунде.
  const text = document.body ? document.body.innerText : '';
  const gone = /page is gone|link's not working|Sorry, this page/i.test(text);
  // «This content isn't available to everyone — It can't be seen by certain
  // audiences»: пост закрыт ограничением (возраст, регион) и виден только
  // вошедшим. В отличие от заглушки выше, это не каприз Threads: 13.11.2026
  // такие посты давали одно и то же на всех прокси во всех 15 попытках.
  const restricted = /isn.t available to everyone|can.t be seen by certain audiences/i.test(text);
  const stubs = { gone, restricted };

  // Ссылка «Поделиться» кода поста не содержит — достаём его из og:url.
  // Если поста нет, og:url вырождается в голый https://www.threads.com/,
  // шаблон не совпадёт и мы честно вернём «не найдено», а не первое
  // попавшееся видео со страницы.
  if (!code) {
    const og = document.querySelector('meta[property="og:url"]');
    const m = og && og.content.match(/\/@([^/?#]+)\/post\/([A-Za-z0-9_-]+)/);
    if (!m) return { node: null, ...stubs };
    code = m[2];
  }

  // Насколько узел похож на полные данные поста. Пустой image_versions2 в
  // расчёт не идёт: текстовые посты несут его без единого кандидата, и по
  // одному его наличию запись без картинок сошла бы за фотографию.
  // Пост может нести не своё медиа, а прикреплённую запись Instagram: она
  // лежит в text_post_app_info.linked_inline_media, и свой text_post_app_info
  // у неё пустой (у постов Threads он заполнен всегда). Для нас такой узел
  // содержательный, хотя файлов в нём нет: сам файл плагин потом заберёт с
  // instagram.com, потому что в копии из Threads нет звуковой дорожки
  // (см. _instagram_node в server/ytdlp-plugins/threads). Без этой ветки
  // резолвер объявлял такие посты пустыми.
  const linkedAttachment = (obj) => {
    const media = obj.text_post_app_info && obj.text_post_app_info.linked_inline_media;
    return Boolean(media && media.code && !media.text_post_app_info);
  };

  // Прикреплённый пост: цитата, репост или видео карточкой. Своего медиа у
  // поста тогда нет — оно во вложенном (так же разбирает плагин yt-dlp,
  // server/ytdlp-plugins/threads, _attached_post).
  const attached = (obj) => {
    const share = obj.text_post_app_info && obj.text_post_app_info.share_info;
    if (!share) return null;
    for (const key of ['quoted_attachment_post', 'reposted_post', 'quoted_post']) {
      const post = share[key];
      if (!post) continue;
      const candidates = post.image_versions2 && post.image_versions2.candidates;
      if ((post.carousel_media && post.carousel_media.length) || (post.video_versions && post.video_versions.length) || (candidates && candidates.length)) {
        return post;
      }
    }
    return null;
  };

  const richness = (obj) => {
    if (obj.carousel_media && obj.carousel_media.length) return 3;
    if (obj.video_versions && obj.video_versions.length) return 2;
    const candidates = obj.image_versions2 && obj.image_versions2.candidates;
    if (candidates && candidates.length) return 1;
    if (linkedAttachment(obj)) return 1;
    if (attached(obj)) return 1;
    return 0;
  };

  const found = [];
  const walk = (obj) => {
    if (Array.isArray(obj)) {
      obj.forEach(walk);
      return;
    }
    if (obj && typeof obj === 'object') {
      if (obj.code === code && richness(obj) > 0) {
        found.push(obj);
        return;
      }
      Object.values(obj).forEach(walk);
    }
  };

  for (const script of document.querySelectorAll('script[type="application/json"][data-sjs]')) {
    try {
      walk(JSON.parse(script.textContent));
    } catch (e) {
      /* блок не наш — пропускаем */
    }
    if (found.length) break;
  }
  found.sort((a, b) => richness(b) - richness(a));

  return { node: found[0] || null, ...stubs };
}

// Скачиваем не только видео: пост может нести фотографии, в том числе вперемешку
// с роликами. Признак «данные приехали» и признак «отдавать нечего» считаем по
// любому медиа, иначе пост из одних снимков досиживал бы весь таймаут ожидания,
// а потом объявлялся пустым.
function hasMedia(node) {
  if (!node) return false;
  // Прикреплённая запись Instagram — тоже медиа, просто забираемое не отсюда.
  const linked = node.text_post_app_info && node.text_post_app_info.linked_inline_media;
  if (linked && linked.code && !linked.text_post_app_info) return true;
  // Прикреплённый пост Threads (цитата, репост, видео карточкой) — медиа в нём.
  const share = (node.text_post_app_info && node.text_post_app_info.share_info) || {};
  const nested = ['quoted_attachment_post', 'reposted_post', 'quoted_post'].map((key) => share[key]).filter(Boolean);
  if (nested.some((post) => post !== node && hasMedia(post))) return true;
  const own = (item) =>
    Boolean(
      (item.video_versions && item.video_versions.length) ||
        (item.image_versions2 &&
          item.image_versions2.candidates &&
          item.image_versions2.candidates.length),
    );
  if (node.carousel_media && node.carousel_media.length) {
    return node.carousel_media.some((m) => m && own(m));
  }
  return own(node);
}

async function resolve(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Некорректная ссылка' };
  }
  if (!/^(?:www\.)?threads\.(?:net|com)$/.test(parsed.hostname)) {
    return { ok: false, error: 'Это не ссылка на Threads' };
  }
  const match = POST_RE.exec(parsed.pathname);
  if (!match) return { ok: false, error: 'Это не ссылка на пост Threads' };
  // null — код поста в адресе не назван, страница подскажет его сама.
  const code = SHARE_RE.test(parsed.pathname) ? null : match[2];

  // Threads и через прокси иногда отдаёт страницу без данных — та же
  // нестабильность, что и у основного пути. Пробуем несколько раз с чистого
  // контекста: удачная попытка занимает 2–4 секунды, так что повтор дёшев.
  let last = { ok: false, error: 'Пост не найден или недоступен' };
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    last = await attemptResolve(parsed, code);
    if (last.ok) return last;
    // Ссылка заведомо не та — повторять нечего.
    if (last.fatal) return last;
    // Следующая попытка — через другой прокси, если их несколько.
    if (PROXIES.length > 1) {
      proxyIndex = (proxyIndex + 1) % PROXIES.length;
      console.log(`попытка ${attempt} не удалась, следующая через прокси №${proxyIndex + 1}`);
    }
    // Следующую попытку делаем с нуля, а не только с новым контекстом: по
    // логам промахи шли пачками внутри одного запущенного браузера, а сразу
    // после его перезапуска ответ приходил нормальный. Чистого контекста
    // для этого мало — состояние переживает его (кэш, живые соединения).
    // Запуск Chromium стоит около секунды, а резерв и так редкий путь.
    await closeBrowser();
  }
  return last;
}

async function attemptResolve(parsed, code) {
  const b = await getBrowser();
  const context = await b.newContext({
    userAgent: UA,
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
  });
  // Картинки, шрифты, стили и сами видеопотоки не нужны — нам нужен только
  // JSON в разметке. Трафик резидентного прокси платный и считается по
  // гигабайтам, а на них приходится основная часть веса страницы.
  await context.route('**/*', (route) => {
    const type = route.request().resourceType();
    if (type === 'image' || type === 'font' || type === 'media') {
      return route.abort();
    }
    return route.continue();
  });

  const page = await context.newPage();

  let node = null;
  let restricted = false;
  try {
    await page.goto(parsed.toString(), {
      waitUntil: 'domcontentloaded',
      timeout: NAV_TIMEOUT_MS,
    });
    // Короткие ссылки /t/<code> отдельной обработки не требуют: Threads уводит
    // на канонический /@user/post/<code> ещё редиректом, и к первому же кадру
    // данные в разметке уже есть (проверено — code в DOM на нулевой миллисекунде).
    // Ожидание смены адреса тут стояло и только добавляло по 12 секунд к каждой
    // неудачной попытке.

    // Ждём появления самих данных, а не networkidle: у Threads фоновые запросы
    // не смолкают никогда, и ожидание тишины упиралось бы в таймаут всегда.
    const deadline = Date.now() + EXTRACT_TIMEOUT_MS;
    let lastEvalError = null;
    while (Date.now() < deadline) {
      try {
        const result = await page.evaluate(extractInPage, code);
        node = result.node;
        restricted = !node && result.restricted;
        if (!node && (result.gone || restricted)) {
          // Страница-заглушка: данных тут не появится, ждать нечего.
          break;
        }
      } catch (e) {
        // Молча глотать нельзя: при ошибке разбора резолвер выглядел бы как
        // «поста нет», и настоящая причина не попала бы даже в лог.
        lastEvalError = e.message;
        node = null;
      }
      if (hasMedia(node)) break;
      await page.waitForTimeout(300);
    }
    if (!hasMedia(node) && lastEvalError) {
      console.error(`разбор страницы не удался: ${lastEvalError}`);
    }
  } catch (e) {
    return { ok: false, error: `Не удалось открыть пост: ${e.message}` };
  } finally {
    await context.close().catch(() => {});
    touchIdle();
  }

  // fatal: повторы и другие прокси ответ не меняют. «certain audiences» в
  // тексте — по нему сервер и бот относят ошибку к «нужен вход».
  if (restricted) {
    return {
      ok: false,
      fatal: true,
      error: "Threads: this content can't be seen by certain audiences — пост виден только вошедшим",
    };
  }
  if (!node) return { ok: false, error: 'Пост не найден или недоступен' };
  // fatal: пост открылся, медиа в нём просто нет — повторы ничего не изменят.
  if (!hasMedia(node)) {
    return { ok: false, fatal: true, error: 'В этом посте Threads нет ни видео, ни фотографий' };
  }
  return { ok: true, node };
}

// Ссылки «Поделиться» Instagram /share/<код> (Android-приложение с ноября
// 2026 даёт только такие). Код свой, с кодом поста не совпадает, а простой
// запрос сервера получает страницу ошибки даже со входом. Обычный переход
// браузера — даже без входа — Instagram сразу переадресует на /reel/<код>/
// (проверено 27.11.2026). Берём адрес переадресации и дальше не грузим:
// ни страница, ни картинки не нужны, трафик прокси — копейки.
const IG_HOST_RE = /^(?:www\.|m\.)?instagram\.com$/;
const IG_SHARE_RE = /^\/share\/(?:(?:reel|p)\/)?[A-Za-z0-9_-]+\/?$/;
const IG_POST_RE = /^\/(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/;

function instagramPostUrl(raw) {
  try {
    const u = new URL(raw);
    if (!IG_HOST_RE.test(u.hostname)) return null;
    const m = IG_POST_RE.exec(u.pathname);
    if (!m) return null;
    const kind = m[1] === 'reels' ? 'reel' : m[1];
    return `https://www.instagram.com/${kind}/${m[2]}/`;
  } catch {
    return null;
  }
}

async function resolveInstagramShare(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Некорректная ссылка' };
  }
  if (!IG_HOST_RE.test(parsed.hostname) || !IG_SHARE_RE.test(parsed.pathname)) {
    return { ok: false, error: 'Это не ссылка «Поделиться» Instagram' };
  }
  const b = await getBrowser();
  const context = await b.newContext({ userAgent: UA, locale: 'en-US' });
  let target = null;
  await context.route('**/*', (route) => {
    const request = route.request();
    if (request.resourceType() !== 'document') return route.abort();
    const post = instagramPostUrl(request.url());
    if (post) {
      target = post;
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.on('response', (response) => {
    const location = response.headers().location;
    if (!target && location) target = instagramPostUrl(new URL(location, response.url()).toString());
  });
  try {
    // Переход оборвётся на нашем abort — это ожидаемо.
    await page.goto(parsed.toString(), { waitUntil: 'commit', timeout: 20000 }).catch(() => {});
  } finally {
    await context.close().catch(() => {});
  }
  return target ? { ok: true, url: target } : { ok: false, error: 'Instagram не отдал ссылку на пост' };
}

// Chromium прожорлив, а это резерв — обрабатываем по одному запросу за раз,
// чтобы всплеск обращений не съел память сервера.
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      browser: Boolean(browser && browser.isConnected()),
      proxy: Boolean(PROXY_URL),
    }));
    return;
  }

  if (url.pathname === '/instagram-share') {
    const target = url.searchParams.get('url') || '';
    touchIdle();
    enqueue(() => resolveInstagramShare(target))
      .then((result) => {
        console.log(`${result.ok ? 'ok  ' : 'fail'} instagram ${target}${result.ok ? ' → ' + result.url : ' — ' + result.error}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      })
      .catch((e) => {
        console.error(`ошибка instagram ${target}: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `Резолвер упал: ${e.message}` }));
      });
    return;
  }

  if (url.pathname !== '/resolve') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Не найдено' }));
    return;
  }

  const target = url.searchParams.get('url');
  if (!target) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Не передан параметр url' }));
    return;
  }

  enqueue(() => resolve(target))
    .then((result) => {
      console.log(`${result.ok ? 'ok  ' : 'fail'} ${target}${result.ok ? '' : ' — ' + result.error}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    })
    .catch((e) => {
      console.error(`ошибка ${target}: ${e.stack || e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `Резолвер упал: ${e.message}` }));
    });
});

server.listen(PORT, () => {
  console.log(`threads-resolver слушает :${PORT}${PROXY_URL ? ' (через прокси)' : ' БЕЗ ПРОКСИ — Threads отдаст заглушку'}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    server.close();
    if (browser) await browser.close().catch(() => {});
    process.exit(0);
  });
}
