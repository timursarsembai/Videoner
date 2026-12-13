import { Injectable } from '@nestjs/common';
import { DownloadStatus, Downloaders, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { DateRange } from 'src/lib/analytics-range';
import { TOPIC_LABELS, topicsOf, type TopicId } from 'src/lib/sensitive-topics';
import { wouldBlockAdult, wouldBlockReligion } from 'src/lib/blocked-content';
import { ADULT_AUTHOR_ERROR } from 'src/lib/adult-authors';
import { ADULT_WATCH_ERROR, WATCH_LOOKBACK_MS, isWatched } from 'src/lib/adult-watch';

// «Что качают» (дашборд, вкладка «Контент»): популярные авторы, категории
// и хэштеги удачных скачиваний за период. Данные — lib/content-meta.ts, с
// 18.11.2026; раньше — только то, что восстановилось из названий и ссылок
// (миграция download_content_meta). Проверки через API не считаем.

// Хэштеги, которые ничего не говорят о теме: ими помечают всё подряд ради
// рекомендаций. Без них верх списка был бы одинаковым у всех.
export const NOISE_HASHTAGS = [
  'shorts', 'short', 'youtubeshorts', 'shortsvideo', 'shortvideo', 'fyp', 'fy', 'fypシ', 'foryou', 'foryoupage',
  'fypage', 'viral', 'viralvideo', 'viralshorts', 'trending', 'trend', 'reels', 'reel', 'reelsinstagram',
  'instagram', 'instagood', 'tiktok', 'capcut', 'xyzbca', 'explore', 'explorepage', 'рек', 'рекомендации',
  'реки', 'хочуврек', 'врек', 'втоп', 'тренды', 'тренд', 'рекомендация',
];

// Сколько последних скачиваний разбирать на темы за один запрос (память).
const TOPICS_MAX_ROWS = 30_000;

const OK = Prisma.sql`d.status IN ('COMPLETED','EXPIRED') AND d.source <> 'API'`;

function platformFilter(platform?: Downloaders) {
  return platform ? Prisma.sql`AND d.downloader = ${platform}::"Downloaders"` : Prisma.empty;
}

export function parsePlatform(v: unknown): Downloaders | undefined {
  const s = typeof v === 'string' ? v.toUpperCase() : '';
  return (Object.values(Downloaders) as string[]).includes(s) ? (s as Downloaders) : undefined;
}

@Injectable()
export class ContentAnalyticsService {
  constructor(private prisma: PrismaService) {}

  // Авторы по числу удачных скачиваний: один и тот же автор на площадке —
  // по authorId (имя меняется), показываем самое свежее имя и ссылку.
  async authors(range: DateRange, platform: Downloaders | undefined, limit: number, sort: 'users' | 'downloads' = 'users') {
    const order = sort === 'users' ? Prisma.sql`users DESC, downloads DESC` : Prisma.sql`downloads DESC, users DESC`;
    const rows = await this.prisma.$queryRaw<
      { platform: string; author_key: string; name: string | null; url: string | null; downloads: bigint; users: bigint; last_at: Date }[]
    >`
      SELECT d.downloader::text AS platform,
             coalesce(d."authorId", d."authorName") AS author_key,
             (array_agg(d."authorName" ORDER BY d."createdAt" DESC) FILTER (WHERE d."authorName" IS NOT NULL))[1] AS name,
             (array_agg(d."authorUrl" ORDER BY d."createdAt" DESC) FILTER (WHERE d."authorUrl" IS NOT NULL))[1] AS url,
             count(*) AS downloads,
             count(DISTINCT coalesce(d."botUserId", d."clientIpHash")) AS users,
             max(d."createdAt") AS last_at
      FROM "Download" d
      WHERE ${OK} AND d."createdAt" >= ${range.from} AND d."createdAt" < ${range.to}
        AND coalesce(d."authorId", d."authorName") IS NOT NULL ${platformFilter(platform)}
      GROUP BY 1, 2
      ORDER BY ${order}, last_at DESC
      LIMIT ${limit}`;
    const [cover] = await this.prisma.$queryRaw<{ total: bigint; with_author: bigint }[]>`
      SELECT count(*) AS total, count(*) FILTER (WHERE coalesce(d."authorId", d."authorName") IS NOT NULL) AS with_author
      FROM "Download" d
      WHERE ${OK} AND d."createdAt" >= ${range.from} AND d."createdAt" < ${range.to} ${platformFilter(platform)}`;
    return {
      total: Number(cover?.total ?? 0),
      withAuthor: Number(cover?.with_author ?? 0),
      authors: rows.map((r) => ({
        key: `${r.platform}|${r.author_key}`,
        platform: r.platform,
        name: r.name ?? r.author_key,
        url: r.url,
        downloads: Number(r.downloads),
        users: Number(r.users),
        lastAt: r.last_at,
      })),
    };
  }

  // Категории площадок: YouTube — своя, Reddit — сабреддит.
  async categories(range: DateRange, limit: number) {
    const rows = await this.prisma.$queryRaw<{ platform: string; category: string; downloads: bigint }[]>`
      SELECT d.downloader::text AS platform, d.category, count(*) AS downloads
      FROM "Download" d
      WHERE ${OK} AND d."createdAt" >= ${range.from} AND d."createdAt" < ${range.to} AND d.category IS NOT NULL
      GROUP BY 1, 2 ORDER BY downloads DESC LIMIT ${limit}`;
    return rows.map((r) => ({ platform: r.platform, category: r.category, downloads: Number(r.downloads) }));
  }

  async hashtags(range: DateRange, platform: Downloaders | undefined, limit: number) {
    const rows = await this.prisma.$queryRaw<{ tag: string; downloads: bigint }[]>`
      SELECT tag, count(*) AS downloads
      FROM "Download" d, unnest(d.hashtags) AS tag
      WHERE ${OK} AND d."createdAt" >= ${range.from} AND d."createdAt" < ${range.to}
        AND tag <> ALL(${NOISE_HASHTAGS}) ${platformFilter(platform)}
      GROUP BY 1 ORDER BY downloads DESC LIMIT ${limit}`;
    return rows.map((r) => ({ tag: r.tag, downloads: Number(r.downloads) }));
  }

  // Религия по конфессиям и эзотерика (lib/sensitive-topics.ts) — частота,
  // число людей и примеры названий, по которым видно, где список слов
  // промахивается. Считается на лету: правка списка сразу пересчитывает и
  // прошлое. Пока только подсчёт, ничего не блокируем (владелец, 18.11.2026).
  async topics(range: DateRange, platform: Downloaders | undefined) {
    const rows = await this.prisma.$queryRaw<
      { title: string | null; hashtags: string[]; author: string | null; who: string | null }[]
    >`
      SELECT d."videoTitle" AS title, d.hashtags, d."authorName" AS author, coalesce(d."botUserId", d."clientIpHash") AS who
      FROM "Download" d
      WHERE ${OK} AND d."createdAt" >= ${range.from} AND d."createdAt" < ${range.to} ${platformFilter(platform)}
      ORDER BY d."createdAt" DESC
      LIMIT ${TOPICS_MAX_ROWS + 1}`;
    // Сейчас это ~3 тыс. скачиваний в месяц. Если станет больше предела —
    // считаем по самым свежим и честно пишем об этом (truncated).
    const truncated = rows.length > TOPICS_MAX_ROWS;
    if (truncated) rows.length = TOPICS_MAX_ROWS;
    type Acc = { downloads: number; users: Set<string>; examples: Map<string, number> };
    const empty = (): Acc => ({ downloads: 0, users: new Set(), examples: new Map() });
    const add = (t: Acc, r: (typeof rows)[number]) => {
      t.downloads++;
      if (r.who) t.users.add(r.who);
      const title = (r.title ?? '').slice(0, 120) || '(без названия)';
      t.examples.set(title, (t.examples.get(title) ?? 0) + 1);
    };
    const view = (t: Acc | undefined) => ({
      downloads: t?.downloads ?? 0,
      users: t?.users.size ?? 0,
      examples: t
        ? [...t.examples.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([title, count]) => ({ title, count }))
        : [],
    });
    const acc = new Map<TopicId, Acc>();
    // Религии под запретом (lib/blocked-content.ts): что из скачанного попало бы под него.
    const wouldBlock = empty();
    for (const r of rows) {
      for (const id of topicsOf(r)) {
        let t = acc.get(id);
        if (!t) acc.set(id, (t = empty()));
        add(t, r);
      }
      if (wouldBlockReligion(r)) add(wouldBlock, r);
    }
    // Сколько раз уже отказали по теме (эзотерика, религии): бот, сайт, расширение и
    // прямые запросы — всё пишется в журнал LinkFailure (одна ссылка — раз в 10 минут).
    const [blocked] = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM "LinkFailure" f
      WHERE f."errorCategory" = 'BLOCKED_CONTENT' AND f."createdAt" >= ${range.from} AND f."createdAt" < ${range.to}
        ${platform ? Prisma.sql`AND upper(f.platform) = ${platform}` : Prisma.empty}`;
    return {
      total: rows.length,
      truncated,
      blocked: Number(blocked?.n ?? 0),
      wouldBlockReligion: view(wouldBlock),
      topics: (Object.keys(TOPIC_LABELS) as TopicId[]).map((id) => {
        return {
          id,
          label: TOPIC_LABELS[id],
          ...view(acc.get(id)),
        };
      }),
    };
  }

  // Взрослое (18+): отказы по пометке площадки и по аккаунтам 18+
  // (lib/adult-authors.ts), список таких аккаунтов и тихий режим слов и
  // значков (wouldBlockAdult) — что было бы запрещено среди удачных скачиваний.
  // YouTube не смотрим: порно там запрещено правилами, а 😈, 🥵 и «thick» в
  // подписях — мультфильмы, машины и спортзал (проверено 19.11.2026).
  async adult(range: DateRange, platform: Downloaders | undefined) {
    const rows = await this.prisma.$queryRaw<
      { title: string | null; hashtags: string[]; author: string | null; who: string | null }[]
    >`
      SELECT d."videoTitle" AS title, d.hashtags, d."authorName" AS author, coalesce(d."botUserId", d."clientIpHash") AS who
      FROM "Download" d
      WHERE ${OK} AND d."createdAt" >= ${range.from} AND d."createdAt" < ${range.to} ${platformFilter(platform)}
        AND d.downloader <> 'YOUTUBE'
      ORDER BY d."createdAt" DESC
      LIMIT ${TOPICS_MAX_ROWS + 1}`;
    const truncated = rows.length > TOPICS_MAX_ROWS;
    if (truncated) rows.length = TOPICS_MAX_ROWS;
    const users = new Set<string>();
    const examples = new Map<string, number>();
    let downloads = 0;
    for (const r of rows) {
      if (!wouldBlockAdult(r)) continue;
      downloads++;
      if (r.who) users.add(r.who);
      const title = (r.title ?? '').slice(0, 120) || '(без названия)';
      examples.set(title, (examples.get(title) ?? 0) + 1);
    }
    const [refused] = await this.prisma.$queryRaw<{ flagged: bigint; by_author: bigint; by_watch: bigint }[]>`
      SELECT count(*) FILTER (WHERE f.message NOT IN (${ADULT_AUTHOR_ERROR}, ${ADULT_WATCH_ERROR})) AS flagged,
             count(*) FILTER (WHERE f.message = ${ADULT_AUTHOR_ERROR}) AS by_author,
             count(*) FILTER (WHERE f.message = ${ADULT_WATCH_ERROR}) AS by_watch
      FROM "LinkFailure" f
      WHERE f."errorCategory" = 'ADULT_CONTENT' AND f."createdAt" >= ${range.from} AND f."createdAt" < ${range.to}
        ${platform ? Prisma.sql`AND upper(f.platform) = ${platform}` : Prisma.empty}`;
    const [authorsTotal, authors, watched] = await Promise.all([
      this.prisma.adultAuthor.count(),
      this.prisma.adultAuthor.findMany({ orderBy: { lastAt: 'desc' }, take: 50 }),
      this.watchedUsers(),
    ]);
    return {
      total: rows.length,
      truncated,
      refusedFlagged: Number(refused?.flagged ?? 0),
      refusedByAuthor: Number(refused?.by_author ?? 0),
      refusedByWatch: Number(refused?.by_watch ?? 0),
      watched,
      authorsTotal,
      authors: authors.map((a) => ({ platform: a.platform, nick: a.nick, hits: a.hits, firstAt: a.firstAt, lastAt: a.lastAt })),
      wouldBlock: {
        downloads,
        users: users.size,
        examples: [...examples.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([title, count]) => ({ title, count })),
      },
    };
  }

  // Люди под наблюдением за поиск 18+ (lib/adult-watch.ts) — сейчас, без
  // привязки к периоду: кто они, сколько отказов и что скачали последним.
  private async watchedUsers() {
    const rows = await this.prisma.linkFailure.findMany({
      where: { errorCategory: 'ADULT_CONTENT', botUserId: { not: null }, createdAt: { gt: new Date(Date.now() - WATCH_LOOKBACK_MS) } },
      select: { botUserId: true, createdAt: true },
      take: 20000,
    });
    const byUser = new Map<string, Date[]>();
    for (const r of rows) byUser.set(r.botUserId!, [...(byUser.get(r.botUserId!) ?? []), r.createdAt]);
    const ids = [...byUser.entries()]
      .filter(([, times]) => isWatched(times))
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 20)
      .map(([id]) => id);
    if (!ids.length) return [];
    const [users, downloads] = await Promise.all([
      this.prisma.botUser.findMany({ where: { id: { in: ids } }, select: { id: true, username: true, telegramId: true, blockedAt: true } }),
      Promise.all(
        ids.map((id) =>
          this.prisma.download.findMany({
            where: { botUserId: id, status: { in: [DownloadStatus.COMPLETED, DownloadStatus.EXPIRED] } },
            orderBy: { createdAt: 'desc' },
            take: 15,
            select: { videoTitle: true, originalUrl: true, createdAt: true },
          }),
        ),
      ),
    ]);
    return ids.map((id, i) => {
      const u = users.find((x) => x.id === id);
      const times = byUser.get(id)!;
      return {
        who: u?.username ? `@${u.username}` : String(u?.telegramId ?? id),
        blockedBot: !!u?.blockedAt,
        refusals: times.length,
        lastRefusal: new Date(Math.max(...times.map((t) => t.getTime()))),
        downloads: downloads[i].map((d) => ({ title: (d.videoTitle ?? '').slice(0, 120), url: d.originalUrl, at: d.createdAt })),
      };
    });
  }
}
