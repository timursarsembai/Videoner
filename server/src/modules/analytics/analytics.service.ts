import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DownloadSource, DownloadStatus, Downloaders, Prisma } from '@prisma/client';

// Статусы отказов при разборе ссылки в журнале попыток (attempts).
const LINK_STATUSES = ['REFUSED_ADULT', 'REFUSED_TOPIC', 'LINK_FAILED'];
import {
  downloadLanguage,
  effectiveBotLanguage,
  UNKNOWN_LANGUAGE,
} from 'src/lib/languages';
import type { DateRange } from 'src/lib/analytics-range';

// Строка статистики по языкам (см. AnalyticsService.languages).
export interface LanguageStatsRow {
  lang: string;
  usersTotal: number;
  usersActive: number;
  usersNew: number;
  botDownloads: number;
  webDownloads: number;
  extensionDownloads: number;
  totalDownloads: number;
}

// Строка статистики по странам (см. AnalyticsService.countries).
export interface CountryStatsRow {
  country: string;
  webDownloads: number;
  extensionDownloads: number;
  totalDownloads: number;
}

// Страна неизвестна: скачивания до начала записи страны, запросы без
// заголовка Cloudflare или со служебным кодом (XX, T1).
export const UNKNOWN_COUNTRY = 'unknown';

// NULL и явное значение enum (например 'OTHER') должны схлопываться в одну
// группу при агрегации по nullable-полю — иначе они приходят как два разных
// ряда с одинаковой отображаемой меткой, и один молча перезаписывает другой
// при дальнейшем схлопывании по ключу (см. историю найденного и дважды
// исправленного бага: errorsTimeseries() ниже решает это COALESCE прямо в
// SQL, но Prisma `groupBy()` COALESCE не умеет — там нужен JS-мердж).
// Общий хелпер, чтобы при появлении следующего похожего группирования не
// пришлось третий раз находить этот же класс бага заново.
function mergeNullableGroups<T>(
  rows: T[],
  getCategory: (row: T) => string | null,
  getCount: (row: T) => number,
  fallback = 'OTHER',
): { category: string; count: number }[] {
  const merged = new Map<string, number>();
  for (const row of rows) {
    const category = getCategory(row) ?? fallback;
    merged.set(category, (merged.get(category) ?? 0) + getCount(row));
  }
  return Array.from(merged.entries()).map(([category, count]) => ({ category, count }));
}

// Границы периода для сырого SQL — строкой YYYY-MM-DD: так Postgres не
// пересчитывает их из пояса сессии, а время в базе — UTC без пояса.
function day(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// Успешные — COMPLETED и EXPIRED: CleanupService через 30–60 минут переводит
// каждое успешное скачивание в EXPIRED (файл удалён с диска, но скачивание-то
// было).
const SUCCESS = [DownloadStatus.COMPLETED, DownloadStatus.EXPIRED];

// Каждый метод с периодом считает только записи внутри [from, to) — у каждого
// графика на дашборде свой период (src/lib/analytics-range.ts).
// Сколько последних записей показывает журнал одного пользователя.
const USER_JOURNAL_MAX = 500;

@Injectable()
export class AnalyticsService {
  constructor(private prisma: PrismaService) {}

  private created(range: DateRange) {
    return { gte: range.from, lt: range.to };
  }

  // С какого дня есть данные — для «всего времени» и списков месяцев,
  // кварталов и лет в выборе периода на дашборде.
  async since() {
    const [download, user] = await Promise.all([
      this.prisma.download.findFirst({
        where: { source: { not: DownloadSource.API } },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      this.prisma.botUser.findFirst({
        orderBy: { firstSeenAt: 'asc' },
        select: { firstSeenAt: true },
      }),
    ]);
    const dates = [download?.createdAt, user?.firstSeenAt].filter((d): d is Date => !!d);
    const first = dates.length ? new Date(Math.min(...dates.map((d) => d.getTime()))) : new Date();
    return { since: day(first) };
  }

  // Счётчики скачиваний за период. Бот, сайт и расширение помечают свои
  // запросы (BOT, WEB, EXTENSION), а API — это ручные проверки и тесты,
  // живых пользователей там нет: их не считаем.
  async overview(range: DateRange) {
    const scope = {
      createdAt: this.created(range),
      source: { not: DownloadSource.API },
    };
    const [total, completed, failed, totalBotUsers, webLoginUsers, linkFailures, allTime] =
      await Promise.all([
        this.prisma.download.count({ where: scope }),
        this.prisma.download.count({ where: { ...scope, status: { in: SUCCESS } } }),
        this.prisma.download.count({
          where: { ...scope, status: DownloadStatus.FAILED },
        }),
        this.prisma.botUser.count(),
        this.prisma.botUser.count({ where: { lastWebLoginAt: { not: null } } }),
        // Отказы ещё при разборе ссылки (LinkFailure) — отдельно: скачивания
        // не было, в «Ошибок» и успешность скачиваний они не входят.
        this.prisma.linkFailure.count({ where: scope }),
        // Итог за всё время — рядом с периодом: «последние 30 дней» — окно,
        // которое каждый день сдвигается, и его сумма держится на месте или
        // даже уменьшается; без общего итога это читалось как сбой учёта.
        // Одним проходом: оба числа из одной выборки.
        this.prisma.$queryRaw<{ total: number; completed: number }[]>`
          SELECT count(*)::int AS total,
                 count(*) FILTER (WHERE status IN ('COMPLETED', 'EXPIRED'))::int AS completed
          FROM "Download" WHERE source <> 'API'
        `,
      ]);

    const finished = completed + failed;

    return {
      totalDownloads: total,
      completedDownloads: completed,
      failedDownloads: failed,
      successRate: finished > 0 ? completed / finished : null,
      totalBotUsers,
      webLoginUsers,
      linkFailures,
      allTimeTotal: allTime[0]?.total ?? 0,
      allTimeCompleted: allTime[0]?.completed ?? 0,
    };
  }

  // Статистика по языкам за период: пользователи бота и успешные скачивания
  // из бота, с сайта и из расширения.
  //   Язык человека в боте — выбранный вручную (BotUser.language), иначе по
  //   языку Telegram (languageCode); вне списка 46 языков — «other». Группируем
  //   в SQL по двум сырым колонкам (разных пар немного), а сводим к языку в
  //   JS — правила те же, что у бота (src/lib/languages.ts).
  //   Всего — кто пришёл до конца периода; активный — был активен хотя бы в
  //   один день периода (UserActivityDay); новый — firstSeenAt в периоде.
  //   Скачивания бота — по языку его пользователя (запись без пользователя —
  //   «unknown»), сайта и расширения — по Download.lang; до начала записи
  //   языка там null — «unknown».
  async languages(range: DateRange): Promise<LanguageStatsRow[]> {
    const from = day(range.from);
    const to = day(range.to);
    const [users, botDownloads, clientDownloads] = await Promise.all([
      this.prisma.$queryRaw<
        {
          language: string | null;
          languageCode: string | null;
          total: number;
          active: number;
          newUsers: number;
        }[]
      >`
        SELECT u.language, u."languageCode",
               COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM "UserActivityDay" a
                  WHERE a."botUserId" = u.id AND a.day >= ${from}::date AND a.day < ${to}::date
               ))::int AS active,
               COUNT(*) FILTER (WHERE u."firstSeenAt" >= ${from}::timestamp)::int AS "newUsers"
        FROM "BotUser" u
        WHERE u."firstSeenAt" < ${to}::timestamp
        GROUP BY u.language, u."languageCode"
      `,
      this.prisma.$queryRaw<
        {
          hasUser: boolean;
          language: string | null;
          languageCode: string | null;
          count: number;
        }[]
      >`
        SELECT (u.id IS NOT NULL) AS "hasUser", u.language, u."languageCode",
               COUNT(*)::int AS count
        FROM "Download" d
        LEFT JOIN "BotUser" u ON u.id = d."botUserId"
        WHERE d.source = 'BOT'
          AND d.status IN ('COMPLETED', 'EXPIRED')
          AND d."createdAt" >= ${from}::timestamp
          AND d."createdAt" < ${to}::timestamp
        GROUP BY 1, 2, 3
      `,
      this.prisma.download.groupBy({
        by: ['source', 'lang'],
        where: {
          source: { in: [DownloadSource.WEB, DownloadSource.EXTENSION] },
          status: { in: SUCCESS },
          createdAt: this.created(range),
        },
        _count: { _all: true },
      }),
    ]);

    const rows = new Map<string, LanguageStatsRow>();
    const row = (lang: string) => {
      let r = rows.get(lang);
      if (!r) {
        r = {
          lang,
          usersTotal: 0,
          usersActive: 0,
          usersNew: 0,
          botDownloads: 0,
          webDownloads: 0,
          extensionDownloads: 0,
          totalDownloads: 0,
        };
        rows.set(lang, r);
      }
      return r;
    };

    for (const u of users) {
      const r = row(effectiveBotLanguage(u.language, u.languageCode));
      r.usersTotal += u.total;
      r.usersActive += u.active;
      r.usersNew += u.newUsers;
    }
    for (const d of botDownloads) {
      const lang = d.hasUser
        ? effectiveBotLanguage(d.language, d.languageCode)
        : UNKNOWN_LANGUAGE;
      const r = row(lang);
      r.botDownloads += d.count;
      r.totalDownloads += d.count;
    }
    for (const d of clientDownloads) {
      const r = row(downloadLanguage(d.lang));
      const count = d._count._all;
      if (d.source === DownloadSource.WEB) r.webDownloads += count;
      else r.extensionDownloads += count;
      r.totalDownloads += count;
    }

    return Array.from(rows.values()).sort(
      (a, b) =>
        b.totalDownloads - a.totalDownloads ||
        b.usersActive - a.usersActive ||
        b.usersTotal - a.usersTotal ||
        a.lang.localeCompare(b.lang),
    );
  }

  // Успешные скачивания сайта и расширения по странам за период (страну
  // определяет Cloudflare, см. src/lib/countries.ts). Бота здесь нет:
  // Telegram не сообщает ботам, откуда человек.
  async countries(range: DateRange): Promise<CountryStatsRow[]> {
    const groups = await this.prisma.download.groupBy({
      by: ['source', 'country'],
      where: {
        source: { in: [DownloadSource.WEB, DownloadSource.EXTENSION] },
        status: { in: SUCCESS },
        createdAt: this.created(range),
      },
      _count: { _all: true },
    });
    const rows = new Map<string, CountryStatsRow>();
    for (const g of groups) {
      const country = g.country ?? UNKNOWN_COUNTRY;
      const r = rows.get(country) ?? {
        country,
        webDownloads: 0,
        extensionDownloads: 0,
        totalDownloads: 0,
      };
      if (g.source === DownloadSource.WEB) r.webDownloads += g._count._all;
      else r.extensionDownloads += g._count._all;
      r.totalDownloads += g._count._all;
      rows.set(country, r);
    }
    return Array.from(rows.values()).sort(
      (a, b) => b.totalDownloads - a.totalDownloads || a.country.localeCompare(b.country),
    );
  }

  // Все попытки за период по площадкам (включая неудачные).
  async platforms(range: DateRange) {
    const rows = await this.prisma.download.groupBy({
      by: ['downloader'],
      where: { createdAt: this.created(range) },
      _count: { _all: true },
    });
    return rows.map((row) => ({
      platform: row.downloader,
      count: row._count._all,
    }));
  }

  // Все попытки за период по источникам: бот, сайт, расширение, API.
  async sources(range: DateRange) {
    const rows = await this.prisma.download.groupBy({
      by: ['source'],
      where: { createdAt: this.created(range) },
      _count: { _all: true },
    });
    return rows.map((row) => ({
      source: row.source,
      count: row._count._all,
    }));
  }

  // Попытки скачивания (бот, сайт и расширение — без проверок через API, как
  // в overview) и новые пользователи бота по дням периода — каждый день,
  // включая пустые, чтобы ось не сжималась.
  async timeseries(range: DateRange) {
    const from = day(range.from);
    const to = day(range.to);
    return this.prisma.$queryRaw<{ day: Date; downloads: number; newUsers: number }[]>`
      WITH days AS (
        SELECT generate_series(${from}::date, ${to}::date - 1, interval '1 day')::timestamp AS day
      ),
      dl AS (
        SELECT date_trunc('day', "createdAt") AS day, COUNT(*)::int AS count
        FROM "Download"
        WHERE source <> 'API'
          AND "createdAt" >= ${from}::timestamp AND "createdAt" < ${to}::timestamp
        GROUP BY 1
      ),
      nu AS (
        SELECT date_trunc('day', "firstSeenAt") AS day, COUNT(*)::int AS count
        FROM "BotUser"
        WHERE "firstSeenAt" >= ${from}::timestamp AND "firstSeenAt" < ${to}::timestamp
        GROUP BY 1
      )
      SELECT days.day, COALESCE(dl.count, 0)::int AS downloads, COALESCE(nu.count, 0)::int AS "newUsers"
      FROM days
      LEFT JOIN dl ON dl.day = days.day
      LEFT JOIN nu ON nu.day = days.day
      ORDER BY days.day ASC
    `;
  }

  // Успешные скачивания по дням недели (понедельник — 1) и источникам за
  // период: в какие дни качают больше. API не считаем — это проверки.
  async weekdays(range: DateRange) {
    const from = day(range.from);
    const to = day(range.to);
    return this.prisma.$queryRaw<{ weekday: number; source: string; count: number }[]>`
      SELECT EXTRACT(ISODOW FROM "createdAt")::int AS weekday,
             source::text AS source,
             COUNT(*)::int AS count
      FROM "Download"
      WHERE status IN ('COMPLETED', 'EXPIRED')
        AND source <> 'API'
        AND "createdAt" >= ${from}::timestamp AND "createdAt" < ${to}::timestamp
      GROUP BY 1, 2
      ORDER BY 1, 2
    `;
  }

  // Объём и число успешных скачиваний по дням и площадкам. bytes — что
  // реально скачано из сети (для YouTube это трафик прокси), cachedBytes —
  // что отдано повторно из кеша, не потратив ничего. Запросы через API здесь
  // учитываются: трафик они тратят по-настоящему. Скачанное самим браузером
  // (clientSide, отчёт расширения) входит в число, но не в объём: сервер
  // его не качал. Сумма BigInt в Postgres даёт numeric, а его Prisma отдаёт
  // объектом Decimal — приводим к float8, точности double на байтах хватает
  // с запасом.
  async trafficDaily(range: DateRange) {
    return this.traffic('day', range);
  }

  // То же по календарным месяцам — во что обходится каждый расчётный период
  // прокси. Месяц на краю периода считается только в его пределах.
  async trafficMonthly(range: DateRange) {
    return this.traffic('month', range);
  }

  private traffic(unit: 'day' | 'month', range: DateRange) {
    const from = day(range.from);
    const to = day(range.to);
    return this.prisma.$queryRaw<
      { period: Date; platform: string; count: number; bytes: number; cachedBytes: number }[]
    >`
      SELECT date_trunc(${unit}, "createdAt") AS period,
             downloader::text AS platform,
             COUNT(*)::int AS count,
             COALESCE(SUM("fileSize") FILTER (WHERE NOT "fromCache" AND NOT "clientSide"), 0)::float8 AS bytes,
             COALESCE(SUM("fileSize") FILTER (WHERE "fromCache"), 0)::float8 AS "cachedBytes"
      FROM "Download"
      WHERE status IN ('COMPLETED', 'EXPIRED')
        AND "createdAt" >= ${from}::timestamp AND "createdAt" < ${to}::timestamp
      GROUP BY 1, 2
      ORDER BY 1 ASC
    `;
  }

  async usersActivity() {
    const now = Date.now();
    const dayAgo = new Date(now - 24 * 60 * 60 * 1000);
    const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
    const monthAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);

    const [dau, wau, mau, newInLast30Days] = await Promise.all([
      this.prisma.botUser.count({ where: { lastSeenAt: { gte: dayAgo } } }),
      this.prisma.botUser.count({ where: { lastSeenAt: { gte: weekAgo } } }),
      this.prisma.botUser.count({ where: { lastSeenAt: { gte: monthAgo } } }),
      this.prisma.botUser.count({
        where: { firstSeenAt: { gte: monthAgo } },
      }),
    ]);

    return {
      dau,
      wau,
      mau,
      newUsersLast30Days: newInLast30Days,
      returningUsersLast30Days: mau - newInLast30Days,
    };
  }

  // DAU, WAU и MAU на каждый день периода: сколько разных людей были активны
  // в этот календарный день, за 7 и за 30 дней по него включительно (UTC).
  async activeDaily(range: DateRange) {
    const from = day(range.from);
    const to = day(range.to);
    return this.prisma.$queryRaw<
      { day: Date; dau: number; wau: number; mau: number }[]
    >`
      SELECT d::timestamp AS day,
             (SELECT COUNT(*)
                FROM "UserActivityDay" a
               WHERE a.day = d::date)::int AS dau,
             (SELECT COUNT(DISTINCT a."botUserId")
                FROM "UserActivityDay" a
               WHERE a.day BETWEEN d::date - 6 AND d::date)::int AS wau,
             (SELECT COUNT(DISTINCT a."botUserId")
                FROM "UserActivityDay" a
               WHERE a.day BETWEEN d::date - 29 AND d::date)::int AS mau
      FROM generate_series(${from}::date, ${to}::date - 1, interval '1 day') AS d
      ORDER BY day ASC
    `;
  }

  // Активные пользователи по календарным неделям (с понедельника) или
  // месяцам, которые пересекаются с периодом. Неделя или месяц на краю
  // считаются целиком — иначе первый столбик врал бы в меньшую сторону.
  // Текущие неделя и месяц ещё не закончились и растут.
  async activePeriods(unit: 'week' | 'month', range: DateRange) {
    const from = day(range.from);
    const to = day(range.to);
    return this.prisma.$queryRaw<{ period: Date; users: number }[]>`
      SELECT date_trunc(${unit}, day::timestamp) AS period,
             COUNT(DISTINCT "botUserId")::int AS users
      FROM "UserActivityDay"
      WHERE day >= date_trunc(${unit}, ${from}::timestamp)::date
        AND day < ${to}::date
      GROUP BY 1
      ORDER BY 1 ASC
    `;
  }

  // Сколько заблокировали бота сейчас и кто именно. События baseline — те,
  // кто заблокировал до начала учёта (29.10.2026), дата неизвестна: в
  // «сейчас» они входят, в разбивку по периодам (blockedPeriods) — нет.
  //
  // users — кто заблокировал бота сейчас или блокировал раньше и вернулся, с
  // последним событием: его source говорит, насколько точно известно время
  // (telegram — точное, check — время проверки, baseline — неизвестно).
  async blockedSummary() {
    const [total, blocked, users, outcomes] = await Promise.all([
      this.prisma.botUser.count(),
      this.prisma.botUser.count({ where: { blockedAt: { not: null } } }),
      this.prisma.botUser.findMany({
        where: {
          OR: [{ blockedAt: { not: null } }, { blockEvents: { some: {} } }],
        },
        include: {
          _count: { select: { downloads: true } },
          blockEvents: { orderBy: { at: 'desc' }, take: 1 },
        },
      }),
      this.userOutcomes(),
    ]);
    return {
      total,
      blocked,
      users: users.map((user) => {
        const last = user.blockEvents[0];
        const stats = outcomes.get(user.id) ?? { ok: 0, failed: 0, platforms: [] };
        return {
          ...stats,
          telegramId: user.telegramId.toString(),
          username: user.username,
          firstName: user.firstName,
          languageCode: user.language ?? user.languageCode,
          firstSeenAt: user.firstSeenAt,
          lastSeenAt: user.lastSeenAt,
          downloadCount: user._count.downloads,
          blocked: user.blockedAt !== null,
          lastEvent: last
            ? { blocked: last.blocked, source: last.source, at: last.at }
            : null,
        };
      }),
    };
  }

  // Все пользователи бота для таблицы «Все пользователи» (вкладка
  // «Пользователи»): фильтры, поиск и сортировка — на дашборде, людей сотни.
  // status: blocked — заблокировал бота сейчас; active — удачно скачивал за
  // последние 30 дней (так же считает страница «Videoner в цифрах»);
  // inactive — остальные.
  async allUsers() {
    const activeSince = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [users, outcomes, active] = await Promise.all([
      this.prisma.botUser.findMany({
        select: {
          id: true,
          telegramId: true,
          username: true,
          firstName: true,
          languageCode: true,
          language: true,
          firstSeenAt: true,
          lastSeenAt: true,
          blockedAt: true,
          extensionLinkedAt: true,
          lastWebLoginAt: true,
          inChannel: true,
        },
      }),
      this.userOutcomes(),
      this.prisma.$queryRaw<{ uid: string; last: Date }[]>`
        SELECT "botUserId" AS uid, MAX("createdAt") AS last FROM "Download"
        WHERE "botUserId" IS NOT NULL AND "downloadNumber" IS NOT NULL AND source <> 'API'
        GROUP BY 1`,
    ]);
    const lastOk = new Map(active.map((r) => [r.uid, r.last]));
    return users.map((u) => {
      const stats = outcomes.get(u.id) ?? { ok: 0, failed: 0, platforms: [] };
      const last = lastOk.get(u.id) ?? null;
      return {
        ...stats,
        telegramId: u.telegramId.toString(),
        username: u.username,
        firstName: u.firstName,
        languageCode: u.language ?? u.languageCode,
        firstSeenAt: u.firstSeenAt,
        lastSeenAt: u.lastSeenAt,
        lastDownloadAt: last,
        blockedAt: u.blockedAt,
        extension: u.extensionLinkedAt !== null,
        webLogin: u.lastWebLoginAt !== null,
        inChannel: u.inChannel,
        status: u.blockedAt ? 'blocked' : last && last >= activeSince ? 'active' : 'inactive',
      };
    });
  }

  // Журнал одного пользователя бота (окно по нажатию на строку таблицы):
  // все его скачивания и отказы при разборе ссылки (с 12.11.2026),
  // блокировки и показанные подсказки. Последние USER_JOURNAL_MAX записей.
  async userJournal(telegramId: bigint) {
    const user = await this.prisma.botUser.findUnique({ where: { telegramId } });
    if (!user) return null;
    const [downloads, failures, blocks, promos] = await Promise.all([
      this.prisma.download.findMany({
        where: { botUserId: user.id },
        orderBy: { createdAt: 'desc' },
        take: USER_JOURNAL_MAX,
        select: {
          createdAt: true,
          originalUrl: true,
          downloader: true,
          source: true,
          status: true,
          downloadNumber: true,
          errorCategory: true,
          fromCache: true,
          clientSide: true,
          videoTitle: true,
          fileSize: true,
        },
      }),
      this.prisma.linkFailure.findMany({
        where: { botUserId: user.id },
        orderBy: { createdAt: 'desc' },
        take: USER_JOURNAL_MAX,
        select: { createdAt: true, url: true, platform: true, source: true, errorCategory: true },
      }),
      this.prisma.botBlockEvent.findMany({ where: { botUserId: user.id }, orderBy: { at: 'desc' } }),
      this.prisma.promoShow.findMany({ where: { botUserId: user.id }, orderBy: { shownAt: 'desc' } }),
    ]);
    const entries = [
      ...downloads.map((d) => ({
        at: d.createdAt,
        kind: 'download' as const,
        url: d.originalUrl,
        platform: String(d.downloader).toLowerCase(),
        source: d.source,
        ok: d.downloadNumber !== null,
        // Ещё качается — не удача и не ошибка.
        pending: d.downloadNumber === null && d.status !== 'FAILED' && d.status !== 'EXPIRED',
        status: d.status,
        number: d.downloadNumber,
        errorCategory: d.errorCategory,
        fromCache: d.fromCache,
        title: d.videoTitle,
        fileSize: d.fileSize === null ? null : Number(d.fileSize),
      })),
      ...failures.map((f) => ({
        at: f.createdAt,
        kind: 'link-failure' as const,
        url: f.url,
        platform: f.platform,
        source: f.source,
        ok: false,
        pending: false,
        status: 'FAILED',
        number: null,
        errorCategory: f.errorCategory,
        fromCache: false,
        title: null,
        fileSize: null,
      })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());
    const totals = (await this.userOutcomes()).get(user.id) ?? { ok: 0, failed: 0 };
    return {
      // Итоги — те же, что в строке таблицы (за всё время, без API), а не по
      // журналу: он обрезан до USER_JOURNAL_MAX записей.
      ok: totals.ok,
      failed: totals.failed,
      truncated: entries.length > USER_JOURNAL_MAX,
      telegramId: user.telegramId.toString(),
      username: user.username,
      firstName: user.firstName,
      languageCode: user.language ?? user.languageCode,
      firstSeenAt: user.firstSeenAt,
      lastSeenAt: user.lastSeenAt,
      blockedAt: user.blockedAt,
      instantVideo: user.instantVideo,
      extensionLinkedAt: user.extensionLinkedAt,
      lastWebLoginAt: user.lastWebLoginAt,
      inChannel: user.inChannel,
      inChannelCheckedAt: user.inChannelCheckedAt,
      entries: entries.slice(0, USER_JOURNAL_MAX),
      blocks: blocks.map((b) => ({ blocked: b.blocked, source: b.source, at: b.at })),
      promos: promos.map((p) => ({ key: p.key, at: p.shownAt })),
    };
  }

  // Удачные и неудачные попытки каждого пользователя бота по площадкам — за
  // всё время. Удача — скачивание с номером (Download.downloadNumber: файл
  // был готов); неудача — упавшее скачивание без номера и отказ при разборе
  // ссылки (LinkFailure, по пользователю — только с 12.11.2026). Площадка —
  // строчными, как в LinkFailure.platform. Незавершённые не считаются.
  // Вкладка «Пользователи» просит её трижды за раз (blockedSummary,
  // blockedOutcomes, allUsers) — один подсчёт на 30 секунд.
  private outcomesCache: { at: number; value: ReturnType<AnalyticsService['computeUserOutcomes']> } | null = null;
  private userOutcomes() {
    if (this.outcomesCache && Date.now() - this.outcomesCache.at < 30_000) return this.outcomesCache.value;
    const value = this.computeUserOutcomes();
    this.outcomesCache = { at: Date.now(), value };
    value.catch(() => {
      if (this.outcomesCache?.value === value) this.outcomesCache = null;
    });
    return value;
  }

  private async computeUserOutcomes() {
    const rows = await this.prisma.$queryRaw<
      { uid: string; platform: string; ok: number; failed: number }[]
    >`
      WITH e AS (
        SELECT d."botUserId" AS uid, lower(d.downloader::text) AS platform,
               -- Удача — скачивание с номером (Download.downloadNumber); EXPIRED
               -- без номера — упавшее, которое очистка перевела в EXPIRED.
               d."downloadNumber" IS NOT NULL AS ok,
               d."downloadNumber" IS NULL AND d.status IN ('FAILED', 'EXPIRED') AS failed
        FROM "Download" d
        WHERE d."botUserId" IS NOT NULL AND d.source <> 'API'
        UNION ALL
        SELECT l."botUserId", l.platform, false, true
        FROM "LinkFailure" l
        WHERE l."botUserId" IS NOT NULL AND l.source <> 'API'
      )
      SELECT uid, platform,
             count(*) FILTER (WHERE ok)::int AS ok,
             count(*) FILTER (WHERE failed)::int AS failed
      FROM e
      GROUP BY uid, platform
      HAVING count(*) FILTER (WHERE ok OR failed) > 0
    `;
    const byUser = new Map<
      string,
      { ok: number; failed: number; platforms: { platform: string; ok: number; failed: number }[] }
    >();
    for (const { uid, platform, ok, failed } of rows) {
      const entry = byUser.get(uid) ?? { ok: 0, failed: 0, platforms: [] };
      entry.ok += ok;
      entry.failed += failed;
      entry.platforms.push({ platform, ok, failed });
      byUser.set(uid, entry);
    }
    for (const entry of byUser.values()) {
      entry.platforms.sort((a, b) => b.ok + b.failed - (a.ok + a.failed));
    }
    return byUser;
  }

  // Связь блокировок с ошибками: у заблокировавших бота сейчас и у
  // остальных — доля тех, кто ничего не скачал, у кого были только ошибки,
  // и ошибки, и удачи, только удачи. И по площадкам — где заблокировавшие
  // скачивали удачно, а где нет. За всё время, без периода: блокировка —
  // состояние «сейчас».
  async blockedOutcomes() {
    const [users, outcomes] = await Promise.all([
      this.prisma.botUser.findMany({ select: { id: true, blockedAt: true } }),
      this.userOutcomes(),
    ]);
    const empty = () => ({ users: 0, none: 0, failedOnly: 0, mixed: 0, okOnly: 0 });
    const groups = { blocked: empty(), active: empty() };
    const platforms = new Map<string, { platform: string; ok: number; failed: number; users: number }>();
    for (const user of users) {
      const blocked = user.blockedAt !== null;
      const group = blocked ? groups.blocked : groups.active;
      const stats = outcomes.get(user.id);
      group.users++;
      if (!stats) group.none++;
      else if (!stats.ok) group.failedOnly++;
      else if (stats.failed) group.mixed++;
      else group.okOnly++;
      if (!blocked || !stats) continue;
      for (const p of stats.platforms) {
        const entry = platforms.get(p.platform) ?? { platform: p.platform, ok: 0, failed: 0, users: 0 };
        entry.ok += p.ok;
        entry.failed += p.failed;
        entry.users++;
        platforms.set(p.platform, entry);
      }
    }
    return {
      groups,
      platforms: [...platforms.values()].sort((a, b) => b.ok + b.failed - (a.ok + a.failed)),
    };
  }

  // Подсказки после скачивания в боте (PromoShow): сколько раз показана
  // каждая и сколько из увидевших заблокировали бота в течение 48 часов.
  // Сравнение — дни без подсказки: человек удачно скачивал в боте, подсказки
  // в тот день не получал; заблокировал ли он бота в 48 часов после
  // последнего скачивания того дня (и подсказки в эти 48 часов тоже не
  // было). Считается с первого показа подсказки; последние 48 часов не
  // берём — их окно ещё не закончилось и занизило бы обе доли.
  async promo() {
    const keys = await this.prisma.$queryRaw<{ key: string; shown: number; blocked: number; last: Date }[]>`
      SELECT p."key",
             COUNT(*)::int AS shown,
             COUNT(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM "BotBlockEvent" b
               WHERE b."botUserId" = p."botUserId" AND b.blocked
                 AND b.at >= p."shownAt" AND b.at < p."shownAt" + interval '48 hours'
             ))::int AS blocked,
             MAX(p."shownAt") AS last
      FROM "PromoShow" p
      WHERE p."shownAt" < now() - interval '48 hours'
      GROUP BY p."key"
      ORDER BY shown DESC`;
    const [first] = await this.prisma.$queryRaw<{ since: Date | null }[]>`
      SELECT MIN("shownAt") AS since FROM "PromoShow" WHERE "shownAt" < now() - interval '48 hours'`;
    if (!first?.since) return { since: null, keys, baseline: { days: 0, blocked: 0 } };
    const [baseline] = await this.prisma.$queryRaw<{ days: number; blocked: number }[]>`
      WITH d AS (
        SELECT "botUserId" AS u, date_trunc('day', "createdAt") AS day, MAX("createdAt") AS last
        FROM "Download"
        WHERE "botUserId" IS NOT NULL AND source = 'BOT'
          AND status IN ('COMPLETED', 'EXPIRED') AND "createdAt" >= ${first.since}
        GROUP BY 1, 2
      )
      SELECT COUNT(*)::int AS days,
             COUNT(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM "BotBlockEvent" b
               WHERE b."botUserId" = d.u AND b.blocked
                 AND b.at >= d.last AND b.at < d.last + interval '48 hours'
             ))::int AS blocked
      FROM d
      WHERE d.last < now() - interval '48 hours'
        AND NOT EXISTS (
          SELECT 1 FROM "PromoShow" p
          WHERE p."botUserId" = d.u
            AND p."shownAt" >= d.day - interval '48 hours' AND p."shownAt" < d.last + interval '48 hours'
        )`;
    return { since: first.since, keys, baseline };
  }

  // Приток и отток по дням, неделям или месяцам, пересекающимся с периодом:
  // сколько пришло новых (первое появление в боте или на сайте) и сколько
  // заблокировали и разблокировали бота. Периоды без событий тоже нужны —
  // иначе пустая неделя пропала бы с оси.
  async blockedPeriods(unit: 'day' | 'week' | 'month', range: DateRange) {
    const from = day(range.from);
    const to = day(range.to);
    const step = `1 ${unit}`;
    return this.prisma.$queryRaw<
      { period: Date; newUsers: number; blocked: number; unblocked: number }[]
    >`
      SELECT p AS period,
             (SELECT COUNT(*) FROM "BotUser" u
               WHERE u."firstSeenAt" >= p AND u."firstSeenAt" < p + ${step}::interval)::int AS "newUsers",
             COUNT(e.id) FILTER (WHERE e.blocked)::int AS blocked,
             COUNT(e.id) FILTER (WHERE NOT e.blocked)::int AS unblocked
      FROM generate_series(
             date_trunc(${unit}, ${from}::timestamp),
             date_trunc(${unit}, ${to}::timestamp - interval '1 day'),
             ${step}::interval
           ) AS p
      LEFT JOIN "BotBlockEvent" e
             ON e.at >= p AND e.at < p + ${step}::interval AND e.source <> 'baseline'
      GROUP BY p
      ORDER BY p ASC
    `;
  }

  async topUsers(limit: number) {
    const users = await this.prisma.botUser.findMany({
      orderBy: { downloads: { _count: 'desc' } },
      take: limit,
      include: { _count: { select: { downloads: true } } },
    });

    return users.map((user) => ({
      id: user.id,
      telegramId: user.telegramId.toString(),
      username: user.username,
      languageCode: user.languageCode,
      firstSeenAt: user.firstSeenAt,
      lastSeenAt: user.lastSeenAt,
      downloadCount: user._count.downloads,
    }));
  }

  // Ошибки — это и упавшие скачивания (Download FAILED), и отказы ещё при
  // разборе ссылки (LinkFailure): во втором случае скачивание не начиналось
  // вовсе, и без этой таблицы блокировка площадки в статистике не видна.
  // Без API (ручные проверки) — во всех графиках вкладки и в журнале, чтобы
  // их числа сходились.
  async errors(range: DateRange) {
    const [downloads, links] = await Promise.all([
      this.prisma.download.groupBy({
        by: ['errorCategory'],
        where: {
          status: DownloadStatus.FAILED,
          source: { not: DownloadSource.API },
          createdAt: this.created(range),
        },
        _count: { _all: true },
      }),
      this.prisma.linkFailure.groupBy({
        by: ['errorCategory'],
        where: { source: { not: DownloadSource.API }, createdAt: this.created(range) },
        _count: { _all: true },
      }),
    ]);
    return mergeNullableGroups(
      [...downloads, ...links],
      (row) => row.errorCategory,
      (row) => row._count._all,
    );
  }

  async errorsTimeseries(range: DateRange) {
    const from = day(range.from);
    const to = day(range.to);
    // COALESCE прямо в SQL — иначе NULL и строка 'OTHER' группируются как
    // разные строки, а при схлопывании в один день на фронте одна запись
    // молча перезаписывает другую (теряется часть счётчика).
    return this.prisma.$queryRaw<
      { day: Date; category: string; count: number }[]
    >`
      SELECT date_trunc('day', "createdAt") AS day, category, COUNT(*)::int AS count
      FROM (
        SELECT "createdAt", COALESCE("errorCategory"::text, 'OTHER') AS category
        FROM "Download"
        WHERE status = 'FAILED' AND source <> 'API'
          AND "createdAt" >= ${from}::timestamp AND "createdAt" < ${to}::timestamp
        UNION ALL
        SELECT "createdAt", "errorCategory"::text
        FROM "LinkFailure"
        WHERE source <> 'API'
          AND "createdAt" >= ${from}::timestamp AND "createdAt" < ${to}::timestamp
      ) e
      GROUP BY 1, 2
      ORDER BY 1 ASC
    `;
  }

  // Ошибки по дням и площадкам: всплеск у одной площадки — почти всегда
  // её блокировка или поломка, а не случайные отказы. У Download площадка —
  // downloader (YOUTUBE → youtube), у LinkFailure она записана как есть.
  async errorsPlatforms(range: DateRange) {
    const from = day(range.from);
    const to = day(range.to);
    return this.prisma.$queryRaw<
      { day: Date; platform: string; count: number }[]
    >`
      SELECT date_trunc('day', "createdAt") AS day, platform, COUNT(*)::int AS count
      FROM (
        SELECT "createdAt", lower(downloader::text) AS platform
        FROM "Download"
        WHERE status = 'FAILED' AND source <> 'API'
          AND "createdAt" >= ${from}::timestamp AND "createdAt" < ${to}::timestamp
        UNION ALL
        SELECT "createdAt", platform
        FROM "LinkFailure"
        WHERE source <> 'API'
          AND "createdAt" >= ${from}::timestamp AND "createdAt" < ${to}::timestamp
      ) e
      GROUP BY 1, 2
      ORDER BY 1 ASC
    `;
  }

  // Журнал ошибок: упавшие скачивания (Download FAILED) и отказы при разборе
  // ссылки (LinkFailure) одним списком, новые сверху. Повторы — тот же человек,
  // та же ссылка, тот же этап и причина — одной строкой со счётчиком: четыре
  // попытки одной ссылки подряд читались бы как четыре разные проблемы.
  // API (ручные проверки) не показываем, как и в остальной статистике.
  async errorsLog(
    range: DateRange,
    filter: { platform?: string; category?: string },
    limit: number,
    offset: number,
  ) {
    const from = day(range.from);
    const to = day(range.to);
    const platform = filter.platform ?? '';
    const category = filter.category ?? '';
    const rows = await this.prisma.$queryRaw<
      {
        stage: 'download' | 'link';
        platform: string;
        source: string;
        category: string;
        country: string | null;
        url: string | null;
        message: string | null;
        lastAt: Date;
        firstAt: Date;
        count: number;
        username: string | null;
        telegramId: string | null;
        total: number;
      }[]
    >`
      WITH e AS (
        SELECT 'download' AS stage, d."createdAt" AS at, d."originalUrl" AS url,
               lower(d.downloader::text) AS platform, d.source::text AS source,
               COALESCE(d."errorCategory"::text, 'OTHER') AS category,
               d."errorMessage" AS message, d."botUserId" AS uid, d.country
        FROM "Download" d
        WHERE d.status = 'FAILED' AND d.source <> 'API'
          AND d."createdAt" >= ${from}::timestamp AND d."createdAt" < ${to}::timestamp
        UNION ALL
        SELECT 'link', l."createdAt", l.url, l.platform, l.source::text,
               l."errorCategory"::text, l.message, l."botUserId", l.country
        FROM "LinkFailure" l
        WHERE l.source <> 'API'
          AND l."createdAt" >= ${from}::timestamp AND l."createdAt" < ${to}::timestamp
      ),
      g AS (
        SELECT stage, platform, source, category, uid, country, url,
               max(at) AS "lastAt", min(at) AS "firstAt", count(*)::int AS count,
               (array_agg(message ORDER BY at DESC))[1] AS message
        FROM e
        WHERE (${platform} = '' OR platform = ${platform})
          AND (${category} = '' OR category = ${category})
        -- Старые отказы разбора ссылки без самой ссылки не склеиваем в одну
        -- строку: группируем их ещё и по тексту ошибки.
        -- Склеиваем повторы одного человека бота; посетителей сайта по
        -- человеку не различить, их строки не склеиваем вовсе.
        GROUP BY stage, platform, source, category, uid, country, url,
                 CASE WHEN url IS NULL THEN message END,
                 CASE WHEN uid IS NULL THEN at END
      )
      SELECT g.stage, g.platform, g.source, g.category, g.country, g.url, g.message,
             g."lastAt", g."firstAt", g.count, b.username, b."telegramId"::text AS "telegramId",
             count(*) OVER()::int AS total
      FROM g LEFT JOIN "BotUser" b ON b.id = g.uid
      ORDER BY g."lastAt" DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
    return {
      total: rows[0]?.total ?? 0,
      rows: rows.map(({ total: _total, lastAt, firstAt, ...row }) => ({
        ...row,
        lastAt: lastAt.toISOString(),
        firstAt: firstAt.toISOString(),
      })),
    };
  }

  // Журнал попыток (вкладка «Журнал», #log): начатые скачивания (Download)
  // и отказы ещё при разборе ссылки (LinkFailure) — антибот YouTube, 18+,
  // запрещённые темы. Без вторых журнал молчал о самых заметных отказах
  // (владелец 01.12.2026). У отказа свой статус: REFUSED_ADULT (18+),
  // REFUSED_TOPIC (запрещённая тема), LINK_FAILED (остальное).
  async attempts(
    limit: number,
    offset: number,
    platform?: string,
    status?: string,
    source?: string,
  ) {
    // Значения фильтров приходят из строки запроса, то есть могут быть любыми.
    // Сверяем их со списками и молча игнорируем нераспознанное.
    const p = platform && platform in Downloaders ? platform : '';
    const st = status && (status in DownloadStatus || LINK_STATUSES.includes(status)) ? status : '';
    const src = source && source in DownloadSource ? source : '';

    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        createdAt: Date;
        status: string;
        platform: string;
        source: string;
        clientSide: boolean;
        url: string;
        title: string | null;
        errorCategory: string | null;
        message: string | null;
        country: string | null;
        fileSize: bigint | null;
        telegramId: bigint | null;
        username: string | null;
        total: number;
      }[]
    >(Prisma.sql`
      WITH e AS (
        SELECT d.id, d."createdAt", d.status::text AS status, d.downloader::text AS platform,
               d.source::text AS source, d."clientSide", d."originalUrl" AS url, d."videoTitle" AS title,
               d."errorCategory"::text AS "errorCategory", d."errorMessage" AS message, d.country,
               d."fileSize", d."botUserId"
        FROM "Download" d
        UNION ALL
        SELECT l.id, l."createdAt",
               CASE l."errorCategory"::text WHEN 'ADULT_CONTENT' THEN 'REFUSED_ADULT'
                    WHEN 'BLOCKED_CONTENT' THEN 'REFUSED_TOPIC' ELSE 'LINK_FAILED' END,
               upper(l.platform), l.source::text, false, l.url, NULL,
               l."errorCategory"::text, l.message, l.country, NULL, l."botUserId"
        FROM "LinkFailure" l
      )
      SELECT e.id, e."createdAt", e.status, e.platform, e.source, e."clientSide", e.url, e.title,
             e."errorCategory", e.message, e.country, e."fileSize",
             b."telegramId", b.username, count(*) OVER()::int AS total
      FROM e LEFT JOIN "BotUser" b ON b.id = e."botUserId"
      WHERE (${p} = '' OR e.platform = ${p})
        AND (${st} = '' OR e.status = ${st})
        AND (${src} = '' OR e.source = ${src})
      ORDER BY e."createdAt" DESC
      LIMIT ${limit} OFFSET ${offset}`);

    return {
      total: rows[0]?.total ?? (offset > 0 ? await this.attemptsTotal(p, st, src) : 0),
      limit,
      offset,
      rows: rows.map((row) => ({
        id: row.id,
        // ISO с миллисекундами — форматирование в местное время делает
        // фронтенд, сервер живёт в UTC и не должен решать за него.
        createdAt: row.createdAt.toISOString(),
        status: row.status,
        platform: row.platform,
        source: row.source,
        // Скачал сам браузер (отчёт расширения), сервер файл не качал.
        clientSide: row.clientSide,
        url: row.url,
        title: row.title,
        errorCategory: row.errorCategory,
        // Текст ошибки — подсказкой при наведении на причину.
        errorMessage: row.message,
        country: row.country,
        // BigInt не сериализуется в JSON — отдаём строкой, как telegramId.
        fileSize: row.fileSize === null ? null : row.fileSize.toString(),
        user: row.telegramId !== null
          ? { telegramId: row.telegramId.toString(), username: row.username }
          : null,
      })),
    };
  }

  // Страница за концом выборки пуста, и count(*) OVER() не с чем вернуть —
  // общее число тогда считаем отдельно, чтобы навигация не показала «0».
  private async attemptsTotal(p: string, st: string, src: string): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM (
        SELECT d.status::text AS status, d.downloader::text AS platform, d.source::text AS source FROM "Download" d
        UNION ALL
        SELECT CASE l."errorCategory"::text WHEN 'ADULT_CONTENT' THEN 'REFUSED_ADULT'
                    WHEN 'BLOCKED_CONTENT' THEN 'REFUSED_TOPIC' ELSE 'LINK_FAILED' END,
               upper(l.platform), l.source::text FROM "LinkFailure" l
      ) e
      WHERE (${p} = '' OR e.platform = ${p}) AND (${st} = '' OR e.status = ${st}) AND (${src} = '' OR e.source = ${src})`);
    return row?.n ?? 0;
  }
}
